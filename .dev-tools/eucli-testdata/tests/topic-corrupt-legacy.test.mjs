import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { TestDataError } from '../engine/errors.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { MANIFEST_FILE } from '../engine/manifest.mjs'
import { createRegistry, defaultRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { corruptAndLegacyTopic } from '../topics/corrupt-and-legacy.mjs'
import { REPO_ROOT, assertSameTree, createTempDir } from './test-helpers.mjs'

const TOPIC_NAME = 'corrupt-and-legacy'
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00Z'
const VARIANT_NAMES = Object.freeze([
  'corrupt-collections',
  'corrupt-settings',
  'future-collections',
  'legacy-bookmarks',
])
const ALL_VARIANTS = Object.freeze([...VARIANT_NAMES, 'all-variants'])
const VARIANT_FILE_NAMES = Object.freeze({
  'corrupt-collections': ['collections.json'],
  'corrupt-settings': ['settings.json'],
  'future-collections': ['collections.json'],
  'legacy-bookmarks': ['bookmarks.json'],
})

const INPUT_CASES = Object.freeze([
  { id: 'corrupt-collections', spec: '{"variant":"corrupt-collections"}', variants: ['corrupt-collections'] },
  { id: 'corrupt-settings', spec: '{"variant":"corrupt-settings"}', variants: ['corrupt-settings'] },
  { id: 'future-collections', spec: '{"variant":"future-collections"}', variants: ['future-collections'] },
  { id: 'legacy-bookmarks', spec: '{"variant":"legacy-bookmarks"}', variants: ['legacy-bookmarks'] },
  { id: 'all-variants', spec: '{"variant":"all-variants"}', variants: VARIANT_NAMES },
  { id: 'empty-variant', spec: '{"variant":""}', variants: VARIANT_NAMES },
  { id: 'default', spec: null, variants: VARIANT_NAMES },
])

function createCorruptLegacyRegistry() {
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic(corruptAndLegacyTopic)
  return registry
}

function readVariantFile(outDir, variant, fileName) {
  return fs.readFileSync(path.join(outDir, variant, fileName), 'utf8')
}

function inspectLegacyBookmarks(text) {
  const bookmarks = JSON.parse(text)
  assert.ok(Array.isArray(bookmarks))
  const valid = []
  const invalid = []
  for (const bookmark of bookmarks) {
    let parsed = null
    try {
      parsed = new URL(bookmark.url)
    } catch {
      parsed = null
    }
    const isHttp = parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname
    if (isHttp && String(bookmark.title ?? '').trim() !== '') valid.push(bookmark)
    else invalid.push(bookmark)
  }
  return { bookmarks, valid, invalid }
}

test('主题声明为 legacy 独立原始主题并自动注册进默认注册表', () => {
  assert.equal(corruptAndLegacyTopic.name, TOPIC_NAME)
  assert.equal(corruptAndLegacyTopic.category, 'legacy')
  assert.equal(corruptAndLegacyTopic.standaloneRaw, true)
  assert.equal(typeof corruptAndLegacyTopic.generate, 'function')

  const registered = defaultRegistry.listTopics().find((topic) => topic.name === TOPIC_NAME)
  assert.ok(registered)
  assert.equal(registered.category, 'legacy')
  assert.equal(registered.standaloneRaw, true)
})

test('与常规主题混跑及 --append 均被引擎明确拒绝', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-reject')
  const registry = createCorruptLegacyRegistry()

  const mixedDir = path.join(workspace, 'mixed')
  assert.throws(
    () => generate({ outDir: mixedDir, topics: [TOPIC_NAME, 'base'] }, registry),
    /禁止与常规主题/u,
  )
  assert.equal(fs.existsSync(mixedDir), false)

  const appendDir = path.join(workspace, 'append')
  assert.throws(
    () => generate({ outDir: appendDir, mode: 'append', topics: [TOPIC_NAME] }, registry),
    /不支持 --append/u,
  )
  assert.equal(fs.existsSync(appendDir), false)
})

