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

export function TestResultModal({ c }: { c: SettingsController }) {
  const {
    status,
    testModal,
    setTestModal,
  } = c
  return (
      <Modal
        className="settings-modal"
        title={testModal?.title ?? '连接测试'}
        open={Boolean(testModal)}
        onCancel={() => setTestModal(null)}
        footer={
          <Button type="primary" onClick={() => setTestModal(null)}>
            关闭
          </Button>
        }
        width={620}
      >
        {testModal?.kind === 'provider' && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={testModal.result.chat.ok ? 'success' : 'error'}
              showIcon
              message={
                testModal.result.chat.ok
                  ? `对话模型连接正常${testModal.result.chat.latency_ms ? `（${testModal.result.chat.latency_ms} ms）` : ''}`
                  : '对话模型连接失败'
              }
              description={
                testModal.result.chat.ok
                  ? testModal.result.chat.reply || '模型已返回响应'
                  : testModal.result.chat.error
              }
            />
            {testModal.result.proxy && (
              <Text type="secondary">
                网络出口：
                {testModal.result.proxy.effective_proxy
                  ? `代理 ${testModal.result.proxy.effective_proxy}`
                  : '直连'}
                （
                {testModal.result.proxy.mode === 'direct'
                  ? '服务商直连'
                  : testModal.result.proxy.mode === 'proxy'
                    ? '服务商走代理'
                    : '跟随全局'}
                ）
              </Text>
            )}
            {testModal.result.embedding && (
            <Alert
              type={
                testModal.result.embedding.ok === null
                  ? 'info'
                  : testModal.result.embedding.ok
                    ? 'success'
                    : 'error'
              }
              showIcon
              message={
                testModal.result.embedding.ok === null
                  ? '嵌入服务未配置'
                  : testModal.result.embedding.ok
                    ? `嵌入服务正常（${testModal.result.embedding.dimensions} 维）`
                    : '嵌入服务不可用'
              }
              description={
                testModal.result.embedding.message ||
                testModal.result.embedding.error ||
                (testModal.result.embedding.latency_ms
                  ? `延迟 ${testModal.result.embedding.latency_ms} ms`
                  : undefined)
              }
            />
            )}
          </Space>
        )}
        {testModal?.kind === 'server' && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={testModal.result.ok ? 'success' : 'error'}
              showIcon
              message={
                testModal.result.ok
                  ? `SSH 连接正常${testModal.result.latency_ms ? `（${testModal.result.latency_ms} ms）` : ''}`
                  : 'SSH 连接失败'
              }
              description={testModal.result.error}
            />
            {testModal.result.connection && (
              <Text type="secondary">
                链路：{testModal.result.connection.name} ·{' '}
                {testModal.result.connection.summary}
              </Text>
            )}
            {testModal.result.steps?.length ? (
              <div className="ssh-test-steps">
                {testModal.result.steps.map((step, index) => (
                  <div
                    key={`${step.stage}-${step.node ?? 'chain'}-${index}`}
                    className={`ssh-test-step is-${step.status}`}
                  >
                    <span className="ssh-test-step-dot" />
                    <div className="ssh-test-step-main">
                      <div className="ssh-test-step-title">
                        <strong>{SERVER_TEST_STAGE_LABELS[step.stage] ?? step.stage}</strong>
                        {step.node && <Tag>{step.node}</Tag>}
                        {typeof step.duration_ms === 'number' && (
                          <small>{step.duration_ms} ms</small>
                        )}
                      </div>
                      <span>{step.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {testModal.result.output && <pre className="code">{testModal.result.output}</pre>}
          </Space>
        )}
      </Modal>
  )
}
