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
  AppstoreAddOutlined,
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

import { AccessNodesSettings } from './AccessNodesSettings'
import { ConnectionsSettings } from './ConnectionsSettings'
import { ExternalToolsSettings } from './ExternalToolsSettings'
import { GroupSelect } from './GroupSelect'
import { InteractionProfilesSettings } from './InteractionProfilesSettings'
import { OtpSettings } from './OtpSettings'
import { ProviderModelsModal } from './ProviderModelsModal'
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
} from '../api'
import { AdvancedSection } from './settings/AdvancedSection'
import { AppearanceSection } from './settings/AppearanceSection'
import { ConnectionsSection } from './settings/ConnectionsSection'
import { CustomToolsSection } from './settings/CustomToolsSection'
import { CommandPolicySection } from './settings/CommandPolicySection'
import { ApprovalSection } from './settings/ApprovalSection'
import { KnowledgeSection } from './settings/KnowledgeSection'
import { McpSection } from './settings/McpSection'
import { ModelSection } from './settings/ModelSection'
import { MonitorSection } from './settings/MonitorSection'
import { ProviderModal } from './settings/modals/ProviderModal'
import { ServerModal } from './settings/modals/ServerModal'
import { RecordingModal } from './settings/modals/RecordingModal'
import { SshImportModal } from './settings/modals/SshImportModal'
import { McpModal } from './settings/modals/McpModal'
import { McpPresetModal } from './settings/modals/McpPresetModal'
import { McpDiscoveryModal } from './settings/modals/McpDiscoveryModal'
import { CustomToolModal } from './settings/modals/CustomToolModal'
import { CustomToolTestModal } from './settings/modals/CustomToolTestModal'
import { TestResultModal } from './settings/modals/TestResultModal'
import { GroupManagerModal } from './settings/modals/GroupManagerModal'
import { useSettingsController } from './settings/useSettingsController'
import { useExtensionsController } from '../app/useExtensionsController'
export type { SectionKey } from './settings/shared'
import {
  CONNECTION_TABS,
  ContextBudgetKInput,
  FormSection,
  NAV_GROUPS,
  NAV_ITEMS,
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
  SERVER_TEST_STAGE_LABELS,
  serverCardDetail,
  type ConnectionTab,
  type SectionKey,
  type SettingsPageProps,
  type TestModalState,
} from './settings/shared'

const { Sider, Content } = Layout
const { Text, Title } = Typography

