import {
  DEFAULT_GROUP_ID,
  ICON_COLORS,
  MAX_LAYOUT_COORD,
  createDefaultCollectionsDoc,
  nextPageOrder,
  readOptionalCollections,
  repairUiStateSelection,
  round2,
  writeCollections,
  writePngAsset,
} from '../engine/collections-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import {
  createSettingsDoc,
  writeSettings,
} from '../engine/go-io.mjs'
import { registerTopic } from '../engine/registry.mjs'

const IMAGE_ICON_COLORS = Object.freeze([
  [143, 169, 155],
  [167, 154, 180],
  [183, 163, 140],
])
const WALLPAPER_ASSETS = Object.freeze([
  { suffix: 'day', name: '壁纸-日间', color: [244, 238, 224, 255], view: { x: 50, y: 50, scale: 1 } },
  { suffix: 'night', name: '壁纸-夜间', color: [28, 32, 44, 255], view: { x: 45, y: 55, scale: 1.2 } },
])

function layoutWithinGrid(rng, maxX, maxY) {
  return {
    x: rng.intRange(0, Math.min(maxX, MAX_LAYOUT_COORD)),
    y: rng.intRange(0, Math.min(maxY, MAX_LAYOUT_COORD)),
  }
}

function itemTimestamps(context) {
  return {
    createdAt: context.baseTimeISO,
    updatedAt: context.baseTimeISO,
    createdAtMs: context.baseTimeMs,
    updatedAtMs: context.baseTimeMs,
  }
}

function buildShowcaseItem(context, options) {
  const item = {
    id: options.id,
    name: options.name,
    target: { kind: 'url', url: options.url },
    groupId: options.groupId,
    pageOrder: options.pageOrder,
    ...itemTimestamps(context),
  }
  if (options.containerId) item.containerId = options.containerId
  if (options.layout) item.layout = options.layout
  if (options.containerLayout) item.containerLayout = options.containerLayout
  if (options.icon) item.icon = options.icon
  if (options.browserSpaceId) item.browserSpaceId = options.browserSpaceId
  return item
}

function ensureShowcaseWallpaper(context, workspace, existingWallpaper) {
  const presets = existingWallpaper?.presets ? [...existingWallpaper.presets] : []
  const knownIds = new Set(presets.map((preset) => preset.id))
  const additions = []
  for (const asset of WALLPAPER_ASSETS) {
    const id = `wallpaper-${context.batchPrefix}-${asset.suffix}`
    if (knownIds.has(id)) continue
    const assetId = writePngAsset(context.outDir, 'wallpaper', {
      width: 1,
      height: 1,
      color: asset.color,
    })
    additions.push({
      id,
      name: `${asset.name} ${context.batchPrefix}`,
      assetId,
      view: { ...asset.view },
    })
  }
  presets.push(...additions)
  const preferredActive = existingWallpaper?.activeId
  const activeId = presets.some((preset) => preset.id === preferredActive)
    ? preferredActive
    : additions[0]?.id ?? presets[0]?.id
  workspace.desktop.wallpaper = { activeId, presets }
  return additions.length
}

