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

export function SshImportModal({ c }: { c: SettingsController }) {
  const {
    loading,
    sshImportOpen,
    setSshImportOpen,
    sshImportLoading,
    sshImporting,
    sshHosts,
    sshImportError,
    sshImportGroup,
    setSshImportGroup,
    selectedSshAliases,
    setSelectedSshAliases,
    selectableSshAliases,
    loadSshHosts,
    submitSshImport,
  } = c
  return (
      <Modal
        title="从 SSH 配置导入"
        open={sshImportOpen}
        onCancel={() => setSshImportOpen(false)}
        width={820}
        footer={[
          <Button key="cancel" onClick={() => setSshImportOpen(false)}>
            取消
          </Button>,
          <Button
            key="refresh"
            icon={<ReloadOutlined />}
            loading={sshImportLoading}
            onClick={() => void loadSshHosts()}
          >
            重新读取
          </Button>,
          <Button
            key="import"
            type="primary"
            loading={sshImporting}
            disabled={selectedSshAliases.length === 0}
            onClick={() => void submitSshImport()}
          >
            导入 {selectedSshAliases.length} 台
          </Button>,
        ]}
        forceRender
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="读取本机 ~/.ssh/config（含 Include），不会读取私钥内容。"
            description="相同的 Host、用户和端口会自动标为重复；代理跳转由 SSH 配置在连接时解析。"
          />
          <div className="ssh-import-toolbar">
            <Input
              value={sshImportGroup}
              onChange={(event) => setSshImportGroup(event.target.value)}
              placeholder="导入到分组（可选）"
              allowClear
            />
            <Button
              type="link"
              size="small"
              onClick={() =>
                setSelectedSshAliases((current) =>
                  selectableSshAliases.every((alias) =>
                    current.includes(alias),
                  )
                    ? []
                    : selectableSshAliases,
                )
              }
            >
              {selectableSshAliases.every((alias) =>
                selectedSshAliases.includes(alias),
              )
                ? '取消全选'
                : '全选可导入'}
            </Button>
          </div>
          {sshImportError && (
            <Alert type="warning" showIcon message={sshImportError} />
          )}
          {sshImportLoading ? (
            <div className="ssh-import-loading">
              <Spin />
            </div>
          ) : sshHosts.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="没有读取到 SSH 配置主机"
            />
          ) : (
            <div className="ssh-import-list">
              {sshHosts.map((host) => {
                const disabled = Boolean(
                  host.error || host.already_imported || host.duplicate_of,
                )
                return (
                  <label
                    key={host.alias}
                    className={`ssh-import-row${disabled ? ' is-disabled' : ''}`}
                  >
                    <Checkbox
                      disabled={disabled}
                      checked={selectedSshAliases.includes(host.alias)}
                      onChange={(event) =>
                        setSelectedSshAliases((current) =>
                          event.target.checked
                            ? [...current, host.alias]
                            : current.filter((alias) => alias !== host.alias),
                        )
                      }
                    />
                    <div className="ssh-import-main">
                      <div className="ssh-import-title">
                        <span className="settings-mono">{host.alias}</span>
                        {host.already_imported && <Tag>已导入</Tag>}
                        {host.duplicate_of && (
                          <Tag color="orange">重复于 {host.duplicate_of}</Tag>
                        )}
                        {host.error && <Tag color="red">解析失败</Tag>}
                      </div>
                      <div className="ssh-import-meta">
                        {host.error
                          ? host.error
                          : `${host.user || '?'}@${host.hostname || '?'}:${host.port}`}
                        {host.identity_file
                          ? ` · 密钥 ${host.identity_file.split('/').pop()}`
                          : ''}
                        {host.proxy_jump
                          ? ` · ProxyJump ${host.proxy_jump}`
                          : ''}
                      </div>
                    </div>
                  </label>
                )
              })}
            </div>
          )}
        </Space>
      </Modal>
  )
}
