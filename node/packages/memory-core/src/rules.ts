import type { SqliteLike } from './db'
import { nowIso } from './ids'
import type { CategoryProfileRow, SystemRuleRow } from './types'

export const DEFAULT_AGENT_TYPE = 'ops'
export const DEFAULT_PROFILE_VERSION = '1'

interface CategorySeed {
  code: string
  title: string
  group: string
  description: string
  rule: string
  autoExtract: boolean
}

/** 6 组 29 个唯一类目；对齐 Qoder：仅 fact 10 类自动抽取，规范/经验/偏好显式触发。 */
export const DEFAULT_CATEGORIES: readonly CategorySeed[] = [
  { code: 'project_intro', title: '项目介绍', group: 'fact', description: '项目是什么、解决什么问题', rule: '稳定的项目定位与范围', autoExtract: true },
  { code: 'architecture', title: '架构', group: 'fact', description: '整体架构、模块边界与数据流', rule: '跨会话仍成立的架构结论', autoExtract: true },
  { code: 'tech_stack', title: '技术栈', group: 'fact', description: '语言、框架、版本与依赖', rule: '明确的版本/依赖事实', autoExtract: true },
  { code: 'engineering_config', title: '工程配置', group: 'fact', description: '构建、部署、脚本与目录约定', rule: '可复用的工程配置', autoExtract: true },
  { code: 'environment_config', title: '环境配置', group: 'fact', description: '主机、端口、路径、账号（脱敏）', rule: '环境级别稳定配置', autoExtract: true },
  { code: 'domain_knowledge', title: '领域知识', group: 'fact', description: '业务术语、规则与约束', rule: '可复用的领域结论', autoExtract: true },
  { code: 'event', title: '事件', group: 'fact', description: '发布、故障、变更等已发生事件', rule: '有明确时间与结果的已发生事件', autoExtract: true },
  { code: 'goal', title: '目标', group: 'fact', description: '用户的长期目标与计划', rule: '用户明确陈述的目标', autoExtract: true },
  { code: 'relationship', title: '关系', group: 'fact', description: '服务、团队、依赖之间的关系', rule: '稳定的对象关系', autoExtract: true },
  { code: 'resource', title: '资源', group: 'fact', description: '仓库、文档、链接、凭据位置', rule: '可定位的资源（不含明文凭据）', autoExtract: true },
  { code: 'behavior', title: '行为规范', group: 'specification', description: 'Agent 应该/不应该做什么', rule: '用户明确要求的行为约束', autoExtract: false },
  { code: 'process', title: '流程', group: 'specification', description: '固定操作步骤与审批流程', rule: '稳定的流程要求', autoExtract: false },
  { code: 'content', title: '内容规范', group: 'specification', description: '输出内容的组成与措辞', rule: '内容层面的规范', autoExtract: false },
  { code: 'format', title: '格式规范', group: 'specification', description: '排版、模板与结构', rule: '格式层面的规范', autoExtract: false },
  { code: 'quality', title: '质量规范', group: 'specification', description: '验收标准与质量门禁', rule: '质量与验收要求', autoExtract: false },
  { code: 'dev_architecture', title: '开发架构规范', group: 'specification', description: '模块划分与依赖方向', rule: '代码架构约束', autoExtract: false },
  { code: 'naming', title: '命名规范', group: 'specification', description: '文件、变量、接口命名', rule: '命名约定', autoExtract: false },
  { code: 'style', title: '风格规范', group: 'specification', description: '代码与文档风格', rule: '风格约定', autoExtract: false },
  { code: 'testing', title: '测试规范', group: 'specification', description: '测试框架、覆盖与流程', rule: '测试要求', autoExtract: false },
  { code: 'tool_mcp', title: '工具与 MCP', group: 'experience_lessons', description: '工具/MCP 的可用性与坑', rule: '已验证的工具经验', autoExtract: false },
  { code: 'skill', title: '技能', group: 'experience_lessons', description: '技能使用方式与适用边界', rule: '已验证的技能经验', autoExtract: false },
  { code: 'diagnosis', title: '诊断经验', group: 'experience_lessons', description: '故障现象到根因的路径', rule: '可复用的诊断结论', autoExtract: false },
  { code: 'decision', title: '决策', group: 'experience_lessons', description: '做过的取舍与原因', rule: '用户确认或结果验证的决策', autoExtract: false },
  { code: 'workflow', title: '流程经验', group: 'experience_lessons', description: '踩坑后的操作顺序', rule: '可复用的操作经验', autoExtract: false },
  { code: 'user_info', title: '用户信息', group: 'user_preference', description: '角色、职责与背景', rule: '用户明确陈述的个人信息', autoExtract: false },
  { code: 'hobby', title: '爱好', group: 'user_preference', description: '非工作偏好', rule: '用户明确陈述的偏好', autoExtract: false },
  { code: 'communication_style', title: '沟通风格', group: 'user_preference', description: '语言、详略与语气偏好', rule: '用户明确要求的沟通方式', autoExtract: false },
  { code: 'task_summary', title: '任务总结', group: 'task_summary', description: '单次任务的短期记忆', rule: '任务结束反思固定写入短期记忆', autoExtract: false },
  { code: 'others', title: '其他', group: 'others', description: '其余可复用经验', rule: '无法归类但明确值得记住', autoExtract: false },
]

