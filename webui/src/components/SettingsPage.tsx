import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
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
  CheckOutlined,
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
  type InteractionProfileInfo,
  type InteractionRecording,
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
import { isRemoteConnection } from '../api/client'
import { ConnectionSwitcher } from '../app/ConnectionSwitcher'
import { AboutSection } from './settings/AboutSection'
import { DevicesSection } from './settings/DevicesSection'
import { RemoteAccessSection } from './settings/RemoteAccessSection'
import { AppearanceSection } from './settings/AppearanceSection'
import { ConnectionsSection } from './settings/ConnectionsSection'
import { CommandPolicySection } from './settings/CommandPolicySection'
import { ApprovalSection } from './settings/ApprovalSection'
import { LocalResourcesSection } from './settings/LocalResourcesSection'
import { ModelSection } from './settings/ModelSection'
import { ProxySection } from './settings/ProxySection'
import { UsageAuditSection } from './settings/UsageAuditSection'
import { ModelImportModal } from './settings/modals/ModelImportModal'
import { ProviderModal } from './settings/modals/ProviderModal'
import { ServerModal } from './settings/modals/ServerModal'
import { RecordingModal } from './settings/modals/RecordingModal'
import { SshImportModal } from './settings/modals/SshImportModal'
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
    openModelImport,
    modelImportLoading,
    saveProvider,
    openServerModal,
    saveServer,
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
  } = c

  const [navQuery, setNavQuery] = useState('')

  useEffect(() => {
    /* MCP / 自定义工具已迁到能力中心，导航里不再有这两项；旧状态自动回退 */
    const known = NAV_ITEMS.some((item) => item.key === section)
    if (known && sectionEnabled(section)) return
    const first = NAV_ITEMS.find((item) => sectionEnabled(item.key))
    if (first) setSection(first.key)
  }, [section, sectionEnabled, setSection])

  const visibleNavItems = NAV_ITEMS.filter((item) => sectionEnabled(item.key))
  const visibleNavGroups = NAV_GROUPS.map((group) => ({
    ...group,
    items: visibleNavItems.filter((item) => item.group === group.key),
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
      case 'proxy':
        return <ProxySection />
      case 'external':
        return <ExternalToolsSettings onChanged={onChanged} />
      case 'approval':
        return <ApprovalSection c={c} />
      case 'policy':
        return <CommandPolicySection c={c} />
      case 'local':
        return <LocalResourcesSection />
      case 'monitor':
        return <UsageAuditSection c={c} />
      case 'appearance':
        return (
          <AppearanceSection
            themeMode={props.themeMode}
            onThemeModeChange={props.onThemeModeChange}
            themeResolved={props.themeResolved}
            colorPalette={props.colorPalette}
            onColorPaletteChange={props.onColorPaletteChange}
          />
        )
      case 'devices':
        return <DevicesSection runningCount={props.runningCount ?? 0} />
      case 'remote-access':
        return <RemoteAccessSection />
      case 'advanced':
        return <AboutSection c={c} />
      default:
        return null
    }
  }

  const setupStep = providers.length === 0 ? 0 : servers.length === 0 ? 1 : 2
  const storageLabel =
    status?.database === 'sqlite'
      ? '本地 SQLite'
      : status?.database === 'postgresql'
        ? 'PostgreSQL'
        : '配置中心'

  return (
    <Layout className="settings-page">
      <Sider width={248} theme="light" className="settings-sider">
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
        <div className="settings-sider-connection">
          <ConnectionSwitcher
            variant="sider"
            runningCount={props.runningCount ?? 0}
            onOpenSettings={() => setSection('devices')}
          />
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
            <div className="settings-setup-banner">
              <span className="settings-setup-banner-label">
                {firstRun ? '欢迎使用，先完成配置' : '配置待完成'}
              </span>
              <div className="settings-setup-banner-steps">
                <button
                  type="button"
                  className={`settings-setup-step ${
                    providers.length
                      ? 'is-done'
                      : setupStep === 0
                        ? 'is-current'
                        : ''
                  }`}
                  onClick={() => setSection('model')}
                >
                  <span className="settings-setup-step-dot">
                    {providers.length ? <CheckOutlined /> : '1'}
                  </span>
                  模型服务
                  <span className="settings-setup-step-state">
                    {providers.length ? '已配置' : '待配置'}
                  </span>
                </button>
                <span className="settings-setup-banner-sep" aria-hidden="true">
                  →
                </span>
                <button
                  type="button"
                  className={`settings-setup-step ${
                    servers.length
                      ? 'is-done'
                      : setupStep === 1
                        ? 'is-current'
                        : ''
                  }`}
                  onClick={() => {
                    setSection('connections')
                    setConnectionTab('servers')
                  }}
                >
                  <span className="settings-setup-step-dot">
                    {servers.length ? <CheckOutlined /> : '2'}
                  </span>
                  服务器
                  <span className="settings-setup-step-state">
                    {servers.length ? '已配置' : '待配置'}
                  </span>
                </button>
                <span className="settings-setup-banner-sep" aria-hidden="true">
                  →
                </span>
                <button
                  type="button"
                  className={`settings-setup-step ${
                    setupStep === 2 ? 'is-current' : ''
                  }`}
                  disabled={setupStep !== 2}
                  onClick={onClose}
                >
                  <span className="settings-setup-step-dot">3</span>
                  返回应用
                </button>
              </div>
              <span className="settings-setup-banner-note">
                配置保存后对新对话自动生效，不需要重启应用；密钥会加密存储。
              </span>
            </div>
          )}
          <div className="settings-page-head">
            <div className="settings-page-heading">
              <h1 className="settings-page-title">{currentNav.label}</h1>
              <p className="settings-page-desc">{currentNav.description}</p>
            </div>
            <div className="settings-page-actions">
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
              {section === 'model' &&
                window.opsDesktop?.isDesktop &&
                !isRemoteConnection() && (
                  <Button
                    icon={<ImportOutlined />}
                    loading={modelImportLoading}
                    onClick={openModelImport}
                  >
                    从其他客户端导入
                  </Button>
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
              {(section === 'model' || section === 'connections') && (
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

      <ModelImportModal c={c} />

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

      <TestResultModal c={c} />

      <GroupManagerModal c={c} />
    </Layout>
  )
}
