#!/usr/bin/env node
// verify-testdata：webview 测试数据生成器端到端验收原子。
//
// 场景 A：申请命名租约 → 用 eucli-testdata 灌入 showcase 预设并追加 custom-inject
//         → eucli-inst up 拉起真实 dev-web 轻量托管实例（真实 webview-backend.exe
//         与 Vite 开发收藏桥接）→ 经真实 WebSocket RPC 与开发桥接 HTTP 接口
//         逐项核验 settings.json、collections.json、注入项与 PNG 素材
//         → 核验 protectReport.clean、租约释放与活跃租约清零。
//
// 场景 B：用冻结异常样本反证：future-collections / corrupt-collections 必须被真实
//         开发收藏桥接拒绝，legacy-bookmarks 必须符合 migration.rs 输入契约；
//         corrupt-settings 必须让真实侧车显式报错且不静默覆盖损坏字节；
//         最后核验 eucli-testdata clean 的安全回收与非生成器目录拒绝。
//
// 协议对齐 backend-go/main.go 与 scripts/lib/dev-collections-bridge.mjs：
//   - dev 端点返回 { url, token, dataDir }，WebSocket 鉴权令牌来自该端点；
//   - 请求帧 { id, type: "request", method, params }；
//   - 响应帧 { id, type: "response", ok, result?, error? }；
//   - 收藏桥接接受 POST { method, params }，响应 { ok, result?, error? }。
//
// 全程零源码工作区污染：侧车编译到系统临时目录，全部租约在 finally 中回收。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDevCollectionsBridge } from '../../../scripts/lib/dev-collections-bridge.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-testdata/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')
const MANIFEST_PATH = 'launch/eucli-inst.toml'

const IS_WINDOWS = process.platform === 'win32'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const E2E_MARKER = 'verified-ok'
const E2E_GROUP_ID = 'custom-e2e-group'
const E2E_GROUP_NAME = '定向注入分组'
const E2E_ITEM_ID = 'custom-e2e-item'
const E2E_ITEM_NAME = '定向注入条目'
const E2E_ITEM_URL = 'https://custom.example/e2e'
const WALLPAPER_PRESET_COUNT = 2