interface RuleSeed {
  code: string
  title: string
  kind: 'reflect' | 'organize' | 'evolve'
  trigger: string
  promptKey: string
  config?: Record<string, unknown>
}

export const DEFAULT_RULES: readonly RuleSeed[] = [
  { code: 'reflect/extract_task_summary', title: '任务总结', kind: 'reflect', trigger: 'terminal_run', promptKey: 'reflect.task_summary', config: { onlyShortTerm: true } },
  { code: 'reflect/extract_fact', title: '事实与经验抽取', kind: 'reflect', trigger: 'terminal_run', promptKey: 'reflect.extract_fact', config: { maxFacts: 10 } },
  { code: 'reflect/memory_eval', title: '召回评估', kind: 'reflect', trigger: 'after_retrieve', promptKey: 'reflect.memory_eval', config: { lowQualityThreshold: 2 } },
  { code: 'organize/redundancy_resolution', title: '去重与冲突整理', kind: 'organize', trigger: 'daily', promptKey: 'organize.redundancy_resolution' },
  { code: 'organize/inactive_digestion', title: '低活跃淘汰候选', kind: 'organize', trigger: 'weekly', promptKey: 'organize.inactive_digestion', config: { minRetention: 0.2 } },
  { code: 'evolve/topic_tree', title: '主题树重建', kind: 'evolve', trigger: 'weekly', promptKey: 'evolve.topic_tree', config: { phase: 'P2' } },
  { code: 'evolve/memory_network', title: '关系图重建', kind: 'evolve', trigger: 'weekly', promptKey: 'evolve.memory_network', config: { phase: 'P2' } },
]

export function seedDefaultMemoryConfig(
  sqlite: SqliteLike,
  agentType: string = DEFAULT_AGENT_TYPE,
  version: string = DEFAULT_PROFILE_VERSION,
): void {
  const now = nowIso()
  const insertCategory = sqlite.prepare(`
    INSERT OR IGNORE INTO memory_category_profile
      (id, agent_type, version, code, title, group_code, description, extraction_rule,
       auto_extract, merge_strategy, singleton, max_chars, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'revision', ?, ?, 1, ?, ?)
  `)
  for (const category of DEFAULT_CATEGORIES) {
    const singleton = category.group === 'user_preference' ? 1 : 0
    const maxChars = category.code === 'task_summary' ? 12000 : 4000
    insertCategory.run(
      `cat:${agentType}:${version}:${category.code}`,
      agentType,
      version,
      category.code,
      category.title,
      category.group,
      category.description,
      category.rule,
      category.autoExtract ? 1 : 0,
      singleton,
      maxChars,
      now,
      now,
    )
  }
  const insertRule = sqlite.prepare(`
    INSERT OR IGNORE INTO system_rule
      (id, agent_type, version, code, title, kind, trigger, prompt_key, enabled, config_json,
       created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `)
  for (const rule of DEFAULT_RULES) {
    insertRule.run(
      `rule:${agentType}:${version}:${rule.code}`,
      agentType,
      version,
      rule.code,
      rule.title,
      rule.kind,
      rule.trigger,
      rule.promptKey,
      rule.config ? JSON.stringify(rule.config) : null,
      now,
      now,
    )
  }
}

