import { TestDataError } from '../engine/errors.mjs'
import {
  createDefaultCollectionsDoc,
  readCollections,
  validateCollectionsDoc,
  writeCollections,
} from '../engine/collections-io.mjs'
import {
  DEFAULT_SETTINGS_MESSAGE,
  createMetaDoc,
  createMigrationsDoc,
  createSettingsDoc,
  assertExistingGoBase,
  writeMeta,
  writeMigrations,
  writeSettings,
} from '../engine/go-io.mjs'
import { defaultRegistry } from '../engine/registry.mjs'

function reuseExistingBase(context) {
  assertExistingGoBase(context.outDir, context.contract)
  const doc = readCollections(context.outDir)
  validateCollectionsDoc(doc, context.contract)
  return {
    counts: { meta: 0, migrations: 0, settings: 0, collections: 0 },
    notes: ['复用已有基底文件，未覆盖任何内容'],
  }
}

function writeFreshBase(context) {
  writeMeta(context.outDir, createMetaDoc(context.contract, context.baseTimeISO))
  writeMigrations(context.outDir, createMigrationsDoc(context.contract))
  writeSettings(
    context.outDir,
    createSettingsDoc(context.contract, DEFAULT_SETTINGS_MESSAGE, context.baseTimeISO),
  )
  writeCollections(
    context.outDir,
    createDefaultCollectionsDoc(context.contract, context.baseTimeISO),
    context.contract,
  )

  return {
    counts: { meta: 1, migrations: 1, settings: 1, collections: 1 },
    notes: [],
  }
}

export const baseTopic = {
  name: 'base',
  category: 'base',
  description: '必备基底：侧车契约文件、迁移账本、默认配置与空收藏文档',
  standaloneRaw: false,
  generate(context) {
    if (context.mode === 'append') return reuseExistingBase(context)
    return writeFreshBase(context)
  },
}

export function registerBaseTopic(registry) {
  if (!registry || typeof registry.registerTopic !== 'function') {
    throw new TestDataError('registerBaseTopic 需要有效的主题注册表')
  }
  registry.registerTopic(baseTopic)
  return registry
}

registerBaseTopic(defaultRegistry)