export function SettingsPage(props: SettingsPageProps) {
  const c = useSettingsController(props)
  const { sectionEnabled } = useExtensionsController()
  const {
    firstRun,
    initialSection,
    onClose,
    onChanged,
    onOpenMonitoring,
    onOpenKnowledge,
    section,
    setSection,
    connectionTab,
    setConnectionTab,
    groupFilter,
    setGroupFilter,
    groupManagerOpen,
    setGroupManagerOpen,
    renamingGroup,
    setRenamingGroup,
    groupSaving,
    setGroupSaving,
    providers,
    setProviders,
    servers,
    setServers,
    accessNodes,
    setAccessNodes,
    connections,
    setConnections,
    connectionGroups,
    setConnectionGroups,
    interactionProfiles,
    setInteractionProfiles,
    otpCredentials,
    setOtpCredentials,
    mcpServers,
    setMcpServers,
    customTools,
    setCustomTools,
    defaults,
    setDefaults,
    status,
    setStatus,
    loading,
    setLoading,
    saving,
    setSaving,
    providerModalOpen,
    setProviderModalOpen,
    editingProvider,
    setEditingProvider,
    modelsModalOpen,
    setModelsModalOpen,
    modelsProvider,
    setModelsProvider,
    serverModalOpen,
    setServerModalOpen,
    editingServer,
    setEditingServer,
    mcpModalOpen,
    setMcpModalOpen,
    editingMcp,
    setEditingMcp,
    testingProviderId,
    setTestingProviderId,
    testingServerId,
    setTestingServerId,
    connectingServerId,
    setConnectingServerId,
    recordingTarget,
    setRecordingTarget,
    recordingId,
    setRecordingId,
    recordingData,
    setRecordingData,
    recordingPhase,
    setRecordingPhase,
    recordingOpen,
    setRecordingOpen,
    recordingName,
    setRecordingName,
    recordingSteps,
    setRecordingSteps,
    recordingBind,
    setRecordingBind,
    recordingSaving,
    setRecordingSaving,
    testingAllServers,
    setTestingAllServers,
    sshImportOpen,
    setSshImportOpen,
    sshImportLoading,
    setSshImportLoading,
    sshImporting,
    setSshImporting,
    sshHosts,
    setSshHosts,
    sshImportError,
    setSshImportError,
    sshImportGroup,
    setSshImportGroup,
    selectedSshAliases,
    setSelectedSshAliases,
    discoveringMcpId,
    setDiscoveringMcpId,
    mcpDiscovery,
    setMcpDiscovery,
    customModalOpen,
    setCustomModalOpen,
    editingCustom,
    setEditingCustom,
    customTestTarget,
    setCustomTestTarget,
    customTestArguments,
    setCustomTestArguments,
    customTestResult,
    setCustomTestResult,
    customTestLoading,
    setCustomTestLoading,
    testModal,
    setTestModal,
    serverAuthMethod,
    nativeTssh,
    interactionProfileId,
    serverOtpCredential,
    serverHasLink,
    serverAuthNeedsConnection,
    serverNeedsAddress,
    sectionAutoSelected,
    defaultsSyncedRef,
    groupNames,
    selectableSshAliases,
    visibleServers,
    visibleNodes,
    visibleConnections,
    visibleOtpCredentials,
    load,
    currentNav,
    defaultProvider,
    reloadAfterChange,
    openProviderModels,
    openProviderModal,
    saveProvider,
    openServerModal,
    saveServer,
    openMcpModal,
    saveMcp,
    discoverMcp,
    openCustomModal,
    saveCustom,
    openCustomTest,
    sendCustomTest,
    testProvider,
    testServer,
    testAllServers,
    getConnectSpec,
    launchConnect,
    copyConnectCommand,
    downloadConnectScript,
    resetRecording,
    startRecording,
    openRecordingReview,
    saveRecording,
    loadSshHosts,
    openSshImport,
    submitSshImport,
    saveGroupRename,
    removeGroup,
    providerForm,
    serverForm,
    mcpForm,
    customForm,
  } = c

  const [navQuery, setNavQuery] = useState('')

  useEffect(() => {
    if (sectionEnabled(section)) return
    const first = NAV_ITEMS.find((item) => sectionEnabled(item.key))
    if (first) setSection(first.key)
  }, [section, sectionEnabled, setSection])

  const visibleNavGroups = NAV_GROUPS.map((group) => ({
    ...group,
    items: NAV_ITEMS.filter(
      (item) => item.group === group.key && sectionEnabled(item.key),
    ),
  })).filter((group) => group.items.length > 0)
  const navKeyword = navQuery.trim().toLowerCase()
  const filteredNavGroups = navKeyword
    ? visibleNavGroups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) =>
            `${item.label}${item.hint}`.toLowerCase().includes(navKeyword),
          ),
        }))
        .filter((group) => group.items.length > 0)
    : visibleNavGroups

  const renderSection = () => {
    if (!sectionEnabled(section)) return null
    switch (section) {
      case 'model':
        return <ModelSection c={c} />
      case 'connections':
        return <ConnectionsSection c={c} />
      case 'external':
        return <ExternalToolsSettings onChanged={onChanged} />
      case 'mcp':
        return <McpSection c={c} />
      case 'custom':
        return <CustomToolsSection c={c} />
      case 'approval':
        return <ApprovalSection c={c} />
      case 'policy':
        return <CommandPolicySection />
      case 'knowledge':
        return <KnowledgeSection c={c} />
      case 'monitor':
        return <MonitorSection c={c} />
      case 'appearance':
        return (
          <AppearanceSection
            themeMode={props.themeMode}
            onThemeModeChange={props.onThemeModeChange}
          />
        )
      case 'advanced':
        return <AdvancedSection c={c} />
      default:
        return null
    }
  }

  const setupStep = providers.length === 0 ? 0 : servers.length === 0 ? 1 : 2
  const resourceCount =
    section === 'model'
      ? providers.length
      : section === 'mcp'
        ? mcpServers.length
        : section === 'custom'
          ? customTools.length
          : null
  const storageLabel =
    status?.database === 'sqlite'
      ? '本地 SQLite'
      : status?.database === 'postgresql'
        ? 'PostgreSQL'
        : '配置中心'

  return (
    <Layout className="settings-page">
      <Sider width={264} theme="light" className="settings-sider">
        <div className="settings-sider-top">
          <Button
            type="text"
            icon={<ArrowLeftOutlined />}
            className="settings-back"
            onClick={onClose}
          >
            返回应用
          </Button>
          <Input
            allowClear
            aria-label="搜索设置"
            className="settings-search"
            placeholder="搜索设置..."
            prefix={<SearchOutlined />}
            value={navQuery}
            onChange={(event) => setNavQuery(event.target.value)}
          />
        </div>
        <div className="settings-nav">
          {filteredNavGroups.map((group) => (
            <div key={group.key} className="settings-nav-group">
              <div className="settings-nav-group-label">{group.label}</div>
              {group.items.map((item) => (
                <div
                  key={item.key}
                  className={`settings-nav-item ${
                    section === item.key ? 'active' : ''
                  }`}
                  onClick={() => setSection(item.key)}
                >
                  <span className="settings-nav-icon">{item.icon}</span>
                  <span className="settings-nav-label">
                    {item.label}
                    {item.future && (
                      <span className="settings-future">规划中</span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          ))}
          {filteredNavGroups.length === 0 && (
            <div className="settings-nav-empty">没有匹配的设置</div>
          )}
        </div>
        <div className="settings-sider-footer">
          <span
            className={`status-dot ${status?.needs_setup ? 'warn' : 'ok'}`}
          />
          <span>
            {status?.needs_setup ? '配置待完成' : '配置已就绪'} · {storageLabel}
          </span>
        </div>
      </Sider>
      <Content className="settings-content">
        <div className="settings-content-inner">
          {status?.needs_setup && (
            <Alert
              className="settings-setup-alert"
              type={firstRun ? 'warning' : 'info'}
              showIcon
              message={firstRun ? '欢迎使用，先完成两步配置' : '配置未完整'}
              description={
                <div>
                  <Steps
                    size="small"
                    current={setupStep}
                    items={[
                      {
                        title: '模型服务',
                        description: providers.length ? '已配置' : '待配置',
                        status: providers.length ? 'finish' : 'process',
                      },
                      {
                        title: '服务器',
                        description: servers.length ? '已配置' : '待配置',
                        status: servers.length
                          ? 'finish'
                          : setupStep === 1
                            ? 'process'
                            : 'wait',
                      },
                      {
                        title: '返回应用',
                        status: setupStep === 2 ? 'process' : 'wait',
                      },
                    ]}
                  />
                  <Text type="secondary">
                    配置保存后对新对话自动生效，不需要重启应用；密钥会加密存储。
                  </Text>
                </div>
              }
            />
          )}
          <div className="settings-page-head">
            <div className="settings-page-heading">
              <h1 className="settings-page-title">{currentNav.label}</h1>
              <p className="settings-page-desc">{currentNav.description}</p>
            </div>
            <div className="settings-page-actions">
              {resourceCount !== null && (
                <span className="settings-count">{resourceCount} 项</span>
              )}
              {section === 'connections' && (
                <div className="settings-group-filter">
                  <FilterOutlined className="settings-group-filter-icon" />
                  <Select
                    variant="borderless"
                    size="small"
                    allowClear
                    value={groupFilter ?? undefined}
                    onChange={(value) => setGroupFilter(value ?? null)}
                    style={{ width: 140 }}
                    placeholder="全部分组"
                    options={[
                      { value: '', label: '未分组' },
                      ...groupNames.map((name) => ({ value: name, label: name })),
                    ]}
                  />
                  <Tooltip title="分组只影响列表展示；新建或编辑链路时仍可选择其他分组的节点和口令">
                    <Button
                      size="small"
                      type="text"
                      icon={<SettingOutlined />}
                      onClick={() => {
                        setRenamingGroup(null)
                        setGroupManagerOpen(true)
                      }}
                    >
                      管理分组
                    </Button>
                  </Tooltip>
                </div>
              )}
              {section === 'model' && (
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => openProviderModal()}
                >
                  添加模型服务
                </Button>
              )}
              {section === 'mcp' && (
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => openMcpModal()}
                >
                  自定义 MCP
                </Button>
              )}
              {section === 'custom' && (
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => openCustomModal()}
                >
                  添加自定义工具
                </Button>
              )}
              {(section === 'model' ||
                section === 'connections' ||
                section === 'mcp' ||
                section === 'custom') && (
                <Tooltip title="刷新">
                  <Button
                    size="small"
                    type="text"
                    aria-label="刷新"
                    icon={<ReloadOutlined />}
                    onClick={() => void load(true)}
                  />
                </Tooltip>
              )}
            </div>
          </div>
          {loading ? (
            <div className="settings-loading">
              <Spin />
            </div>
          ) : (
            renderSection()
          )}
        </div>
      </Content>

      <ProviderModal c={c} />

      <ProviderModelsModal
        provider={modelsProvider}
        open={modelsModalOpen}
        onClose={() => setModelsModalOpen(false)}
        onChanged={reloadAfterChange}
        fallbackBudget={defaults?.context_max_tokens ?? 12000}
      />

      <ServerModal c={c} />

      <RecordingModal c={c} />

      <SshImportModal c={c} />

      <McpModal c={c} />

      <McpPresetModal
        preset={c.mcpPresetTarget}
        onClose={() => c.setMcpPresetTarget(null)}
        onInstalled={(server) => void c.handleMcpPresetInstalled(server)}
      />

      <McpDiscoveryModal c={c} />

      <CustomToolModal c={c} />

      <CustomToolTestModal c={c} />

      <TestResultModal c={c} />

      <GroupManagerModal c={c} />
    </Layout>
  )
}