const BACKEND_BUILD_TIMEOUT_MS = 180000
const INST_COMMAND_TIMEOUT_MS = 60000
const INST_UP_TIMEOUT_MS = 180000
const INST_DOWN_TIMEOUT_MS = 60000
const DEV_ENDPOINT_TIMEOUT_MS = 20000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5000
const RPC_CONNECT_TIMEOUT_MS = 10000
const RPC_REQUEST_TIMEOUT_MS = 10000
const SIDECAR_READY_TIMEOUT_MS = 20000
const SIDECAR_EXIT_TIMEOUT_MS = 30000
const POLL_INTERVAL_MS = 250
const STOP_CHILD_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function pollUntil(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastObservation = null
  while (Date.now() <= deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
      lastObservation = value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(POLL_INTERVAL_MS)
  }
  throw new Error(
    `等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`,
  )
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return IS_WINDOWS ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function parseOptionalJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function runTestdata(args, label, options = {}) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: 120000 })
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return {
    status: result.status,
    payload: options.allowFailure ? parseOptionalJson(result.stdout) : parseJsonOutput(result.stdout, label),
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function runInst(args, label, options = {}) {
  const result = runProcess('eucli-inst', args, { timeoutMs: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS })
  const payload = parseOptionalJson(result.stdout)
  if (result.status !== 0 && !options.allowFailure) {
    const detail = isPlainObject(payload?.error)
      ? `${payload.error.code || 'UNKNOWN'} ${payload.error.message || ''}`.trim()
      : compactOutput(result.stderr || result.stdout)
    throw new Error(`${label}失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
  return {
    status: result.status,
    payload,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function expectInstSuccess(args, label, options = {}) {
  const run = runInst(args, label, options)
  assert(run.payload?.ok === true, `${label}未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return run.payload.data
}

// ---------------------------------------------------------------------------
// 可独立测试的断言与解析
// ---------------------------------------------------------------------------

export function assertHealthPayload(result, expectedDataDir) {
  assert(isPlainObject(result), 'reference.health 结果不是对象')
  assert(result.ok === true, `reference.health ok 应为 true，实际 ${String(result.ok)}`)
  assert(typeof result.time === 'string' && result.time.trim() !== '', 'reference.health time 必须是非空字符串')
  if (expectedDataDir !== undefined) {
    assert(
      samePath(result.dataDir, expectedDataDir),
      `reference.health dataDir 与租约目录不一致：${String(result.dataDir)} ≠ ${String(expectedDataDir)}`,
    )
  }
  return { ok: result.ok, dataDir: result.dataDir, time: result.time }
}

export function assertSettingsPayload(result, expected) {
  assert(isPlainObject(result), 'reference.settings.get 结果不是对象')
  assert(
    result.schemaVersion === expected.schemaVersion,
    `settings schemaVersion 应为 ${expected.schemaVersion}，实际 ${String(result.schemaVersion)}`,
  )
  assert(
    result.dataVersion === expected.dataVersion,
    `settings dataVersion 应为 ${expected.dataVersion}，实际 ${String(result.dataVersion)}`,
  )
  assert(
    result.message === expected.message,
    `settings message 应为 ${expected.message}，实际 ${String(result.message)}`,
  )
  assert(
    typeof result.updatedAt === 'string' && result.updatedAt.trim() !== '',
    'settings updatedAt 必须是非空字符串',
  )
  return {
    schemaVersion: result.schemaVersion,
    dataVersion: result.dataVersion,
    message: result.message,
  }
}

export function assertWorkspacePayload(result, expected) {
  assert(isPlainObject(result), 'collections.workspace.get 结果不是对象')
  assert(
    result.schemaVersion === expected.schemaVersion,
    `收藏 schemaVersion 应为 ${expected.schemaVersion}，实际 ${String(result.schemaVersion)}`,
  )
  assert(
    result.dataVersion === expected.dataVersion,
    `收藏 dataVersion 应为 ${expected.dataVersion}，实际 ${String(result.dataVersion)}`,
  )
  for (const key of ['groups', 'items', 'containers']) {
    assert(Array.isArray(result[key]), `collections.workspace.get ${key} 必须是数组`)
  }
  assert(isPlainObject(result.desktop), 'collections.workspace.get desktop 必须是对象')
  assert(isPlainObject(result.uiState), 'collections.workspace.get uiState 必须是对象')

  const groupIds = new Set(result.groups.map((group) => group?.id))
  assert(groupIds.size === result.groups.length, '收藏分组标识不能重复')
  assert(
    groupIds.has(expected.showcaseGroupId),
    `缺少 showcase 分组：${expected.showcaseGroupId}`,
  )
  assert(groupIds.has(E2E_GROUP_ID), `缺少 custom-inject 分组：${E2E_GROUP_ID}`)
  assert(
    result.groups.some((group) => group?.id === E2E_GROUP_ID && group?.name === E2E_GROUP_NAME),
    `custom-inject 分组名称应为 ${E2E_GROUP_NAME}`,
  )
  assert(groupIds.has(result.uiState.groupId), `uiState.groupId 不存在：${String(result.uiState.groupId)}`)

  const itemIds = new Set(result.items.map((item) => item?.id))
  assert(itemIds.size === result.items.length, '收藏条目标识不能重复')
  assert(itemIds.has(expected.showcaseItemId), `缺少 showcase 条目：${expected.showcaseItemId}`)
  const injected = result.items.find((item) => item?.id === E2E_ITEM_ID)
  assert(injected !== undefined, `缺少 custom-inject 条目：${E2E_ITEM_ID}`)
  assert(injected.name === E2E_ITEM_NAME, `custom-inject 条目名称应为 ${E2E_ITEM_NAME}`)
  assert(injected.groupId === E2E_GROUP_ID, `custom-inject 条目分组应为 ${E2E_GROUP_ID}`)
  assert(
    injected.target?.kind === 'url' && injected.target?.url === E2E_ITEM_URL,
    `custom-inject 条目网址应为 ${E2E_ITEM_URL}`,
  )

  for (const container of result.containers) {
    assert(groupIds.has(container?.groupId), `收纳夹分组不存在：${String(container?.groupId)}`)
  }
  const wallpaper = result.desktop.wallpaper
  assert(isPlainObject(wallpaper), 'desktop.wallpaper 必须是对象')
  assert(Array.isArray(wallpaper.presets) && wallpaper.presets.length >= WALLPAPER_PRESET_COUNT, '壁纸预设数量不足')
  assert(
    wallpaper.presets.some((preset) => preset?.id === wallpaper.activeId),
    `desktop.wallpaper.activeId 不存在：${String(wallpaper.activeId)}`,
  )

  return {
    schemaVersion: result.schemaVersion,
    dataVersion: result.dataVersion,
    groups: result.groups.length,
    items: result.items.length,
    containers: result.containers.length,
    wallpapers: wallpaper.presets.length,
    uiStateGroupId: result.uiState.groupId,
  }
}

export function isPngBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length > PNG_SIGNATURE.length
    && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

// 收藏资产按 assets.rs 解析为 <dataDir>/assets/<assetId>。
export function assertPngAssetFiles(dataDir, assetIds) {
  assert(Array.isArray(assetIds) && assetIds.length > 0, '必须提供至少一个 PNG 资产标识')
  const files = []
  for (const assetId of assetIds) {
    assert(
      typeof assetId === 'string' && /^(icons|wallpapers)\/[0-9a-f]{40}\.png$/u.test(assetId),
      `资产标识不符合真实契约：${String(assetId)}`,
    )
    const filePath = path.join(dataDir, 'assets', ...assetId.split('/'))
    assert(fs.existsSync(filePath), `资产文件不存在：${filePath}`)
    const buffer = fs.readFileSync(filePath)
    assert(isPngBuffer(buffer), `资产文件不是合法 PNG：${filePath}`)
    files.push({ assetId, bytes: buffer.length })
  }
  return { count: files.length, files }
}

// 与 src-tauri/src/collections/migration.rs 相同：仅 http/https 且标题非空的旧书签可迁移。
export function inspectLegacyBookmarks(text) {
  let bookmarks
  try {
    bookmarks = JSON.parse(String(text ?? ''))
  } catch (error) {
    throw new Error(`旧版书签样本不是合法 JSON：${errorText(error)}`)
  }
  assert(Array.isArray(bookmarks), '旧版书签样本必须是数组')
  const valid = []
  const invalid = []
  for (const bookmark of bookmarks) {
    if (!isPlainObject(bookmark)) {
      invalid.push(bookmark)
      continue
    }
    let parsed = null
    try {
      parsed = new URL(String(bookmark.url ?? '').trim())
    } catch {
      parsed = null
    }
    const isHttp = parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== ''
    const hasTitle = String(bookmark.title ?? '').trim() !== ''
    if (isHttp && hasTitle) valid.push(bookmark)
    else invalid.push(bookmark)
  }
  return { total: bookmarks.length, valid, invalid }
}

// ---------------------------------------------------------------------------
// 真实侧车 WebSocket RPC 客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // 连接尚未建立时 close 可能失败，这里无需处理。
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }
      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 已关闭的连接再次 close 可能失败，这里无需处理。
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：命名租约 + dev-web 托管 + 真实侧车 IPC 与开发收藏桥接
// ---------------------------------------------------------------------------

function acquireLease(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'lease',
      'acquire',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST_PATH,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '租约申请',
  )
  assert(typeof data?.leaseId === 'string' && data.leaseId !== '', '租约申请结果缺少 leaseId')
  assert(typeof data?.dirs?.data === 'string' && data.dirs.data !== '', '租约申请结果缺少 dirs.data')
  assert(Number.isInteger(data?.ports?.web), '租约申请结果缺少 ports.web')
  return data
}

function releaseLease(leaseName) {
  const data = expectInstSuccess(['lease', 'release', leaseName, '--json'], '租约释放')
  assert(typeof data?.leaseId === 'string', '租约释放结果缺少 leaseId')
  return data
}

function startInstance(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'up',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST_PATH,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '实例启动',
    { timeoutMs: INST_UP_TIMEOUT_MS },
  )
  assert(data?.state === 'running', `实例启动后 state 应为 running，实际 ${String(data?.state)}`)
  assert(Number.isInteger(data?.ports?.web), '实例启动结果缺少 ports.web')
  const processes = Array.isArray(data.processes) ? data.processes : []
  const devWeb = processes.find((item) => item?.name === 'dev-web')
  assert(devWeb !== undefined, '实例启动结果缺少 dev-web 进程记录')
  assert(devWeb.ready === true, 'dev-web 进程未就绪')
  assert(devWeb.running === true, 'dev-web 进程未运行')
  return data
}

