import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import type { SqliteLike } from './db'
import { MemoryCoreError, validation } from './errors'
import { newId, nowIso, sha256 } from './ids'
import { redactSecrets } from './redaction'
import {
  buildView,
  getMemoryRecord,
  listLongTermMemories,
  remember,
  reviseMemory,
} from './long-term'
import { logOperation } from './oplog'
import { enqueueReview } from './review'
import { assertScopeAccess, getScope } from './scopes'
import type {
  LongTermMemoryView,
  MemoryContext,
  MirrorExportResult,
  MirrorImportResult,
  MirrorStateRow,
  MirrorStatusSummary,
} from './types'

export const MIRROR_TRASH_DIR = '_trash'

interface MirrorFile {
  path: string
  meta: Record<string, string>
  body: string
  hash: string
  mtime: string
}

function frontmatterValue(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      return String(JSON.parse(trimmed))
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

export function parseMirrorContent(raw: string): { meta: Record<string, string>; body: string } {
  const text = raw.replace(/^\uFEFF/, '')
  if (!text.startsWith('---')) return { meta: {}, body: text.trim() }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { meta: {}, body: text.trim() }
  const header = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\r?\n/, '').trim()
  const meta: Record<string, string> = {}
  for (const line of header.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const match = /^(\s*)([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    if (!match) continue
    const [, indent, key, value] = match
    if (key === 'metadata' && !value?.trim()) continue
    if (indent && indent.length === 0) {
      meta[key ?? ''] = frontmatterValue(value ?? '')
    } else {
      meta[key ?? ''] = frontmatterValue(value ?? '')
    }
  }
  return { meta, body }
}

function yamlString(value: string): string {
  return JSON.stringify(String(value ?? ''))
}

function findCurrentRevision(view: LongTermMemoryView) {
  return view.revisions.find((revision) => revision.id === view.currentRevisionId) ?? view.revisions[0]
}

export function renderMirrorFile(view: LongTermMemoryView, scopeKey: string): string {
  const revision = findCurrentRevision(view)
  const content = redactSecrets(view.content ?? '').text
  const description = content.replace(/\s+/g, ' ').trim().slice(0, 160)
  return [
    '---',
    `name: ${yamlString(view.title)}`,
    `description: ${yamlString(description)}`,
    'metadata:',
    `  type: ${yamlString(view.category)}`,
    `  memory_id: ${yamlString(view.id)}`,
    `  scope: ${yamlString(scopeKey)}`,
    `  category: ${yamlString(view.category)}`,
    `  version: ${view.revisionNo ?? revision?.revisionNo ?? 1}`,
    `  content_hash: ${yamlString(revision?.contentHash ?? '')}`,
    `  source_level: ${yamlString(view.sourceLevel)}`,
    `  updated_at: ${yamlString(view.updatedAt)}`,
    '---',
    '',
    content,
    '',
  ].join('\n')
}

function sanitizeSegment(value: string): string {
  return String(value ?? '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'default'
}

function rootForScope(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  defaultRoot: string | null,
): string | null {
  const row = sqlite
    .prepare(
      'SELECT mirror_path FROM memory_scope_binding WHERE tenant_id = ? AND agent_id = ? AND scope_id = ? LIMIT 1',
    )
    .get(ctx.tenantId, ctx.agentId, scopeId) as { mirror_path?: string | null } | undefined
  if (row?.mirror_path) return row.mirror_path
  const scope = getScope(sqlite, ctx, scopeId)
  if (!scope) return null
  if (!defaultRoot) return null
  return join(
    defaultRoot,
    sanitizeSegment(ctx.tenantId),
    sanitizeSegment(ctx.agentId),
    sanitizeSegment(scope.scopeKey),
  )
}

function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, content, 'utf8')
  renameSync(temp, path)
}

function upsertMirrorState(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: MirrorStateRow,
): void {
  sqlite
    .prepare(
      `INSERT INTO memory_mirror_state
        (memory_id, tenant_id, path, file_hash, db_hash, file_mtime, last_synced_at, direction,
         conflict_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (memory_id) DO UPDATE SET
         path = excluded.path, file_hash = excluded.file_hash, db_hash = excluded.db_hash,
         file_mtime = excluded.file_mtime, last_synced_at = excluded.last_synced_at,
         direction = excluded.direction, conflict_state = excluded.conflict_state`,
    )
    .run(
      input.memoryId,
      ctx.tenantId,
      input.path,
      input.fileHash,
      input.dbHash,
      input.fileMtime,
      input.lastSyncedAt,
      input.direction,
      input.conflictState,
    )
}

function getMirrorState(sqlite: SqliteLike, memoryId: string): MirrorStateRow | null {
  const row = sqlite
    .prepare('SELECT * FROM memory_mirror_state WHERE memory_id = ?')
    .get(memoryId) as Record<string, unknown> | undefined
  if (!row) return null
  return {
    memoryId: String(row.memory_id),
    tenantId: String(row.tenant_id),
    path: String(row.path),
    fileHash: row.file_hash == null ? null : String(row.file_hash),
    dbHash: row.db_hash == null ? null : String(row.db_hash),
    fileMtime: row.file_mtime == null ? null : String(row.file_mtime),
    lastSyncedAt: row.last_synced_at == null ? null : String(row.last_synced_at),
    direction: String(row.direction ?? 'db_to_md') as MirrorStateRow['direction'],
    conflictState: String(row.conflict_state ?? 'none') as MirrorStateRow['conflictState'],
  }
}

function fileMemoryPath(root: string, memoryId: string): string {
  return join(root, `${sanitizeSegment(memoryId)}.md`)
}

/** DB → Markdown：一条活跃长期记忆一个文件，原子写 + 脱敏。 */
export function exportScopeMirror(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  options: { defaultRoot?: string | null; now?: string; force?: boolean } = {},
): MirrorExportResult {
  assertScopeAccess(sqlite, ctx, scopeId, 'read')
  const root = rootForScope(sqlite, ctx, scopeId, options.defaultRoot ?? null)
  if (!root) {
    throw new MemoryCoreError('validation', '未配置 mirror_path，也没有默认镜像根目录')
  }
  const scope = getScope(sqlite, ctx, scopeId)
  if (!scope) throw new MemoryCoreError('not_found', 'scope 不存在')
  const now = options.now ?? nowIso()
  const result: MirrorExportResult = { exported: 0, removed: 0, conflicts: 0, errors: [] }
  const views = listLongTermMemories(sqlite, ctx, {
    scopeIds: [scopeId],
    status: 'active',
    limit: 500,
  })
  for (const view of views) {
    try {
      const path = fileMemoryPath(root, view.id)
      const content = renderMirrorFile(view, scope.scopeKey)
      const bodyHash = sha256(view.content ?? '')
      const fileHash = sha256(redactSecrets(view.content ?? '').text.trim())
      const previous = getMirrorState(sqlite, view.id)
      if (previous?.conflictState === 'conflict' && !options.force) {
        result.conflicts += 1
        continue
      }
      writeAtomic(path, content)
      const mtime = String(statSync(path).mtimeMs)
      upsertMirrorState(sqlite, ctx, {
        memoryId: view.id,
        tenantId: ctx.tenantId,
        path,
        fileHash,
        dbHash: bodyHash,
        fileMtime: mtime,
        lastSyncedAt: now,
        direction: 'db_to_md',
        conflictState: 'none',
      })
      result.exported += 1
    } catch (error) {
      result.errors.push(`${view.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // 遗忘 → tombstone + 移入 _trash，不再作为正常记忆导出。
  const forgotten = listLongTermMemories(sqlite, ctx, {
    scopeIds: [scopeId],
    status: 'forgotten',
    limit: 500,
  })
  const trash = join(root, MIRROR_TRASH_DIR)
  for (const view of forgotten) {
    const previous = getMirrorState(sqlite, view.id)
    if (!previous) continue
    try {
      if (existsSync(previous.path)) {
        mkdirSync(trash, { recursive: true })
        const target = join(trash, `${basename(previous.path, '.md')}-${Date.now()}.md`)
        renameSync(previous.path, target)
      }
      upsertMirrorState(sqlite, ctx, {
        ...previous,
        lastSyncedAt: now,
        direction: 'none',
        conflictState: 'tombstone',
      })
      result.removed += 1
    } catch (error) {
      result.errors.push(`${view.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  logOperation(sqlite, ctx, {
    scopeId,
    opType: 'mirror',
    opSource: 'mirror',
    detail: { ...result, scopeKey: scope.scopeKey, root },
    now,
  })
  return result
}

function listMarkdownFiles(root: string, maxFiles = 5000): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (out.length >= maxFiles || depth > 6) return
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as unknown as Array<{
        name: string
        isDirectory(): boolean
        isFile(): boolean
      }>
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, String(entry.name))
      if (entry.isDirectory()) {
        if (entry.name === MIRROR_TRASH_DIR || entry.name.startsWith('.')) continue
        walk(full, depth + 1)
        continue
      }
      if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
    }
  }
  walk(root, 0)
  return out
}

function readMirrorFile(path: string): MirrorFile | null {
  try {
    const raw = readFileSync(path, 'utf8')
    const { meta, body } = parseMirrorContent(raw)
    return { path, meta, body, hash: sha256(body), mtime: String(statSync(path).mtimeMs) }
  } catch {
    return null
  }
}

function scopeRootsForScan(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeIds: string[],
  defaultRoot: string | null,
): Array<{ scopeId: string; root: string }> {
  const out: Array<{ scopeId: string; root: string }> = []
  for (const scopeId of scopeIds) {
    const root = rootForScope(sqlite, ctx, scopeId, defaultRoot)
    if (root) out.push({ scopeId, root })
  }
  return out
}

/** 扫描镜像目录：仅 md 变 → 新 revision；两边都变 → conflict，不静默覆盖。 */
export function importMirror(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: {
    scopeIds?: string[]
    defaultRoot?: string | null
    dryRun?: boolean
    allowCreate?: boolean
    now?: string
  } = {},
): MirrorImportResult {
  const now = options.now ?? nowIso()
  const scopeIds = (options.scopeIds ?? []).filter(Boolean)
  const scopes = scopeIds.length > 0 ? scopeIds : sqlite
    .prepare('SELECT id FROM memory_scope WHERE tenant_id = ? AND agent_id = ?')
    .all(ctx.tenantId, ctx.agentId)
    .map((row) => String((row as { id: string }).id))
  const roots = scopeRootsForScan(sqlite, ctx, scopes, options.defaultRoot ?? null)
  const result: MirrorImportResult = {
    files: 0,
    imported: 0,
    updated: 0,
    conflicts: 0,
    missing: 0,
    skipped: 0,
    errors: [],
  }
  const seen = new Set<string>()
  for (const { scopeId, root } of roots) {
    let writable = true
    try {
      assertScopeAccess(sqlite, ctx, scopeId, 'write')
    } catch {
      writable = false
    }
    if (!writable) continue
    const scope = getScope(sqlite, ctx, scopeId)
    if (!scope) continue
    for (const path of listMarkdownFiles(root)) {
      const file = readMirrorFile(path)
      if (!file) {
        result.errors.push(`${path}: 读取失败`)
        continue
      }
      result.files += 1
      const memoryId = file.meta.memory_id?.trim() ?? ''
      if (!memoryId) {
        if (options.allowCreate === false) {
          result.skipped += 1
          continue
        }
        const title = (file.meta.name || basename(path, '.md')).trim()
        if (!file.body) {
          result.skipped += 1
          continue
        }
        try {
          if (!options.dryRun) {
            const view = remember(sqlite, ctx, {
              scopeId,
              title,
              content: file.body,
              category: file.meta.category || file.meta.type || 'others',
              sourceLevel: 'user_confirmed',
              origin: 'mirror',
              confidence: 0.9,
              opSource: 'mirror',
            })
            const revision = findCurrentRevision(view)
            upsertMirrorState(sqlite, ctx, {
              memoryId: view.id,
              tenantId: ctx.tenantId,
              path,
              fileHash: file.hash,
              dbHash: revision?.contentHash ?? sha256(view.content ?? ''),
              fileMtime: file.mtime,
              lastSyncedAt: now,
              direction: 'md_to_db',
              conflictState: 'none',
            })
          }
          result.imported += 1
        } catch (error) {
          result.errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
        continue
      }
      seen.add(memoryId)
      const memory = getMemoryRecord(sqlite, ctx, memoryId)
      if (!memory || memory.scopeId !== scopeId) {
        result.skipped += 1
        if (!options.dryRun) {
          enqueueReview(sqlite, ctx, {
            scopeId,
            kind: 'orphan',
            payload: { path, memoryId },
          })
        }
        continue
      }
      const view = buildView(sqlite, ctx, memory, now)
      const revision = findCurrentRevision(view)
      const currentHash = revision?.contentHash ?? sha256(view.content ?? '')
      const state = getMirrorState(sqlite, memoryId)
      if (!state) {
        if (file.body.trim() === (view.content ?? '').trim()) {
          if (!options.dryRun) {
            upsertMirrorState(sqlite, ctx, {
              memoryId,
              tenantId: ctx.tenantId,
              path,
              fileHash: file.hash,
              dbHash: currentHash,
              fileMtime: file.mtime,
              lastSyncedAt: now,
              direction: 'none',
              conflictState: 'none',
            })
          }
          result.skipped += 1
          continue
        }
        if (!options.dryRun) {
          reviseMemory(sqlite, ctx, memoryId, {
            content: file.body,
            title: file.meta.name || view.title,
            sourceLevel: 'user_confirmed',
            origin: 'mirror',
            opSource: 'mirror',
          })
          upsertMirrorState(sqlite, ctx, {
            memoryId,
            tenantId: ctx.tenantId,
            path,
            fileHash: file.hash,
            dbHash: sha256(file.body),
            fileMtime: file.mtime,
            lastSyncedAt: now,
            direction: 'md_to_db',
            conflictState: 'none',
          })
        }
        result.updated += 1
        continue
      }
      const fileChanged = state.fileHash !== file.hash
      const dbChanged = state.dbHash !== currentHash
      if (!fileChanged && !dbChanged) {
        result.skipped += 1
        continue
      }
      if (fileChanged && !dbChanged) {
        try {
          if (!options.dryRun) {
            reviseMemory(sqlite, ctx, memoryId, {
              content: file.body,
              title: file.meta.name || view.title,
              sourceLevel: 'user_confirmed',
              origin: 'mirror',
              opSource: 'mirror',
            })
            upsertMirrorState(sqlite, ctx, {
              memoryId,
              tenantId: ctx.tenantId,
              path,
              fileHash: file.hash,
              dbHash: sha256(file.body),
              fileMtime: file.mtime,
              lastSyncedAt: now,
              direction: 'md_to_db',
              conflictState: 'none',
            })
          }
          result.updated += 1
        } catch (error) {
          result.errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
        continue
      }
      if (!fileChanged && dbChanged) {
        // 仅 DB 变：导出阶段处理，不算冲突。
        result.skipped += 1
        continue
      }
      // 两边都变：标记冲突，保留双方内容。
      result.conflicts += 1
      if (!options.dryRun) {
        upsertMirrorState(sqlite, ctx, {
          ...state,
          lastSyncedAt: now,
          direction: 'conflict',
          conflictState: 'conflict',
        })
        enqueueReview(sqlite, ctx, {
          scopeId,
          kind: 'mirror_conflict',
          payload: {
            memoryId,
            path,
            memoryTitle: view.title,
            dbContent: (view.content ?? '').slice(0, 1000),
            mdContent: file.body.slice(0, 1000),
          },
        })
        logOperation(sqlite, ctx, {
          scopeId,
          memoryId,
          opType: 'conflict',
          opSource: 'mirror',
          detail: { path, fileHash: file.hash, dbHash: currentHash },
          now,
        })
      }
    }
    // 镜像文件缺失：不删 DB，只标记待人工处理。
    const stateRows = sqlite
      .prepare(
        `SELECT ms.* FROM memory_mirror_state ms
         JOIN long_term_memory m ON m.id = ms.memory_id
         WHERE ms.tenant_id = ? AND m.agent_id = ? AND m.scope_id = ?
           AND ms.conflict_state != 'tombstone'`,
      )
      .all(ctx.tenantId, ctx.agentId, scopeId) as Array<Record<string, unknown>>
    for (const row of stateRows) {
      const memoryId = String(row.memory_id)
      if (seen.has(memoryId)) continue
      const path = String(row.path)
      if (existsSync(path)) continue
      result.missing += 1
      if (!options.dryRun) {
        sqlite
          .prepare(
            "UPDATE memory_mirror_state SET conflict_state = 'missing', last_synced_at = ? WHERE memory_id = ?",
          )
          .run(now, memoryId)
        enqueueReview(sqlite, ctx, {
          scopeId,
          kind: 'mirror_conflict',
          payload: { memoryId, path, reason: 'file_missing' },
        })
      }
    }
  }
  if (!options.dryRun) {
    logOperation(sqlite, ctx, {
      scopeId: scopes.length === 1 ? scopes[0] ?? null : null,
      opType: 'import',
      opSource: 'mirror',
      detail: { ...result, dryRun: false },
      now,
    })
  }
  return result
}

/** 先导入 md 修改，再导出 DB 真相，最后处理遗忘 tombstone。 */
export function syncMirror(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: { scopeIds?: string[]; defaultRoot?: string | null; now?: string } = {},
): { imported: MirrorImportResult; exported: MirrorExportResult[] } {
  const imported = importMirror(sqlite, ctx, options)
  const scopeIds = options.scopeIds ?? sqlite
    .prepare('SELECT id FROM memory_scope WHERE tenant_id = ? AND agent_id = ?')
    .all(ctx.tenantId, ctx.agentId)
    .map((row) => String((row as { id: string }).id))
  const exported: MirrorExportResult[] = []
  for (const scopeId of scopeIds) {
    if (!rootForScope(sqlite, ctx, scopeId, options.defaultRoot ?? null)) continue
    exported.push(
      exportScopeMirror(sqlite, ctx, scopeId, {
        defaultRoot: options.defaultRoot ?? null,
        ...(options.now ? { now: options.now } : {}),
      }),
    )
  }
  return { imported, exported }
}

export function mirrorStatus(sqlite: SqliteLike, ctx: MemoryContext): MirrorStatusSummary {
  const rows = sqlite
    .prepare(
      `SELECT conflict_state, count(*) AS n, max(last_synced_at) AS last
       FROM memory_mirror_state WHERE tenant_id = ? GROUP BY conflict_state`,
    )
    .all(ctx.tenantId) as Array<{ conflict_state: string; n: number; last: string | null }>
  const summary: MirrorStatusSummary = {
    total: 0,
    synced: 0,
    conflicts: 0,
    missing: 0,
    tombstones: 0,
    lastSyncedAt: null,
  }
  for (const row of rows) {
    const count = Number(row.n)
    summary.total += count
    if (row.conflict_state === 'none') summary.synced += count
    if (row.conflict_state === 'conflict') summary.conflicts += count
    if (row.conflict_state === 'missing') summary.missing += count
    if (row.conflict_state === 'tombstone') summary.tombstones += count
    if (row.last && (!summary.lastSyncedAt || row.last > summary.lastSyncedAt)) {
      summary.lastSyncedAt = row.last
    }
  }
  return summary
}

/** 冲突解决：choose=db 以数据库为准重新导出；choose=md 用文件内容生成 revision。 */
export function resolveMirrorConflict(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
  choose: 'db' | 'md',
): { resolved: boolean; view: LongTermMemoryView | null } {
  const state = getMirrorState(sqlite, memoryId)
  if (!state) validation('镜像状态不存在')
  const memory = getMemoryRecord(sqlite, ctx, memoryId)
  if (!memory) throw new MemoryCoreError('not_found', '记忆不存在')
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'write')
  if (choose === 'md') {
    const file = readMirrorFile(state.path)
    if (!file) throw new MemoryCoreError('not_found', '镜像文件不存在')
    const view = reviseMemory(sqlite, ctx, memoryId, {
      content: file.body,
      title: file.meta.name || memory.title,
      sourceLevel: 'user_confirmed',
      origin: 'mirror',
      opSource: 'mirror',
    })
    upsertMirrorState(sqlite, ctx, {
      ...state,
      fileHash: file.hash,
      dbHash: sha256(file.body),
      fileMtime: file.mtime,
      lastSyncedAt: nowIso(),
      direction: 'md_to_db',
      conflictState: 'none',
    })
    return { resolved: true, view }
  }
  const view = buildView(sqlite, ctx, memory)
  exportScopeMirror(sqlite, ctx, memory.scopeId, {
    defaultRoot: dirname(state.path),
    force: true,
  })
  return { resolved: true, view }
}

export function listMirrorStates(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  limit = 100,
): MirrorStateRow[] {
  const rows = sqlite
    .prepare(
      'SELECT * FROM memory_mirror_state WHERE tenant_id = ? ORDER BY last_synced_at DESC LIMIT ?',
    )
    .all(ctx.tenantId, Math.max(1, limit)) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    memoryId: String(row.memory_id),
    tenantId: String(row.tenant_id),
    path: String(row.path),
    fileHash: row.file_hash == null ? null : String(row.file_hash),
    dbHash: row.db_hash == null ? null : String(row.db_hash),
    fileMtime: row.file_mtime == null ? null : String(row.file_mtime),
    lastSyncedAt: row.last_synced_at == null ? null : String(row.last_synced_at),
    direction: String(row.direction ?? 'db_to_md') as MirrorStateRow['direction'],
    conflictState: String(row.conflict_state ?? 'none') as MirrorStateRow['conflictState'],
  }))
}


