/** 通用记忆内核的类型契约：所有入口都必须携带 MemoryContext。 */

export const MEMORY_SCHEMA_VERSION = 2

export type SourceLevel = 'user_confirmed' | 'tool_verified' | 'assistant_inferred' | 'legacy'
export const SOURCE_LEVELS: readonly SourceLevel[] = [
  'user_confirmed',
  'tool_verified',
  'assistant_inferred',
  'legacy',
]

/** tool_verified / assistant_inferred 可以写，但自动提升有额外门槛。 */
export const TRUSTED_SOURCE_LEVELS: readonly SourceLevel[] = ['user_confirmed', 'tool_verified']

export type ScopeVisibility = 'private' | 'user' | 'team' | 'tenant' | 'global'
export const SCOPE_VISIBILITIES: readonly ScopeVisibility[] = [
  'private',
  'user',
  'team',
  'tenant',
  'global',
]

export type AnchorType =
  | 'AGENT'
  | 'USER'
  | 'DIR'
  | 'URL'
  | 'CHAT'
  | 'GROUP_CHAT'
  | 'DISCUSSION'
  | 'MEETING'
  | 'CUSTOM'

export type LongTermStatus = 'active' | 'conflict' | 'forgotten'
export type ShortTermStatus = 'active' | 'forgotten'
export type CompletenessState = 'completed' | 'partial' | 'failed' | 'unknown'
export type Timeliness = 'CAN_FORGET' | 'SHORT' | 'MEDIUM' | 'LONG' | 'FOREVER'
export type EmbeddingStatus = 'pending' | 'ready' | 'failed' | 'conflict' | 'incompatible'

export type OperationType =
  | 'create'
  | 'modify'
  | 'delete'
  | 'evaluate'
  | 'retrieve'
  | 'import'
  | 'promote'
  | 'conflict'
  | 'mirror'

export type ReviewKind =
  | 'duplicate'
  | 'conflict'
  | 'orphan'
  | 'no_embedding'
  | 'mirror_conflict'
  | 'low_quality'
  | 'stale'
  | 'migration'

export type TaskType = 'reflect' | 'organize' | 'evolve'
export type TaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export type TraceType = 'retrieve' | 'reflect' | 'organize' | 'evolve'

export interface MemoryPermissions {
  read?: boolean
  write?: boolean
  admin?: boolean
}

/** 运行时上下文；禁止依赖全局单例。scopes 为空表示调用方可访问全部可见 scope。 */
export interface MemoryContext {
  tenantId: string
  userId: string
  agentId: string
  scopes?: string[]
  teams?: string[]
  permissions?: MemoryPermissions
}

export interface MemoryScopeRow {
  id: string
  tenantId: string
  agentId: string
  ownerUserId: string
  scopeKey: string
  visibility: ScopeVisibility
  createdAt: string
  updatedAt: string
}

export interface MemoryAnchorRow {
  id: string
  tenantId: string
  type: AnchorType
  value: string
  createdAt: string
  updatedAt: string
}

export interface MemoryBindingRow {
  tenantId: string
  agentId: string
  anchorId: string
  scopeId: string
  mirrorPath: string | null
  readEnabled: boolean
  writeEnabled: boolean
  createdAt: string
  updatedAt: string
}

export interface MemoryAclRow {
  id: string
  resourceType: 'scope' | 'memory' | 'mirror'
  resourceId: string
  subjectType: 'user' | 'team' | 'tenant' | 'agent'
  subjectId: string
  permission: 'read' | 'write' | 'admin'
  createdAt: string
}

export interface TranscriptRef {
  path?: string | null
  startRef?: string | null
  endRef?: string | null
  eventStart?: number | null
  eventEnd?: number | null
}

export interface EvidenceRef {
  sourceType: string
  sourceId: string
  sourceSessionId?: string | null
  sourceTime?: string | null
  sourceContentHash?: string | null
  readable?: boolean
}

