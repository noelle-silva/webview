import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_GROUP_ID,
  assetFilePath,
  createDefaultCollectionsDoc,
  isSafeAssetId,
  readCollections,
  validateCollectionsDoc,
  writeCollections,
  writePngAsset,
} from '../engine/collections-io.mjs'
import { loadDataContractVersion } from '../engine/paths.mjs'
import { REPO_ROOT, PNG_SIGNATURE, createTempDir } from './test-helpers.mjs'

const CONTRACT = loadDataContractVersion(REPO_ROOT)
const BASE_TIME_ISO = '2026-01-02T00:00:00.000Z'

function validDoc() {
  return createDefaultCollectionsDoc(CONTRACT, BASE_TIME_ISO)
}

test('默认收藏文档通过真实契约校验并原子回环读写', (t) => {
  const workspace = createTempDir(t, 'collections-io')
  const outDir = path.join(workspace, 'out')
  fs.mkdirSync(outDir)
  const doc = validDoc()
  assert.equal(validateCollectionsDoc(doc, CONTRACT), true)
  writeCollections(outDir, doc, CONTRACT)
  assert.deepEqual(readCollections(outDir), doc)
  assert.deepEqual(doc.workspace.groups, [{ id: DEFAULT_GROUP_ID, name: '默认' }])
  assert.equal(doc.uiState.groupId, DEFAULT_GROUP_ID)
})

test('收藏文档校验拒绝高版本、重复标识与非法字段', () => {
  const future = validDoc()
  future.dataVersion = CONTRACT.collections.dataVersion + 1
  assert.throws(() => validateCollectionsDoc(future, CONTRACT), /dataVersion/u)

  const duplicateGroup = validDoc()
  duplicateGroup.workspace.groups.push({ id: DEFAULT_GROUP_ID, name: '重复' })
  assert.throws(() => validateCollectionsDoc(duplicateGroup, CONTRACT), /重复分组标识/u)

  const invalidUrl = validDoc()
  invalidUrl.workspace.items.push({
    id: 'item-1',
    name: '非法网址',
    target: { kind: 'url', url: 'not-a-url' },
    groupId: DEFAULT_GROUP_ID,
    pageOrder: 0,
    createdAt: BASE_TIME_ISO,
    updatedAt: BASE_TIME_ISO,
    createdAtMs: 0,
    updatedAtMs: 0,
  })
  assert.throws(() => validateCollectionsDoc(invalidUrl, CONTRACT), /http 或 https/u)

  const containerMismatch = validDoc()
  containerMismatch.workspace.groups.push({ id: 'group-b', name: '第二组' })
  containerMismatch.workspace.containers.push({
    id: 'container-1',
    name: '收纳夹',
    groupId: 'group-b',
    pageOrder: 0,
    createdAt: BASE_TIME_ISO,
    updatedAt: BASE_TIME_ISO,
    createdAtMs: 0,
    updatedAtMs: 0,
  })
  containerMismatch.workspace.items.push({
    id: 'item-1',
    name: '跨组条目',
    target: { kind: 'url', url: 'https://example.com/' },
    groupId: DEFAULT_GROUP_ID,
    pageOrder: 0,
    containerId: 'container-1',
    createdAt: BASE_TIME_ISO,
    updatedAt: BASE_TIME_ISO,
    createdAtMs: 0,
    updatedAtMs: 0,
  })
  assert.throws(() => validateCollectionsDoc(containerMismatch, CONTRACT), /收纳夹分组不匹配/u)

  const invalidWallpaper = validDoc()
  invalidWallpaper.workspace.desktop.wallpaper = {
    activeId: 'missing',
    presets: [
      {
        id: 'wallpaper-1',
        name: '壁纸',
        assetId: 'wallpapers/0123456789abcdef0123456789abcdef01234567.png',
        view: { x: 50, y: 50, scale: 1 },
      },
    ],
  }
  assert.throws(() => validateCollectionsDoc(invalidWallpaper, CONTRACT), /activeId/u)
})

test('PNG 资产内容哈希寻址、写入幂等且文件头合法', (t) => {
  const workspace = createTempDir(t, 'assets')
  const outDir = path.join(workspace, 'out')
  fs.mkdirSync(outDir)

  const first = writePngAsset(outDir, 'wallpaper', { width: 1, height: 1, color: [1, 2, 3] })
  const second = writePngAsset(outDir, 'wallpaper', { width: 1, height: 1, color: [1, 2, 3] })
  const other = writePngAsset(outDir, 'wallpaper', { width: 1, height: 1, color: [4, 5, 6] })
  const icon = writePngAsset(outDir, 'icon', { width: 1, height: 1, color: [7, 8, 9] })

  assert.equal(first, second)
  assert.notEqual(first, other)
  assert.match(first, /^wallpapers\/[0-9a-f]{40}\.png$/u)
  assert.match(icon, /^icons\/[0-9a-f]{40}\.png$/u)
  assert.equal(isSafeAssetId(first), true)
  assert.equal(isSafeAssetId('wallpapers/short.png'), false)
  assert.equal(isSafeAssetId('other/0123456789abcdef0123456789abcdef01234567.png'), false)

  const filePath = assetFilePath(outDir, first)
  assert.ok(fs.readFileSync(filePath).subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
  assert.deepEqual(fs.readdirSync(path.join(outDir, 'assets', 'wallpapers')).length, 2)
})

test('资产类型非法时快速失败', (t) => {
  const workspace = createTempDir(t, 'assets-invalid')
  assert.throws(() => writePngAsset(workspace, 'video', {}), /icon 或 wallpaper/u)
  assert.throws(() => assetFilePath(workspace, '../escape.png'), /资产标识非法/u)
})
