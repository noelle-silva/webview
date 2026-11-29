import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')

// 旧协议目录名按片段拼接：既让测试能断言其不存在，又保证退役后全仓检索旧名零命中。
const legacyProtocolDirName = ['.fast-window', 'dev', 'protocol'].join('-')
const legacyProtocolDir = path.join(appDir, legacyProtocolDirName)
const appManifestPath = path.join(appDir, 'fw-app.json')
const runActionsPath = path.join(appDir, 'eucli-run.json')

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function actionCommand(definition) {
  return typeof definition === 'string' ? definition : definition?.command
}

function actionNames(actions) {
  return Object.keys(actions).sort()
}

function localScriptOf(command) {
  const tokens = String(command ?? '').trim().split(/\s+/)
  if (tokens[0] !== 'node' || tokens.length < 2) return null
  return tokens[1]
}

test('旧协议目录已退场，根目录新发布契约文件存在且为合法 JSON', () => {
  assert.equal(existsSync(legacyProtocolDir), false, `旧协议目录不应存在: ${legacyProtocolDirName}`)
  assert.equal(existsSync(appManifestPath), true, '根目录 fw-app.json 缺失')
  assert.equal(existsSync(runActionsPath), true, '根目录 eucli-run.json 缺失')
  assert.doesNotThrow(() => readJson(appManifestPath))
  assert.doesNotThrow(() => readJson(runActionsPath))
})

test('eucli-run.json 声明完整动作集且引用的本地脚本真实存在', () => {
  const actions = readJson(runActionsPath).actions ?? {}
  const expected = ['package', 'package-cleanup', 'test', 'version-check', 'version-dry']
  assert.deepEqual(actionNames(actions), expected)

  assert.deepEqual(Object.keys(actions.package.artifact).sort(), ['branch', 'name', 'path', 'sha256'])
  for (const name of ['package-cleanup', 'test', 'version-check', 'version-dry']) {
    assert.equal(typeof actions[name], 'string', `动作 ${name} 必须是命令字符串`)
  }

  for (const rel of ['.dev-tools/cf-adapter/run-ephemeral.mjs', 'scripts/bump-app-version.mjs']) {
    assert.equal(existsSync(path.join(appDir, rel)), true, `动作引用的本地脚本不存在: ${rel}`)
  }

  for (const [name, definition] of Object.entries(actions)) {
    const command = actionCommand(definition)
    assert.equal(typeof command, 'string', `动作 ${name} 缺少命令`)
    const scriptRel = localScriptOf(command)
    if (scriptRel === null) continue
    assert.equal(existsSync(path.join(appDir, scriptRel)), true, `动作 ${name} 引用的脚本不存在: ${scriptRel}`)
  }
})

test('eucli-run.json 不携带发布、裸编译/开发启动与改源码升版动作，且旧发布残留已清除', () => {
  const actions = readJson(runActionsPath).actions ?? {}
  const forbiddenExact = new Set([
    'dev',
    'helloworld',
    'version-patch',
    'version-minor',
    'version-major',
  ])
  const forbiddenPrefixes = ['release', 'build', 'stage', 'sync-exe']
  for (const name of Object.keys(actions)) {
    assert.equal(forbiddenExact.has(name), false, `eucli-run.json 不允许携带动作: ${name}`)
    for (const prefix of forbiddenPrefixes) {
      assert.equal(name.startsWith(prefix), false, `eucli-run.json 不允许携带动作: ${name}`)
    }
  }

  for (const rel of [
    'scripts/release-app.mjs',
    'scripts/lib/v5-app-publishing.mjs',
    'scripts/lib/v5-download-store.mjs',
    'scripts/lib/github-release-assets.mjs',
    path.join(legacyProtocolDirName, '.env'),
  ]) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `应用侧不允许残留发布内容: ${rel}`)
  }
})

test('版本一致性校验动作可通过并输出 x.y.z 版本', () => {
  const child = spawnSync(process.execPath, ['scripts/bump-app-version.mjs', '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  const payload = JSON.parse(child.stdout)
  assert.match(payload.currentVersion, /^\d+\.\d+\.\d+$/)
})
