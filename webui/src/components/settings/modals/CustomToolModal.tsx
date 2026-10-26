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

export function CustomToolModal({ c }: { c: SettingsController }) {
  const {
    customForm,
    saving,
    customModalOpen,
    setCustomModalOpen,
    editingCustom,
    saveCustom,
  } = c
  return (
      <Modal
        className="settings-modal"
        title={editingCustom ? '编辑自定义工具' : '添加自定义工具'}
        open={customModalOpen}
        onCancel={() => setCustomModalOpen(false)}
        onOk={() => void saveCustom()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={760}
        forceRender
      >
        <Form form={customForm} layout="vertical" className="settings-form">
          <FormSection
            title="基本信息"
            description="工具会注册为 custom__<名称>，名称建议使用稳定的英文标识。"
          >
            <div className="settings-form-grid">
              <Form.Item
                name="name"
                label="名称"
                rules={[{ required: true, message: '请输入名称' }]}
              >
                <Input placeholder="例如：user_query" />
              </Form.Item>
              <Form.Item name="description" label="说明">
                <Input placeholder="查询用户信息的内部 API" />
              </Form.Item>
              <Form.Item name="method" label="HTTP 方法">
                <Select
                  options={['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(
                    (method) => ({ value: method, label: method }),
                  )}
                />
              </Form.Item>
              <Form.Item
                name="url"
                label="URL"
                rules={[{ required: true, message: '请输入 URL' }]}
                extra="路径参数用 {name}，例如 /users/{id}"
              >
                <Input placeholder="http://127.0.0.1:8080/api/users/{id}" />
              </Form.Item>
            </div>
          </FormSection>
          <FormSection
            title="请求与鉴权"
            description={
              editingCustom && editingCustom.has_headers
                ? `已配置：${editingCustom.header_keys.join('、') || '已加密'}；留空保持现有值。`
                : '每行一个 Header，值会加密保存。'
            }
          >
            <Form.Item name="headers" noStyle>
              <Input.TextArea
                autoSize={{ minRows: 2, maxRows: 4 }}
                placeholder={'Authorization: Bearer xxx\nX-API-Key: xxx'}
              />
            </Form.Item>
          </FormSection>
          <FormSection
            title="参数 Schema"
            description="必须是 type=object 的 JSON Schema；模型会按这个 Schema 生成调用参数。"
          >
            <Form.Item name="input_schema" noStyle>
              <Input.TextArea
                autoSize={{ minRows: 5, maxRows: 10 }}
                className="settings-mono"
              />
            </Form.Item>
          </FormSection>
          <FormSection
            title="权限与元数据"
            description="允许主机用于 SSRF 防护；只读工具可以免审批直接执行。"
          >
            <div className="settings-form-grid">
              <Form.Item
                name="allowed_hosts"
                label="允许主机"
                extra="留空默认只允许 URL 中的主机。"
              >
                <Select
                  mode="tags"
                  tokenSeparators={[',', ' ']}
                  placeholder="api.internal"
                  options={[]}
                />
              </Form.Item>
              <Form.Item name="domain" label="领域">
                <Input placeholder="service / user / order" />
              </Form.Item>
              <Form.Item name="tags" label="标签">
                <Select
                  mode="tags"
                  tokenSeparators={[',', ' ']}
                  placeholder="readonly、internal"
                  options={[]}
                />
              </Form.Item>
              <Form.Item name="version" label="版本">
                <Input placeholder="1.0" />
              </Form.Item>
              <Form.Item name="timeout_seconds" label="超时（秒）">
                <InputNumber min={1} max={60} style={{ width: '100%' }} />
              </Form.Item>
              <Form.Item name="approval_mode" label="审批策略">
                <Select
                  options={[
                    { value: 'auto', label: '自动：只读免审批，其余需审批' },
                    { value: 'always', label: '全部需要审批' },
                  ]}
                />
              </Form.Item>
            </div>
            <div className="settings-switch-row">
              <Form.Item name="read_only" label="只读工具" valuePropName="checked">
                <Switch />
              </Form.Item>
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
            </div>
          </FormSection>
        </Form>
      </Modal>
  )
}
