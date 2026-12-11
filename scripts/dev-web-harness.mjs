#!/usr/bin/env node
// dev-web-harness：轻量快检档的编排进程。
//
// 在 eucli-inst 租约内先拉起真实 Go 侧车（WebSocket reference 服务），
// 解析其 ready 帧后拉起 Vite 开发服务器，并把侧车地址、令牌与隔离数据目录
// 注入前端。目录、端口与后端路径全部来自 eucli-inst 注入的环境变量，
// 不读写源码工作区以外的任何固定位置。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VITE_ENTRY = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
const READY_TIMEOUT_MS = 30000
const IS_WINDOWS = process.platform === 'win32'

let backend = null
let vite = null
let readyTimer = null
let shuttingDown = false

function log(message) {
  process.stdout.write(`[dev-web-harness] ${message}\n`)
}

function fail(message) {
  process.stderr.write(`[dev-web-harness] ${message}\n`)
  process.exit(1)
}

function requiredEnv(name) {
  const value = String(process.env[name] ?? '').trim()
  if (!value) fail(`缺少必需环境变量：${name}`)
  return value
}

function killTree(pid) {
  if (!pid) return
  if (IS_WINDOWS) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // 进程已退出时无需处理。
  }
}

function shutdown(exitCode) {
  if (shuttingDown) return
  shuttingDown = true
  if (readyTimer) clearTimeout(readyTimer)
  if (vite?.pid) killTree(vite.pid)
  if (backend?.pid) killTree(backend.pid)
  process.exit(exitCode)
}

function requiredPort(name) {
  const raw = requiredEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`环境变量 ${name} 不是合法端口：${raw}`)
  return port
}

function startVite(backendUrl, token, dataDir, webPort) {
  if (vite) return
  if (readyTimer) {
    clearTimeout(readyTimer)
    readyTimer = null
  }
  log(`侧车就绪：${backendUrl}，启动 Vite 开发服务器 127.0.0.1:${webPort}`)
  vite = spawn(
    process.execPath,
    [VITE_ENTRY, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        WEBVIEW_DEV_BACKEND_URL: backendUrl,
        WEBVIEW_DEV_BACKEND_TOKEN: token,
        WEBVIEW_DEV_DATA_DIR: dataDir,
      },
      stdio: 'inherit',
      windowsHide: true,
    },
  )
  vite.on('error', error => {
    fail(`Vite 开发服务器无法启动：${error.message}`)
  })
  vite.on('exit', code => {
    if (shuttingDown) return
    process.stderr.write(`[dev-web-harness] Vite 开发服务器意外退出（退出码 ${code ?? 'null'}）\n`)
    shutdown(code && code > 0 ? code : 1)
  })
}

function main() {
  const webPort = requiredPort('WEBVIEW_HARNESS_WEB_PORT')
  const dataDir = path.resolve(requiredEnv('WEBVIEW_HARNESS_DATA_DIR'))
  const tempDir = path.resolve(requiredEnv('WEBVIEW_HARNESS_TEMP_DIR'))
  const backendExe = path.resolve(requiredEnv('WEBVIEW_HARNESS_BACKEND_EXE'))

  if (!fs.existsSync(backendExe)) fail(`Go 侧车可执行文件不存在：${backendExe}`)
  if (!fs.existsSync(VITE_ENTRY)) fail(`Vite 入口不存在，请先安装依赖：${VITE_ENTRY}`)
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const token = crypto.randomBytes(32).toString('hex')
  log(`启动 Go 侧车：${backendExe}（数据目录 ${dataDir}）`)
  backend = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: { ...process.env, FW_APP_SESSION_TOKEN: token, FW_APP_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  backend.on('error', error => {
    fail(`Go 侧车无法启动：${error.message}`)
  })
  backend.on('exit', code => {
    if (shuttingDown) return
    process.stderr.write(`[dev-web-harness] Go 侧车意外退出（退出码 ${code ?? 'null'}）\n`)
    shutdown(code && code > 0 ? code : 1)
  })

  readline.createInterface({ input: backend.stdout }).on('line', line => {
    let frame = null
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    const url = frame?.type === 'ready' ? String(frame?.ipc?.url || '') : ''
    if (!url.startsWith('ws://127.0.0.1:')) return
    startVite(url, token, dataDir, webPort)
  })

  readline.createInterface({ input: backend.stderr }).on('line', line => {
    process.stderr.write(`[webview-backend] ${line}\n`)
  })

  readyTimer = setTimeout(() => {
    if (vite) return
    process.stderr.write(`[dev-web-harness] 等待 Go 侧车 ready 帧超时（${READY_TIMEOUT_MS}ms）\n`)
    shutdown(1)
  }, READY_TIMEOUT_MS)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('SIGHUP', () => shutdown(0))

try {
  main()
} catch (error) {
  fail(String(error?.message || error))
}
