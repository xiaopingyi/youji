import BetterSqlite3 from 'better-sqlite3'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { MemoryCore, redactSecrets, type MemoryContext } from '../src/index'

const ctx: MemoryContext = {
  tenantId: 'tenant-mirror',
  userId: 'user-mirror',
  agentId: 'agent-mirror',
  permissions: { read: true, write: true },
}

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'memory-mirror-'))
  dirs.push(root)
  const core = new MemoryCore(new BetterSqlite3(':memory:'))
  const scope = core.ensureScope(ctx, { scopeKey: 'workspace:prod' })
  core.bindScope(ctx, {
    anchorType: 'CUSTOM',
    anchorValue: 'workspace:prod',
    scopeId: scope.id,
    mirrorPath: root,
  })
  const view = core.remember(ctx, {
    scopeId: scope.id,
    title: '生产数据库',
    content: '生产数据库是 PostgreSQL 16，密码 password: hunter2secret',
    category: 'environment_config',
    entity: '生产数据库',
    predicate: '版本',
    keywords: ['postgres'],
  })
  const path = join(root, `${view.id}.md`)
  return { core, scope, view, root, path }
}

describe('markdown mirror', () => {
  it('redacts secrets before writing markdown', () => {
    const { core, scope, path } = setup()
    const result = core.exportMirror(ctx, scope.id)
    expect(result.exported).toBe(1)
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toContain('hunter2secret')
    expect(raw).toContain('[REDACTED]')
    expect(raw).toContain('memory_id:')
    expect(raw).toContain('content_hash:')
    expect(redactSecrets('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----').text).toContain(
      '[REDACTED_PRIVATE_KEY]',
    )
  })

  it('imports markdown edits as a new revision', () => {
    const { core, scope, view, path } = setup()
    core.exportMirror(ctx, scope.id)
    const original = readFileSync(path, 'utf8')
    writeFileSync(path, original.replaceAll('PostgreSQL 16', 'PostgreSQL 17'), 'utf8')

    const imported = core.importMirror(ctx, { scopeIds: [scope.id] })
    expect(imported.updated).toBe(1)
    expect(imported.conflicts).toBe(0)
    expect(core.getMemory(ctx, view.id)?.content).toContain('PostgreSQL 17')
    expect(core.getMemory(ctx, view.id)?.revisions).toHaveLength(2)
  })

  it('detects two-sided changes as conflict and never silently overwrites', () => {
    const { core, scope, view, path } = setup()
    core.exportMirror(ctx, scope.id)
    core.revise(ctx, view.id, { content: '生产数据库是 PostgreSQL 18', origin: 'manual' })
    const original = readFileSync(path, 'utf8')
    writeFileSync(path, original.replaceAll('PostgreSQL 16', 'PostgreSQL 19'), 'utf8')

    const imported = core.importMirror(ctx, { scopeIds: [scope.id] })
    expect(imported.conflicts).toBe(1)
    expect(core.getMemory(ctx, view.id)?.content).toContain('PostgreSQL 18')
    expect(core.listReviews(ctx, { kind: 'mirror_conflict' })).toHaveLength(1)
    expect(core.mirrorStatus(ctx).conflicts).toBe(1)

    const resolved = core.resolveMirrorConflict(ctx, view.id, 'md')
    expect(resolved.view?.content).toContain('PostgreSQL 19')
    expect(core.mirrorStatus(ctx).conflicts).toBe(0)
  })

  it('imports a hand-written markdown memory without memory_id', () => {
    const { core, scope, root } = setup()
    writeFileSync(
      join(root, 'manual.md'),
      [
        '---',
        'name: "构建命令"',
        'metadata:',
        '  type: "engineering_config"',
        '  category: "engineering_config"',
        '---',
        '',
        '构建命令是 npm run build',
        '',
      ].join('\n'),
      'utf8',
    )
    const imported = core.importMirror(ctx, { scopeIds: [scope.id] })
    expect(imported.imported).toBe(1)
    const memories = core.listMemories(ctx, { scopeIds: [scope.id], status: 'active' })
    expect(memories.some((memory) => memory.title === '构建命令')).toBe(true)
  })

  it('moves forgotten mirror files to _trash and records tombstones', () => {
    const { core, scope, view, path, root } = setup()
    core.exportMirror(ctx, scope.id)
    core.forget(ctx, view.id, 'test')
    const exported = core.exportMirror(ctx, scope.id)
    expect(exported.removed).toBe(1)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(join(root, '_trash'))).toBe(true)
    expect(readdirSync(join(root, '_trash')).length).toBe(1)
    const status = core.mirrorStatus(ctx)
    expect(status.tombstones).toBe(1)
  })

  it('marks missing files for review instead of deleting memory', () => {
    const { core, scope, view, path } = setup()
    core.exportMirror(ctx, scope.id)
    rmSync(path)
    const imported = core.importMirror(ctx, { scopeIds: [scope.id] })
    expect(imported.missing).toBe(1)
    expect(core.getMemory(ctx, view.id)?.status).toBe('active')
    expect(core.mirrorStatus(ctx).missing).toBe(1)
  })
})
