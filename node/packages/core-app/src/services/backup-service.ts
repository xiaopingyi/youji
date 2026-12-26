import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync } from 'node:fs'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import {
  acquireResourceLock,
  activeReservedBytes,
  backupUsageBytes,
  createBackupRule,
  deleteBackup as deleteBackupRow,
  finishFileOperation,
  getBackup,
  listBackupRules,
  listBackups,
  nextBackupVersion,
  recordBackup,
  recordFileOperation,
  releaseReservation,
  releaseResourceLock,
  reserveBackup,
  type BackupRuleRow,
  type FileBackupRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  RemoteFileError,
  RemoteUnsupportedError,
  ensureNotSensitive,
  type RemoteFileBackend,
  type RemoteStat,
} from './remote-files'

export const DEFAULT_TEXT_MAX = 5 * 1024 * 1024
export const DEFAULT_ARTIFACT_MAX = 200 * 1024 * 1024
export const DEFAULT_SERVER_QUOTA = 2 * 1024 * 1024 * 1024
export const DEFAULT_RETENTION_VERSIONS = 10
export const DEFAULT_RETENTION_DAYS = 30
export const DEFAULT_PATTERN = '{filename}_bak{date}_v{version}'

const ARTIFACT_EXTENSIONS = new Set([
  '.jar',
  '.war',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.bin',
  '.iso',
  '.deb',
  '.rpm',
  '.apk',
  '.whl',
])

export const DEFAULT_BACKUP_RULES = [
  {
    scope: 'global',
    kind: 'text',
    destination: 'local',
    pathGlob: null,
    namePattern: DEFAULT_PATTERN,
    maxSizeBytes: DEFAULT_TEXT_MAX,
    retentionVersions: DEFAULT_RETENTION_VERSIONS,
    retentionDays: DEFAULT_RETENTION_DAYS,
    priority: 100,
    options: { server_quota_bytes: DEFAULT_SERVER_QUOTA },
  },
  {
    scope: 'global',
    kind: 'artifact',
    destination: 'same_dir',
    pathGlob: null,
    namePattern: DEFAULT_PATTERN,
    maxSizeBytes: DEFAULT_ARTIFACT_MAX,
    retentionVersions: DEFAULT_RETENTION_VERSIONS,
    retentionDays: DEFAULT_RETENTION_DAYS,
    priority: 110,
    options: { server_quota_bytes: DEFAULT_SERVER_QUOTA },
  },
] as const

export interface BackupServiceOptions {
  db: OpsDatabase
  backendFactory: (serverId: string) => RemoteFileBackend
  /** 本地备份根目录；默认由调用方传入数据目录下的 ops_backups。 */
  localRoot: string
  encrypt(plaintext: string): string
  decrypt(payload: string): string
  now?: () => Date
}

export interface BackupService {
  stat(serverId: string, path: string): Promise<RemoteStat>
  readText(serverId: string, path: string, maxBytes?: number): Promise<string>
  backupFile(input: {
    workspaceId: string
    serverId: string
    path: string
    operationId?: string | null
    runId?: string | null
  }): Promise<FileBackupRow>
  writeText(input: {
    workspaceId: string
    serverId: string
    path: string
    content: string
    runId?: string | null
  }): Promise<{
    operation_id: string
    before_hash: string | null
    after_hash: string
    backup_id: string | null
  }>
  deleteFile(input: {
    workspaceId: string
    serverId: string
    path: string
    runId?: string | null
  }): Promise<{ operation_id: string; before_hash: string; backup_id: string }>
  restore(input: {
    workspaceId: string
    serverId: string
    backupId: string
    runId?: string | null
  }): Promise<{ operation_id: string; after_hash: string; current_backup_id: string | null }>
  diff(input: { workspaceId: string; serverId: string; backupId: string }): Promise<string>
  cleanupPlan(input: {
    workspaceId: string
    serverId: string
    sourcePath: string
  }): Promise<
    Array<{ backup_id: string; version: number; path: string; size_bytes: number; reason: string }>
  >
  cleanup(input: {
    workspaceId: string
    serverId: string
    sourcePath: string
  }): Promise<
    Array<{ backup_id: string; version: number; path: string; size_bytes: number; reason: string }>
  >
  deleteBackup(input: { workspaceId: string; serverId: string; backupId: string }): Promise<void>
}

