import type { ComponentType } from 'react'
import {
  AlertOutlined,
  ApiOutlined,
  BugOutlined,
  CloudServerOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  FileSearchOutlined,
  ReadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  ToolOutlined,
  WifiOutlined,
} from '@ant-design/icons'

import type { AgentInfo } from '../api'

/** 分类 → 图标键；专家表单按分类自动取图标 */
export const CATEGORY_ICON_KEYS: Record<string, string> = {
  配置: 'api',
  巡检: 'monitor',
  故障诊断: 'bug',
  日志分析: 'log',
  容器运维: 'container',
  网络: 'network',
  安全: 'shield',
  知识问答: 'book',
  变更操作: 'wrench',
}

export const EXPERT_ICONS: Record<string, ComponentType> = {
  api: ApiOutlined,
  server: CloudServerOutlined,
  monitor: DashboardOutlined,
  disk: DatabaseOutlined,
  bug: BugOutlined,
  log: FileSearchOutlined,
  container: DeploymentUnitOutlined,
  network: WifiOutlined,
  shield: SafetyCertificateOutlined,
  wrench: ToolOutlined,
  book: ReadOutlined,
  alert: AlertOutlined,
  robot: RobotOutlined,
}

export interface ExpertMeta {
  category: string
  tags: string[]
  icon: string
  suggestedPrompts: string[]
  builtin: boolean
  catalogKey: string
  knowledgeScope: string
}

export function readExpertMeta(agent: AgentInfo): ExpertMeta {
  const config = (agent.draft_config || {}) as Record<string, unknown>
  return {
    category: typeof config.category === 'string' ? config.category : '',
    tags: Array.isArray(config.tags) ? config.tags.map(String) : [],
    icon: typeof config.icon === 'string' ? config.icon : '',
    suggestedPrompts: Array.isArray(config.suggested_prompts)
      ? config.suggested_prompts.map(String)
      : [],
    builtin: Boolean(config.builtin),
    catalogKey: typeof config.catalog_key === 'string' ? config.catalog_key : '',
    knowledgeScope:
      typeof config.knowledge_scope === 'string' ? config.knowledge_scope : 'public',
  }
}

/* 既没图标也没分类时（专家大多落在「自定义」），按 id 稳定散列到不同图标，
   否则一列专家全是同一个机器人图标。同一个专家每次拿到的图标不变。 */
const VARIED_ICON_KEYS = [
  'monitor',
  'bug',
  'log',
  'container',
  'network',
  'shield',
  'wrench',
  'book',
  'alert',
  'disk',
]

function hashSeed(seed: string): number {
  let hash = 0
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0
  }
  return hash
}

export function expertIconFor(icon?: string, category?: string, seed?: string) {
  const key =
    icon ||
    (category ? CATEGORY_ICON_KEYS[category] : '') ||
    (seed ? VARIED_ICON_KEYS[hashSeed(seed) % VARIED_ICON_KEYS.length] : 'robot')
  const Icon = EXPERT_ICONS[key] ?? RobotOutlined
  return <Icon />
}

export function expertIcon(meta: ExpertMeta, seed?: string) {
  return expertIconFor(meta.icon, meta.category, seed)
}

/** 列表 / 菜单里用：图标取分类，缺省按 id 散列，保证不同专家不同图标 */
export function expertIconOf(agent: AgentInfo) {
  return expertIcon(readExpertMeta(agent), agent.id)
}
