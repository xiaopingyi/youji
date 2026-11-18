-- YOUJI Memory Core schema v1
-- 独立 memory.db：scope/anchor/binding/ACL、短期/长期记忆、FTS(trigram)、向量、
-- operation_log、evaluation、mirror、topic_tree/network、task_run/agent_trace、outbox。
-- 与 app.db 不建外键；跨库一致性靠 outbox + 幂等键。

PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS memory_schema_migrations (
  version INTEGER PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- 范围与权限
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_scope (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'user', 'team', 'tenant', 'global')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, agent_id, owner_user_id, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_memory_scope_lookup
  ON memory_scope (tenant_id, agent_id, scope_key);

CREATE TABLE IF NOT EXISTS memory_anchor (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  type TEXT NOT NULL
    CHECK (type IN ('AGENT', 'USER', 'DIR', 'URL', 'CHAT', 'GROUP_CHAT', 'DISCUSSION', 'MEETING', 'CUSTOM')),
  value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, type, value)
);

CREATE TABLE IF NOT EXISTS memory_scope_binding (
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  anchor_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  mirror_path TEXT,
  read_enabled INTEGER NOT NULL DEFAULT 1,
  write_enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, anchor_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_scope_binding_scope
  ON memory_scope_binding (scope_id);

CREATE TABLE IF NOT EXISTS memory_acl (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('scope', 'memory', 'mirror')),
  resource_id TEXT NOT NULL,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'team', 'tenant', 'agent')),
  subject_id TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('read', 'write', 'admin')),
  created_at TEXT NOT NULL,
  UNIQUE (resource_type, resource_id, subject_type, subject_id, permission)
);
CREATE INDEX IF NOT EXISTS idx_memory_acl_subject
  ON memory_acl (subject_type, subject_id);

-- ---------------------------------------------------------------------------
-- 短期记忆（任务总结）：只存摘要与 transcript 指针，不复制完整对话
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS short_term_memory (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  session_ref TEXT,
  run_ref TEXT,
  category TEXT NOT NULL DEFAULT 'task_summary',
  title TEXT NOT NULL,
  digest TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  completeness REAL NOT NULL DEFAULT 0,
  keywords TEXT,
  transcript_ref TEXT,
  transcript_start_ref TEXT,
  transcript_end_ref TEXT,
  event_start INTEGER,
  event_end INTEGER,
  task_started_at TEXT,
  task_finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'forgotten')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  legacy_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_short_term_run
  ON short_term_memory (tenant_id, agent_id, scope_id, run_ref)
  WHERE run_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_short_term_scope
  ON short_term_memory (tenant_id, agent_id, scope_id, status, created_at);