function toSqlite(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

function kindFor(path: string, size: number, rule: BackupRuleRow | null): 'text' | 'artifact' {
  if (rule && (rule.kind === 'text' || rule.kind === 'artifact')) return rule.kind
  const dot = path.lastIndexOf('.')
  const suffix = dot >= 0 ? path.slice(dot).toLowerCase() : ''
  if (ARTIFACT_EXTENSIONS.has(suffix) || size >= DEFAULT_TEXT_MAX) return 'artifact'
  return 'text'
}

function defaultRule(kind: 'text' | 'artifact'): (typeof DEFAULT_BACKUP_RULES)[number] {
  return DEFAULT_BACKUP_RULES.find((rule) => rule.kind === kind) ?? DEFAULT_BACKUP_RULES[0]
}

function globToRegExp(pattern: string): RegExp {
  let source = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else if (char === '[') {
      const end = pattern.indexOf(']', index + 1)
      if (end > index) {
        source += `[${pattern.slice(index + 1, end)}]`
        index = end
      } else source += '\\['
    } else source += char.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  return new RegExp(`${source}$`)
}

export function selectBackupRule(
  rules: BackupRuleRow[],
  input: {
    workspaceId: string
    serverId: string
    path: string
    kind: string
    sizeBytes: number
  },
): BackupRuleRow | null {
  const matches = rules.filter((rule) => {
    if (rule.workspaceId && rule.workspaceId !== input.workspaceId) return false
    if (rule.serverId && rule.serverId !== input.serverId) return false
    if (rule.pathGlob && !globToRegExp(rule.pathGlob).test(input.path)) return false
    if (rule.kind !== 'auto' && rule.kind !== input.kind) return false
    if (rule.maxSizeBytes > 0 && input.sizeBytes > rule.maxSizeBytes) return false
    return rule.enabled
  })
  if (matches.length === 0) return null
  const scopeRank: Record<string, number> = { path: 0, project: 1, global: 2 }
  matches.sort(
    (left, right) =>
      (scopeRank[left.scope] ?? 9) - (scopeRank[right.scope] ?? 9) ||
      left.priority - right.priority ||
      left.createdAt.localeCompare(right.createdAt),
  )
  return matches[0] ?? null
}

function backupName(pattern: string, path: string, version: number, when: Date): string {
  const filename = path.slice(path.lastIndexOf('/') + 1)
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const ext = dot > 0 ? filename.slice(dot) : ''
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = `${pad(when.getUTCFullYear() % 100)}${pad(when.getUTCMonth() + 1)}${pad(
    when.getUTCDate(),
  )}`
  const timestamp = `${date}${pad(when.getUTCHours())}${pad(when.getUTCMinutes())}${pad(
    when.getUTCSeconds(),
  )}`
  const values: Record<string, string> = {
    filename,
    name: stem,
    ext,
    date,
    timestamp,
    version: String(version),
  }
  const name = pattern.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match)
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new RemoteFileError('备份命名模板生成了非法路径')
  }
  return name
}

interface Edit {
  kind: ' ' | '-' | '+'
  text: string
}

function diffLines(oldLines: string[], newLines: string[]): Edit[] {
  const n = oldLines.length
  const m = newLines.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] =
        oldLines[i] === newLines[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const edits: Edit[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      edits.push({ kind: ' ', text: oldLines[i] as string })
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      edits.push({ kind: '-', text: oldLines[i] as string })
      i += 1
    } else {
      edits.push({ kind: '+', text: newLines[j] as string })
      j += 1
    }
  }
  while (i < n) {
    edits.push({ kind: '-', text: oldLines[i] as string })
    i += 1
  }
  while (j < m) {
    edits.push({ kind: '+', text: newLines[j] as string })
    j += 1
  }
  return edits
}

