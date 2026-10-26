import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Empty,
  Form,
  Input,
  InputNumber,
  Layout,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Steps,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  ApiOutlined,
  ArrowLeftOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  BookOutlined,
  BugOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  GatewayOutlined,
  ImportOutlined,
  InfoCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  StarFilled,
  SyncOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'

import { AccessNodesSettings } from '../../AccessNodesSettings'
import { ConnectionsSettings } from '../../ConnectionsSettings'
import { ExternalToolsSettings } from '../../ExternalToolsSettings'
import { GroupSelect } from '../../GroupSelect'
import { InteractionProfilesSettings } from '../../InteractionProfilesSettings'
import { OtpSettings } from '../../OtpSettings'
import { ProviderModelsModal } from '../../ProviderModelsModal'
import {
  api,
  type AccessNodeInfo,
  type ConnectSessionSpec,
  type ConnectionGroupInfo,
  type ConnectionLinkInfo,
  type CustomToolInfo,
  type InteractionProfileInfo,
  type InteractionRecording,
  type CustomToolPayload,
  type CustomToolTestResult,
  type McpServerInfo,
  type McpServerPayload,
  type McpToolInfo,
  type ModelProviderInfo,
  type ModelProviderPayload,
  type OtpCredentialInfo,
  type ProviderTestResult,
  type ServerTargetInfo,
  type ServerTargetPayload,
  type ServerTestResult,
  type SshConfigHostCandidate,
  type SettingsDefaults,
  type SettingsStatus,
} from '../../../api'
import { useSettingsController, type SettingsController } from '../useSettingsController'
import {
  ContextBudgetKInput,
  FormSection,
  SERVER_TEST_STAGE_LABELS,
  SettingsEmpty,
  SettingsMeta,
  SettingsPanel,
  SettingsStatusBadge,
  contextSourceLabel,
  downloadText,
  errorText,
  formatContextSize,
  formatInteractionVars,
  formatTestedAt,
  isConnectionTab,
  matchesGroup,
  parseEnvText,
  parseHeaderText,
  parseInteractionVars,
} from '../shared'

const { Text, Title } = Typography

export function CustomToolTestModal({ c }: { c: SettingsController }) {
  const {
    loading,
    customTestTarget,
    setCustomTestTarget,
    customTestArguments,
    setCustomTestArguments,
    customTestResult,
    customTestLoading,
    sendCustomTest,
  } = c
  return (
      <Modal
        className="settings-modal"
        title={`测试自定义工具 · ${customTestTarget?.name ?? ''}`}
        open={Boolean(customTestTarget)}
        onCancel={() => setCustomTestTarget(null)}
        footer={
          <Button type="primary" onClick={() => setCustomTestTarget(null)}>
            关闭
          </Button>
        }
        width={680}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Text type="secondary" className="settings-mono">
            {customTestTarget?.method} {customTestTarget?.url}
          </Text>
          <Alert
            type="info"
            showIcon
            message="测试仅支持只读 GET 工具；写操作不会在这里执行，请通过智能体审批。"
          />
          <Form layout="vertical">
            <Form.Item label="测试参数（JSON）">
              <Input.TextArea
                value={customTestArguments}
                onChange={(event) => setCustomTestArguments(event.target.value)}
                autoSize={{ minRows: 4, maxRows: 10 }}
                className="settings-mono"
              />
            </Form.Item>
          </Form>
          <Button loading={customTestLoading} onClick={() => void sendCustomTest()}>
            发送测试
          </Button>
          {customTestResult && (
            <Alert
              type={customTestResult.ok ? 'success' : 'error'}
              showIcon
              message={customTestResult.ok ? '调用成功' : '调用失败'}
              description={
                customTestResult.ok ? (
                  <pre className="code">{customTestResult.output || '(无输出)'}</pre>
                ) : (
                  customTestResult.error
                )
              }
            />
          )}
        </Space>
      </Modal>
  )
}
