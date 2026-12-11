import {
  MAX_GROUP_NAME_CHARS,
  MAX_ITEM_NAME_CHARS,
  findContainer,
  findGroup,
  findItem,
  nextPageOrder,
  readOptionalCollections,
  safeId,
  trimMax,
  writeCollections,
} from '../engine/collections-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { readOptionalSettings, writeSettings } from '../engine/go-io.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

const TOP_LEVEL_KEYS = ['settings', 'collections']
const COLLECTIONS_KEYS = ['groups', 'items']
const GROUP_KEYS = ['id', 'name']
const ITEM_KEYS = ['id', 'name', 'url', 'groupId', 'containerId']

const SPEC_EXAMPLE = `{
  "settings": { "message": "webview custom marker" },
  "collections": {
    "groups": [{ "id": "custom-group", "name": "自定义分组" }],
    "items": [{ "id": "custom-item", "name": "自定义条目", "url": "https://example.com/custom", "groupId": "custom-group" }]
  }
}`

function specError(message, cause) {
  return new TestDataError(`${message}\n示例：\n${SPEC_EXAMPLE}`, cause === undefined ? undefined : { cause })
}

function rejectUnknownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw specError(`${label}含未知字段：${unknown.join('、')}；仅允许 ${allowed.join('、')}。`)
  }
}

function parseSpec(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw specError('custom-inject 需要 JSON 规格：请通过 --custom-file 或 --custom-json 提供。')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw specError(`custom-inject 规格不是合法 JSON：${detail}`, error)
  }
  if (!isPlainObject(parsed)) {
    throw specError('custom-inject 规格必须是 JSON 对象。')
  }
  rejectUnknownKeys(parsed, TOP_LEVEL_KEYS, 'custom-inject 规格')
  if (parsed.settings !== undefined && !isPlainObject(parsed.settings)) {
    throw specError('custom-inject 规格的 settings 必须是对象。')
  }
  if (parsed.collections !== undefined && !isPlainObject(parsed.collections)) {
    throw specError('custom-inject 规格的 collections 必须是对象。')
  }
  if (parsed.settings !== undefined) {
    rejectUnknownKeys(parsed.settings, ['message'], 'custom-inject 规格的 settings')
    if (typeof parsed.settings.message !== 'string' || parsed.settings.message.trim() === '') {
      throw specError('custom-inject 规格的 settings.message 必须是非空字符串。')
    }
  }
  if (parsed.collections !== undefined) {
    rejectUnknownKeys(parsed.collections, COLLECTIONS_KEYS, 'custom-inject 规格的 collections')
    for (const key of COLLECTIONS_KEYS) {
      if (parsed.collections[key] !== undefined && !Array.isArray(parsed.collections[key])) {
        throw specError(`custom-inject 规格的 collections.${key} 必须是数组。`)
      }
    }
  }

  const groups = parsed.collections?.groups ?? []
  const items = parsed.collections?.items ?? []
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]
    if (!isPlainObject(group)) throw specError(`custom-inject 规格的 collections.groups[${index}] 必须是对象。`)
    rejectUnknownKeys(group, GROUP_KEYS, `custom-inject 规格的 collections.groups[${index}]`)
    if (typeof group.name !== 'string' || trimMax(group.name, MAX_GROUP_NAME_CHARS) === '') {
      throw specError(`custom-inject 规格的 collections.groups[${index}].name 必须是非空字符串。`)
    }
    if (group.id !== undefined && (typeof group.id !== 'string' || safeId(group.id, 32) === '')) {
      throw specError(
        `custom-inject 规格的 collections.groups[${index}].id 必须能归一化为非空标识。`,
      )
    }
  }
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (!isPlainObject(item)) throw specError(`custom-inject 规格的 collections.items[${index}] 必须是对象。`)
    rejectUnknownKeys(item, ITEM_KEYS, `custom-inject 规格的 collections.items[${index}]`)
    if (typeof item.name !== 'string' || trimMax(item.name, MAX_ITEM_NAME_CHARS) === '') {
      throw specError(`custom-inject 规格的 collections.items[${index}].name 必须是非空字符串。`)
    }
    if (typeof item.url !== 'string' || item.url.trim() === '') {
      throw specError(`custom-inject 规格的 collections.items[${index}].url 必须是非空字符串。`)
    }
    let parsedUrl
    try {
      parsedUrl = new URL(item.url.trim())
    } catch {
      throw specError(`custom-inject 规格的 collections.items[${index}].url 必须是有效的 http 或 https 网址。`)
    }
    if ((parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || !parsedUrl.hostname) {
      throw specError(`custom-inject 规格的 collections.items[${index}].url 必须是有效的 http 或 https 网址。`)
    }
    if (item.id !== undefined && typeof item.id !== 'string') {
      throw specError(`custom-inject 规格的 collections.items[${index}].id 必须是字符串。`)
    }
    if (item.groupId !== undefined && typeof item.groupId !== 'string') {
      throw specError(`custom-inject 规格的 collections.items[${index}].groupId 必须是字符串。`)
    }
    if (item.containerId !== undefined && typeof item.containerId !== 'string') {
      throw specError(`custom-inject 规格的 collections.items[${index}].containerId 必须是字符串。`)
    }
  }

  const hasSettings = parsed.settings !== undefined
  const hasCollections = groups.length > 0 || items.length > 0
  if (!hasSettings && !hasCollections) {
    throw specError('custom-inject 规格为空：settings.message 或 collections 至少提供一项。')
  }
  return { settings: parsed.settings, groups, items }
}

