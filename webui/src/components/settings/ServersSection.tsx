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

import { AccessNodesSettings } from '../AccessNodesSettings'
import { ConnectionsSettings } from '../ConnectionsSettings'
import { ExternalToolsSettings } from '../ExternalToolsSettings'
import { GroupSelect } from '../GroupSelect'
import { InteractionProfilesSettings } from '../InteractionProfilesSettings'
import { OtpSettings } from '../OtpSettings'
import { ProviderModelsModal } from '../ProviderModelsModal'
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
} from '../../api'
import { useSettingsController, type SettingsController } from './useSettingsController'
import {
  CONNECTION_TABS,
  ContextBudgetKInput,
  FormSection,
  NAV_GROUPS,
  NAV_ITEMS,
  SERVER_TEST_STAGE_LABELS,
  SettingsEmpty,
  SettingsMeta,
  SettingsPanel,
  SettingsStatusBadge,
  contextSourceLabel,
  copyText,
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
  serverCardDetail,
  type ConnectionTab,
  type SectionKey,
  type SettingsPageProps,
  type TestModalState,
} from './shared'

const { Text, Title } = Typography

export function ServersSection({ c }: { c: SettingsController }) {
  const {
    setGroupFilter,
    servers,
    otpCredentials,
    loading,
    testingServerId,
    connectingServerId,
    recordingTarget,
    recordingId,
    recordingPhase,
    testingAllServers,
    visibleServers,
    reloadAfterChange,
    openServerModal,
    testServer,
    testAllServers,
    launchConnect,
    copyConnectCommand,
    downloadConnectScript,
    startRecording,
    openSshImport,
  } = c
  const renderServersList = () => (
    servers.length === 0 ? (
      <SettingsPanel
        icon={<CloudServerOutlined />}
        title="SSH 主机"
        description="只有加入白名单的主机才能被运维工具访问，对话中的环境选择也复用这里的别名。"
      >
        <SettingsEmpty
          icon={<CloudServerOutlined />}
          title="还没有授权服务器"
          description="添加 SSH 目标后，诊断、日志检索和受控命令才能访问对应主机。"
          action={
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => openServerModal()}
            >
              添加服务器
            </Button>
          }
        />
      </SettingsPanel>
    ) : visibleServers.length === 0 ? (
      <div className="settings-empty">
        <div className="settings-empty-icon">
          <CloudServerOutlined />
        </div>
        <div className="settings-empty-title">当前分组下没有目标服务器</div>
        <div className="settings-empty-desc">
          分组只影响列表展示，可以清除筛选查看全部服务器。
        </div>
        <div className="settings-empty-action">
          <Button onClick={() => setGroupFilter(null)}>显示全部</Button>
        </div>
      </div>
    ) : (
      <div className="settings-resource-list is-grid">
        {visibleServers.map((target) => {
          const detail = serverCardDetail(target)
          return (
            <article
              key={target.id}
              className="settings-resource-card settings-grid-card"
            >
              <div className="settings-card-head">
                <div className="settings-card-identity">
                  <span className="settings-resource-icon">
                    <CloudServerOutlined />
                  </span>
                  <div className="settings-card-title-block">
                    <div className="settings-card-title-row">
                      <span className="settings-card-title settings-mono">
                        {target.alias}
                      </span>
                      {target.group_name && (
                        <Tag color="purple">{target.group_name}</Tag>
                      )}
                      {!target.enabled && <Tag>已停用</Tag>}
                      {target.default_connection ? (
                        <Tag color="cyan">
                          经 {target.default_connection.name}
                        </Tag>
                      ) : target.legacy_connection ? (
                        <Tag color="orange">旧版连接</Tag>
                      ) : (
                        <Tag>直连</Tag>
                      )}
                      {target.name && target.name !== target.alias && (
                        <Tag color="geekblue">{target.name}</Tag>
                      )}
                      {!target.default_connection &&
                        target.otp_credential_id && (
                          <Tag color="gold">
                            TOTP{' '}
                            {otpCredentials.find(
                              (item) =>
                                item.id === target.otp_credential_id,
                            )?.name || '已关联'}
                          </Tag>
                        )}
                    </div>
                    <div className="settings-card-subtitle settings-mono">
                      {detail.address}
                    </div>
                    {detail.configLine && (
                      <div className="settings-ssh-origin" title={detail.configLine}>
                        {detail.configLine}
                      </div>
                    )}
                    <div
                      className={`settings-health ${
                        target.last_test_ok === true
                          ? 'is-ok'
                          : target.last_test_ok === false
                            ? 'is-error'
                            : 'is-unknown'
                      }`}
                      title={
                        target.last_test_error ||
                        (target.last_tested_at
                          ? `最近检测：${formatTestedAt(target.last_tested_at)}`
                          : '尚未检测')
                      }
                    >
                      <span className="settings-health-dot" />
                      <span>
                        {target.last_test_ok === true
                          ? '在线'
                          : target.last_test_ok === false
                            ? '离线'
                            : '未检测'}
                      </span>
                      {target.last_tested_at && (
                        <span className="settings-health-time">
                          {formatTestedAt(target.last_tested_at)}
                        </span>
                      )}
                      {target.last_test_error && (
                        <span className="settings-health-error">
                          {target.last_test_error}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <Space
                  wrap
                  className="settings-card-actions settings-grid-card-actions"
                >
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        {
                          key: 'launch',
                          icon: <DesktopOutlined />,
                          label: '打开默认终端',
                        },
                        {
                          key: 'copy',
                          icon: <CopyOutlined />,
                          label: '复制连接命令',
                        },
                        {
                          key: 'script',
                          icon: <DownloadOutlined />,
                          label: '下载连接脚本',
                        },
                        ...(target.compat_mode === 'native_tssh'
                          ? [
                              { type: 'divider' as const },
                              {
                                key: 'record',
                                icon: <VideoCameraOutlined />,
                                label:
                                  recordingTarget?.id === target.id &&
                                  recordingId
                                    ? recordingPhase === 'review'
                                      ? '查看录制草稿'
                                      : '查看进行中的录制'
                                    : '录制登录交互',
                              },
                            ]
                          : []),
                        { type: 'divider' },
                        {
                          key: 'securecrt',
                          label: 'SecureCRT 原生会话（待适配）',
                          disabled: true,
                        },
                      ],
                      onClick: ({ key }) => {
                        if (key === 'launch') void launchConnect(target)
                        else if (key === 'copy') void copyConnectCommand(target)
                        else if (key === 'script') void downloadConnectScript(target)
                        else if (key === 'record') void startRecording(target)
                      },
                    }}
                  >
                    <Tooltip title="通过连接链路打开终端">
                      <Button
                        size="small"
                        type="text"
                        aria-label="连接"
                        icon={<DesktopOutlined />}
                        loading={connectingServerId === target.id}
                      />
                    </Tooltip>
                  </Dropdown>
                  <Tooltip
                    title={
                      target.default_connection ? '测试链路' : '测试 SSH'
                    }
                  >
                    <Button
                      size="small"
                      type="text"
                      aria-label={
                        target.default_connection ? '测试链路' : '测试 SSH'
                      }
                      icon={<PlayCircleOutlined />}
                      loading={testingServerId === target.id}
                      onClick={() => void testServer(target)}
                    />
                  </Tooltip>
                  <Tooltip title="编辑服务器">
                    <Button
                      size="small"
                      type="text"
                      aria-label="编辑服务器"
                      icon={<EditOutlined />}
                      onClick={() => openServerModal(target)}
                    />
                  </Tooltip>
                  <Popconfirm
                    title={`删除服务器「${target.alias}」？`}
                    description="删除后智能体将不能再操作该主机。"
                    onConfirm={async () => {
                      try {
                        await api.deleteServerTarget(target.id)
                        message.success('已删除')
                        await reloadAfterChange()
                      } catch (error) {
                        message.error(`删除失败：${errorText(error)}`)
                      }
                    }}
                  >
                    <Tooltip title="删除服务器">
                      <Button
                        size="small"
                        type="text"
                        danger
                        aria-label="删除服务器"
                        icon={<DeleteOutlined />}
                      />
                    </Tooltip>
                  </Popconfirm>
                </Space>
              </div>
              <div className="settings-meta-grid">
                <SettingsMeta
                  label="认证"
                  value={<span title={detail.authLine}>{detail.authLine}</span>}
                />
                <SettingsMeta
                  label="可重启服务"
                  value={<span title={detail.restart}>{detail.restart}</span>}
                />
                <SettingsMeta
                  label="连接方式"
                  span
                  value={
                    <span title={detail.connection}>{detail.connection}</span>
                  }
                />
                {target.description && (
                  <SettingsMeta
                    label="说明"
                    span
                    value={
                      <span title={target.description}>
                        {target.description}
                      </span>
                    }
                  />
                )}
              </div>
            </article>
          )
        })}
      </div>
    )
  )
  const renderServersSection = () => (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space wrap>
        <Button icon={<ImportOutlined />} onClick={openSshImport}>
          从 SSH 配置导入
        </Button>
        <Button
          icon={<SyncOutlined />}
          loading={testingAllServers}
          onClick={() => void testAllServers()}
        >
          批量检测
        </Button>
        <Button
          type="primary"
          icon={<PlusOutlined />}
          onClick={() => openServerModal()}
        >
          添加服务器
        </Button>
      </Space>
      {renderServersList()}
    </Space>
  )
  return renderServersSection()
}