function stopInstance(leaseName) {
  const run = runInst(['down', leaseName, '--json'], '实例停止', {
    allowFailure: true,
    timeoutMs: INST_DOWN_TIMEOUT_MS,
  })
  const report = run.payload?.data?.protectReport
  assert(
    run.status === 0,
    `实例停止失败（退出码 ${run.status ?? 'null'}）：${compactOutput(run.stderr || run.stdout)}`,
  )
  assert(run.payload?.ok === true, `实例停止未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  assert(isPlainObject(report), '实例停止结果缺少 protectReport')
  assert(report.clean === true, `实例停止后 protectReport.clean 不为 true：${compactOutput(JSON.stringify(report))}`)
  return {
    clean: report.clean,
    gitChanged: report.git?.changed === true,
    directoryCount: Array.isArray(report.directories) ? report.directories.length : 0,
  }
}

function assertLeaseAbsent(leaseName, leaseId) {
  const data = expectInstSuccess(['ls', '--json'], '租约列表查询')
  const leases = Array.isArray(data) ? data : []
  const stillActive = leases.some(
    (lease) => String(lease?.leaseId || '') === leaseId || String(lease?.name || '') === leaseName,
  )
  assert(!stillActive, `本次租约仍残留在活跃列表中：${leaseName}（${leaseId}）`)
  return { activeLeases: leases.length }
}

function generateManagedFixtures(dataDir) {
  const preset = runTestdata(
    ['generate', '--out', dataDir, '--preset', 'showcase', '--json'],
    'showcase 批次生成',
  )
  assert(preset.payload.ok === true, 'showcase 批次未返回 ok: true')
  assert(Array.isArray(preset.payload.topics), 'showcase 批次缺少 topics')
  assert(preset.payload.topics.includes('collections-showcase'), 'showcase 未展开收藏展示主题')

  const customSpec = {
    settings: { message: E2E_MARKER },
    collections: {
      groups: [{ id: E2E_GROUP_ID, name: E2E_GROUP_NAME }],
      items: [
        {
          id: E2E_ITEM_ID,
          name: E2E_ITEM_NAME,
          url: E2E_ITEM_URL,
          groupId: E2E_GROUP_ID,
        },
      ],
    },
  }
  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--topics',
      'custom-inject',
      '--custom-json',
      JSON.stringify(customSpec),
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.payload.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.payload.reused === true, 'custom-inject 追加批次未复用已有基底')
  return { preset: preset.payload, append: append.payload }
}

// 开发收藏桥接的存储文件是 dev-collections-workspace.json；其文档结构与
// Rust CollectionsDoc 完全一致，因此把生成产物按桥接存储契约落一份副本。
function prepareDevBridgeStore(dataDir) {
  const source = path.join(dataDir, 'collections.json')
  assert(fs.existsSync(source), `生成产物缺少 collections.json：${source}`)
  fs.copyFileSync(source, path.join(dataDir, 'dev-collections-workspace.json'))
}

async function waitForDevEndpoint(port, expectedDataDir) {
  return pollUntil(
    'dev-web 开发端点',
    async () => {
      let response
      try {
        response = await fetch(`http://127.0.0.1:${port}/__webview_dev_endpoint`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return undefined
      }
      if (response.status !== 200) {
        throw new Error(`开发端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(cacheControl.toLowerCase().includes('no-store'), `开发端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`)
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发端点 token 为空')
      assert(samePath(dataDir, expectedDataDir), `开发端点 dataDir 与租约目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, cacheControl }
    },
    DEV_ENDPOINT_TIMEOUT_MS,
  )
}

