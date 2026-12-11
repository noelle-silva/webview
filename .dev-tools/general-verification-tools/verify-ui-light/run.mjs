#!/usr/bin/env node
// verify-ui-light：轻量快检档界面自动化验收原子。
//
// 外层：编译（或复用）最新 Go 侧车，经 eucli-inst 托管运行内层脚本，
//       结束后核验退出码、protect: clean、租约回收与证据文件。
// 内层（--inner）：在租约证据目录内以无头 playwright-cli 驱动真实页面，
//       完成侧车 WebSocket 握手、核心交互与刷新后的持久化回环。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-light/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = 'launch/eucli-inst.toml'
const IS_WINDOWS = process.platform === 'win32'
const SCREENSHOT_NAME = 'ui-light-verified.png'
const REPORT_NAME = 'verify-ui-light.report.json'
const MIN_SCREENSHOT_BYTES = 1024
const DEV_ENDPOINT_TIMEOUT_MS = 60000
const BACKEND_HEALTH_TIMEOUT_MS = 15000
const PLAYWRIGHT_SCENARIO_TIMEOUT_MS = 180000

class ToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolError'
  }
}

function log(message) {
  process.stdout.write(`[verify-ui-light] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function fail(message) {
  throw new ToolError(message)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function requiredEnv(name) {
  const value = String(process.env[name] ?? '').trim()
  if (!value) fail(`缺少必需环境变量：${name}`)
  return value
}

function readPort(primaryName, fallbackName) {
  const raw = String(process.env[primaryName] ?? process.env[fallbackName] ?? '').trim()
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`端口环境变量不合法：${raw || '(空)'}`)
  return port
}

function samePath(left, right) {
  const a = path.resolve(String(left || ''))
  const b = path.resolve(String(right || ''))
  return IS_WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b
}

// ---------------------------------------------------------------------------
// 外层：Go 侧车构建与 eucli-inst 托管
// ---------------------------------------------------------------------------

function buildBackendExecutable() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webview-ui-light-backend-'))
  const executable = path.join(tempDir, IS_WINDOWS ? 'webview-backend.exe' : 'webview-backend')
  log(`编译 Go 侧车：go build -o ${executable} .`)
  const result = spawnSync('go', ['build', '-o', executable, '.'], {
    cwd: path.join(REPO_ROOT, 'backend-go'),
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) {
    fs.rmSync(tempDir, { recursive: true, force: true })
    fail(`Go 侧车编译无法执行：${errorText(result.error)}`)
  }
  if (result.status !== 0) {
    fs.rmSync(tempDir, { recursive: true, force: true })
    fail(`Go 侧车编译失败（退出码 ${result.status ?? 'null'}）`)
  }
  return { tempDir, executable }
}

function runEucliInst(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('eucli-inst', args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let output = ''
    child.stdout.on('data', chunk => {
      output += chunk.toString()
      process.stdout.write(chunk)
    })
    child.stderr.on('data', chunk => {
      output += chunk.toString()
      process.stderr.write(chunk)
    })
    child.on('error', reject)
    child.on('close', code => resolve({ code, output }))
  })
}

function parseRunSummary(output) {
  let leaseId = ''
  let evidenceDir = ''
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim()
    const leaseMatch = line.match(/^run finished: lease\s+(\S+)/)
    if (leaseMatch) leaseId = leaseMatch[1]
    if (line.startsWith('evidence:')) evidenceDir = line.slice('evidence:'.length).trim()
  }
  return { leaseId, evidenceDir }
}

function assertLeaseReleased(leaseId) {
  const result = spawnSync('eucli-inst', ['ls', '--json'], { encoding: 'utf8', windowsHide: true })
  if (result.error) fail(`eucli-inst ls 无法执行：${errorText(result.error)}`)
  if (result.status !== 0) fail(`eucli-inst ls 失败（退出码 ${result.status ?? 'null'}）：${String(result.stderr || '').trim()}`)
  let payload = null
  try {
    payload = JSON.parse(String(result.stdout || ''))
  } catch {
    fail('eucli-inst ls 输出不是合法 JSON')
  }
  const leases = Array.isArray(payload?.data) ? payload.data : []
  if (leases.some(lease => lease?.leaseId === leaseId)) fail(`本次租约未回收：${leaseId}`)
}

function verifyEvidence(evidenceDir) {
  if (!evidenceDir) fail('eucli-inst 输出缺少 evidence 目录')
  const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
  const reportPath = path.join(evidenceDir, REPORT_NAME)
  if (!fs.existsSync(screenshotPath)) fail(`证据截图不存在：${screenshotPath}`)
  const screenshotBytes = fs.statSync(screenshotPath).size
  if (screenshotBytes <= MIN_SCREENSHOT_BYTES) fail(`证据截图过小（${screenshotBytes} 字节）：${screenshotPath}`)
  if (!fs.existsSync(reportPath)) fail(`证据报告不存在：${reportPath}`)
  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch (error) {
    fail(`证据报告不是合法 JSON：${errorText(error)}`)
  }
  if (report?.ok !== true) fail(`证据报告未通过：${reportPath}`)
  log(`证据校验通过：截图 ${screenshotBytes} 字节，报告 ok=true`)
}

async function runOuter(backendExeOption) {
  let built = null
  try {
    const backendExe = backendExeOption
      ? path.resolve(backendExeOption)
      : (built = buildBackendExecutable()).executable
    if (!fs.existsSync(backendExe)) fail(`Go 侧车可执行文件不存在：${backendExe}`)

    const result = await runEucliInst([
      'run',
      '--manifest', MANIFEST_PATH,
      '--var', `backend_exe=${backendExe}`,
      '--',
      'node', SCRIPT_PATH, '--inner',
    ])
    if (result.code !== 0) fail(`eucli-inst 托管运行失败（退出码 ${result.code ?? 'null'}）`)
    if (!String(result.output).includes('protect: clean')) fail('eucli-inst 输出缺少 protect: clean')

    const { leaseId, evidenceDir } = parseRunSummary(result.output)
    if (!leaseId) fail('eucli-inst 输出缺少本次租约标识')
    assertLeaseReleased(leaseId)
    log(`租约已回收：${leaseId}`)
    verifyEvidence(evidenceDir)
    log('PASS：轻量快检档全部验收项通过')
  } finally {
    if (built) fs.rmSync(built.tempDir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 内层：开发端点、侧车 WebSocket 与 playwright-cli
// ---------------------------------------------------------------------------

async function waitForDevEndpoint(webPort, dataDir) {
  const endpointUrl = `http://127.0.0.1:${webPort}/__webview_dev_endpoint`
  const deadline = Date.now() + DEV_ENDPOINT_TIMEOUT_MS
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpointUrl, { signal: AbortSignal.timeout(5000) })
      if (response.status === 200) {
        const cacheControl = String(response.headers.get('cache-control') || '').toLowerCase()
        if (!cacheControl.includes('no-store')) fail(`开发端点 Cache-Control 不是 no-store：${cacheControl || '(空)'}`)
        const payload = await response.json()
        const url = String(payload?.url || '')
        const token = String(payload?.token || '')
        if (!url.startsWith('ws://127.0.0.1:')) fail(`开发端点 url 不合法：${url || '(空)'}`)
        if (!token) fail('开发端点 token 为空')
        if (!samePath(payload?.dataDir, dataDir)) fail(`开发端点 dataDir 与 EUCLI_INST_DATA_DIR 不一致：${payload?.dataDir} != ${dataDir}`)
        return { url, token, dataDir: String(payload.dataDir) }
      }
      lastError = new Error(`HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await delay(250)
  }
  fail(`等待开发端点超时（${DEV_ENDPOINT_TIMEOUT_MS}ms）：${errorText(lastError)}`)
}

function requestBackendHealth(url, token) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    target.searchParams.set('token', token)
    const timer = setTimeout(() => {
      try {
        socket.close()
      } catch {
        // 连接已关闭时无需处理。
      }
      reject(new ToolError(`Go 侧车 reference.health 超时（${BACKEND_HEALTH_TIMEOUT_MS}ms）`))
    }, BACKEND_HEALTH_TIMEOUT_MS)
    const socket = new WebSocket(target)
    let settled = false

    const settle = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // 连接已关闭时无需处理。
      }
      if (error) reject(error)
      else resolve(value)
    }

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ id: 'verify-ui-light-health', type: 'request', method: 'reference.health', params: {} }))
    })
    socket.addEventListener('message', event => {
      let frame = null
      try {
        frame = JSON.parse(String(event.data))
      } catch (error) {
        settle(new ToolError(`Go 侧车响应不是合法 JSON：${errorText(error)}`))
        return
      }
      if (frame?.id !== 'verify-ui-light-health') return
      if (frame?.type !== 'response' || frame?.ok !== true) {
        settle(new ToolError(`Go 侧车 reference.health 失败：${JSON.stringify(frame)}`))
        return
      }
      settle(null, frame.result)
    })
    socket.addEventListener('error', () => {
      settle(new ToolError('Go 侧车 WebSocket 连接失败'))
    })
  })
}

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%()]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function runPlaywright(session, args, options = {}) {
  const timeout = options.timeout ?? 60000
  if (IS_WINDOWS) {
    const line = ['playwright-cli', `-s=${session}`, ...args].map(cmdQuote).join(' ')
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
      cwd: options.cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout,
    })
  }
  return spawnSync('playwright-cli', [`-s=${session}`, ...args], {
    cwd: options.cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  })
}

function assertPlaywright(result, label) {
  if (result.error) fail(`playwright-cli「${label}」无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    const detail = `${String(result.stdout || '')}\n${String(result.stderr || '')}`.trim()
    fail(`playwright-cli「${label}」失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
}

function parseScenarioResult(stdout) {
  const match = String(stdout || '').match(/### Result\r?\n([\s\S]*?)\r?\n### /)
  if (!match) fail(`playwright-cli 未返回场景结果：${String(stdout || '').slice(0, 2000)}`)
  try {
    return JSON.parse(match[1].trim())
  } catch (error) {
    fail(`场景结果不是合法 JSON：${errorText(error)}`)
  }
}

function parseConsoleErrorCount(stdout) {
  const match = String(stdout || '').match(/Errors:\s*(\d+)/)
  if (!match) fail(`无法解析 playwright-cli 控制台统计：${String(stdout || '').slice(0, 1000)}`)
  return Number(match[1])
}

const SCENARIO_CODE = `async page => {
  const consoleErrors = []
  const pageErrors = []
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('pageerror', error => pageErrors.push(String(error && error.message || error)))
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    window.__verifyUiLightErrors = []
    window.addEventListener('error', event => window.__verifyUiLightErrors.push('error: ' + String(event.message || event.error)))
    window.addEventListener('unhandledrejection', event => window.__verifyUiLightErrors.push('unhandledrejection: ' + String(event.reason)))
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  const topbarButton = page.getByRole('button', { name: /新分组|编辑分组/ })
  await topbarButton.waitFor({ state: 'visible', timeout: 30000 })
  const addButton = page.getByRole('button', { name: '新增', exact: true })
  await addButton.waitFor({ state: 'visible', timeout: 30000 })
  await page.getByRole('button', { name: '设置', exact: true }).waitFor({ state: 'visible', timeout: 30000 })
  await page.getByPlaceholder('按名称或网址搜索').waitFor({ state: 'visible', timeout: 30000 })
  const ready = await page.evaluate(() => {
    const text = document.body.innerText || ''
    const buttons = Array.from(document.querySelectorAll('button'))
    const add = buttons.find(button => (button.textContent || '').trim() === '新增')
    return {
      noFailure: !text.includes('收藏数据不可用') && !text.includes('数据文件需要处理') && !text.includes('正在加载收藏数据'),
      addEnabled: Boolean(add) && !add.disabled,
    }
  })
  if (!ready.noFailure) throw new Error('页面出现数据加载失败提示')
  if (!ready.addEnabled) throw new Error('新增按钮不可用，收藏页面未就绪')
  await topbarButton.click()
  const groupDialog = page.getByRole('dialog')
  await groupDialog.waitFor({ state: 'visible', timeout: 15000 })
  const newGroupButton = groupDialog.getByRole('button', { name: '新建', exact: true })
  if (await newGroupButton.count()) await newGroupButton.click()
  await groupDialog.getByLabel('分组名称').fill('烟测分组-01')
  await groupDialog.getByRole('button', { name: '保存', exact: true }).click()
  await groupDialog.waitFor({ state: 'hidden', timeout: 15000 })
  await page.getByText('烟测分组-01', { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 })
  await addButton.click()
  const itemDialog = page.getByRole('dialog')
  await itemDialog.waitFor({ state: 'visible', timeout: 15000 })
  await itemDialog.getByLabel('名称', { exact: true }).fill('示例站点')
  await itemDialog.getByLabel('网址', { exact: true }).fill('https://example.com')
  await itemDialog.getByRole('button', { name: '添加', exact: true }).click()
  await itemDialog.waitFor({ state: 'hidden', timeout: 15000 })
  await page.getByText('示例站点', { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText('示例站点', { exact: true }).first().waitFor({ state: 'visible', timeout: 30000 })
  await page.getByText('烟测分组-01', { exact: true }).first().waitFor({ state: 'visible', timeout: 30000 })
  const windowErrors = await page.evaluate(() => window.__verifyUiLightErrors || [])
  await page.screenshot({ path: '${SCREENSHOT_NAME}', scale: 'css', type: 'png' })
  return { pageErrors, windowErrors, consoleErrors }
}
`

function writeReport(evidenceDir, report) {
  const reportPath = path.join(evidenceDir, REPORT_NAME)
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  return reportPath
}

async function runInner() {
  const evidenceDir = path.resolve(requiredEnv('EUCLI_INST_EVIDENCE_DIR'))
  const dataDir = path.resolve(requiredEnv('EUCLI_INST_DATA_DIR'))
  const leaseId = requiredEnv('EUCLI_INST_LEASE_ID')
  const tempDir = path.resolve(requiredEnv('EUCLI_INST_TEMP_DIR'))
  const webPort = readPort('EUCLI_INST_PORT_WEB', 'WEBVIEW_HARNESS_WEB_PORT')
  process.chdir(evidenceDir)

  const session = `ui-light-${leaseId}`
  const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
  const scenarioPath = path.join(tempDir, 'verify-ui-light-scenario.js')
  const checks = {
    endpoint: false,
    backendHealth: false,
    topbarReady: false,
    groupCreated: false,
    itemCreated: false,
    persistedAfterReload: false,
    consoleErrors: null,
    pageErrors: null,
    windowErrors: null,
    screenshotBytes: 0,
  }
  let failure = null
  let scenario = null

  try {
    const endpoint = await waitForDevEndpoint(webPort, dataDir)
    checks.endpoint = true
    log(`开发端点校验通过：${endpoint.url}`)

    const health = await requestBackendHealth(endpoint.url, endpoint.token)
    if (health?.ok !== true || !samePath(health?.dataDir, dataDir)) {
      fail(`Go 侧车 reference.health 返回异常：${JSON.stringify(health)}`)
    }
    checks.backendHealth = true
    log('Go 侧车 reference.health 鉴权与隔离目录校验通过')

    fs.writeFileSync(scenarioPath, SCENARIO_CODE, 'utf8')
    const openResult = runPlaywright(session, ['open', `http://127.0.0.1:${webPort}/`], { cwd: evidenceDir })
    assertPlaywright(openResult, 'open')
    const resizeResult = runPlaywright(session, ['resize', '1280', '800'], { cwd: evidenceDir })
    assertPlaywright(resizeResult, 'resize')
    const scenarioResult = runPlaywright(session, ['run-code', '--filename', scenarioPath], {
      cwd: evidenceDir,
      timeout: PLAYWRIGHT_SCENARIO_TIMEOUT_MS,
    })
    assertPlaywright(scenarioResult, 'run-code')
    scenario = parseScenarioResult(scenarioResult.stdout)
    checks.topbarReady = true
    checks.groupCreated = true
    checks.itemCreated = true
    checks.persistedAfterReload = true
    checks.pageErrors = scenario.pageErrors.length
    checks.windowErrors = scenario.windowErrors.length
    checks.consoleErrors = scenario.consoleErrors.length
    if (checks.pageErrors > 0 || checks.windowErrors > 0) {
      fail(`页面存在未捕获异常：${JSON.stringify({ pageErrors: scenario.pageErrors, windowErrors: scenario.windowErrors })}`)
    }
    if (checks.consoleErrors > 0) fail(`页面存在 console error：${JSON.stringify(scenario.consoleErrors)}`)

    const consoleResult = runPlaywright(session, ['console', 'error'], { cwd: evidenceDir })
    assertPlaywright(consoleResult, 'console error')
    const cliConsoleErrors = parseConsoleErrorCount(consoleResult.stdout)
    if (cliConsoleErrors > 0) fail(`playwright-cli 控制台统计到 ${cliConsoleErrors} 条 error`)
    log('页面异常与控制台错误均为 0')
  } catch (error) {
    failure = error
  } finally {
    runPlaywright(session, ['close'], { cwd: evidenceDir })
    fs.rmSync(scenarioPath, { force: true })
  }

  if (fs.existsSync(screenshotPath)) checks.screenshotBytes = fs.statSync(screenshotPath).size
  if (!failure && checks.screenshotBytes <= MIN_SCREENSHOT_BYTES) {
    failure = new ToolError(`截图缺失或过小（${checks.screenshotBytes} 字节）`)
  }

  const report = {
    ok: !failure,
    leaseId,
    dataDir,
    evidenceDir,
    webPort,
    checks,
    error: failure ? errorText(failure) : null,
    timestamp: new Date().toISOString(),
  }
  const reportPath = writeReport(evidenceDir, report)
  log(`内层报告：${reportPath}`)

  if (failure) throw failure
  log('PASS：轻量快检档内层验收全部通过')
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { inner: false, backendExe: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) fail('--backend-exe 缺少取值')
      options.backendExe = value
      index += 1
      continue
    }
    fail(`未知参数：${arg}\n用法：node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [--backend-exe <path> | --inner]`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) {
    await runInner()
    return
  }
  await runOuter(options.backendExe)
}

main().catch(error => {
  process.stderr.write(`[verify-ui-light] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