function toCategoryRow(row: Record<string, unknown>): CategoryProfileRow {
  return {
    id: String(row.id),
    agentType: String(row.agent_type),
    version: String(row.version),
    code: String(row.code),
    title: String(row.title),
    groupCode: String(row.group_code),
    description: row.description == null ? null : String(row.description),
    extractionRule: row.extraction_rule == null ? null : String(row.extraction_rule),
    autoExtract: Number(row.auto_extract) === 1,
    mergeStrategy: String(row.merge_strategy ?? 'revision'),
    singleton: Number(row.singleton) === 1,
    maxChars: row.max_chars == null ? null : Number(row.max_chars),
    enabled: Number(row.enabled) === 1,
  }
}

export function listCategoryProfiles(
  sqlite: SqliteLike,
  options: { agentType?: string; version?: string; enabledOnly?: boolean } = {},
): CategoryProfileRow[] {
  const agentType = options.agentType ?? DEFAULT_AGENT_TYPE
  const version = options.version ?? DEFAULT_PROFILE_VERSION
  const rows = sqlite
    .prepare(
      `SELECT * FROM memory_category_profile
       WHERE agent_type = ? AND version = ? ${options.enabledOnly === false ? '' : 'AND enabled = 1'}
       ORDER BY group_code, code`,
    )
    .all(agentType, version) as Array<Record<string, unknown>>
  return rows.map(toCategoryRow)
}

export function getCategoryProfile(
  sqlite: SqliteLike,
  code: string,
  options: { agentType?: string; version?: string } = {},
): CategoryProfileRow | null {
  const row = sqlite
    .prepare(
      'SELECT * FROM memory_category_profile WHERE agent_type = ? AND version = ? AND code = ?',
    )
    .get(options.agentType ?? DEFAULT_AGENT_TYPE, options.version ?? DEFAULT_PROFILE_VERSION, code) as
    | Record<string, unknown>
    | undefined
  return row ? toCategoryRow(row) : null
}

export function isAutoExtractCategory(sqlite: SqliteLike, code: string): boolean {
  const profile = getCategoryProfile(sqlite, code)
  return Boolean(profile?.enabled && profile.autoExtract)
}

function toRuleRow(row: Record<string, unknown>): SystemRuleRow {
  let config: Record<string, unknown> | null = null
  if (typeof row.config_json === 'string' && row.config_json) {
    try {
      config = JSON.parse(row.config_json) as Record<string, unknown>
    } catch {
      config = null
    }
  }
  return {
    id: String(row.id),
    agentType: String(row.agent_type),
    version: String(row.version),
    code: String(row.code),
    title: String(row.title),
    kind: String(row.kind) as SystemRuleRow['kind'],
    trigger: row.trigger == null ? null : String(row.trigger),
    promptKey: row.prompt_key == null ? null : String(row.prompt_key),
    enabled: Number(row.enabled) === 1,
    config,
  }
}

export function listRules(
  sqlite: SqliteLike,
  options: { agentType?: string; version?: string; kind?: SystemRuleRow['kind'] } = {},
): SystemRuleRow[] {
  const agentType = options.agentType ?? DEFAULT_AGENT_TYPE
  const version = options.version ?? DEFAULT_PROFILE_VERSION
  const rows = sqlite
    .prepare(
      `SELECT * FROM system_rule WHERE agent_type = ? AND version = ? AND enabled = 1
       ${options.kind ? 'AND kind = ?' : ''} ORDER BY code`,
    )
    .all(
      ...(options.kind ? [agentType, version, options.kind] : [agentType, version]),
    ) as Array<Record<string, unknown>>
  return rows.map(toRuleRow)
}
