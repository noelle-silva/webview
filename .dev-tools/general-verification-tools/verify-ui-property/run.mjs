#!/usr/bin/env node
// verify-ui-property：界面级随机属性探索原子。
//
// 外层：编译（或复用）最新 Go 侧车，经 eucli-inst 托管运行内层脚本，
//       结束后核验退出码、protect: clean、租约回收与证据文件。
// 内层（--inner）：以确定性 Mulberry32 伪随机序列驱动无头 playwright-cli，
//       连续执行加权随机交互，逐步校验硬不变量；失败时留证最小复现种子、
//       完整动作轨迹与故障截图。全程不读取 Date.now() 或 Math.random() 生成动作。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-property/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = 'launch/eucli-inst.toml'
const IS_WINDOWS = process.platform === 'win32'
const REPRODUCE_COMMAND = 'node .dev-tools/general-verification-tools/verify-ui-property/run.mjs'
const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500
const REPORT_NAME = 'verify-ui-property.report.json'
const FINAL_SCREENSHOT_NAME = 'ui-property-final.png'
const FAILURE_SCREENSHOT_NAME = 'ui-property-failure.png'
const MIN_SCREENSHOT_BYTES = 1024
const DEV_ENDPOINT_TIMEOUT_MS = 60000
const PLAYWRIGHT_SCENARIO_TIMEOUT_MS = 240000

class ToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolError'
  }
}

function log(message) {
  process.stdout.write(`[verify-ui-property] ${message}\n`)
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

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

function parseSeed(raw) {
  const text = String(raw ?? '').trim()
  if (!/^-?\d+$/.test(text)) fail(`--seed 必须是安全整数：${raw ?? '(空)'}`)
  const value = Number(text)
  if (!Number.isSafeInteger(value)) fail(`--seed 必须是安全整数：${raw}`)
  return value
}

function parseSteps(raw) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) fail(`--steps 必须是 ${MIN_STEPS}..${MAX_STEPS} 的整数：${raw ?? '(空)'}`)
  const value = Number(text)
  if (!Number.isInteger(value) || value < MIN_STEPS || value > MAX_STEPS) {
    fail(`--steps 必须是 ${MIN_STEPS}..${MAX_STEPS} 的整数：${raw}`)
  }
  return value
}

function usageText() {
  return [
    '用法：node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [选项]',
    '',
    '选项：',
    `  --seed <safeInt>      伪随机种子（默认 ${DEFAULT_SEED}）`,
    `  --steps <${MIN_STEPS}..${MAX_STEPS}>    随机交互步数（默认 ${DEFAULT_STEPS}）`,
    '  --backend-exe <path>  复用已编译的 Go 侧车（缺省在系统临时目录现场编译）',
    '  -h, --help            显示本帮助',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { inner: false, seed: DEFAULT_SEED, steps: DEFAULT_STEPS, backendExe: '', help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    if (arg === '--seed') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) fail('--seed 缺少取值')
      options.seed = parseSeed(value)
      index += 1
      continue
    }
    if (arg === '--steps') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) fail('--steps 缺少取值')
      options.steps = parseSteps(value)
      index += 1
      continue
    }
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) fail('--backend-exe 缺少取值')
      options.backendExe = value
      index += 1
      continue
    }
    fail(`未知参数：${arg}\n${usageText()}`)
  }
  if (options.inner && options.backendExe) fail('--backend-exe 只用于外层模式，不能与 --inner 同时使用')
  return options
}

// ---------------------------------------------------------------------------
// 外层：Go 侧车构建与 eucli-inst 托管
// ---------------------------------------------------------------------------