export const collectionsShowcaseTopic = {
  name: 'collections-showcase',
  category: 'curated',
  description: '展示态收藏：多分组、容器、Web 收藏、桌面网格与壁纸/图标资产',
  standaloneRaw: false,
  generate(context) {
    const existing = readOptionalCollections(context.outDir)
    const doc = existing ?? createDefaultCollectionsDoc(context.contract, context.baseTimeISO)
    const workspace = doc.workspace
    const isFirstBatch =
      workspace.groups.length === 1 && workspace.groups[0].id === DEFAULT_GROUP_ID

    const workGroupId = `group-${context.batchPrefix}-work`
    const studyGroupId = `group-${context.batchPrefix}-study`
    const containerId = `container-${context.batchPrefix}-links`

    workspace.groups.push(
      { id: workGroupId, name: `工作收藏 ${context.batchPrefix}` },
      { id: studyGroupId, name: `学习收藏 ${context.batchPrefix}` },
    )

    const containerPageOrder = nextPageOrder(workspace, workGroupId)
    workspace.containers.push({
      id: containerId,
      name: `链接收纳 ${context.batchPrefix}`,
      groupId: workGroupId,
      pageOrder: containerPageOrder,
      ...itemTimestamps(context),
      layout: layoutWithinGrid(context.rng, 500, 300),
    })

    const iconAssetId = writePngAsset(context.outDir, 'icon', {
      width: 1,
      height: 1,
      color: context.rng.pick(IMAGE_ICON_COLORS),
    })
    const colorIcon = context.rng.pick(ICON_COLORS)

    workspace.items.push(
      buildShowcaseItem(context, {
        id: `item-${context.batchPrefix}-docs`,
        name: `团队文档 ${context.batchPrefix}`,
        url: `https://docs.example.com/${context.batchPrefix}`,
        groupId: workGroupId,
        pageOrder: nextPageOrder(workspace, workGroupId),
        layout: layoutWithinGrid(context.rng, 900, 500),
      }),
      buildShowcaseItem(context, {
        id: `item-${context.batchPrefix}-news`,
        name: `行业资讯 ${context.batchPrefix}`,
        url: `https://news.example.com/${context.batchPrefix}`,
        groupId: studyGroupId,
        pageOrder: nextPageOrder(workspace, studyGroupId),
        layout: layoutWithinGrid(context.rng, 900, 500),
      }),
      buildShowcaseItem(context, {
        id: `item-${context.batchPrefix}-portal`,
        name: `入口门户 ${context.batchPrefix}`,
        url: `https://portal.example.com/${context.batchPrefix}`,
        groupId: workGroupId,
        containerId,
        pageOrder: 0,
        containerLayout: layoutWithinGrid(context.rng, 300, 200),
        icon: { kind: 'image', assetId: iconAssetId },
      }),
      buildShowcaseItem(context, {
        id: `item-${context.batchPrefix}-example`,
        name: `示例站点 ${context.batchPrefix}`,
        url: `https://example.com/${context.batchPrefix}`,
        groupId: DEFAULT_GROUP_ID,
        pageOrder: nextPageOrder(workspace, DEFAULT_GROUP_ID),
        layout: layoutWithinGrid(context.rng, 900, 500),
        icon: { kind: 'color', color: colorIcon },
        browserSpaceId: `space-${context.baseTimeMs}`,
      }),
    )

    const wallpaperCount = ensureShowcaseWallpaper(context, workspace, workspace.desktop.wallpaper)
    workspace.desktop.iconLayout = {
      rowGap: context.rng.intRange(4, 24),
      columnGap: context.rng.intRange(4, 24),
      iconScale: round2(context.rng.intRange(75, 135) / 100),
    }

    if (isFirstBatch) {
      doc.uiState.groupId = workGroupId
    } else {
      repairUiStateSelection(doc)
    }
    doc.updatedAt = context.baseTimeISO
    writeCollections(context.outDir, doc, context.contract)

    writeSettings(
      context.outDir,
      createSettingsDoc(
        context.contract,
        `webview 展示数据（${context.batchPrefix}）`,
        context.baseTimeISO,
      ),
    )

    if (!workspace.groups.some((group) => group.id === DEFAULT_GROUP_ID)) {
      throw new TestDataError('展示态收藏必须保留默认分组')
    }

    return {
      counts: {
        groups: 2,
        containers: 1,
        items: 4,
        wallpapers: wallpaperCount,
        icons: 1,
      },
      notes: [
        `已写入 2 个分组、1 个收纳夹、4 个 Web 收藏与 ${wallpaperCount} 张壁纸资产`,
        '图片图标与壁纸均为内容哈希寻址的 1×1 PNG 资产',
      ],
    }
  },
}

registerTopic(collectionsShowcaseTopic)
