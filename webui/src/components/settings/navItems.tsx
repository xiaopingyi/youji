/* 设置导航的纯数据，供命令面板等首屏组件引用；
   不要把这里的 import 指回 settings/shared，否则会把整页 antd 组件拖进首包 */
import type { ReactNode } from 'react'
import {
  ApiOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  BookOutlined,
  BugOutlined,
  FileProtectOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'

export type SectionKey =
  | 'model'
  | 'connections'
  | 'servers'
  | 'nodes'
  | 'links'
  | 'otp'
  | 'interaction'
  | 'external'
  | 'approval'
  | 'policy'
  | 'knowledge'
  | 'monitor'
  | 'audit'
  | 'appearance'
  | 'advanced'

export interface NavItem {
  key: SectionKey
  label: string
  hint: string
  description: string
  group: 'connection' | 'runtime' | 'system'
  icon: ReactNode
  future?: boolean
}

export const NAV_GROUPS: { key: NavItem['group']; label: string }[] = [
  { key: 'connection', label: '连接与模型' },
  { key: 'runtime', label: '运行策略' },
  { key: 'system', label: '系统' },
]

export const NAV_ITEMS: NavItem[] = [
  {
    key: 'model',
    label: '模型服务',
    hint: '对话模型连接',
    description:
      '连接 OpenAI 兼容的对话服务，自动识别模型能力并管理计费单价。',
    group: 'connection',
    icon: <ApiOutlined />,
  },
  {
    key: 'connections',
    label: '连接管理',
    hint: '服务器、节点、链路与口令',
    description:
      '统一管理目标服务器、跳板机/堡垒机节点、连接链路和动态口令（SSH 主机与凭据）；四类配置在同一页面完成。',
    group: 'connection',
    icon: <GatewayOutlined />,
  },
  {
    key: 'external',
    label: '外部应用',
    hint: '终端、SFTP 与目录打开方式',
    description:
      '配置从当前会话一键打开 SSH、SFTP 和本地工作区目录时使用的桌面应用。',
    group: 'connection',
    icon: <FolderOpenOutlined />,
  },
  {
    key: 'approval',
    label: '运行与审批',
    hint: '迭代预算与审批有效期',
    description:
      '控制审批有效期、上下文预算，以及单次运行可消耗的 Token、时长与费用。',
    group: 'runtime',
    icon: <SafetyCertificateOutlined />,
  },
  {
    key: 'policy',
    label: '命令执行策略',
    hint: '规则、观察与测试',
    description:
      '用结构化规则限制危险命令与敏感读取；先在观察模式统计命中率，再切换为强制拦截。',
    group: 'runtime',
    icon: <FileProtectOutlined />,
  },
  {
    key: 'knowledge',
    label: '知识库',
    hint: '语义检索与检索范围',
    description:
      '管理可选的语义检索服务与默认检索范围，并进入知识库管理工作区文档。',
    group: 'runtime',
    icon: <BookOutlined />,
  },
  {
    key: 'monitor',
    label: '用量与计费',
    hint: 'Token 消耗、费用与异常',
    description:
      '查看 Token 消耗趋势、费用估算与需要关注的失败运行；预算与审批有效期在「运行与审批」中配置。',
    group: 'system',
    icon: <BarChartOutlined />,
  },
  {
    key: 'audit',
    label: '审计日志',
    hint: '操作、工具调用与审批记录',
    description:
      '按时间查看谁在哪个会话执行了什么操作，包含工具调用、审批结果与配置变更，可按类别筛选或导出。',
    group: 'system',
    icon: <SafetyCertificateOutlined />,
  },
  {
    key: 'appearance',
    label: '外观',
    hint: '主题、配色与字号',
    description:
      '切换浅色、深色或跟随系统主题，选择配色方案，并调整字号与内容宽度。',
    group: 'system',
    icon: <BgColorsOutlined />,
  },
  {
    key: 'advanced',
    label: '高级诊断',
    hint: '配置来源与连接状态',
    description:
      '查看数据库、配置来源、默认模型与密钥存储方式。',
    group: 'system',
    icon: <BugOutlined />,
  },
]