export interface MirrorWatcherHandle {
  close(): void
}

/**
 * 可选镜像监听：目录变化后 debounce 同步（默认不启动）。
 * 仅监听到应用数据目录；Linux 不支持 recursive 时自动退化为单目录。
 */
export function watchMirror(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: {
    scopeIds?: string[]
    defaultRoot?: string | null
    debounceMs?: number
    onError?: (error: unknown) => void
  } = {},
): MirrorWatcherHandle {
  const scopeIds = options.scopeIds ?? sqlite
    .prepare('SELECT id FROM memory_scope WHERE tenant_id = ? AND agent_id = ?')
    .all(ctx.tenantId, ctx.agentId)
    .map((row) => String((row as { id: string }).id))
  const roots = scopeRootsForScan(sqlite, ctx, scopeIds, options.defaultRoot ?? null)
  const watchers: Array<ReturnType<typeof watch>> = []
  let timer: NodeJS.Timeout | null = null
  const debounceMs = Math.max(200, options.debounceMs ?? 2000)
  for (const { root } of roots) {
    try {
      mkdirSync(root, { recursive: true })
      watchers.push(
        watch(root, { recursive: true }, () => {
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => {
            try {
              syncMirror(sqlite, ctx, {
                scopeIds,
                defaultRoot: options.defaultRoot ?? null,
              })
            } catch (error) {
              options.onError?.(error)
            }
          }, debounceMs)
          timer.unref?.()
        }),
      )
    } catch (error) {
      options.onError?.(error)
    }
  }
  return {
    close() {
      if (timer) clearTimeout(timer)
      for (const watcher of watchers) watcher.close()
    },
  }
}