async function requestWorkspace(port) {
  const response = await fetch(`http://127.0.0.1:${port}/__webview_dev_collections`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'collections.workspace.get', params: {} }),
    signal: AbortSignal.timeout(RPC_REQUEST_TIMEOUT_MS),
  })
  assert(response.status === 200, `开发收藏桥接状态码应为 200，实际 ${response.status}`)
  const payload = await response.json()
  assert(payload?.ok === true, `开发收藏桥接返回错误：${compactOutput(JSON.stringify(payload))}`)
  return payload.result
}

function collectPngAssetIds(workspace) {
  const assetIds = []
  for (const item of workspace.items) {
    if (item?.icon?.kind === 'image') assetIds.push(item.icon.assetId)
  }
  for (const preset of workspace.desktop?.wallpaper?.presets ?? []) {
    assetIds.push(preset.assetId)
  }
  return [...new Set(assetIds)]
}

async function runManagedScenario(backendExe) {
  const leaseName = `verify-testdata-${process.pid}-${Date.now().toString(36)}`
  let lease = null
  let running = false
  try {
    lease = acquireLease(leaseName, backendExe)
    recordCheck('lease-acquire', { leaseId: lease.leaseId, leaseName })

    const fixtures = generateManagedFixtures(lease.dirs.data)
    prepareDevBridgeStore(lease.dirs.data)
    recordCheck('generate-fixtures', {
      presetTopics: fixtures.preset.topics,
      appendTopics: fixtures.append.topics,
      batchPrefix: fixtures.preset.batchPrefix,
    })

    const up = startInstance(leaseName, backendExe)
    running = true
    assert(up.leaseId === lease.leaseId, `up 复用的租约与申请不一致：${up.leaseId} ≠ ${lease.leaseId}`)
    recordCheck('instance-up', { leaseId: up.leaseId, webPort: up.ports.web })

    const endpoint = await waitForDevEndpoint(up.ports.web, lease.dirs.data)
    recordCheck('dev-endpoint', { url: endpoint.url, dataDir: endpoint.dataDir })

    const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
    try {
      const health = await requestOk(rpc, 'reference.health', {}, 'reference.health')
      recordCheck('reference.health', assertHealthPayload(health, lease.dirs.data))

      const settings = await requestOk(rpc, 'reference.settings.get', {}, 'reference.settings.get')
      recordCheck(
        'reference.settings.get',
        assertSettingsPayload(settings, {
          schemaVersion: fixtures.preset.contract.go.schemaVersion,
          dataVersion: fixtures.preset.contract.go.dataVersion,
          message: E2E_MARKER,
        }),
      )
    } finally {
      rpc.close()
    }

    const workspace = await requestWorkspace(up.ports.web)
    const workspaceSummary = assertWorkspacePayload(workspace, {
      schemaVersion: fixtures.preset.contract.collections.schemaVersion,
      dataVersion: fixtures.preset.contract.collections.dataVersion,
      showcaseGroupId: `group-${fixtures.preset.batchPrefix}-work`,
      showcaseItemId: `item-${fixtures.preset.batchPrefix}-docs`,
    })
    recordCheck('collections.workspace.get', workspaceSummary)

    const assets = assertPngAssetFiles(lease.dirs.data, collectPngAssetIds(workspace))
    recordCheck('png-assets', assets)

    const protect = stopInstance(leaseName)
    running = false
    recordCheck('protect-clean', protect)

    const released = releaseLease(leaseName)
    assert(released.leaseId === lease.leaseId, '租约释放返回的 leaseId 与申请不一致')
    lease = null
    recordCheck('lease-release', { leaseId: released.leaseId })

    const remaining = assertLeaseAbsent(leaseName, released.leaseId)
    recordCheck('lease-list', remaining)
  } finally {
    if (lease) {
      if (running) {
        try {
          stopInstance(leaseName)
        } catch (error) {
          warn(`清理时停止实例失败：${errorText(error)}`)
        }
      }
      try {
        releaseLease(leaseName)
      } catch (error) {
        warn(`清理时释放租约失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证与 clean 安全回收
// ---------------------------------------------------------------------------

function assertDevBridgeRejectsCollectionsFile(sourcePath, label) {
  const bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webview-verify-testdata-bridge-'))
  let rejection = null
  try {
    fs.copyFileSync(sourcePath, path.join(bridgeDir, 'dev-collections-workspace.json'))
    try {
      createDevCollectionsBridge({ dataDir: bridgeDir })
    } catch (error) {
      rejection = error
    }
  } finally {
    fs.rmSync(bridgeDir, { recursive: true, force: true })
  }
  assert(rejection !== null, `${label} 未被真实开发收藏桥接拒绝`)
  return errorText(rejection)
}

function waitForSidecarReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => settle(new Error(`等待侧车 ready 帧超时（${timeoutMs}ms）`)), timeoutMs)

    function settle(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(value)
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame?.type !== 'ready') continue
        const url = String(frame?.ipc?.url || '').trim()
        if (!url.startsWith('ws://127.0.0.1:')) {
          settle(new Error(`侧车 ready 帧的 ipc.url 不合法：${url || '(空)'}`))
          return
        }
        settle(null, { url })
      }
    }

    function onExit(code, signal) {
      settle(new Error(`侧车在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`))
    }

    function onError(error) {
      settle(new Error(`侧车启动失败：${errorText(error)}`))
    }

    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

function stopSidecar(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出，这里无需处理。
      }
    }, STOP_CHILD_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

async function assertCorruptSettingsRejected(backendExe, dataDir) {
  const settingsPath = path.join(dataDir, 'settings.json')
  const originalBytes = fs.readFileSync(settingsPath)
  const token = crypto.randomBytes(32).toString('hex')

  const child = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: { ...process.env, FW_APP_SESSION_TOKEN: token, FW_APP_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let frame = null
  let rpc = null
  try {
    const ready = await waitForSidecarReady(child, SIDECAR_READY_TIMEOUT_MS)
    rpc = await SidecarRpcClient.connect(ready.url, token)
    await requestOk(rpc, 'reference.health', {}, 'reference.health（corrupt-settings）')
    frame = await rpc.request('reference.settings.get', {})
  } catch (error) {
    throw new Error(`${errorText(error)}${stderr ? `\n侧车 stderr：${compactOutput(stderr)}` : ''}`)
  } finally {
    if (rpc) rpc.close()
    await stopSidecar(child)
  }

  assert(frame?.ok === false, 'corrupt-settings 下 reference.settings.get 必须显式返回错误')
  const message = String(frame?.error?.message || '').trim()
  assert(message !== '', 'corrupt-settings 下 reference.settings.get 错误缺少 message')
  assert(
    /JSON|invalid|unexpected/iu.test(message),
    `corrupt-settings 错误文案未指向 JSON 解析失败：${message}`,
  )

  const afterBytes = fs.readFileSync(settingsPath)
  assert(afterBytes.equals(originalBytes), 'corrupt-settings 的损坏字节被侧车静默覆盖')
  return { message, bytes: originalBytes.length }
}

async function runLegacyScenario(backendExe, tempRoot) {
  const outDir = path.join(tempRoot, 'legacy')
  const generated = runTestdata(
    ['generate', '--out', outDir, '--topics', 'corrupt-and-legacy', '--json'],
    'corrupt-and-legacy 生成',
  )
  assert(generated.payload.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  for (const variant of ['future-collections', 'corrupt-collections', 'legacy-bookmarks', 'corrupt-settings']) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  recordCheck('legacy-generate', {
    topics: generated.payload.topics,
    variants: generated.payload.counts?.['corrupt-and-legacy']?.variants,
  })

  const futureDir = path.join(outDir, 'future-collections')
  const futureText = fs.readFileSync(path.join(futureDir, 'collections.json'), 'utf8')
  const futureDoc = JSON.parse(futureText)
  assert(futureDoc.dataVersion === 999, `future-collections dataVersion 应为 999，实际 ${futureDoc.dataVersion}`)
  const futureRejection = assertDevBridgeRejectsCollectionsFile(
    path.join(futureDir, 'collections.json'),
    'future-collections',
  )
  assert(/版本不受支持/u.test(futureRejection), `future-collections 拒绝文案异常：${futureRejection}`)
  recordCheck('future-collections-rejected', { message: futureRejection })

  const corruptCollectionsDir = path.join(outDir, 'corrupt-collections')
  const corruptRejection = assertDevBridgeRejectsCollectionsFile(
    path.join(corruptCollectionsDir, 'collections.json'),
    'corrupt-collections',
  )
  assert(/不可用/u.test(corruptRejection), `corrupt-collections 拒绝文案异常：${corruptRejection}`)
  recordCheck('corrupt-collections-rejected', { message: corruptRejection })

  const legacyInspection = inspectLegacyBookmarks(
    fs.readFileSync(path.join(outDir, 'legacy-bookmarks', 'bookmarks.json'), 'utf8'),
  )
  assert(legacyInspection.total === 3, `legacy-bookmarks 样本应有 3 条，实际 ${legacyInspection.total}`)
  assert(legacyInspection.valid.length === 2, `legacy-bookmarks 合法条目应为 2，实际 ${legacyInspection.valid.length}`)
  assert(legacyInspection.invalid.length === 1, 'legacy-bookmarks 应包含 1 条被迁移器跳过的非法网址')
  recordCheck('legacy-bookmarks-contract', {
    total: legacyInspection.total,
    valid: legacyInspection.valid.length,
    invalid: legacyInspection.invalid.length,
  })

  const corrupt = await assertCorruptSettingsRejected(backendExe, path.join(outDir, 'corrupt-settings'))
  recordCheck('corrupt-settings-rejected', corrupt)

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.payload.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.payload.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.payload.removed })

  const plainDir = path.join(tempRoot, 'plain-dir')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(keepPath, 'keep')
  const refused = runTestdata(
    ['clean', '--out', plainDir, '--json'],
    '非生成器目录清理',
    { allowFailure: true },
  )
  assert(refused.status === 1, `非生成器目录 clean 应失败，实际退出码 ${refused.status ?? 'null'}`)
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', '非生成器目录内容被破坏')
  recordCheck('clean-refused-plain-dir', { status: refused.status })
}

// ---------------------------------------------------------------------------
// 源码零污染与入口
// ---------------------------------------------------------------------------

function readGitStatus() {
  const result = runProcess('git', ['status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30000 })
  if (result.status !== 0) {
    throw new Error(`git status 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr)}`)
  }
  return String(result.stdout || '')
}

async function main() {
  const startedAt = Date.now()
  let tempRoot = ''
  const beforeStatus = readGitStatus()

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eucli-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const exeName = IS_WINDOWS ? 'webview-backend.exe' : 'webview-backend'
    const backendExe = path.join(tempRoot, exeName)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
      timeout: BACKEND_BUILD_TIMEOUT_MS,
      env: process.env,
    })
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    await runLegacyScenario(backendExe, tempRoot)

    const afterStatus = readGitStatus()
    assert(
      afterStatus === beforeStatus,
      `源码工作区 git status 前后不一致：\n变更前：\n${compactOutput(beforeStatus)}\n变更后：\n${compactOutput(afterStatus)}`,
    )
    recordCheck('git-status-unchanged', { entries: beforeStatus === '' ? 0 : beforeStatus.split('\n').length })

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
