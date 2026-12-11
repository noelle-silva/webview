import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../engine/atomic-file.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

// 本主题的全部快照字节刻意冻结：严禁随当前契约演进修改，
// 也绝不允许改用当前时钟或随机源重新生成。
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00Z'
const FROZEN_TIMESTAMP_MS = 1704067200000
const ALL_VARIANTS_SELECTOR = 'all-variants'

const VARIANT_NAMES = Object.freeze([
  'corrupt-collections',
  'corrupt-settings',
  'future-collections',
  'legacy-bookmarks',
])
const LEGAL_VARIANTS = Object.freeze([...VARIANT_NAMES, ALL_VARIANTS_SELECTOR])
const LEGAL_VARIANTS_TEXT = LEGAL_VARIANTS.join('、')

// 冻结变体之一：收藏文档被截断，命中 src-tauri store.rs 的 JSON 解析失败路径。
const CORRUPT_COLLECTIONS_TEXT = `{
  "schemaVersion": 1,
  "dataVersion": 2,
  "workspace": {
    "groups": [
`

// 冻结变体之二：侧车配置被截断，命中 backend-go main.go 的 json.Unmarshal 失败路径：
// reference.settings.get 显式报错，且保存入口拒绝覆写损坏字节。
const CORRUPT_SETTINGS_TEXT = `{
  "schemaVersion": 1,
  "dataVersion": 1,
  "message": "webview corrupt settings sample
`

// 冻结变体之三：合法 JSON，但收藏数据版本高于当前程序，命中 store.rs 的高版本拒绝。
const FUTURE_COLLECTIONS_TEXT = `{
  "schemaVersion": 1,
  "dataVersion": 999,
  "workspace": {
    "groups": [{ "id": "default", "name": "默认" }],
    "items": [],
    "containers": [],
    "desktop": { "iconLayout": { "rowGap": 0, "columnGap": 0, "iconScale": 0.75 } }
  },
  "uiState": { "groupId": "default" },
  "updatedAt": "${FROZEN_TIMESTAMP}"
}
`

// 冻结变体之四：仅含旧版 bookmarks.json，格式对齐 migration.rs 的 LegacyBookmark；
// 第三条网址非法，用于核验迁移时跳过无效条目的真实语义。
const LEGACY_BOOKMARKS_TEXT = `[
  {
    "id": "legacy-1",
    "title": "旧收藏一",
    "url": "https://legacy.example.com/",
    "iconUrl": "https://legacy.example.com/favicon.png",
    "iconDataUrl": "",
    "iconPath": "",
    "createdAt": ${FROZEN_TIMESTAMP_MS},
    "updatedAt": ${FROZEN_TIMESTAMP_MS}
  },
  {
    "id": "legacy-2",
    "title": "旧收藏二",
    "url": "https://legacy.example.org/path",
    "iconUrl": "",
    "iconDataUrl": "",
    "iconPath": "",
    "createdAt": 0,
    "updatedAt": 0
  },
  {
    "id": "legacy-3",
    "title": "无效网址样本",
    "url": "legacy.example.com",
    "iconUrl": "",
    "iconDataUrl": "",
    "iconPath": "",
    "createdAt": ${FROZEN_TIMESTAMP_MS},
    "updatedAt": ${FROZEN_TIMESTAMP_MS}
  }
]
`

// 每个变体都是最小完整样本目录，只在指定维度刻意破坏。
const VARIANT_FILES = Object.freeze({
  'corrupt-collections': Object.freeze({
    'collections.json': CORRUPT_COLLECTIONS_TEXT,
  }),
  'corrupt-settings': Object.freeze({
    'settings.json': CORRUPT_SETTINGS_TEXT,
  }),
  'future-collections': Object.freeze({
    'collections.json': FUTURE_COLLECTIONS_TEXT,
  }),
  'legacy-bookmarks': Object.freeze({
    'bookmarks.json': LEGACY_BOOKMARKS_TEXT,
  }),
})

function variantError(reason) {
  return new TestDataError(`corrupt-and-legacy ${reason}；合法变体：${LEGAL_VARIANTS_TEXT}`)
}

// 变体选择：缺省或 variant 为空时生成全部隔离变体；
// 未知变体与非法规格立即抛错，绝不静默回退。
function selectVariants(customSpecRaw) {
  if (customSpecRaw === null || customSpecRaw === undefined) {
    return [...VARIANT_NAMES]
  }

  let spec
  try {
    spec = JSON.parse(customSpecRaw)
  } catch (error) {
    throw new TestDataError(`corrupt-and-legacy 的 customSpecRaw 不是合法 JSON；合法变体：${LEGAL_VARIANTS_TEXT}`, {
      cause: error,
    })
  }
  if (!isPlainObject(spec)) {
    throw variantError('的 customSpecRaw 必须是形如 {"variant":"future-collections"} 的 JSON 对象')
  }

  const rawVariant = spec.variant
  if (rawVariant === undefined || rawVariant === null) {
    return [...VARIANT_NAMES]
  }
  if (typeof rawVariant !== 'string') {
    throw variantError('的 customSpecRaw.variant 必须是字符串')
  }

  const variant = rawVariant.trim()
  if (variant === '' || variant === ALL_VARIANTS_SELECTOR) {
    return [...VARIANT_NAMES]
  }
  if (!VARIANT_NAMES.includes(variant)) {
    throw variantError(`的未知变体「${rawVariant}」`)
  }
  return [variant]
}

function writeVariant(outDir, variantName) {
  const variantDir = path.join(outDir, variantName)
  fs.mkdirSync(variantDir, { recursive: true })
  const files = VARIANT_FILES[variantName]
  for (const [fileName, content] of Object.entries(files)) {
    writeFileAtomic(path.join(variantDir, fileName), content)
  }
  return Object.keys(files).length
}

export const corruptAndLegacyTopic = {
  name: 'corrupt-and-legacy',
  category: 'legacy',
  description: '冻结损坏收藏、损坏侧车配置、高版本数据与旧版书签迁移样本',
  standaloneRaw: true,
  generate(context) {
    const variants = selectVariants(context.customSpecRaw)
    let files = 0
    for (const variantName of variants) {
      files += writeVariant(context.outDir, variantName)
    }
    return {
      counts: { variants: variants.length, files },
      notes: [`已生成冻结变体：${variants.join('、')}`],
    }
  },
}

registerTopic(corruptAndLegacyTopic)