function buildBackendExecutable() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webview-ui-property-backend-'))
  const executable = path.join(tempDir, IS_WINDOWS ? 'webview-backend.exe' : 'webview-backend')
  log(`编译 Go 侧车：go -C backend-go build -o ${executable} .`)
  const result = spawnSync('go', ['-C', 'backend-go', 'build', '-o', executable, '.'], {
    cwd: REPO_ROOT,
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

function verifyEvidence(evidenceDir, options) {
  if (!evidenceDir) fail('eucli-inst 输出缺少 evidence 目录')
  const screenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT_NAME)
  const reportPath = path.join(evidenceDir, REPORT_NAME)
  if (!fs.existsSync(screenshotPath)) fail(`终态截图不存在：${screenshotPath}`)
  const screenshotBytes = fs.statSync(screenshotPath).size
  if (screenshotBytes <= MIN_SCREENSHOT_BYTES) fail(`终态截图过小（${screenshotBytes} 字节）：${screenshotPath}`)
  if (!fs.existsSync(reportPath)) fail(`证据报告不存在：${reportPath}`)
  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch (error) {
    fail(`证据报告不是合法 JSON：${errorText(error)}`)
  }
  if (report?.ok !== true) fail(`证据报告未通过：${reportPath}`)
  if (report?.seed !== options.seed) fail(`证据报告 seed 与请求不一致：${report?.seed} != ${options.seed}`)
  if (report?.steps !== options.steps) fail(`证据报告 steps 与请求不一致：${report?.steps} != ${options.steps}`)
  if (!Array.isArray(report?.trace) || report.trace.length !== options.steps) {
    fail(`证据报告动作轨迹不完整：期望 ${options.steps} 步，实际 ${Array.isArray(report?.trace) ? report.trace.length : '非数组'}`)
  }
  report.trace.forEach((entry, index) => {
    if (entry?.step !== index + 1) fail(`证据报告轨迹第 ${index + 1} 条 step 不连续`)
    if (typeof entry?.action !== 'string' || !entry.action) fail(`证据报告轨迹第 ${index + 1} 条缺少动作名`)
    if (entry?.ok !== true) fail(`证据报告轨迹第 ${index + 1} 条未标记通过`)
  })
  log(`证据校验通过：截图 ${screenshotBytes} 字节，报告 ok=true，轨迹 ${report.trace.length} 步`)
}

async function runOuter(options) {
  let built = null
  try {
    const backendExe = options.backendExe
      ? path.resolve(options.backendExe)
      : (built = buildBackendExecutable()).executable
    if (!fs.existsSync(backendExe)) fail(`Go 侧车可执行文件不存在：${backendExe}`)

    const result = await runEucliInst([
      'run',
      '--manifest', MANIFEST_PATH,
      '--var', `backend_exe=${backendExe}`,
      '--',
      'node', SCRIPT_PATH,
      '--inner',
      '--seed', String(options.seed),
      '--steps', String(options.steps),
    ])
    if (result.code !== 0) fail(`eucli-inst 托管运行失败（退出码 ${result.code ?? 'null'}）`)
    if (!String(result.output).includes('protect: clean')) fail('eucli-inst 输出缺少 protect: clean')

    const { leaseId, evidenceDir } = parseRunSummary(result.output)
    if (!leaseId) fail('eucli-inst 输出缺少本次租约标识')
    assertLeaseReleased(leaseId)
    log(`租约已回收：${leaseId}`)
    verifyEvidence(evidenceDir, options)
    log('PASS：界面级随机属性探索全部通过')
  } finally {
    if (built) fs.rmSync(built.tempDir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 内层：确定性随机交互场景（序列化后交由 playwright-cli run-code 执行）
// ---------------------------------------------------------------------------

async function innerScenario(page, config) {
  const { seed, steps, failureScreenshot, finalScreenshot } = config
  const pageErrors = []
  const consoleErrors = []
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', error => pageErrors.push(String(error && error.message || error)))

  await page.addInitScript(() => {
    window.__verifyUiPropertyErrors = []
    window.addEventListener('error', event => window.__verifyUiPropertyErrors.push('error: ' + String(event.message || event.error)))
    window.addEventListener('unhandledrejection', event => window.__verifyUiPropertyErrors.push('unhandledrejection: ' + String(event.reason)))
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.reload({ waitUntil: 'domcontentloaded' })

  // 确定性伪随机：Mulberry32，全程不使用时钟或 Math.random()。
  function mulberry32(seedValue) {
    let state = seedValue >>> 0
    return function nextRandom() {
      state = (state + 0x6D2B79F5) >>> 0
      let value = state
      value = Math.imul(value ^ (value >>> 15), value | 1)
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
  }
  const random = mulberry32(seed)
  const nextInt = max => Math.floor(random() * max)

  const actionSpace = [
    { name: 'fill_search', weight: 3 },
    { name: 'clear_search', weight: 2 },
    { name: 'open_and_close_group_dialog', weight: 2 },
    { name: 'open_and_close_settings_dialog', weight: 2 },
    { name: 'resize_viewport', weight: 2 },
    { name: 'press_navigation_key', weight: 2 },
    { name: 'reload_page', weight: 1 },
  ]
  const totalWeight = actionSpace.reduce((sum, action) => sum + action.weight, 0)

  function pickAction() {
    let ticket = random() * totalWeight
    for (const action of actionSpace) {
      ticket -= action.weight
      if (ticket < 0) return action.name
    }
    return actionSpace[actionSpace.length - 1].name
  }

  const searchInput = () => page.getByPlaceholder('按名称或网址搜索')

  async function waitForReady() {
    await searchInput().waitFor({ state: 'visible', timeout: 30000 })
    await page.getByRole('button', { name: '新增', exact: true }).waitFor({ state: 'visible', timeout: 30000 })
    await page.waitForFunction(() => {
      const text = document.body.innerText || ''
      const search = document.querySelector('input[placeholder="按名称或网址搜索"]')
      const combobox = document.querySelector('[role="combobox"]')
      const add = Array.from(document.querySelectorAll('button')).find(button => (button.textContent || '').trim() === '新增')
      return Boolean(document.querySelector('main') && search && combobox && add && !add.disabled)
        && !text.includes('收藏数据不可用')
        && !text.includes('数据文件需要处理')
        && !text.includes('正在加载收藏数据')
    }, undefined, { timeout: 30000 })
  }

  async function collectInvariantProblems() {
    const windowErrors = await page.evaluate(() => window.__verifyUiPropertyErrors || [])
    const dom = await page.evaluate(() => {
      const text = document.body.innerText || ''
      const search = document.querySelector('input[placeholder="按名称或网址搜索"]')
      const combobox = document.querySelector('[role="combobox"]')
      const add = Array.from(document.querySelectorAll('button')).find(button => (button.textContent || '').trim() === '新增')
      const failureHints = ['收藏数据不可用', '数据文件需要处理', '正在加载收藏数据']
      return {
        hasMain: Boolean(document.querySelector('main')),
        hasTopbar: Boolean(add),
        addEnabled: Boolean(add) && !add.disabled,
        hasSearch: Boolean(search),
        hasGroupSelect: Boolean(combobox),
        failureHint: failureHints.find(hint => text.includes(hint)) || '',
        bodyTextLength: text.length,
      }
    })
    const problems = []
    if (pageErrors.length > 0) problems.push(`页面未捕获异常 ${pageErrors.length} 条：${pageErrors.slice(0, 3).join(' | ')}`)
    if (consoleErrors.length > 0) problems.push(`console error ${consoleErrors.length} 条：${consoleErrors.slice(0, 3).join(' | ')}`)
    if (windowErrors.length > 0) problems.push(`window 异常 ${windowErrors.length} 条：${windowErrors.slice(0, 3).join(' | ')}`)
    if (!dom.hasMain) problems.push('页面主容器缺失')
    if (!dom.hasTopbar || !dom.addEnabled) problems.push('MainTopbar 未健康挂载：新增入口缺失或不可用')
    if (!dom.hasSearch) problems.push('搜索框缺失')
    if (!dom.hasGroupSelect) problems.push('分组选择器缺失')
    if (dom.failureHint) problems.push(`页面出现加载失败提示：${dom.failureHint}`)
    if (dom.bodyTextLength === 0) problems.push('页面正文为空：疑似白屏')
    return problems
  }

  async function blurActiveElement() {
    await page.evaluate(() => {
      const active = document.activeElement
      if (active && typeof active.blur === 'function') active.blur()
    })
  }

  const handlers = {
    async fill_search() {
      const words = ['example', '示例', 'https', 'zzz', '收藏', 'a']
      const word = words[nextInt(words.length)]
      await searchInput().fill(word)
      await page.waitForFunction(expected => {
        const input = document.querySelector('input[placeholder="按名称或网址搜索"]')
        return Boolean(input) && input.value === expected
      }, word, { timeout: 10000 })
      return { word }
    },
    async clear_search() {
      await searchInput().fill('')
      await page.waitForFunction(() => {
        const input = document.querySelector('input[placeholder="按名称或网址搜索"]')
        return Boolean(input) && input.value === ''
      }, undefined, { timeout: 10000 })
      return { cleared: true }
    },
    async open_and_close_group_dialog() {
      await page.getByRole('button', { name: /新分组|编辑分组/ }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor({ state: 'visible', timeout: 15000 })
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 15000 })
      return { openedAndClosed: true }
    },
    async open_and_close_settings_dialog() {
      await page.getByRole('button', { name: '设置', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor({ state: 'visible', timeout: 15000 })
      await dialog.getByRole('button', { name: '完成', exact: true }).click()
      await dialog.waitFor({ state: 'hidden', timeout: 15000 })
      return { openedAndClosed: true }
    },
    async resize_viewport() {
      const width = 960 + nextInt(481)
      const height = 640 + nextInt(361)
      await page.setViewportSize({ width, height })
      await page.waitForFunction(() => Boolean(document.querySelector('main')) && (document.body.innerText || '').length > 0, undefined, { timeout: 10000 })
      return { width, height }
    },
    async press_navigation_key() {
      await blurActiveElement()
      const key = nextInt(2) === 0 ? 'Control+ArrowUp' : 'Control+ArrowDown'
      await page.keyboard.press(key)
      await page.waitForFunction(() => Boolean(document.querySelector('main')), undefined, { timeout: 10000 })
      return { key }
    },
    async reload_page() {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await waitForReady()
      return { reloaded: true }
    },
  }

  const trace = []
  let failedStep = null
  let failureMessage = ''

  async function captureFailure() {
    try {
      await page.screenshot({ path: failureScreenshot, scale: 'css', type: 'png' })
    } catch {
      // 截图失败仍需返回结构化失败信息。
    }
  }

  try {
    await waitForReady()
    for (let index = 0; index < steps; index += 1) {
      const action = pickAction()
      try {
        const detail = await handlers[action]()
        const problems = await collectInvariantProblems()
        if (problems.length > 0) throw new Error(problems.join('；'))
        trace.push({ step: index + 1, action, detail, ok: true })
      } catch (error) {
        failedStep = index + 1
        failureMessage = String(error && error.message || error)
        trace.push({ step: index + 1, action, ok: false, error: failureMessage })
        await captureFailure()
        break
      }
    }
    if (failedStep === null) {
      await page.screenshot({ path: finalScreenshot, scale: 'css', type: 'png' })
    }
  } catch (error) {
    failureMessage = String(error && error.message || error)
    if (failedStep === null) failedStep = trace.length + 1
    await captureFailure()
  }

  return {
    ok: failedStep === null,
    seed,
    steps,
    failedStep,
    error: failedStep === null ? null : failureMessage,
    trace,
    failureScreenshot: failedStep === null ? null : failureScreenshot,
    finalScreenshot: failedStep === null ? finalScreenshot : null,
  }
}

function buildScenarioCode(seed, steps) {
  const config = {
    seed,
    steps,
    failureScreenshot: FAILURE_SCREENSHOT_NAME,
    finalScreenshot: FINAL_SCREENSHOT_NAME,
  }
  return `async page => (${innerScenario.toString()})(page, ${JSON.stringify(config)})\n`
}

async function waitForDevEndpoint(webPort) {
  const endpointUrl = `http://127.0.0.1:${webPort}/__webview_dev_endpoint`
  const deadline = Date.now() + DEV_ENDPOINT_TIMEOUT_MS
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(endpointUrl, { signal: AbortSignal.timeout(5000) })
      if (response.status === 200) {
        const payload = await response.json()
        const url = String(payload?.url || '')
        if (!url.startsWith('ws://127.0.0.1:')) fail(`开发端点 url 不合法：${url || '(空)'}`)
        if (!String(payload?.token || '')) fail('开发端点 token 为空')
        return payload
      }
      lastError = new Error(`HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await delay(250)
  }
  fail(`等待开发端点超时（${DEV_ENDPOINT_TIMEOUT_MS}ms）：${errorText(lastError)}`)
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

function writeReport(evidenceDir, report) {
  const reportPath = path.join(evidenceDir, REPORT_NAME)
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  return reportPath
}

async function runInner(options) {
  const evidenceDir = path.resolve(requiredEnv('EUCLI_INST_EVIDENCE_DIR'))
  const leaseId = requiredEnv('EUCLI_INST_LEASE_ID')
  const tempDir = path.resolve(requiredEnv('EUCLI_INST_TEMP_DIR'))
  const webPort = readPort('EUCLI_INST_PORT_WEB', 'WEBVIEW_HARNESS_WEB_PORT')
  process.chdir(evidenceDir)

  const session = `ui-property-${leaseId}`
  const scenarioPath = path.join(tempDir, 'verify-ui-property-scenario.js')
  let scenario = null
  let failure = null

  try {
    const endpoint = await waitForDevEndpoint(webPort)
    log(`开发端点校验通过：${endpoint.url}`)

    fs.writeFileSync(scenarioPath, buildScenarioCode(options.seed, options.steps), 'utf8')
    assertPlaywright(runPlaywright(session, ['open', `http://127.0.0.1:${webPort}/`], { cwd: evidenceDir }), 'open')
    assertPlaywright(runPlaywright(session, ['resize', '1280', '800'], { cwd: evidenceDir }), 'resize')
    const scenarioResult = runPlaywright(session, ['run-code', '--filename', scenarioPath], {
      cwd: evidenceDir,
      timeout: PLAYWRIGHT_SCENARIO_TIMEOUT_MS,
    })
    assertPlaywright(scenarioResult, 'run-code')
    scenario = parseScenarioResult(scenarioResult.stdout)
    if (scenario?.ok !== true) {
      failure = new ToolError(`第 ${scenario?.failedStep ?? '?'} 步违背硬不变量：${scenario?.error || '未知原因'}`)
    }
  } catch (error) {
    failure = error
  } finally {
    runPlaywright(session, ['close'], { cwd: evidenceDir })
    fs.rmSync(scenarioPath, { force: true })
  }

  const report = {
    ok: !failure,
    seed: options.seed,
    steps: options.steps,
    failedStep: scenario?.failedStep ?? null,
    trace: Array.isArray(scenario?.trace) ? scenario.trace : [],
    error: failure ? errorText(failure) : null,
    reproduceCommand: `${REPRODUCE_COMMAND} --seed ${options.seed} --steps ${options.steps}`,
    screenshots: {
      final: scenario?.ok === true ? FINAL_SCREENSHOT_NAME : null,
      failure: scenario?.ok === true ? null : FAILURE_SCREENSHOT_NAME,
    },
    leaseId,
    evidenceDir,
    webPort,
    timestamp: new Date().toISOString(),
  }
  const reportPath = writeReport(evidenceDir, report)
  log(`内层报告：${reportPath}`)

  if (failure) {
    process.stderr.write(`[verify-ui-property] 失败步骤 ${report.failedStep ?? '?'}：${report.error}\n`)
    process.stderr.write(`[verify-ui-property] 复现命令：${report.reproduceCommand}\n`)
    throw failure
  }
  log(`PASS：界面级随机属性探索 ${options.steps} 步全部通过（seed=${options.seed}）`)
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${usageText()}\n`)
    return
  }
  if (options.inner) {
    await runInner(options)
    return
  }
  await runOuter(options)
}

main().catch(error => {
  process.stderr.write(`[verify-ui-property] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
