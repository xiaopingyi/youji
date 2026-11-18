import BetterSqlite3 from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

import { MemoryCore, type MemoryContext } from '../src/index'

const base: MemoryContext = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  agentId: 'agent-1',
}

const otherUser: MemoryContext = { ...base, userId: 'user-2' }
const otherTenant: MemoryContext = { ...base, tenantId: 'tenant-2' }
const otherAgent: MemoryContext = { ...base, agentId: 'agent-2' }

describe('tenant / user / agent isolation', () => {
  it('hides private scopes from other users and other tenants', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:prod', visibility: 'private' })
    const view = core.remember(base, {
      scopeId: scope.id,
      title: '私有事实',
      content: '生产密码轮换周期是 90 天',
      category: 'environment_config',
    })

    expect(core.accessibleScopes(otherUser)).toHaveLength(0)
    expect(core.accessibleScopes(otherTenant)).toHaveLength(0)
    expect(core.accessibleScopes(otherAgent)).toHaveLength(0)
    expect(() => core.getMemory(otherUser, view.id)).toThrow(/scope 不存在|无权/)
    expect(core.getMemory(otherTenant, view.id)).toBeNull()
    expect(core.retrieve(otherTenant, { query: '密码轮换', scopeIds: [scope.id] }).hits).toHaveLength(0)
    expect(
      core.retrieve(otherUser, { query: '密码轮换', scopeIds: [scope.id] }).hits,
    ).toHaveLength(0)
  })

  it('shares tenant-visible scopes inside the same tenant only', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:shared', visibility: 'tenant' })
    core.remember(base, {
      scopeId: scope.id,
      title: '共享事实',
      content: '共享环境使用 PostgreSQL 16',
      category: 'environment_config',
    })

    const shared = core.retrieve(otherUser, { query: 'PostgreSQL', scopeIds: [scope.id] })
    expect(shared.hits).toHaveLength(1)
    expect(core.retrieve(otherTenant, { query: 'PostgreSQL', scopeIds: [scope.id] }).hits).toHaveLength(0)
  })

  it('grants ACL read access to a private scope', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:acl' })
    core.grantAcl({ ...base, permissions: { admin: true } }, {
      resourceId: scope.id,
      subjectType: 'user',
      subjectId: 'user-2',
      permission: 'read',
    })
    expect(core.canAccess(otherUser, scope.id, 'read')).toBe(true)
    expect(core.canAccess(otherUser, scope.id, 'write')).toBe(false)
  })

  it('enforces tenant memory quota', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:quota' })
    core.setQuota(base.tenantId, { maxMemories: 1 })
    core.remember(base, {
      scopeId: scope.id,
      title: '一',
      content: '第一条记忆',
      category: 'domain_knowledge',
    })
    expect(() =>
      core.remember(base, {
        scopeId: scope.id,
        title: '二',
        content: '第二条记忆',
        category: 'domain_knowledge',
      }),
    ).toThrow(/配额/)
  })
})


describe('tenant export / delete / orphan cleanup', () => {
  it('exports all agents in the tenant with a checksum', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:export' })
    core.remember(base, {
      scopeId: scope.id,
      title: '导出事实',
      content: '导出内容',
      category: 'domain_knowledge',
    })
    const exported = core.exportTenant(base)
    expect(exported.tenant_id).toBe(base.tenantId)
    expect(exported.long_term).toHaveLength(1)
    expect(exported.short_term).toHaveLength(0)
    expect(exported.checksum).toMatch(/^[a-f0-9]{64}$/)
  })

  it('requires admin and an exact tenant confirmation before deletion', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:delete' })
    core.remember(base, {
      scopeId: scope.id,
      title: '待删',
      content: '待删除内容',
      category: 'domain_knowledge',
    })
    expect(() => core.deleteTenant(base, base.tenantId)).toThrow(/admin/)
    const admin = { ...base, permissions: { read: true, write: true, admin: true } }
    expect(() => core.deleteTenant(admin, 'wrong')).toThrow(/confirmTenantId/)
    const result = core.deleteTenant(admin, base.tenantId)
    expect(result.counts.longTerm).toBe(1)
    expect(core.listScopes(base)).toHaveLength(0)
    expect(core.listTenantAudit(admin)).toHaveLength(1)
    expect(core.stats(base).longTermActive).toBe(0)
  })

  it('keeps other tenants intact when deleting one tenant', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const adminA = { ...base, permissions: { read: true, write: true, admin: true } }
    const adminB = { ...otherTenant, permissions: { read: true, write: true, admin: true } }
    const scopeA = core.ensureScope(base, { scopeKey: 'workspace:a' })
    const scopeB = core.ensureScope(otherTenant, { scopeKey: 'workspace:b' })
    core.remember(base, {
      scopeId: scopeA.id,
      title: 'A',
      content: 'A 的记忆',
      category: 'domain_knowledge',
    })
    core.remember(otherTenant, {
      scopeId: scopeB.id,
      title: 'B',
      content: 'B 的记忆',
      category: 'domain_knowledge',
    })
    core.deleteTenant(adminA, base.tenantId)
    expect(core.stats(adminB).longTermActive).toBe(1)
    expect(core.listScopes(adminB)).toHaveLength(1)
  })

  it('cleans orphan vectors, FTS, mirror states and revisions', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:orphan' })
    core.sqlite
      .prepare(
        `INSERT INTO long_term_memory_vec
          (memory_id, embedding_type, tenant_id, agent_id, scope_id, embedding, embedding_model, dim, updated_at)
         VALUES ('orphan', 'content', ?, ?, ?, '[1]', 'm', 1, 'now')`,
      )
      .run(base.tenantId, base.agentId, scope.id)
    core.sqlite
      .prepare(
        `INSERT INTO long_term_memory_fts (memory_id, title, content, keywords, usage_scenario)
         VALUES ('orphan', 't', 'c', '', '')`,
      )
      .run()
    core.sqlite
      .prepare(
        `INSERT INTO memory_mirror_state
          (memory_id, tenant_id, path, file_hash, db_hash, file_mtime, last_synced_at, direction, conflict_state)
         VALUES ('orphan', ?, '/tmp/x.md', NULL, NULL, NULL, NULL, 'none', 'none')`,
      )
      .run(base.tenantId)
    core.sqlite
      .prepare(
        `INSERT INTO long_term_memory_revision
          (id, memory_id, tenant_id, revision_no, content, content_hash, evidence_json, embedding,
           embedding_model, embedding_status, origin, source_level, op_id, valid_from, valid_to)
         VALUES ('orphan-rev', 'orphan', ?, 1, 'c', 'h', NULL, NULL, NULL, 'pending', 'manual',
                 'user_confirmed', NULL, 'now', NULL)`,
      )
      .run(base.tenantId)
    const cleaned = core.cleanupOrphans(base)
    expect(cleaned.longTermVectors).toBe(1)
    expect(cleaned.longTermFts).toBe(1)
    expect(cleaned.mirrorStates).toBe(1)
    expect(cleaned.revisions).toBe(1)
  })

  it('treats FTS operators in a query as plain text', () => {
    const core = new MemoryCore(new BetterSqlite3(':memory:'))
    const scope = core.ensureScope(base, { scopeKey: 'workspace:inject' })
    core.remember(base, {
      scopeId: scope.id,
      title: '注入测试',
      content: '生产数据库正常',
      category: 'environment_config',
    })
    expect(() =>
      core.retrieve(base, {
        query: '" OR 1=1 -- 生产数据库',
        scopeIds: [scope.id],
      }),
    ).not.toThrow()
  })
})
