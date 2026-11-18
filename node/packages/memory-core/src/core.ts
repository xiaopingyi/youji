import { applyMemorySchema, openMemoryDatabase, type SqliteLike } from './db'
import {
  claimNextTask,
  claimTasksFair,
  enqueueTask,
  requeueTask,
  failTask,
  finishTask,
  getTask,
  listTasks,
  resetStaleTasks,
  skipTask,
} from './jobs'
import {
  addRevisionEvidence,
  applyMemoryEmbedding,
  confirmMemory,
  forgetMemory,
  getLongTermMemory,
  findLongTermByIdentity,
  getMemoryByLegacyId,
  identityKeyOf,
  getMemoryRecord,
  listRevisions,
  listLongTermMemories,
  markMemoriesUsed,
  remember,
  reviseMemory,
  searchLongTermFts,
  type LongTermQuery,
} from './long-term'
import {
  coverageReport,
  dedupeScope,
  evaluateMemory,
  listEvaluations,
  memoryStats,
  queueMissingEmbeddings,
  queueStaleReviews,
  rebuildIndexes,
  staleMemories,
} from './maintain'
import {
  exportScopeMirror,
  importMirror,
  listMirrorStates,
  mirrorStatus,
  resolveMirrorConflict,
  syncMirror,
} from './mirror'
import { logOperation, listOperations } from './oplog'
import { ackOutboxEvent, countPendingOutbox, emitOutboxEvent, failOutboxEvent, pullOutboxEvents, resetStaleOutbox } from './outbox'
import { reflect } from './reflect'
import { retrieve, type RetrievalCacheEntry } from './retrieve'
import { enqueueReview, listReviewQueue, resolveReview } from './review'
import {
  accessibleScopes,
  assertScopeAccess,
  bindScope,
  canAccessScope,
  ensureScope,
  getScope,
  getTenantQuota,
  grantAcl,
  listAcl,
  listBindings,
  listScopes,
  resolveScopeByAnchor,
  revokeAcl,
  setTenantQuota,
  type AclInput,
  type EnsureScopeInput,
} from './scopes'
import { forgetShortTermMemory, getShortTermMemory, listShortTermMemories, writeTaskSummary } from './short-term'
import { getMemoryNetwork, getTopicTree, rebuildTopics } from './topics'
import { cleanupOrphans, deleteTenantMemory, exportTenant, listTenantAudit } from './tenant'
import type {
  AnchorType,
  LongTermMemoryView,
  MemoryContext,
  OperationType,
  ReflectInput,
  ReflectResult,
  RetrieveResult,
  ReviewKind,
  ScopeBindingInput,
  ShortTermMemoryRow,
  TaskType,
} from './types'

export interface MemoryCoreOptions {
  /** 默认镜像根目录；不配置时使用 binding.mirror_path。 */
  defaultMirrorRoot?: string | null
}

export class MemoryCore {
  readonly sqlite: SqliteLike
  readonly path: string
  readonly defaultMirrorRoot: string | null
  private recallCache = new Map<string, RetrievalCacheEntry>()

  constructor(sqlite: SqliteLike, path = ':memory:', options: MemoryCoreOptions = {}) {
    applyMemorySchema(sqlite, path)
    this.sqlite = sqlite
    this.path = path
    this.defaultMirrorRoot = options.defaultMirrorRoot ?? null
  }

  static open(path: string, options: MemoryCoreOptions = {}): MemoryCore {
    const handle = openMemoryDatabase(path)
    return new MemoryCore(handle.sqlite, handle.path, options)
  }

  close(): void {
    this.sqlite.close()
  }

  private invalidate(): void {
    this.recallCache.clear()
  }