/** difflib.unified_diff 的最小等价实现：3 行上下文与 hunk 头。 */
export function unifiedDiff(
  oldText: string,
  newText: string,
  fromFile: string,
  toFile: string,
): string {
  const splitLines = (text: string): string[] => {
    const lines = text.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines
  }
  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)
  if (oldLines.length > 3000 || newLines.length > 3000) {
    return (
      `--- ${fromFile}\n+++ ${toFile}\n` +
      `@@ 文件超过 3000 行，未逐行比较（旧 ${oldLines.length} 行，新 ${newLines.length} 行）\n`
    )
  }
  const edits = diffLines(oldLines, newLines)
  const changed = edits.map((edit, index) => ({ ...edit, index }))
  const anchors = changed.filter((edit) => edit.kind !== ' ')
  if (anchors.length === 0) return ''
  const context = 3
  const ranges: Array<[number, number]> = []
  for (const anchor of anchors) {
    const start = Math.max(0, anchor.index - context)
    const end = Math.min(edits.length - 1, anchor.index + context)
    const last = ranges.at(-1)
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else ranges.push([start, end])
  }
  const lines: string[] = [`--- ${fromFile}`, `+++ ${toFile}`]
  for (const [start, end] of ranges) {
    let oldStart = 1
    let newStart = 1
    for (let index = 0; index < start; index += 1) {
      if (edits[index]!.kind !== '+') oldStart += 1
      if (edits[index]!.kind !== '-') newStart += 1
    }
    let oldCount = 0
    let newCount = 0
    for (let index = start; index <= end; index += 1) {
      if (edits[index]!.kind !== '+') oldCount += 1
      if (edits[index]!.kind !== '-') newCount += 1
    }
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let index = start; index <= end; index += 1) {
      const edit = edits[index]!
      lines.push(`${edit.kind}${edit.text}`)
    }
  }
  return lines.join('\n')
}

