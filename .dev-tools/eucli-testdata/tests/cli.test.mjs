import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { REPO_ROOT, createTempDir } from './test-helpers.mjs'

const CLI_PATH = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
}

test('list --json 输出稳定结构', () => {
  const result = runCli(['list', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, true)
  assert.deepEqual(
    payload.presets.map((preset) => preset.name),
    ['fresh-empty', 'showcase', 'stress-collections'],
  )
  assert.deepEqual(
    payload.topics.map((topic) => topic.name),
    ['base', 'bulk-bookmarks', 'collections-showcase', 'corrupt-and-legacy', 'custom-inject'],
  )
  assert.equal(payload.topics[0].category, 'base')
  assert.equal(payload.topics[0].standaloneRaw, false)
})

test('CLI 实跑 generate → append → clean 并在结束后彻底删除目录', (t) => {
  const workspace = createTempDir(t, 'cli-roundtrip')
  const outDir = path.join(workspace, 'out')

  const generated = runCli(['generate', '--out', outDir, '--json'])
  assert.equal(generated.status, 0, generated.stderr)
  const generatedPayload = JSON.parse(generated.stdout)
  assert.equal(generatedPayload.ok, true)
  assert.equal(generatedPayload.mode, 'fresh')
  assert.equal(generatedPayload.batchIndex, 1)
  assert.equal(generatedPayload.preset, 'fresh-empty')
  assert.ok(fs.existsSync(path.join(outDir, '.testdata-manifest.json')))

  const appended = runCli(['generate', '--out', outDir, '--append', '--preset', 'showcase', '--json'])
  assert.equal(appended.status, 0, appended.stderr)
  const appendedPayload = JSON.parse(appended.stdout)
  assert.equal(appendedPayload.ok, true)
  assert.equal(appendedPayload.batchIndex, 2)
  assert.equal(appendedPayload.reused, true)

  const cleaned = runCli(['clean', '--out', outDir, '--json'])
  assert.equal(cleaned.status, 0, cleaned.stderr)
  const cleanedPayload = JSON.parse(cleaned.stdout)
  assert.equal(cleanedPayload.ok, true)
  assert.equal(cleanedPayload.batches, 2)
  assert.equal(cleanedPayload.removed, true)
  assert.equal(fs.existsSync(outDir), false)
})

test('CLI 支持 --root / --preset / --topics / --seed / --scale', (t) => {
  const workspace = createTempDir(t, 'cli-options')
  const outDir = path.join(workspace, 'out')
  const result = runCli([
    'generate',
    '--out',
    outDir,
    '--root',
    REPO_ROOT,
    '--preset',
    'stress-collections',
    '--topics',
    'bulk-bookmarks,custom-inject',
    '--seed',
    '7',
    '--scale',
    '2',
    '--custom-json',
    JSON.stringify({ collections: { groups: [{ id: 'cli-extra', name: 'CLI 注入分组' }] } }),
    '--json',
  ])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.preset, 'stress-collections')
  assert.deepEqual(payload.topics, ['base', 'collections-showcase', 'bulk-bookmarks', 'custom-inject'])
  assert.equal(payload.seed, 7)
  assert.equal(payload.scale, 2)
  assert.deepEqual(payload.counts['bulk-bookmarks'], { groups: 4, items: 24 })
})

test('参数错误退出码为 2', () => {
  const cases = [
    [],
    ['unknown-command'],
    ['generate'],
    ['generate', '--out'],
    ['generate', '--out', 'x', '--seed', 'abc'],
    ['generate', '--out', 'x', '--scale', '0'],
    ['generate', '--out', 'x', '--reset', '--append'],
    ['generate', '--out', 'x', '--custom-json', '{}', '--custom-file', 'x.json'],
    ['generate', '--out', 'x', '--unknown'],
    ['list', '--unknown'],
    ['clean'],
  ]
  for (const args of cases) {
    const result = runCli(args)
    assert.equal(result.status, 2, `参数 ${args.join(' ') || '(无)'} 应返回退出码 2`)
    assert.match(result.stderr, /参数错误|用法/u)
  }
})

test('help 退出码为 0 且打印用法', () => {
  for (const args of [['help'], ['-h'], ['--help']]) {
    const result = runCli(args)
    assert.equal(result.status, 0)
    assert.match(result.stdout, /eucli-testdata/u)
    assert.match(result.stdout, /退出码/u)
  }
})

test('运行期失败退出码为 1，--json 时输出结构化错误', (t) => {
  const protectedRun = runCli(['generate', '--out', REPO_ROOT, '--json'])
  assert.equal(protectedRun.status, 1)
  const protectedPayload = JSON.parse(protectedRun.stderr)
  assert.equal(protectedPayload.ok, false)
  assert.match(protectedPayload.error, /输出目录/u)

  const workspace = createTempDir(t, 'cli-failure')
  const plainDir = path.join(workspace, 'plain')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir)
  fs.writeFileSync(keepPath, 'keep')

  const generateFailure = runCli(['generate', '--out', plainDir])
  assert.equal(generateFailure.status, 1)
  assert.match(generateFailure.stderr, /运行失败：.*非空/u)
  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')

  const cleanFailure = runCli(['clean', '--out', plainDir])
  assert.equal(cleanFailure.status, 1)
  assert.match(cleanFailure.stderr, /缺少本工具清单/u)
  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')

  const missingCustomFile = runCli([
    'generate',
    '--out',
    path.join(workspace, 'missing-spec'),
    '--custom-file',
    path.join(workspace, 'no-such-spec.json'),
  ])
  assert.equal(missingCustomFile.status, 1)
  assert.match(missingCustomFile.stderr, /自定义规格文件不存在/u)
})