function resolveGroupIds(context, specGroups, workspace) {
  const existingIds = new Set(workspace.groups.map((group) => group.id))
  const resolved = []
  const knownIds = new Set()
  for (let index = 0; index < specGroups.length; index += 1) {
    const raw = specGroups[index]
    const id = raw.id === undefined
      ? `group-${context.batchPrefix}-custom-${index + 1}`
      : safeId(raw.id, 32)
    if (knownIds.has(id)) continue
    knownIds.add(id)
    resolved.push({ id, name: trimMax(raw.name, MAX_GROUP_NAME_CHARS), exists: existingIds.has(id) })
  }
  return resolved
}

export const customInjectTopic = {
  name: 'custom-inject',
  category: 'custom',
  description: '参数化定向注入：自定义分组、Web 收藏与 settings.message',
  standaloneRaw: false,
  generate(context) {
    const spec = parseSpec(context.customSpecRaw)
    const doc = readOptionalCollections(context.outDir)
    if (doc === null) {
      throw new TestDataError('custom-inject 要求基底收藏文档已存在，请先运行 base 主题')
    }
    const workspace = doc.workspace
    const groupPlan = resolveGroupIds(context, spec.groups, workspace)

    let addedGroups = 0
    for (const group of groupPlan) {
      if (group.exists) continue
      workspace.groups.push({ id: group.id, name: group.name })
      addedGroups += 1
    }

    const fallbackGroupId = groupPlan[0]?.id ?? workspace.groups[0]?.id ?? ''
    let addedItems = 0
    let skippedItems = 0
    for (let index = 0; index < spec.items.length; index += 1) {
      const raw = spec.items[index]
      const itemId = (raw.id ?? '').trim() || `item-${context.batchPrefix}-custom-${index + 1}`
      if (findItem(workspace, itemId)) {
        skippedItems += 1
        continue
      }
      const groupId = (raw.groupId ?? '').trim() || fallbackGroupId
      if (!findGroup(workspace, groupId)) {
        throw specError(`custom-inject 条目「${itemId}」引用了不存在的分组：${groupId || '(空)'}`)
      }
      const containerId = (raw.containerId ?? '').trim()
      if (containerId !== '') {
        const container = findContainer(workspace, containerId)
        if (!container) {
          throw specError(`custom-inject 条目「${itemId}」引用了不存在的收纳夹：${containerId}`)
        }
        if (container.groupId !== groupId) {
          throw specError(`custom-inject 条目「${itemId}」的收纳夹分组不匹配：${containerId}`)
        }
      }
      const item = {
        id: itemId,
        name: trimMax(raw.name, MAX_ITEM_NAME_CHARS),
        target: { kind: 'url', url: raw.url.trim() },
        groupId,
        pageOrder: nextPageOrder(workspace, groupId),
        createdAt: context.baseTimeISO,
        updatedAt: context.baseTimeISO,
        createdAtMs: context.baseTimeMs,
        updatedAtMs: context.baseTimeMs,
      }
      if (containerId !== '') {
        item.containerId = containerId
        item.containerLayout = { x: 0, y: 0 }
      }
      workspace.items.push(item)
      addedItems += 1
    }

    const collectionsChanged = addedGroups > 0 || addedItems > 0
    if (collectionsChanged) {
      doc.updatedAt = context.baseTimeISO
      writeCollections(context.outDir, doc, context.contract)
    }

    let settingsTouched = 0
    if (spec.settings !== undefined) {
      const existingSettings = readOptionalSettings(context.outDir)
      if (existingSettings !== null) {
        writeSettings(context.outDir, {
          ...existingSettings,
          message: spec.settings.message.trim(),
          updatedAt: context.baseTimeISO,
        })
        settingsTouched = 1
      } else {
        throw new TestDataError('custom-inject 设置 message 需要既有 settings.json，请先运行 base 主题')
      }
    }

    const notes = []
    if (skippedItems > 0) {
      notes.push(`按既有条目标识去重跳过 ${skippedItems} 条`)
    }
    if (!collectionsChanged) {
      notes.push('收藏文档无新增内容')
    }
    return {
      counts: { groups: addedGroups, items: addedItems, settings: settingsTouched },
      notes,
    }
  },
}

registerTopic(customInjectTopic)