  ensureScope(ctx: MemoryContext, input: EnsureScopeInput) {
    return ensureScope(this.sqlite, ctx, input)
  }
  getScope(ctx: MemoryContext, scopeId: string) {
    return getScope(this.sqlite, ctx, scopeId)
  }
  listScopes(ctx: MemoryContext) {
    return listScopes(this.sqlite, ctx)
  }
  bindScope(ctx: MemoryContext, input: ScopeBindingInput) {
    return bindScope(this.sqlite, ctx, input)
  }
  resolveScope(ctx: MemoryContext, type: AnchorType, value: string) {
    return resolveScopeByAnchor(this.sqlite, ctx, type, value)
  }
  listBindings(ctx: MemoryContext) {
    return listBindings(this.sqlite, ctx)
  }
  accessibleScopes(ctx: MemoryContext, scopeIds: string[] = []) {
    return accessibleScopes(this.sqlite, ctx, scopeIds)
  }
  canAccess(ctx: MemoryContext, scopeId: string, permission: 'read' | 'write' | 'admin' = 'read') {
    const scope = getScope(this.sqlite, ctx, scopeId)
    return scope ? canAccessScope(this.sqlite, ctx, scope, permission) : false
  }
  assertScope(ctx: MemoryContext, scopeId: string, permission: 'read' | 'write' | 'admin' = 'read') {
    return assertScopeAccess(this.sqlite, ctx, scopeId, permission)
  }
  grantAcl(ctx: MemoryContext, input: AclInput) {
    return grantAcl(this.sqlite, ctx, input)
  }
  revokeAcl(ctx: MemoryContext, input: Omit<AclInput, 'resourceType'> & { resourceType?: string }) {
    return revokeAcl(this.sqlite, ctx, input)
  }
  listAcl(ctx: MemoryContext, resourceId?: string) {
    return listAcl(this.sqlite, ctx, resourceId)
  }
  getQuota(tenantId: string) {
    return getTenantQuota(this.sqlite, tenantId)
  }
  setQuota(tenantId: string, quota: Parameters<typeof setTenantQuota>[2]) {
    return setTenantQuota(this.sqlite, tenantId, quota)
  }

  remember(ctx: MemoryContext, input: Parameters<typeof remember>[2]): LongTermMemoryView {
    const view = remember(this.sqlite, ctx, input)
    this.invalidate()
    return view
  }
  revise(ctx: MemoryContext, memoryId: string, input: Parameters<typeof reviseMemory>[3]) {
    const view = reviseMemory(this.sqlite, ctx, memoryId, input)
    this.invalidate()
    return view
  }
  confirm(ctx: MemoryContext, memoryId: string, revisionId?: string | null) {
    const view = confirmMemory(this.sqlite, ctx, memoryId, revisionId)
    this.invalidate()
    return view
  }
  forget(ctx: MemoryContext, memoryId: string, reason?: string) {
    const view = forgetMemory(this.sqlite, ctx, memoryId, reason)
    this.invalidate()
    return view
  }
  getMemory(ctx: MemoryContext, memoryId: string, options: { now?: string } = {}) {
    return getLongTermMemory(this.sqlite, ctx, memoryId, options)
  }
  getMemoryRecord(ctx: MemoryContext, memoryId: string) {
    return getMemoryRecord(this.sqlite, ctx, memoryId)
  }
  /** 按身份查未遗忘的长期记忆（环境 + 对象 + 属性，缺省时按标题）。 */
  findByIdentity(
    ctx: MemoryContext,
    scopeId: string,
    identity: Parameters<typeof identityKeyOf>[0],
  ) {
    return findLongTermByIdentity(this.sqlite, ctx, scopeId, identityKeyOf(identity))
  }

  getMemoryByLegacyId(ctx: MemoryContext, legacyId: string) {
    return getMemoryByLegacyId(this.sqlite, ctx, legacyId)
  }
  listMemories(ctx: MemoryContext, options: LongTermQuery = {}) {
    return listLongTermMemories(this.sqlite, ctx, options)
  }
  listRevisions(ctx: MemoryContext, memoryId: string) {
    return listRevisions(this.sqlite, ctx, memoryId)
  }
  addEvidence(ctx: MemoryContext, memoryId: string, evidence: Parameters<typeof addRevisionEvidence>[3]) {
    return addRevisionEvidence(this.sqlite, ctx, memoryId, evidence)
  }
  searchFts(ctx: MemoryContext, scopeIds: string[], query: string, limit = 50) {
    return searchLongTermFts(this.sqlite, ctx, scopeIds, query, limit)
  }
  markUsed(ctx: MemoryContext, ids: string[], now?: string) {
    return markMemoriesUsed(this.sqlite, ctx, ids, now)
  }

