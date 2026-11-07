import {
  AlertOutlined,
  BookOutlined,
  BuildOutlined,
  CloudServerOutlined,
  ContainerOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  FileSearchOutlined,
  GitlabOutlined,
  LineChartOutlined,
  MailOutlined,
  SyncOutlined,
  ToolOutlined,
} from '@ant-design/icons'

const PRESET_ICONS: Record<string, JSX.Element> = {
  'oracle-oci': <CloudServerOutlined />,
  'aliyun-oss': <CloudServerOutlined />,
  'tencent-cls': <FileSearchOutlined />,
  'aws-api': <CloudServerOutlined />,
  azure: <CloudServerOutlined />,
  kubernetes: <DeploymentUnitOutlined />,
  docker: <ContainerOutlined />,
  argocd: <SyncOutlined />,
  terraform: <BuildOutlined />,
  prometheus: <LineChartOutlined />,
  grafana: <DashboardOutlined />,
  pagerduty: <AlertOutlined />,
  postgres: <DatabaseOutlined />,
  mysql: <DatabaseOutlined />,
  redis: <DatabaseOutlined />,
  'oracle-sqlcl': <DatabaseOutlined />,
  elasticsearch: <DatabaseOutlined />,
  gitlab: <GitlabOutlined />,
  email: <MailOutlined />,
  obsidian: <BookOutlined />,
}

export function presetIcon(presetId: string | null | undefined) {
  return (presetId && PRESET_ICONS[presetId]) || <ToolOutlined />
}