test('全部输入形式的落盘路径、冻结内容与两次运行逐字节一致', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-inputs')
  const registry = createCorruptLegacyRegistry()

  for (const inputCase of INPUT_CASES) {
    const firstDir = path.join(workspace, `${inputCase.id}-first`)
    const secondDir = path.join(workspace, `${inputCase.id}-second`)
    const request = { topics: [TOPIC_NAME], outDir: firstDir }
    if (inputCase.spec !== null) request.customSpecRaw = inputCase.spec

    const first = generate(request, registry)
    const second = generate({ ...request, outDir: secondDir }, registry)

    assert.deepEqual(first.topics, [TOPIC_NAME])
    assert.equal(first.counts[TOPIC_NAME].variants, inputCase.variants.length)
    assert.equal(
      first.counts[TOPIC_NAME].files,
      inputCase.variants.reduce((total, variant) => total + VARIANT_FILE_NAMES[variant].length, 0),
    )
    assert.deepEqual(second.counts, first.counts)
    assertSameTree(firstDir, secondDir)

    assert.deepEqual(fs.readdirSync(firstDir).sort(), [MANIFEST_FILE, ...inputCase.variants].sort())
    for (const variant of inputCase.variants) {
      assert.deepEqual(
        fs.readdirSync(path.join(firstDir, variant)).sort(),
        [...VARIANT_FILE_NAMES[variant]].sort(),
      )
    }
  }
})

test('冻结样本内容特征与真实契约语义一致', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-contract')
  const registry = createCorruptLegacyRegistry()
  const outDir = path.join(workspace, 'out')
  generate({ topics: [TOPIC_NAME], outDir }, registry)

  const futureText = readVariantFile(outDir, 'future-collections', 'collections.json')
  const future = JSON.parse(futureText)
  assert.equal(future.schemaVersion, 1)
  assert.equal(future.dataVersion, 999)
  assert.equal(future.updatedAt, FROZEN_TIMESTAMP)
  assert.ok(Array.isArray(future.workspace.groups))

  const corruptCollections = readVariantFile(outDir, 'corrupt-collections', 'collections.json')
  assert.throws(() => JSON.parse(corruptCollections), SyntaxError)
  assert.match(corruptCollections, /"workspace"/u)
  assert.equal(corruptCollections.trimEnd().endsWith('['), true)

  const corruptSettings = readVariantFile(outDir, 'corrupt-settings', 'settings.json')
  assert.throws(() => JSON.parse(corruptSettings), SyntaxError)
  assert.match(corruptSettings, /"message"/u)
  assert.equal(corruptSettings.trimEnd().endsWith('sample'), true)

  const legacy = inspectLegacyBookmarks(readVariantFile(outDir, 'legacy-bookmarks', 'bookmarks.json'))
  assert.equal(legacy.bookmarks.length, 3)
  assert.equal(legacy.valid.length, 2)
  assert.equal(legacy.invalid.length, 1)
  assert.equal(legacy.valid[0].title, '旧收藏一')
  assert.equal(legacy.valid[0].createdAt, 1704067200000)
})

test('未知变体、坏 JSON 与非对象规格均显式报错并列出全部合法变体', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-errors')
  const registry = createCorruptLegacyRegistry()
  const cases = [
    { id: 'unknown', raw: '{"variant":"mystery"}', pattern: /未知变体/u },
    { id: 'bad-json', raw: '{"variant":', pattern: /不是合法 JSON/u },
    { id: 'non-object', raw: '["future-collections"]', pattern: /JSON 对象/u },
    { id: 'non-string', raw: '{"variant":42}', pattern: /必须是字符串/u },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.id)
    let captured = null
    assert.throws(
      () => generate({ topics: [TOPIC_NAME], outDir, customSpecRaw: item.raw }, registry),
      (error) => {
        captured = error
        assert.ok(error instanceof TestDataError)
        assert.match(error.message, item.pattern)
        for (const variantName of ALL_VARIANTS) {
          assert.ok(error.message.includes(variantName), `错误消息应列出合法变体：${variantName}`)
        }
        return true
      },
    )
    assert.ok(captured)
    assert.equal(fs.existsSync(outDir), false)
  }
})

test('clean 依据清单彻底回收含全部变体子目录的输出目录', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-clean')
  const registry = createCorruptLegacyRegistry()
  const outDir = path.join(workspace, 'out')
  generate({ topics: [TOPIC_NAME], outDir }, registry)

  for (const variant of VARIANT_NAMES) {
    assert.ok(fs.existsSync(path.join(outDir, variant)))
  }
  assert.ok(fs.existsSync(path.join(outDir, MANIFEST_FILE)))

  const result = clean({ outDir, root: REPO_ROOT })
  assert.equal(result.ok, true)
  assert.equal(result.batches, 1)
  assert.equal(fs.existsSync(outDir), false)
})
