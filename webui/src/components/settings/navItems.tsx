/* 设置导航的纯数据，供命令面板等首屏组件引用；
   不要把这里的 import 指回 settings/shared，否则会把整页 antd 组件拖进首包 */
import type { ReactNode } from 'react'
import {
  ApiOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  BookOutlined,
  CloudServerOutlined,
  FileProtectOutlined,
  LaptopOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  GlobalOutlined,
  InfoCircleOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'

export type SectionKey =
  | 'model'
  | 'connections'
  | 'proxy'
  | 'servers'
  | 'nodes'
  | 'links'
  | 'otp'
  | 'interaction'
  | 'external'
  | 'approval'
  | 'policy'
  | 'local'
  | 'monitor'
  | 'appearance'
  | 'devices'
  | 'remote'
  | 'remote-access'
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
    key: 'proxy',
    label: '网络代理',
    hint: '模型请求与出站代理',
    description:
      '配置大模型调用、模型拉取与联网请求使用的出站代理，支持跟随系统代理或手动填写 HTTP/HTTPS/SOCKS5 代理（账号密码选填）。',
    group: 'connection',
    icon: <GlobalOutlined />,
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
    label: '运行预算',
    hint: '上下文、时长与费用上限',
    description:
      '控制上下文预算、工具原文保留期，以及单次运行可消耗的 Token、时长与费用。',
    group: 'runtime',
    icon: <SafetyCertificateOutlined />,
  },
  {
    key: 'policy',
    label: '权限与安全',
    hint: '禁止规则与内置保护',
    description:
      '管理禁止规则；内置保护始终生效。可以用一句话生成一组规则，保存前先试跑。',
    group: 'runtime',
    icon: <FileProtectOutlined />,
  },
  {
    key: 'local',
    label: '本地资源',
    hint: '目录授权与按需审批',
    description:
      '配置智能体可直接访问的本机目录；访问其他目录时会先发起审批，敏感目录始终拒绝。',
    group: 'runtime',
    icon: <FolderOpenOutlined />,
  },
  {
    key: 'monitor',
    label: '用量与审计',
    hint: '消耗、费用与操作记录',
    description:
      '查看 Token 与费用趋势、消耗去向和运行预算，并检索本机操作、审批与配置变更记录。',
    group: 'system',
    icon: <BarChartOutlined />,
  },
  {
    key: 'remote',
    label: '连接方式',
    hint: '本机或已部署的服务器',
    description:
      '选择使用本机内置后端，还是连接一台已部署的 YOUJI 服务器；多台设备可共用同一台服务器。',
    group: 'system',
    icon: <CloudServerOutlined />,
  },
  {
    key: 'remote-access',
    label: '远程访问',
    hint: '访问范围与安全前置条件',
    description:
      '查看当前访问范围（仅本机 / 局域网 / 公网），并在开启公网前确认安全条件是否满足。',
    group: 'system',
    icon: <GlobalOutlined />,
  },
  {
    key: 'devices',
    label: '设备与接入',
    hint: '多设备接入、配对与权限',
    description:
      '查看当前连接与已授权设备；新设备接入需要在这里核对配对码并批准，权限按设备授予。',
    group: 'system',
    icon: <LaptopOutlined />,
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
    label: '关于与诊断',
    hint: '版本、存储与连接状态',
    description:
      '查看版本、数据目录与连接就绪状态，并可复制不含密钥的诊断信息。',
    group: 'system',
    icon: <InfoCircleOutlined />,
  },
]
