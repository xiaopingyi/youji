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

export function McpModal({ c }: { c: SettingsController }) {
  const {
    mcpForm,
    saving,
    mcpModalOpen,
    setMcpModalOpen,
    editingMcp,
    saveMcp,
  } = c
  return (
      <Modal
        className="settings-modal"
        title={editingMcp ? '编辑 MCP Server' : '添加 MCP Server'}
        open={mcpModalOpen}
        onCancel={() => setMcpModalOpen(false)}
        onOk={() => void saveMcp()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={720}
        forceRender
      >
        <Form form={mcpForm} layout="vertical" className="settings-form">
          <FormSection
            title="进程配置"
            description="命令和参数不会经过 shell 拼接，只启动可信的本地 MCP Server。"
          >
            <div className="settings-form-grid">
              <Form.Item
                name="name"
                label="名称"
                rules={[{ required: true, message: '请输入名称' }]}
              >
                <Input placeholder="例如：filesystem" />
              </Form.Item>
              <Form.Item name="description" label="说明">
                <Input placeholder="本地文件工具" />
              </Form.Item>
              <Form.Item
                name="command"
                label="启动命令"
                rules={[{ required: true, message: '请输入启动命令' }]}
              >
                <Input placeholder="npx / uvx / python" />
              </Form.Item>
              <Form.Item name="timeout_seconds" label="调用超时（秒）">
                <InputNumber min={5} max={300} style={{ width: '100%' }} />
              </Form.Item>
            </div>
            <Form.Item
              name="args"
              label="启动参数"
              extra="按回车添加，一个参数一项。"
            >
              <Select
                mode="tags"
                tokenSeparators={[',']}
                placeholder="-y、@modelcontextprotocol/server-filesystem、/tmp"
                options={[]}
              />
            </Form.Item>
          </FormSection>
          <FormSection
            title="环境变量"
            description={
              editingMcp && editingMcp.has_env
                ? `已配置：${editingMcp.env_keys.join('、') || '已加密'}；留空保持现有配置。`
                : '每行一个 KEY=VALUE，值会加密存储。'
            }
          >
            <Form.Item name="env" noStyle>
              <Input.TextArea
                autoSize={{ minRows: 2, maxRows: 5 }}
                placeholder={'TOKEN=xxxx\nBASE_URL=http://...'}
              />
            </Form.Item>
          </FormSection>
          <FormSection
            title="权限与工具"
            description="保存后会在下一次运行前自动加载新工具，无需重启应用。"
          >
            <div className="settings-form-grid">
              <Form.Item name="approval_mode" label="审批策略">
                <Select
                  options={[
                    { value: 'auto', label: '自动：已审核的只读工具免审批，其余需审批' },
                    { value: 'always', label: '全部工具都需要审批' },
                  ]}
                />
              </Form.Item>
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
            </div>
            <Form.Item
              name="allowed_tools"
              label="允许工具"
              extra="留空表示允许该 Server 发现的所有工具，但这些工具默认需要审批；只有显式列出且声明为只读的工具才会免审批。"
            >
              <Select
                mode="tags"
                tokenSeparators={[',', ' ']}
                placeholder="read_file、list_directory"
                options={[]}
              />
            </Form.Item>
            <Form.Item
              name="trust_readonly_annotations"
              label="信任只读声明"
              valuePropName="checked"
              extra="MCP Server 可自行声明只读；开启后，仅允许工具列表内且声明为只读的工具免审批。请只对可信 Server 开启。"
            >
              <Switch />
            </Form.Item>
          </FormSection>
        </Form>
      </Modal>
  )
}
