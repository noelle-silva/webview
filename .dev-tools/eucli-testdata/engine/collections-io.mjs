import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import { createPngBuffer } from './png.mjs'
import { isPlainObject } from './validation.mjs'

// 全部常量对齐 src-tauri/src/collections/model.rs 与 assets.rs。
export const COLLECTIONS_FILE = 'collections.json'
export const ASSETS_DIR = 'assets'
export const ICON_ASSETS_DIR = 'icons'
export const WALLPAPER_ASSETS_DIR = 'wallpapers'
export const DEFAULT_GROUP_ID = 'default'
export const DEFAULT_GROUP_NAME = '默认'
export const MAX_GROUP_NAME_CHARS = 40
export const MAX_ITEM_NAME_CHARS = 80
export const MAX_CONTAINER_NAME_CHARS = 80
export const MAX_WALLPAPER_NAME_CHARS = 80
export const MAX_BROWSER_SPACE_ID_CHARS = 40
export const MAX_LAYOUT_COORD = 2000
export const ICON_SCALE_MIN = 0.75
export const ICON_SCALE_MAX = 1.35
export const ICON_GAP_MIN = 0
export const ICON_GAP_MAX = 64
export const WALLPAPER_POSITION_MIN = 0
export const WALLPAPER_POSITION_MAX = 100
export const WALLPAPER_SCALE_MIN = 1
export const WALLPAPER_SCALE_MAX = 4
export const DEFAULT_ICON_COLOR = '#8FA99B'
export const ICON_COLORS = Object.freeze([
  '#8FA99B', '#8FA6B8', '#A79AB4', '#B7A38C', '#A9A18E', '#9AA38F', '#A08F8F', '#8F9FA3',
])
export const SUPPORTED_IMAGE_EXTS = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif', 'ico', 'svg'])

export function safeId(value, maxChars) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/gu, '')
    .slice(0, maxChars)
}

export function trimMax(value, maxChars) {
  return [...String(value ?? '').trim()].slice(0, maxChars).join('')
}

export function round2(value) {
  return Math.round(value * 100) / 100
}

function fail(label, detail) {
  throw new TestDataError(`${label}：${detail}`)
}

function assertName(value, maxChars, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(label, '名称不能为空')
  const trimmed = value.trim()
  if ([...trimmed].length > maxChars) fail(label, `名称超过 ${maxChars} 字符`)
  return trimmed
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) fail(label, '必须是非负整数')
  return value
}

function assertLayout(layout, label) {
  if (layout === undefined) return
  if (!isPlainObject(layout)) fail(label, '必须是对象')
  for (const axis of ['x', 'y']) {
    if (!Number.isSafeInteger(layout[axis]) || layout[axis] < 0 || layout[axis] > MAX_LAYOUT_COORD) {
      fail(`${label}.${axis}`, `必须是 0 到 ${MAX_LAYOUT_COORD} 的整数`)
    }
  }
}

function assertHttpUrl(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(label, '必须是 http 或 https 网址')
  let parsed
  try {
    parsed = new URL(value.trim())
  } catch {
    fail(label, '必须是 http 或 https 网址')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    fail(label, '必须是 http 或 https 网址')
  }
  return value.trim()
}

export function isSafeAssetId(value) {
  if (typeof value !== 'string' || value.includes('..') || value.startsWith('/')) return false
  const segments = value.split('/')
  if (segments.length !== 2) return false
  const [subdir, filename] = segments
  if (subdir !== ICON_ASSETS_DIR && subdir !== WALLPAPER_ASSETS_DIR) return false
  const parts = filename.split('.')
  if (parts.length !== 2) return false
  const [stem, ext] = parts
  if (!/^[0-9a-f]{40}$/u.test(stem)) return false
  return SUPPORTED_IMAGE_EXTS.includes(ext === 'jpeg' ? 'jpg' : ext)
}

export function assetFilePath(outDir, assetId) {
  if (!isSafeAssetId(assetId)) {
    throw new TestDataError(`资产标识非法：${String(assetId)}`)
  }
  return path.join(outDir, ASSETS_DIR, ...assetId.split('/'))
}

