import type { ReactNode } from 'react'
import {
  AppstoreOutlined,
  BarChartOutlined,
  BookOutlined,
  BugOutlined,
  CloudServerOutlined,
  CodeOutlined,
  ContainerOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  ExperimentOutlined,
  FolderOutlined,
  RocketOutlined,
  RobotOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'

export interface WorkspaceIconOption {
  key: string
  label: string
  icon: ReactNode
}

export const WORKSPACE_ICONS: WorkspaceIconOption[] = [
  { key: 'folder', label: '文件夹', icon: <FolderOutlined /> },
  { key: 'terminal', label: '终端', icon: <CodeOutlined /> },
  { key: 'cloud', label: '云服务', icon: <CloudServerOutlined /> },
  { key: 'rocket', label: '发布', icon: <RocketOutlined /> },
  { key: 'lab', label: '实验', icon: <ExperimentOutlined /> },
  { key: 'database', label: '数据库', icon: <DatabaseOutlined /> },
  { key: 'container', label: '容器', icon: <ContainerOutlined /> },
  { key: 'server', label: '服务器', icon: <DeploymentUnitOutlined /> },
  { key: 'bug', label: '排障', icon: <BugOutlined /> },
  { key: 'book', label: '文档', icon: <BookOutlined /> },
  { key: 'monitor', label: '监控', icon: <BarChartOutlined /> },
  { key: 'agent', label: '智能体', icon: <RobotOutlined /> },
  { key: 'bolt', label: '自动化', icon: <ThunderboltOutlined /> },
  { key: 'apps', label: '应用', icon: <AppstoreOutlined /> },
]

export const WORKSPACE_COLORS = [
  '#1f9d55',
  '#0e9f6e',
  '#2f6bff',
  '#5b5bd6',
  '#e02424',
  '#ec4899',
  '#f97316',
  '#f59e0b',
  '#8b5cf6',
  '#0ea5e9',
  '#6b7280',
  '#111827',
  '#14b8a6',
]

export function resolveWorkspaceIcon(key?: string | null): ReactNode {
  return (
    WORKSPACE_ICONS.find((item) => item.key === key) ?? WORKSPACE_ICONS[0]
  ).icon
}

export function resolveWorkspaceColor(color?: string | null): string {
  return color || WORKSPACE_COLORS[0]
}