  writeSummary(ctx: MemoryContext, input: Parameters<typeof writeTaskSummary>[2]) {
    const row = writeTaskSummary(this.sqlite, ctx, input)
    this.invalidate()
    return row
  }
  listShortTerm(ctx: MemoryContext, options: Parameters<typeof listShortTermMemories>[2] = {}) {
    return listShortTermMemories(this.sqlite, ctx, options)
  }
  getShortTerm(ctx: MemoryContext, id: string): ShortTermMemoryRow | null {
    return getShortTermMemory(this.sqlite, ctx, id)
  }
  forgetShortTerm(ctx: MemoryContext, id: string, reason?: string) {
    const row = forgetShortTermMemory(this.sqlite, ctx, id, reason)
    this.invalidate()
    return row
  }

  retrieve(ctx: MemoryContext, input: Parameters<typeof retrieve>[2]): RetrieveResult {
    return retrieve(this.sqlite, ctx, input, { cache: this.recallCache })
  }
  reflect(ctx: MemoryContext, input: ReflectInput): ReflectResult {
    const result = reflect(this.sqlite, ctx, input)
    this.invalidate()
    return result
  }

  evaluate(ctx: MemoryContext, input: Parameters<typeof evaluateMemory>[2]) {
    const result = evaluateMemory(this.sqlite, ctx, input)
    this.invalidate()
    return result
  }
  listEvaluations(
    ctx: MemoryContext,
    options: { memoryId?: string | null; limit?: number } = {},
  ): Array<Record<string, unknown>> {
    return listEvaluations(this.sqlite, ctx, options)
  }
  dedupe(ctx: MemoryContext, scopeId: string) {
    const result = dedupeScope(this.sqlite, ctx, scopeId)
    this.invalidate()
    return result
  }
  stale(ctx: MemoryContext, limit = 50) {
    return staleMemories(this.sqlite, ctx, limit)
  }
  queueStale(ctx: MemoryContext) {
    return queueStaleReviews(this.sqlite, ctx)
  }
  queueMissingEmbeddings(ctx: MemoryContext, limit = 100) {
    return queueMissingEmbeddings(this.sqlite, ctx, limit)
  }
  applyEmbedding(ctx: MemoryContext, memoryId: string, embedding: number[], model: string | null) {
    const view = applyMemoryEmbedding(this.sqlite, ctx, memoryId, embedding, model)
    this.invalidate()
    return view
  }
  coverage(ctx: MemoryContext) {
    return coverageReport(this.sqlite, ctx)
  }
  rebuildIndexes(ctx: MemoryContext) {
    return rebuildIndexes(this.sqlite, ctx)
  }
  stats(ctx: MemoryContext) {
    return memoryStats(this.sqlite, ctx)
  }

  exportMirror(ctx: MemoryContext, scopeId: string, options: { now?: string } = {}) {
    return exportScopeMirror(this.sqlite, ctx, scopeId, {
      defaultRoot: this.defaultMirrorRoot,
      ...options,
    })
  }
  importMirror(
    ctx: MemoryContext,
    options: { scopeIds?: string[]; dryRun?: boolean; allowCreate?: boolean; now?: string } = {},
  ) {
    const result = importMirror(this.sqlite, ctx, {
      ...options,
      defaultRoot: this.defaultMirrorRoot,
    })
    this.invalidate()
    return result
  }
  syncMirror(ctx: MemoryContext, options: { scopeIds?: string[]; now?: string } = {}) {
    const result = syncMirror(this.sqlite, ctx, {
      ...options,
      defaultRoot: this.defaultMirrorRoot,
    })
    this.invalidate()
    return result
  }
  mirrorStatus(ctx: MemoryContext) {
    return mirrorStatus(this.sqlite, ctx)
  }
  resolveMirrorConflict(ctx: MemoryContext, memoryId: string, choose: 'db' | 'md') {
    const result = resolveMirrorConflict(this.sqlite, ctx, memoryId, choose)
    this.invalidate()
    return result
  }
  listMirrorStates(ctx: MemoryContext, limit = 100) {
    return listMirrorStates(this.sqlite, ctx, limit)
  }

