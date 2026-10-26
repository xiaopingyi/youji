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

export function RecordingModal({ c }: { c: SettingsController }) {
  const {
    loading,
    recordingTarget,
    recordingData,
    recordingPhase,
    recordingOpen,
    setRecordingOpen,
    recordingName,
    setRecordingName,
    recordingSteps,
    setRecordingSteps,
    recordingBind,
    setRecordingBind,
    recordingSaving,
    resetRecording,
    startRecording,
    saveRecording,
  } = c
  return (
      <Modal
        className="settings-modal"
        title={
          <span>
            <VideoCameraOutlined style={{ marginRight: 8 }} />
            录制登录交互 · {recordingTarget?.alias || ''}
          </span>
        }
        open={recordingOpen}
        onCancel={() => setRecordingOpen(false)}
        width={760}
        footer={
          recordingPhase === 'review' ? (
            <>
              <Button
                onClick={() => {
                  if (recordingTarget) void startRecording(recordingTarget, true)
                }}
              >
                重新录制
              </Button>
              <Button onClick={resetRecording}>放弃</Button>
              <Button
                type="primary"
                loading={recordingSaving}
                onClick={() => void saveRecording()}
              >
                保存为交互流程
              </Button>
            </>
          ) : (
            <Button onClick={() => setRecordingOpen(false)}>
              关闭窗口（录制继续）
            </Button>
          )
        }
      >
        {recordingPhase === 'starting' && (
          <div className="settings-loading">
            <Spin />
          </div>
        )}
        {recordingPhase === 'recording' && (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <Alert
              type="info"
              showIcon
              message="录制终端已打开"
              description={
                '在终端中按平时的方式完成一次登录；登录成功后直接关闭终端窗口即可结束录制。' +
                '密码和动态口令输入会自动脱敏，不会写入草稿。'
              }
            />
            <div>
              <Text type="secondary">
                已记录 {recordingData?.steps.length ?? 0} 步
              </Text>
              {recordingData?.steps.length ? (
                <div className="ssh-test-steps" style={{ marginTop: 8 }}>
                  {recordingData.steps.map((step, index) => (
                    <div
                      className="ssh-test-step is-ok"
                      key={`${step.at}-${index}`}
                    >
                      <span className="ssh-test-step-dot" />
                      <div className="ssh-test-step-main">
                        <div className="ssh-test-step-title">
                          <strong>{step.prompt}</strong>
                          {step.secret && <Tag color="gold">已脱敏</Tag>}
                        </div>
                        <span className="settings-mono">发送：{step.send}</span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="settings-empty-desc" style={{ marginTop: 8 }}>
                  等待终端中的第一次选择…
                </div>
              )}
            </div>
            {recordingData?.stale && (
              <Alert
                type="warning"
                showIcon
                message="录制终端似乎已关闭，仍在等待结果"
                description="如果终端已退出但没有生成草稿，可以关闭窗口后重新录制。"
              />
            )}
          </Space>
        )}
        {recordingPhase === 'review' && (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <Alert
              type={recordingData?.error ? 'error' : recordingData?.warning ? 'warning' : 'success'}
              showIcon
              message={
                recordingData?.error
                  ? '录制失败'
                  : recordingData?.warning
                    ? '录制已停止'
                    : '已生成交互流程草稿'
              }
              description={
                recordingData?.error ||
                recordingData?.warning ||
                `共录制 ${recordingData?.steps.length ?? 0} 步，确认后即可保存复用。`
              }
            />
            <div className="settings-form-grid">
              <Form.Item label="流程名称" style={{ marginBottom: 0 }}>
                <Input
                  value={recordingName}
                  onChange={(event) => setRecordingName(event.target.value)}
                  placeholder="例如：残联设备网关"
                />
              </Form.Item>
              <Form.Item label="绑定服务器" style={{ marginBottom: 0 }}>
                <Checkbox
                  checked={recordingBind}
                  onChange={(event) => setRecordingBind(event.target.checked)}
                >
                  保存后绑定到 {recordingTarget?.alias}
                </Checkbox>
              </Form.Item>
            </div>
            <Form.Item
              label="交互步骤"
              style={{ marginBottom: 0 }}
              extra="每行格式：匹配提示 => 发送内容；支持 {enter}、{user}、{password} 和自定义变量。请删除录制中的无关步骤。"
            >
              <Input.TextArea
                rows={10}
                className="settings-mono"
                value={recordingSteps}
                onChange={(event) => setRecordingSteps(event.target.value)}
                placeholder={'选择要访问的设备 => 0\nSSH22 => 0\n1. root => 1'}
              />
            </Form.Item>
            {recordingData && !recordingData.login_detected && (
              <Alert
                type="warning"
                showIcon
                message="没有检测到远端 Shell"
                description="草稿可能只包含登录菜单；可以先保存，再手动补充最后一步。"
              />
            )}
          </Space>
        )}
      </Modal>
  )
}