export function createBackupService(options: BackupServiceOptions): BackupService {
  const { db, backendFactory, localRoot, encrypt, decrypt } = options
  const now = options.now ?? (() => new Date())

  const ensureDefaultRules = (): void => {
    if (listBackupRules(db).length > 0) return
    for (const rule of DEFAULT_BACKUP_RULES) {
      createBackupRule(db, { ...rule, pathGlob: rule.pathGlob })
    }
  }

  const ruleFor = (
    workspaceId: string,
    serverId: string,
    path: string,
    kind: string,
    size: number,
  ) => {
    ensureDefaultRules()
    const selected = selectBackupRule(listBackupRules(db), {
      workspaceId,
      serverId,
      path,
      kind,
      sizeBytes: size,
    })
    return selected ?? (defaultRule(kind as 'text' | 'artifact') as never as BackupRuleRow)
  }

  const ruleMaxSize = (rule: BackupRuleRow) =>
    Number(
      rule.maxSizeBytes ?? (rule.kind === 'artifact' ? DEFAULT_ARTIFACT_MAX : DEFAULT_TEXT_MAX),
    )
  const ruleRetentionDays = (rule: BackupRuleRow) =>
    Number(rule.retentionDays ?? DEFAULT_RETENTION_DAYS)
  const ruleRetentionVersions = (rule: BackupRuleRow) =>
    Number(rule.retentionVersions ?? DEFAULT_RETENTION_VERSIONS)
  const ruleDestination = (rule: BackupRuleRow, kind: string) =>
    rule.destination || (kind === 'text' ? 'local' : 'same_dir')

  const localPath = async (
    workspaceId: string,
    serverId: string,
    sourcePath: string,
    version: number,
  ): Promise<string> => {
    const digest = createHash('sha256').update(sourcePath).digest('hex').slice(0, 20)
    const directory = join(localRoot, workspaceId, serverId, digest)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      chmodSync(directory, 0o700)
    } catch {
      // 非 POSIX 或权限不足时忽略。
    }
    return join(directory, `v${version}.enc`)
  }

  const capacityCheck = async (
    serverId: string,
    size: number,
    directory: string,
    rule: BackupRuleRow,
  ): Promise<void> => {
    const quota = Number(
      (rule.options as Record<string, unknown> | null)?.server_quota_bytes ?? DEFAULT_SERVER_QUOTA,
    )
    const used = backupUsageBytes(db, serverId)
    const reserved = activeReservedBytes(db, serverId)
    if (used + reserved + size > quota) {
      throw new RemoteFileError(
        `备份配额不足：已用 ${used}，预留 ${reserved}，需要 ${size}，配额 ${quota}`,
      )
    }
    const free = await backendFactory(serverId).freeBytes(directory)
    const safety = Math.max(512 * 1024 * 1024, Math.trunc(free * 0.1))
    if (free - size < safety) {
      throw new RemoteFileError(
        `磁盘空间不足：可用 ${free}，需要备份 ${size} 且保留安全余量 ${safety}`,
      )
    }
  }

  const readLocalBackup = async (backup: FileBackupRow): Promise<Buffer> => {
    const token = await readFile(backup.backupPath, 'ascii')
    const plaintext = decrypt(token)
    return Buffer.from(plaintext, 'base64')
  }

  const service: BackupService = {
    async stat(serverId, path) {
      return backendFactory(serverId).stat(path)
    },

    async readText(serverId, path, maxBytes = 1_000_000) {
      ensureNotSensitive(path)
      const backend = backendFactory(serverId)
      if (!backend.supportsTextIo) throw new RemoteUnsupportedError('当前连接不支持文本读取')
      const limit =
        backend.textLimitBytes > 0 ? Math.min(maxBytes, backend.textLimitBytes) : maxBytes
      const data = await backend.readBytes(path, limit)
      return data.toString('utf8')
    },

    async backupFile({ workspaceId, serverId, path, operationId = null, runId = null }) {
      ensureNotSensitive(path)
      const backend = backendFactory(serverId)
      const stat = await backend.stat(path)
      const initialKind = kindFor(path, stat.size, null)
      const rule = ruleFor(workspaceId, serverId, path, initialKind, stat.size)
      const kind = kindFor(path, stat.size, rule)
      if (stat.size > ruleMaxSize(rule)) {
        throw new RemoteFileError(`文件超过备份上限：${stat.size} > ${ruleMaxSize(rule)}`)
      }
      const version = nextBackupVersion(db, serverId, path)
      const digest = await backend.sha256(path)
      const expiresAt = toSqlite(new Date(now().getTime() + ruleRetentionDays(rule) * 86_400_000))
      const destination = ruleDestination(rule, kind)

      let backupPath: string
      if (kind === 'text') {
        if (!backend.supportsTextIo) throw new RemoteUnsupportedError('当前连接不支持文本备份')
        const data = await backend.readBytes(path, ruleMaxSize(rule))
        const local = await localPath(workspaceId, serverId, path, version)
        const handle = await open(local, 'wx', 0o600)
        try {
          await handle.writeFile(encrypt(data.toString('base64')), 'ascii')
        } finally {
          await handle.close()
        }
        backupPath = local
      } else {
        const when = now()
        const name = backupName(rule.namePattern || DEFAULT_PATTERN, path, version, when)
        const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : '/'
        backupPath = `${directory}/${name}`
        if (await backend.exists(backupPath)) {
          throw new RemoteFileError(`备份文件已存在：${backupPath}`)
        }
        await capacityCheck(serverId, stat.size, directory, rule)
        const reservation = reserveBackup(db, {
          serverId,
          path,
          reservedBytes: stat.size,
          owner: String(operationId ?? 'backup'),
        })
        try {
          await backend.copy(path, backupPath)
          if ((await backend.sha256(backupPath)) !== digest) {
            try {
              await backend.delete(backupPath)
            } catch {
              // 清理失败不掩盖校验错误。
            }
            throw new RemoteFileError('备份校验失败：哈希不一致')
          }
        } finally {
          releaseReservation(db, reservation.id)
        }
      }

      return recordBackup(db, {
        workspaceId,
        serverId,
        sourcePath: path,
        backupPath,
        kind,
        destination: kind === 'text' ? 'local' : destination,
        sizeBytes: stat.size,
        sha256: digest,
        ruleId: rule.id ?? null,
        version,
        expiresAt,
        runId,
        operationId,
      })
    },

    async writeText({ workspaceId, serverId, path, content, runId = null }) {
      ensureNotSensitive(path)
      const backend = backendFactory(serverId)
      if (!backend.supportsTextIo) throw new RemoteUnsupportedError('当前连接不支持文本写入')
      const data = Buffer.from(content, 'utf8')
      if (backend.textLimitBytes > 0 && data.length > backend.textLimitBytes) {
        throw new RemoteUnsupportedError(
          `当前连接文本写入上限为 ${backend.textLimitBytes} 字节，当前内容 ${data.length} 字节`,
        )
      }
      const resourceKey = `${serverId}:${path}`
      const ownerToken = randomUUID()
      if (!acquireResourceLock(db, resourceKey, ownerToken, 120)) {
        throw new RemoteFileError('文件正在被其他操作占用')
      }
      const operation = recordFileOperation(db, {
        workspaceId,
        serverId,
        path,
        operation: 'write',
      })
      try {
        let before: string | null = null
        let backup: FileBackupRow | null = null
        let mode: number | null = null
        if (await backend.exists(path)) {
          const stat = await backend.stat(path)
          mode = stat.mode
          before = await backend.sha256(path)
          backup = await service.backupFile({
            workspaceId,
            serverId,
            path,
            operationId: operation.id,
            runId,
          })
        }
        await backend.writeBytesAtomic(path, data, before ? mode : null)
        const after = await backend.sha256(path)
        finishFileOperation(db, operation.id, { status: 'succeeded', afterHash: after })
        return {
          operation_id: operation.id,
          before_hash: before,
          after_hash: after,
          backup_id: backup?.id ?? null,
        }
      } catch (error) {
        finishFileOperation(db, operation.id, {
          status: 'failed',
          error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
        })
        throw error
      } finally {
        releaseResourceLock(db, resourceKey, ownerToken)
      }
    },

    async deleteFile({ workspaceId, serverId, path, runId = null }) {
      ensureNotSensitive(path)
      const backend = backendFactory(serverId)
      if (!(await backend.exists(path))) throw new RemoteFileError(`文件不存在：${path}`)
      const resourceKey = `${serverId}:${path}`
      const ownerToken = randomUUID()
      if (!acquireResourceLock(db, resourceKey, ownerToken, 120)) {
        throw new RemoteFileError('文件正在被其他操作占用')
      }
      const before = await backend.sha256(path)
      const operation = recordFileOperation(db, {
        workspaceId,
        serverId,
        path,
        operation: 'delete',
        beforeHash: before,
      })
      try {
        const backup = await service.backupFile({
          workspaceId,
          serverId,
          path,
          operationId: operation.id,
          runId,
        })
        await backend.delete(path)
        finishFileOperation(db, operation.id, { status: 'succeeded', error: 'file deleted' })
        return { operation_id: operation.id, before_hash: before, backup_id: backup.id }
      } catch (error) {
        finishFileOperation(db, operation.id, {
          status: 'failed',
          error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
        })
        throw error
      } finally {
        releaseResourceLock(db, resourceKey, ownerToken)
      }
    },

    async restore({ workspaceId, serverId, backupId, runId = null }) {
      const backup = getBackup(db, backupId)
      if (!backup || backup.workspaceId !== workspaceId) throw new RemoteFileError('备份不存在')
      if (backup.status !== 'verified') {
        throw new RemoteFileError(`备份状态不可恢复：${backup.status}`)
      }
      const backend = backendFactory(serverId)
      const resourceKey = `${serverId}:${backup.sourcePath}`
      const ownerToken = randomUUID()
      if (!acquireResourceLock(db, resourceKey, ownerToken, 120)) {
        throw new RemoteFileError('文件正在被其他操作占用')
      }
      const operation = recordFileOperation(db, {
        workspaceId,
        serverId,
        path: backup.sourcePath,
        operation: 'restore',
        backupId: backup.id,
      })
      try {
        let currentBackup: FileBackupRow | null = null
        if (await backend.exists(backup.sourcePath)) {
          currentBackup = await service.backupFile({
            workspaceId,
            serverId,
            path: backup.sourcePath,
            operationId: operation.id,
            runId,
          })
        }
        if (backup.destination === 'local') {
          if (!backend.supportsTextIo) throw new RemoteUnsupportedError('当前连接不支持文本恢复')
          let raw: Buffer
          try {
            raw = await readLocalBackup(backup)
          } catch (error) {
            throw new RemoteFileError(
              `本地备份读取/解密失败：${error instanceof Error ? error.message : String(error)}`,
            )
          }
          if (createHash('sha256').update(raw).digest('hex') !== backup.sha256) {
            throw new RemoteFileError('本地备份哈希不一致')
          }
          await backend.writeBytesAtomic(backup.sourcePath, raw)
        } else {
          if (!(await backend.exists(backup.backupPath))) {
            throw new RemoteFileError('同目录备份文件不存在')
          }
          await backend.copy(backup.backupPath, backup.sourcePath)
        }
        const after = await backend.sha256(backup.sourcePath)
        if (after !== backup.sha256) throw new RemoteFileError('恢复后哈希不一致')
        finishFileOperation(db, operation.id, { status: 'succeeded', afterHash: after })
        return {
          operation_id: operation.id,
          after_hash: after,
          current_backup_id: currentBackup?.id ?? null,
        }
      } catch (error) {
        finishFileOperation(db, operation.id, {
          status: 'failed',
          error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
        })
        throw error
      } finally {
        releaseResourceLock(db, resourceKey, ownerToken)
      }
    },

    async diff({ workspaceId, serverId, backupId }) {
      const backup = getBackup(db, backupId)
      if (!backup || backup.workspaceId !== workspaceId) throw new RemoteFileError('备份不存在')
      const backend = backendFactory(serverId)
      if (backup.kind !== 'text' || backup.destination !== 'local') {
        return (
          `制品备份：${backup.sourcePath}\n` +
          `版本：v${backup.version}\n大小：${backup.sizeBytes}\n` +
          `sha256：${backup.sha256}\n`
        )
      }
      let old: string
      try {
        old = (await readLocalBackup(backup)).toString('utf8')
      } catch (error) {
        throw new RemoteFileError(
          `读取备份失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      let current = ''
      try {
        const data = await backend.readBytes(backup.sourcePath, backup.sizeBytes + 1)
        current = data.toString('utf8')
      } catch {
        current = ''
      }
      return unifiedDiff(old, current, `backup v${backup.version}`, 'current').slice(0, 200_000)
    },

    async cleanupPlan({ workspaceId, serverId, sourcePath }) {
      const records = listBackups(db, { workspaceId, serverId, sourcePath })
      if (records.length <= 1) return []
      const newest = records[0] as FileBackupRow
      const rule = ruleFor(workspaceId, serverId, sourcePath, newest.kind, newest.sizeBytes)
      const keep = Math.max(1, ruleRetentionVersions(rule))
      const plan: Array<{
        backup_id: string
        version: number
        path: string
        size_bytes: number
        reason: string
      }> = []
      for (const [index, record] of records.entries()) {
        if (record.id === newest.id || record.pinned) continue
        const expired = record.expiresAt !== null && record.expiresAt < toSqlite(now())
        const tooMany = index >= keep
        if (!expired && !tooMany) continue
        plan.push({
          backup_id: record.id,
          version: record.version,
          path: record.backupPath,
          size_bytes: record.sizeBytes,
          reason: expired ? 'expired' : 'retention',
        })
      }
      return plan
    },

    async cleanup({ workspaceId, serverId, sourcePath }) {
      const plan = await service.cleanupPlan({ workspaceId, serverId, sourcePath })
      const deleted: Array<{
        backup_id: string
        version: number
        path: string
        size_bytes: number
        reason: string
      }> = []
      for (const item of plan) {
        await service.deleteBackup({
          workspaceId,
          serverId,
          backupId: item.backup_id,
        })
        deleted.push(item)
      }
      return deleted
    },

    async deleteBackup({ workspaceId, serverId, backupId }) {
      const record = getBackup(db, backupId)
      if (!record || record.workspaceId !== workspaceId) throw new RemoteFileError('备份不存在')
      if (record.pinned) throw new RemoteFileError('备份已 pin，不能删除')
      if (record.destination === 'local') {
        if (existsSync(record.backupPath)) {
          try {
            await unlink(record.backupPath)
          } catch (error) {
            throw new RemoteFileError(
              `删除本地备份失败：${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
      } else {
        const backend = backendFactory(serverId)
        if (await backend.exists(record.backupPath)) await backend.delete(record.backupPath)
      }
      deleteBackupRow(db, backupId)
    },
  }

  return service
}
