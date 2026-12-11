import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import { isPlainObject } from './validation.mjs'

// 侧车数据契约完全对齐 backend-go/main.go 的 settingsFile / metaFile / migrationsFile。
export const META_FILE = '_meta.json'
export const MIGRATIONS_FILE = '_migrations.json'
export const SETTINGS_FILE = 'settings.json'
export const DEFAULT_SETTINGS_MESSAGE = 'Hello from webview'

function requireUpdatedAt(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TestDataError(`${label} updatedAt 必须是非空字符串`)
  }
  return value
}

export function readJsonObject(filePath, label) {
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new TestDataError(`${label}不存在：${filePath}`, { cause: error })
    }
    throw new TestDataError(`读取${label}失败：${filePath}`, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`${label}不是合法 JSON：${filePath}`, { cause: error })
  }
  if (!isPlainObject(parsed)) {
    throw new TestDataError(`${label}必须是对象：${filePath}`)
  }
  return parsed
}

export function assertGoContractVersion(doc, contract, label) {
  if (!Number.isSafeInteger(doc.schemaVersion)) {
    throw new TestDataError(`${label} schemaVersion 必须是整数`)
  }
  if (!Number.isSafeInteger(doc.dataVersion)) {
    throw new TestDataError(`${label} dataVersion 必须是整数`)
  }
  if (doc.schemaVersion !== contract.schemaVersion) {
    throw new TestDataError(
      `${label} schemaVersion 为 ${doc.schemaVersion}，与当前仓库期望的 ${contract.schemaVersion} 不一致`,
    )
  }
  if (doc.dataVersion !== contract.dataVersion) {
    throw new TestDataError(
      `${label} dataVersion 为 ${doc.dataVersion}，与当前仓库期望的 ${contract.dataVersion} 不一致`,
    )
  }
}

export function createMetaDoc(contract, updatedAt) {
  return {
    schemaVersion: contract.go.schemaVersion,
    dataVersion: contract.go.dataVersion,
    updatedAt,
  }
}

export function createMigrationsDoc(contract) {
  return {
    schemaVersion: contract.go.schemaVersion,
    dataVersion: contract.go.dataVersion,
    applied: [],
  }
}

export function createSettingsDoc(contract, message, updatedAt) {
  const normalized = String(message ?? '').trim()
  return {
    schemaVersion: contract.go.schemaVersion,
    dataVersion: contract.go.dataVersion,
    message: normalized === '' ? DEFAULT_SETTINGS_MESSAGE : normalized,
    updatedAt,
  }
}

export function writeMeta(outDir, doc) {
  writeJsonAtomic(path.join(outDir, META_FILE), doc)
}

export function writeMigrations(outDir, doc) {
  writeJsonAtomic(path.join(outDir, MIGRATIONS_FILE), doc)
}

export function writeSettings(outDir, doc) {
  if (!isPlainObject(doc)) {
    throw new TestDataError('settings 文档必须是对象')
  }
  if (typeof doc.message !== 'string' || doc.message.trim() === '') {
    throw new TestDataError('settings.message 必须是非空字符串')
  }
  requireUpdatedAt(doc.updatedAt, 'settings')
  writeJsonAtomic(path.join(outDir, SETTINGS_FILE), doc)
}

export function readMeta(outDir) {
  return readJsonObject(path.join(outDir, META_FILE), '数据契约元信息')
}

export function readMigrations(outDir) {
  return readJsonObject(path.join(outDir, MIGRATIONS_FILE), '数据迁移账本')
}

export function readSettings(outDir) {
  return readJsonObject(path.join(outDir, SETTINGS_FILE), '侧车配置')
}

export function readOptionalSettings(outDir) {
  const filePath = path.join(outDir, SETTINGS_FILE)
  if (!fs.existsSync(filePath)) return null
  return readJsonObject(filePath, '侧车配置')
}

// append 批次只核验既有基底，绝不覆盖任何已有文件内容。
export function assertExistingGoBase(outDir, contract) {
  const meta = readMeta(outDir)
  assertGoContractVersion(meta, contract.go, '数据契约元信息')

  const migrations = readMigrations(outDir)
  assertGoContractVersion(migrations, contract.go, '数据迁移账本')
  if (!Array.isArray(migrations.applied)) {
    throw new TestDataError('数据迁移账本 applied 必须是数组')
  }

  const settings = readSettings(outDir)
  assertGoContractVersion(settings, contract.go, '侧车配置')
  if (typeof settings.message !== 'string' || settings.message.trim() === '') {
    throw new TestDataError('侧车配置 message 必须是非空字符串')
  }
  requireUpdatedAt(settings.updatedAt, '侧车配置')
}