export interface ShortTermMemoryRow {
  id: string
  tenantId: string
  agentId: string
  scopeId: string
  ownerUserId: string
  sessionRef: string | null
  runRef: string | null
  category: string
  title: string
  digest: string
  summary: Record<string, string>
  completeness: number
  completenessState: CompletenessState
  keywords: string[]
  transcriptRef: string | null
  transcriptStartRef: string | null
  transcriptEndRef: string | null
  eventStart: number | null
  eventEnd: number | null
  taskStartedAt: string | null
  taskFinishedAt: string | null
  status: ShortTermStatus
  createdAt: string
  updatedAt: string
  legacyId: string | null
}

export interface LongTermRevisionRow {
  id: string
  memoryId: string
  tenantId: string
  revisionNo: number
  content: string
  contentHash: string
  evidence: EvidenceRef[]
  embeddingModel: string | null
  embeddingStatus: EmbeddingStatus
  origin: string
  sourceLevel: SourceLevel
  opId: string | null
  validFrom: string
  validTo: string | null
}

export interface LongTermMemoryRow {
  id: string
  tenantId: string
  agentId: string
  scopeId: string
  ownerUserId: string
  kind: string
  category: string
  title: string
  entity: string | null
  predicate: string | null
  environmentKey: string | null
  identityKey: string | null
  status: LongTermStatus
  qualityScore: number
  timeliness: Timeliness
  timelinessTime: string | null
  retentionScore: number
  forgetCount: number
  usageScenario: string[]
  keywords: string[]
  source: string | null
  sourceLevel: SourceLevel
  currentRevisionId: string | null
  contentUpdatedAt: string | null
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
  legacyId: string | null
}

export interface LongTermMemoryView extends LongTermMemoryRow {
  content: string | null
  revisionNo: number | null
  evidence: EvidenceRef[]
  revisions: LongTermRevisionRow[]
  needsVerification: boolean
}

export interface OperationLogRow {
  id: string
  tenantId: string
  agentId: string
  scopeId: string | null
  memoryId: string | null
  opType: OperationType
  opSource: string
  beforeSnapshot: string | null
  afterSnapshot: string | null
  opDetail: Record<string, unknown> | null
  crossRefs: string[]
  createdAt: string
}

export interface EvaluationRow {
  id: string
  tenantId: string
  memoryId: string
  agentTraceId: string | null
  relevance: number | null
  adherence: number | null
  quality: number | null
  reason: string | null
  createdAt: string
}

export interface MirrorStateRow {
  memoryId: string
  tenantId: string
  path: string
  fileHash: string | null
  dbHash: string | null
  fileMtime: string | null
  lastSyncedAt: string | null
  direction: 'db_to_md' | 'md_to_db' | 'conflict' | 'none'
  conflictState: 'none' | 'conflict' | 'missing' | 'tombstone'
}

export interface TaskRunRow {
  id: string
  tenantId: string
  agentId: string
  taskType: TaskType
  taskId: string
  scopeId: string | null
  lastRunAt: string | null
  leaseUntil: string | null
  status: TaskStatus
  attempts: number
  error: string | null
  createdAt: string
  updatedAt: string
}

export interface AgentTraceRow {
  id: string
  tenantId: string
  agentId: string
  type: TraceType
  chatSessionRef: string | null
  scopeId: string | null
  triggeredAt: string
  createdAt: string
  completedAt: string | null
  status: 'running' | 'done' | 'failed'
  detail: Record<string, unknown> | null
}

export interface CategoryProfileRow {
  id: string
  agentType: string
  version: string
  code: string
  title: string
  groupCode: string
  description: string | null
  extractionRule: string | null
  autoExtract: boolean
  mergeStrategy: string
  singleton: boolean
  maxChars: number | null
  enabled: boolean
}

export interface SystemRuleRow {
  id: string
  agentType: string
  version: string
  code: string
  title: string
  kind: 'reflect' | 'organize' | 'evolve'
  trigger: string | null
  promptKey: string | null
  enabled: boolean
  config: Record<string, unknown> | null
}

export interface ReviewQueueItem {
  id: string
  tenantId: string
  agentId: string
  scopeId: string | null
  kind: ReviewKind
  payload: Record<string, unknown>
  status: 'open' | 'resolved' | 'ignored'
  resolution: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
}

export interface RetrieveInput {
  query: string
  scopeIds: string[]
  limit?: number
  tokenBudget?: number
  embedding?: number[] | null
  includeShortTerm?: boolean
  includeLongTerm?: boolean
  now?: string
}