// 内容哈希寻址：与 Rust assets.rs 相同，文件名 = SHA-1 + 扩展名；写入幂等。
export function writeAssetBytes(outDir, kind, bytes, ext = 'png') {
  const subdir = kind === 'icon' ? ICON_ASSETS_DIR : kind === 'wallpaper' ? WALLPAPER_ASSETS_DIR : ''
  if (!subdir) {
    throw new TestDataError('资产类型必须是 icon 或 wallpaper')
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new TestDataError('资产内容必须是非空 Buffer')
  }
  const normalizedExt = String(ext).trim().toLowerCase().replace(/^\./u, '')
  if (!SUPPORTED_IMAGE_EXTS.includes(normalizedExt)) {
    throw new TestDataError(`资产扩展名不受支持：${normalizedExt}`)
  }
  const digest = crypto.createHash('sha1').update(bytes).digest('hex')
  const assetId = `${subdir}/${digest}.${normalizedExt}`
  const filePath = assetFilePath(outDir, assetId)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, bytes)
  }
  return assetId
}

export function writePngAsset(outDir, kind, options = {}) {
  return writeAssetBytes(outDir, kind, createPngBuffer(options), 'png')
}

export function createDefaultCollectionsDoc(contract, updatedAt) {
  return {
    schemaVersion: contract.collections.schemaVersion,
    dataVersion: contract.collections.dataVersion,
    workspace: {
      groups: [{ id: DEFAULT_GROUP_ID, name: DEFAULT_GROUP_NAME }],
      items: [],
      containers: [],
      desktop: {
        iconLayout: {
          rowGap: ICON_GAP_MIN,
          columnGap: ICON_GAP_MIN,
          iconScale: ICON_SCALE_MIN,
        },
      },
    },
    uiState: { groupId: DEFAULT_GROUP_ID },
    updatedAt,
  }
}

function validateIcon(icon, label) {
  if (!isPlainObject(icon)) fail(label, '必须是对象')
  const kind = String(icon.kind ?? '').trim().toLowerCase()
  if (kind === 'color') {
    if (!ICON_COLORS.includes(icon.color)) fail(label, `颜色图标必须使用受支持调色板：${String(icon.color)}`)
    return
  }
  if (kind === 'image') {
    if (!isSafeAssetId(icon.assetId) || !icon.assetId.startsWith(`${ICON_ASSETS_DIR}/`)) {
      fail(label, '图片图标必须使用合法的 icons/ 资产标识')
    }
    return
  }
  fail(label, `图标类型不受支持：${kind || '(空)'}`)
}

function validateWallpaperView(view, label) {
  if (!isPlainObject(view)) fail(label, '必须是对象')
  for (const axis of ['x', 'y']) {
    if (typeof view[axis] !== 'number' || !Number.isFinite(view[axis])) fail(`${label}.${axis}`, '必须是数字')
    if (view[axis] < WALLPAPER_POSITION_MIN || view[axis] > WALLPAPER_POSITION_MAX) {
      fail(`${label}.${axis}`, `必须在 ${WALLPAPER_POSITION_MIN} 到 ${WALLPAPER_POSITION_MAX} 之间`)
    }
  }
  if (typeof view.scale !== 'number' || !Number.isFinite(view.scale)) fail(`${label}.scale`, '必须是数字')
  if (view.scale < WALLPAPER_SCALE_MIN || view.scale > WALLPAPER_SCALE_MAX) {
    fail(`${label}.scale`, `必须在 ${WALLPAPER_SCALE_MIN} 到 ${WALLPAPER_SCALE_MAX} 之间`)
  }
}