CREATE VIRTUAL TABLE IF NOT EXISTS short_term_memory_fts USING fts5(
  memory_id UNINDEXED,
  title,
  keywords,
  digest,
  summary,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS short_term_memory_vec (
  memory_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  embedding TEXT NOT NULL,
  embedding_model TEXT,
  dim INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_short_term_vec_scope
  ON short_term_memory_vec (tenant_id, agent_id, scope_id);

-- ---------------------------------------------------------------------------
-- 长期记忆：正文按 revision 不可变追加
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS long_term_memory (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  category TEXT NOT NULL DEFAULT 'fact',
  title TEXT NOT NULL,
  entity TEXT,
  predicate TEXT,
  environment_key TEXT,
  identity_key TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'conflict', 'forgotten')),
  quality_score REAL NOT NULL DEFAULT 3,
  timeliness_time TEXT,
  retention_score REAL NOT NULL DEFAULT 1,
  forget_count INTEGER NOT NULL DEFAULT 0,
  usage_scenario TEXT,
  keywords TEXT,
  source TEXT,
  source_level TEXT NOT NULL DEFAULT 'user_confirmed'
    CHECK (source_level IN ('user_confirmed', 'tool_verified', 'assistant_inferred', 'legacy')),
  current_revision_id TEXT,
  content_updated_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  legacy_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_long_term_identity
  ON long_term_memory (tenant_id, agent_id, scope_id, identity_key)
  WHERE identity_key IS NOT NULL AND status != 'forgotten';
CREATE INDEX IF NOT EXISTS idx_long_term_scope
  ON long_term_memory (tenant_id, agent_id, scope_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_long_term_legacy
  ON long_term_memory (legacy_id);

CREATE TABLE IF NOT EXISTS long_term_memory_revision (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  revision_no INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  evidence_json TEXT,
  embedding TEXT,
  embedding_model TEXT,
  embedding_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (embedding_status IN ('pending', 'ready', 'failed', 'conflict', 'incompatible')),
  origin TEXT NOT NULL DEFAULT 'manual',
  source_level TEXT NOT NULL DEFAULT 'user_confirmed',
  op_id TEXT,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  UNIQUE (memory_id, revision_no)
);
CREATE INDEX IF NOT EXISTS idx_long_term_revision_memory
  ON long_term_memory_revision (memory_id, revision_no);

CREATE VIRTUAL TABLE IF NOT EXISTS long_term_memory_fts USING fts5(
  memory_id UNINDEXED,
  title,
  content,
  keywords,
  usage_scenario,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS long_term_memory_vec (
  memory_id TEXT NOT NULL,
  embedding_type TEXT NOT NULL DEFAULT 'content',
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  embedding TEXT NOT NULL,
  embedding_model TEXT,
  dim INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (memory_id, embedding_type)
);
CREATE INDEX IF NOT EXISTS idx_long_term_vec_scope
  ON long_term_memory_vec (tenant_id, agent_id, scope_id);

-- 迁移期 embedding 暂存：按 model+dim 分组，不兼容标记重嵌
CREATE TABLE IF NOT EXISTS memory_embedding_staging (
  id TEXT PRIMARY KEY,
  legacy_revision_id TEXT,
  memory_id TEXT,
  memory_kind TEXT NOT NULL CHECK (memory_kind IN ('short_term', 'long_term')),
  model TEXT,
  dim INTEGER,
  embedding TEXT NOT NULL,
  compatible INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- 旧抑制规则保留
CREATE TABLE IF NOT EXISTS memory_suppression (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  memory_id TEXT,
  source_type TEXT,
  source_id TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_suppression_lookup
  ON memory_suppression (tenant_id, scope_id, memory_id, source_type, source_id);

-- ---------------------------------------------------------------------------
-- 类目与规则（配置，不是硬编码）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_category_profile (
  id TEXT PRIMARY KEY,
  agent_type TEXT NOT NULL,
  version TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  group_code TEXT NOT NULL,
  description TEXT,
  extraction_rule TEXT,
  auto_extract INTEGER NOT NULL DEFAULT 0,
  merge_strategy TEXT NOT NULL DEFAULT 'revision',
  singleton INTEGER NOT NULL DEFAULT 0,
  max_chars INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_type, version, code)
);

CREATE TABLE IF NOT EXISTS system_rule (
  id TEXT PRIMARY KEY,
  agent_type TEXT NOT NULL,
  version TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('reflect', 'organize', 'evolve')),
  trigger TEXT,
  prompt_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_type, version, code)
);

-- ---------------------------------------------------------------------------
-- 审计、评估、镜像
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_operation_log (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT,
  memory_id TEXT,
  op_type TEXT NOT NULL
    CHECK (op_type IN ('create', 'modify', 'delete', 'evaluate', 'retrieve', 'import', 'promote', 'conflict', 'mirror')),
  op_source TEXT NOT NULL,
  before_snapshot TEXT,
  after_snapshot TEXT,
  op_detail TEXT,
  cross_refs TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_op_scope
  ON memory_operation_log (tenant_id, agent_id, scope_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_op_memory
  ON memory_operation_log (memory_id, created_at);

CREATE TABLE IF NOT EXISTS memory_evaluation (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  agent_trace_id TEXT,
  relevance REAL,
  adherence REAL,
  quality REAL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_eval_memory
  ON memory_evaluation (memory_id, created_at);

CREATE TABLE IF NOT EXISTS memory_mirror_state (
  memory_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  path TEXT NOT NULL,
  file_hash TEXT,
  db_hash TEXT,
  file_mtime TEXT,
  last_synced_at TEXT,
  direction TEXT NOT NULL DEFAULT 'db_to_md'
    CHECK (direction IN ('db_to_md', 'md_to_db', 'conflict', 'none')),
  conflict_state TEXT NOT NULL DEFAULT 'none'
    CHECK (conflict_state IN ('none', 'conflict', 'missing', 'tombstone'))
);
CREATE INDEX IF NOT EXISTS idx_mirror_state_path ON memory_mirror_state (path);

-- ---------------------------------------------------------------------------
-- 主题树 / 关系图（P2 可先空表）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS topic_tree (
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, scope_id)
);

CREATE TABLE IF NOT EXISTS memory_network (
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, agent_id, scope_id)
);

-- ---------------------------------------------------------------------------
-- 任务调度与执行轨迹
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_run (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_type TEXT NOT NULL CHECK (task_type IN ('reflect', 'organize', 'evolve')),
  task_id TEXT NOT NULL,
  scope_id TEXT,
  last_run_at TEXT,
  lease_until TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, agent_id, task_type, task_id)
);
CREATE INDEX IF NOT EXISTS idx_task_run_due
  ON task_run (status, lease_until);

CREATE TABLE IF NOT EXISTS agent_trace (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('retrieve', 'reflect', 'organize', 'evolve')),
  chat_session_ref TEXT,
  scope_id TEXT,
  triggered_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'done', 'failed')),
  detail_json TEXT
);

-- ---------------------------------------------------------------------------
-- 跨库 outbox（业务 → 记忆事件）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'processing', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_state
  ON memory_outbox (state, available_at);

-- ---------------------------------------------------------------------------
-- 迁移辅助：旧 ID 映射、人工处理队列、租户配额
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_legacy_map (
  legacy_table TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  new_table TEXT NOT NULL,
  new_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (legacy_table, legacy_id)
);

CREATE TABLE IF NOT EXISTS memory_review_queue (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  scope_id TEXT,
  kind TEXT NOT NULL
    CHECK (kind IN ('duplicate', 'conflict', 'orphan', 'no_embedding', 'mirror_conflict',
                    'low_quality', 'stale', 'migration')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'resolved', 'ignored')),
  resolution_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_queue_open
  ON memory_review_queue (tenant_id, status, kind);

CREATE TABLE IF NOT EXISTS memory_tenant_audit (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT,
  op TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_tenant_audit
  ON memory_tenant_audit (tenant_id, created_at);

CREATE TABLE IF NOT EXISTS memory_tenant_quota (
  tenant_id TEXT PRIMARY KEY,
  max_memories INTEGER NOT NULL DEFAULT 100000,
  max_mirror_bytes INTEGER NOT NULL DEFAULT 268435456,
  max_vectors INTEGER NOT NULL DEFAULT 100000,
  reflect_per_hour INTEGER NOT NULL DEFAULT 600,
  updated_at TEXT NOT NULL
);