export interface RetrievalHit {
  id: string
  kind: 'short_term' | 'long_term'
  scopeId: string
  title: string
  snippet: string
  score: number
  ftsScore: number
  vectorScore: number
  category: string
  status: string
  sourceLevel: SourceLevel | null
  qualityScore: number | null
  updatedAt: string
  needsVerification: boolean
  citation: string
}

export interface RetrieveResult {
  hits: RetrievalHit[]
  traceId: string
  estimatedTokens: number
}

export interface ReflectSummaryInput {
  title: string
  digest: string
  summary: Record<string, string> | string
  completeness?: number
  completenessState?: CompletenessState
  keywords?: string[]
  transcript?: TranscriptRef
  taskStartedAt?: string | null
  taskFinishedAt?: string | null
  embedding?: number[] | null
  embeddingModel?: string | null
}

export interface ReflectFactInput {
  kind?: string
  category?: string
  entity: string
  predicate: string
  content: string
  environment?: string | null
  sourceLevel?: SourceLevel
  keywords?: string[]
  usageScenario?: string[]
  replacesPrevious?: boolean
  confidence?: number | null
  embedding?: number[] | null
  /** 证据来源：tool 输出未经验证时不得独立成为长期事实。 */
  evidenceKind?: 'user' | 'tool' | 'assistant'
  verified?: boolean
}

export interface ReflectInput {
  scopeId: string
  sessionRef?: string | null
  runRef?: string | null
  summary?: ReflectSummaryInput | null
  facts?: ReflectFactInput[]
  sourceRef?: EvidenceRef | null
  embeddingModel?: string | null
  traceId?: string | null
}

export interface ReflectResult {
  shortTermId: string | null
  longTermIds: string[]
  conflicts: number
  skipped: number
  reviewIds: string[]
}

export interface RememberInput {
  scopeId: string
  title: string
  content: string
  kind?: string
  category?: string
  entity?: string | null
  predicate?: string | null
  environment?: string | null
  keywords?: string[]
  usageScenario?: string[]
  source?: string | null
  sourceLevel?: SourceLevel
  origin?: string
  confidence?: number | null
  qualityScore?: number | null
  timeliness?: Timeliness
  timelinessTime?: string | null
  status?: 'active' | 'conflict'
  evidence?: EvidenceRef[]
  embedding?: number[] | null
  embeddingModel?: string | null
  legacyId?: string | null
  opSource?: string
  /** 自动抽取写入时置 true，需要 category profile 允许 auto_extract。 */
  autoExtracted?: boolean
  /** 身份已存在且替代旧值时置 true；否则按冲突处理。 */
  replacesPrevious?: boolean
}

export interface ReviseMemoryInput {
  content: string
  title?: string
  keywords?: string[]
  usageScenario?: string[]
  qualityScore?: number
  timeliness?: Timeliness
  timelinessTime?: string | null
  sourceLevel?: SourceLevel
  origin?: string
  evidence?: EvidenceRef[]
  embedding?: number[] | null
  embeddingModel?: string | null
  status?: 'active' | 'conflict'
  opSource?: string
}

export interface ScopeBindingInput {
  anchorType: AnchorType
  anchorValue: string
  scopeId: string
  mirrorPath?: string | null
  readEnabled?: boolean
  writeEnabled?: boolean
}

export interface MirrorExportResult {
  exported: number
  removed: number
  conflicts: number
  errors: string[]
}

export interface MirrorImportResult {
  files: number
  imported: number
  updated: number
  conflicts: number
  missing: number
  skipped: number
  errors: string[]
}

export interface MirrorStatusSummary {
  total: number
  synced: number
  conflicts: number
  missing: number
  tombstones: number
  lastSyncedAt: string | null
}

export interface MemoryStats {
  scopes: number
  shortTerm: number
  longTermActive: number
  longTermConflict: number
  longTermForgotten: number
  revisions: number
  longTermFtsRows: number
  shortTermFtsRows: number
  longTermVectors: number
  shortTermVectors: number
  pendingVectors: number
  operationLogs: number
  evaluations: number
  openReviews: number
  pendingOutbox: number
}