export function validateCollectionsDoc(doc, contract) {
  if (!isPlainObject(doc)) throw new TestDataError('收藏文档必须是对象')
  if (doc.schemaVersion !== contract.collections.schemaVersion) {
    throw new TestDataError(
      `收藏文档 schemaVersion 为 ${String(doc.schemaVersion)}，` +
        `与当前仓库期望的 ${contract.collections.schemaVersion} 不一致`,
    )
  }
  if (doc.dataVersion !== contract.collections.dataVersion) {
    throw new TestDataError(
      `收藏文档 dataVersion 为 ${String(doc.dataVersion)}，` +
        `与当前仓库期望的 ${contract.collections.dataVersion} 不一致`,
    )
  }
  if (typeof doc.updatedAt !== 'string' || doc.updatedAt.trim() === '') {
    throw new TestDataError('收藏文档 updatedAt 必须是非空字符串')
  }
  if (!isPlainObject(doc.workspace)) throw new TestDataError('收藏文档 workspace 必须是对象')
  const { groups, items, containers, desktop } = doc.workspace
  if (!Array.isArray(groups) || !Array.isArray(items) || !Array.isArray(containers)) {
    throw new TestDataError('收藏文档 workspace 的 groups / items / containers 必须是数组')
  }

  const groupIds = new Set()
  groups.forEach((group, index) => {
    const label = `groups[${index}]`
    if (!isPlainObject(group)) fail(label, '必须是对象')
    if (typeof group.id !== 'string' || group.id === '' || safeId(group.id, 32) !== group.id) {
      fail(`${label}.id`, '必须是已归一化的非空标识')
    }
    assertName(group.name, MAX_GROUP_NAME_CHARS, `${label}.name`)
    if (groupIds.has(group.id)) fail(`${label}.id`, `重复分组标识：${group.id}`)
    groupIds.add(group.id)
  })

  const containerGroups = new Map()
  containers.forEach((container, index) => {
    const label = `containers[${index}]`
    if (!isPlainObject(container)) fail(label, '必须是对象')
    if (typeof container.id !== 'string' || container.id.trim() === '') fail(`${label}.id`, '不能为空')
    if (containerGroups.has(container.id)) fail(`${label}.id`, `重复收纳夹标识：${container.id}`)
    assertName(container.name, MAX_CONTAINER_NAME_CHARS, `${label}.name`)
    if (!groupIds.has(container.groupId)) fail(`${label}.groupId`, `分组不存在：${String(container.groupId)}`)
    assertNonNegativeInteger(container.pageOrder, `${label}.pageOrder`)
    assertLayout(container.layout, `${label}.layout`)
    containerGroups.set(container.id, container.groupId)
  })

  const itemIds = new Set()
  items.forEach((item, index) => {
    const label = `items[${index}]`
    if (!isPlainObject(item)) fail(label, '必须是对象')
    if (typeof item.id !== 'string' || item.id.trim() === '') fail(`${label}.id`, '不能为空')
    if (itemIds.has(item.id)) fail(`${label}.id`, `重复条目标识：${item.id}`)
    itemIds.add(item.id)
    assertName(item.name, MAX_ITEM_NAME_CHARS, `${label}.name`)
    if (!isPlainObject(item.target)) fail(`${label}.target`, '必须是对象')
    if (item.target.kind !== 'url') fail(`${label}.target.kind`, '必须是 url')
    assertHttpUrl(item.target.url, `${label}.target.url`)
    if (!groupIds.has(item.groupId)) fail(`${label}.groupId`, `分组不存在：${String(item.groupId)}`)
    assertNonNegativeInteger(item.pageOrder, `${label}.pageOrder`)
    const containerId = typeof item.containerId === 'string' ? item.containerId.trim() : ''
    if (containerId !== '') {
      if (!containerGroups.has(containerId)) fail(`${label}.containerId`, `收纳夹不存在：${containerId}`)
      if (containerGroups.get(containerId) !== item.groupId) fail(`${label}.containerId`, '收纳夹分组不匹配')
    } else if (item.containerLayout !== undefined) {
      fail(`${label}.containerLayout`, '需要 containerId')
    }
    assertLayout(item.layout, `${label}.layout`)
    assertLayout(item.containerLayout, `${label}.containerLayout`)
    if (item.icon !== undefined) validateIcon(item.icon, `${label}.icon`)
    if (item.browserSpaceId !== undefined) {
      if (typeof item.browserSpaceId !== 'string') fail(`${label}.browserSpaceId`, '必须是字符串')
      if (item.browserSpaceId !== '' && safeId(item.browserSpaceId, MAX_BROWSER_SPACE_ID_CHARS) !== item.browserSpaceId) {
        fail(`${label}.browserSpaceId`, '必须是已归一化的非空标识或空串')
      }
    }
  })

  if (!isPlainObject(desktop)) throw new TestDataError('收藏文档 desktop 必须是对象')
  const iconLayout = desktop.iconLayout
  if (!isPlainObject(iconLayout)) fail('desktop.iconLayout', '必须是对象')
  for (const key of ['rowGap', 'columnGap']) {
    if (!Number.isSafeInteger(iconLayout[key]) || iconLayout[key] < ICON_GAP_MIN || iconLayout[key] > ICON_GAP_MAX) {
      fail(`desktop.iconLayout.${key}`, `必须是 ${ICON_GAP_MIN} 到 ${ICON_GAP_MAX} 的整数`)
    }
  }
  if (
    typeof iconLayout.iconScale !== 'number' ||
    iconLayout.iconScale < ICON_SCALE_MIN ||
    iconLayout.iconScale > ICON_SCALE_MAX
  ) {
    fail('desktop.iconLayout.iconScale', `必须在 ${ICON_SCALE_MIN} 到 ${ICON_SCALE_MAX} 之间`)
  }

  if (desktop.wallpaper !== undefined) {
    const wallpaper = desktop.wallpaper
    if (!isPlainObject(wallpaper)) fail('desktop.wallpaper', '必须是对象')
    if (typeof wallpaper.activeId !== 'string' || wallpaper.activeId.trim() === '') {
      fail('desktop.wallpaper.activeId', '不能为空')
    }
    if (!Array.isArray(wallpaper.presets) || wallpaper.presets.length === 0) {
      fail('desktop.wallpaper.presets', '必须是非空数组')
    }
    const presetIds = new Set()
    wallpaper.presets.forEach((preset, index) => {
      const label = `desktop.wallpaper.presets[${index}]`
      if (!isPlainObject(preset)) fail(label, '必须是对象')
      if (typeof preset.id !== 'string' || preset.id.trim() === '') fail(`${label}.id`, '不能为空')
      if (presetIds.has(preset.id)) fail(`${label}.id`, `重复壁纸标识：${preset.id}`)
      presetIds.add(preset.id)
      assertName(preset.name, MAX_WALLPAPER_NAME_CHARS, `${label}.name`)
      if (!isSafeAssetId(preset.assetId) || !preset.assetId.startsWith(`${WALLPAPER_ASSETS_DIR}/`)) {
        fail(`${label}.assetId`, '必须是合法的 wallpapers/ 资产标识')
      }
      validateWallpaperView(preset.view, `${label}.view`)
    })
    if (!presetIds.has(wallpaper.activeId)) fail('desktop.wallpaper.activeId', '必须存在于 presets 中')
  }

  if (!isPlainObject(doc.uiState)) throw new TestDataError('收藏文档 uiState 必须是对象')
  if (typeof doc.uiState.groupId !== 'string') fail('uiState.groupId', '必须是字符串')
  if (doc.uiState.groupId === '') {
    if (groups.length > 0) fail('uiState.groupId', '存在分组时不能为空')
  } else if (!groupIds.has(doc.uiState.groupId)) {
    fail('uiState.groupId', `分组不存在：${doc.uiState.groupId}`)
  }
  return true
}

