-- Memory Core schema v2（语义对齐 Qoder）
-- 在 v1 基础上增量迁移；幂等执行由 node/packages/memory-core/src/db.ts 负责。
--
-- 1) 短期记忆 complete_state：Qoder 使用枚举 completed/partial/failed/unknown，
--    数值 completeness 保留为派生展示，不删除。
-- 2) 长期记忆 timeliness：有效期档位；timeliness_time 语义改为「到期时间」，
--    到期不删除记忆，只在召回时标记需核实；内容变更时重新起算。

ALTER TABLE short_term_memory
  ADD COLUMN completeness_state TEXT NOT NULL DEFAULT 'unknown'
  CHECK (completeness_state IN ('completed', 'partial', 'failed', 'unknown'));

ALTER TABLE long_term_memory
  ADD COLUMN timeliness TEXT NOT NULL DEFAULT 'CAN_FORGET'
  CHECK (timeliness IN ('CAN_FORGET', 'SHORT', 'MEDIUM', 'LONG', 'FOREVER'));

-- 旧行按数值派生一次；legacy 迁移显式写 unknown 的不会被覆盖。
UPDATE short_term_memory SET completeness_state = CASE
  WHEN completeness >= 0.99 THEN 'completed'
  WHEN completeness > 0 THEN 'partial'
  ELSE 'unknown'
END
WHERE completeness_state = 'unknown' AND completeness > 0;

-- 已有 agent profile 同步切到 Qoder 口径：只有 fact 自动抽取。
UPDATE memory_category_profile SET
  auto_extract = CASE WHEN group_code = 'fact' THEN 1 ELSE 0 END,
  updated_at = datetime('now')
WHERE group_code != 'fact' OR auto_extract = 0;