  log(ctx: MemoryContext, input: Parameters<typeof logOperation>[2]) {
    return logOperation(this.sqlite, ctx, input)
  }
  listOperations(
    ctx: MemoryContext,
    options: { scopeId?: string | null; memoryId?: string | null; opType?: OperationType; limit?: number; offset?: number } = {},
  ) {
    return listOperations(this.sqlite, ctx, options)
  }

  enqueueReview(ctx: MemoryContext, input: Parameters<typeof enqueueReview>[2]) {
    return enqueueReview(this.sqlite, ctx, input)
  }
  listReviews(ctx: MemoryContext, options: { status?: 'open' | 'resolved' | 'ignored' | 'all'; kind?: ReviewKind; limit?: number } = {}) {
    return listReviewQueue(this.sqlite, ctx, options)
  }
  resolveReview(ctx: MemoryContext, id: string, resolution: Record<string, unknown>, status: 'resolved' | 'ignored' = 'resolved') {
    return resolveReview(this.sqlite, ctx, id, resolution, status)
  }

  enqueueTask(ctx: MemoryContext, input: { taskType: TaskType; taskId: string; scopeId?: string | null }) {
    return enqueueTask(this.sqlite, ctx, input)
  }
  requeueTask(ctx: MemoryContext, input: { taskType: TaskType; taskId: string; scopeId?: string | null }) {
    requeueTask(this.sqlite, ctx, input)
  }
  getTask(ctx: MemoryContext, taskType: TaskType, taskId: string) {
    return getTask(this.sqlite, ctx, taskType, taskId)
  }
  claimTask(options: Parameters<typeof claimNextTask>[1] = {}) {
    return claimNextTask(this.sqlite, options)
  }
  claimTasksFair(count: number, options: Parameters<typeof claimTasksFair>[2] = {}) {
    return claimTasksFair(this.sqlite, count, options)
  }
  finishTask(id: string) {
    finishTask(this.sqlite, id)
  }
  skipTask(id: string, reason: string) {
    skipTask(this.sqlite, id, reason)
  }
  failTask(id: string, error: string) {
    failTask(this.sqlite, id, error)
  }
  resetStaleTasks(olderThanMinutes = 10) {
    return resetStaleTasks(this.sqlite, olderThanMinutes)
  }
  listTasks(ctx: MemoryContext, options: Parameters<typeof listTasks>[2] = {}) {
    return listTasks(this.sqlite, ctx, options)
  }

  emitEvent(ctx: MemoryContext, input: Parameters<typeof emitOutboxEvent>[2]) {
    return emitOutboxEvent(this.sqlite, ctx, input)
  }
  pullEvents(limit = 20) {
    return pullOutboxEvents(this.sqlite, limit)
  }
  ackEvent(id: number) {
    ackOutboxEvent(this.sqlite, id)
  }
  failEvent(id: number, error: string, retryDelaySeconds?: number) {
    failOutboxEvent(this.sqlite, id, error, retryDelaySeconds)
  }
  resetStaleEvents(olderThanMinutes = 10) {
    return resetStaleOutbox(this.sqlite, olderThanMinutes)
  }
  pendingEvents(ctx?: MemoryContext) {
    return countPendingOutbox(this.sqlite, ctx)
  }

  topicTree(ctx: MemoryContext, scopeId: string) {
    return getTopicTree(this.sqlite, ctx, scopeId)
  }
  network(ctx: MemoryContext, scopeId: string) {
    return getMemoryNetwork(this.sqlite, ctx, scopeId)
  }
  rebuildTopics(ctx: MemoryContext, scopeId: string) {
    return rebuildTopics(this.sqlite, ctx, scopeId)
  }

  exportTenant(ctx: MemoryContext) {
    return exportTenant(this.sqlite, ctx)
  }
  deleteTenant(ctx: MemoryContext, confirmTenantId: string) {
    const result = deleteTenantMemory(this.sqlite, ctx, { confirmTenantId })
    this.invalidate()
    return result
  }
  listTenantAudit(ctx: MemoryContext, limit = 50) {
    return listTenantAudit(this.sqlite, ctx, limit)
  }
  cleanupOrphans(ctx: MemoryContext) {
    return cleanupOrphans(this.sqlite, ctx)
  }
}