export function readCollections(outDir) {
  const filePath = path.join(outDir, COLLECTIONS_FILE)
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new TestDataError(`收藏数据不存在：${filePath}`, { cause: error })
    }
    throw new TestDataError(`读取收藏数据失败：${filePath}`, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`收藏数据不是合法 JSON：${filePath}`, { cause: error })
  }
  return parsed
}

export function readOptionalCollections(outDir) {
  const filePath = path.join(outDir, COLLECTIONS_FILE)
  if (!fs.existsSync(filePath)) return null
  return readCollections(outDir)
}

export function writeCollections(outDir, doc, contract) {
  validateCollectionsDoc(doc, contract)
  writeJsonAtomic(path.join(outDir, COLLECTIONS_FILE), doc)
  return doc
}

export function findGroup(workspace, groupId) {
  return workspace.groups.find((group) => group.id === groupId)
}

export function findItem(workspace, itemId) {
  return workspace.items.find((item) => item.id === itemId)
}

export function findContainer(workspace, containerId) {
  return workspace.containers.find((container) => container.id === containerId)
}

// 该分组内下一个排序号：统计全部条目（含收纳夹内）与容器，与 model.rs 一致。
export function nextPageOrder(workspace, groupId) {
  let maxOrder = -1
  for (const item of workspace.items) {
    if (item.groupId === groupId && item.pageOrder > maxOrder) maxOrder = item.pageOrder
  }
  for (const container of workspace.containers) {
    if (container.groupId === groupId && container.pageOrder > maxOrder) maxOrder = container.pageOrder
  }
  return maxOrder + 1
}

// 界面所选分组被删除时，切到第一个分组（或空串），与 model.rs 一致。
export function repairUiStateSelection(doc) {
  const current = String(doc.uiState?.groupId ?? '').trim()
  const valid = current !== '' && doc.workspace.groups.some((group) => group.id === current)
  if (valid) return
  doc.uiState = { groupId: doc.workspace.groups[0]?.id ?? '' }
}
