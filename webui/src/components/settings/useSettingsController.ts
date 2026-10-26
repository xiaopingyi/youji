/* 设置中心状态与操作（按业务域共享的控制器）。 */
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
  type McpPresetInfo,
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

import {
  CONNECTION_TABS,
  NAV_ITEMS,
  type ConnectionTab,
  type SectionKey,
  type SettingsPageProps,
  type TestModalState,
  copyText,
  downloadText,
  errorText,
  formatInteractionVars,
  isConnectionTab,
  matchesGroup,
  parseEnvText,
  parseHeaderText,
  parseInteractionVars,
} from './shared'

export function useSettingsController(props: SettingsPageProps) {
  const {
    firstRun,
    initialSection = 'model',
    onClose,
    onChanged,
    onOpenMonitoring,
    onOpenKnowledge,
  } = props
  const [section, setSection] = useState<SectionKey>(
    isConnectionTab(initialSection) ? 'connections' : initialSection,
  )
  const [connectionTab, setConnectionTab] = useState<ConnectionTab>(
    isConnectionTab(initialSection) ? initialSection : 'servers',
  )
  const [groupFilter, setGroupFilter] = useState<string | null>(null)
  const [groupManagerOpen, setGroupManagerOpen] = useState(false)
  const [renamingGroup, setRenamingGroup] = useState<{
    name: string
    value: string
  } | null>(null)
  const [groupSaving, setGroupSaving] = useState(false)
  const [providers, setProviders] = useState<ModelProviderInfo[]>([])
  const [servers, setServers] = useState<ServerTargetInfo[]>([])
  const [accessNodes, setAccessNodes] = useState<AccessNodeInfo[]>([])
  const [connections, setConnections] = useState<ConnectionLinkInfo[]>([])
  const [connectionGroups, setConnectionGroups] = useState<ConnectionGroupInfo[]>([])
  const [interactionProfiles, setInteractionProfiles] = useState<InteractionProfileInfo[]>([])
  const [otpCredentials, setOtpCredentials] = useState<OtpCredentialInfo[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([])
  const [customTools, setCustomTools] = useState<CustomToolInfo[]>([])
  const [defaults, setDefaults] = useState<SettingsDefaults | null>(null)
  const [status, setStatus] = useState<SettingsStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [providerModalOpen, setProviderModalOpen] = useState(false)
  const [editingProvider, setEditingProvider] = useState<ModelProviderInfo | null>(null)
  const [modelsModalOpen, setModelsModalOpen] = useState(false)
  const [modelsProvider, setModelsProvider] = useState<ModelProviderInfo | null>(null)
  const [serverModalOpen, setServerModalOpen] = useState(false)
  const [editingServer, setEditingServer] = useState<ServerTargetInfo | null>(null)
  const [mcpModalOpen, setMcpModalOpen] = useState(false)
  const [mcpPresets, setMcpPresets] = useState<McpPresetInfo[]>([])
  const [mcpPresetTarget, setMcpPresetTarget] = useState<McpPresetInfo | null>(null)
  const [editingMcp, setEditingMcp] = useState<McpServerInfo | null>(null)
  const [testingProviderId, setTestingProviderId] = useState<string | null>(null)
  const [testingServerId, setTestingServerId] = useState<string | null>(null)
  const [connectingServerId, setConnectingServerId] = useState<string | null>(null)
  const [recordingTarget, setRecordingTarget] = useState<ServerTargetInfo | null>(
    null,
  )
  const [recordingId, setRecordingId] = useState<string | null>(null)
  const [recordingData, setRecordingData] = useState<InteractionRecording | null>(
    null,
  )
  const [recordingPhase, setRecordingPhase] = useState<
    'idle' | 'starting' | 'recording' | 'review'
  >('idle')
  const [recordingOpen, setRecordingOpen] = useState(false)
  const [recordingName, setRecordingName] = useState('')
  const [recordingSteps, setRecordingSteps] = useState('')
  const [recordingBind, setRecordingBind] = useState(true)
  const [recordingSaving, setRecordingSaving] = useState(false)
  const [testingAllServers, setTestingAllServers] = useState(false)
  const [sshImportOpen, setSshImportOpen] = useState(false)
  const [sshImportLoading, setSshImportLoading] = useState(false)
  const [sshImporting, setSshImporting] = useState(false)
  const [sshHosts, setSshHosts] = useState<SshConfigHostCandidate[]>([])
  const [sshImportError, setSshImportError] = useState<string | null>(null)
  const [sshImportGroup, setSshImportGroup] = useState('')
  const [selectedSshAliases, setSelectedSshAliases] = useState<string[]>([])
  const [discoveringMcpId, setDiscoveringMcpId] = useState<string | null>(null)
  const [mcpDiscovery, setMcpDiscovery] = useState<{
    serverName: string
    tools: McpToolInfo[]
  } | null>(null)
  const [customModalOpen, setCustomModalOpen] = useState(false)
  const [editingCustom, setEditingCustom] = useState<CustomToolInfo | null>(null)
  const [customTestTarget, setCustomTestTarget] = useState<CustomToolInfo | null>(null)
  const [customTestArguments, setCustomTestArguments] = useState('{}')
  const [customTestResult, setCustomTestResult] = useState<CustomToolTestResult | null>(null)
  const [customTestLoading, setCustomTestLoading] = useState(false)
  const [testModal, setTestModal] = useState<TestModalState | null>(null)
  const [providerForm] = Form.useForm()
  const [serverForm] = Form.useForm()
  const [mcpForm] = Form.useForm()
  const [customForm] = Form.useForm()
  const [defaultsForm] = Form.useForm()
  const serverAuthMethod = (Form.useWatch('auth_method', serverForm) ??
    'key') as 'key' | 'password' | 'agent'
  const nativeTssh = Boolean(Form.useWatch('native_tssh', serverForm))
  const interactionProfileId = Form.useWatch('interaction_profile_id', serverForm) as
    | string
    | undefined
  const serverOtpCredential = Form.useWatch('otp_credential_id', serverForm)
  const serverHasLink = Boolean(editingServer?.default_connection)
  const serverAuthNeedsConnection = serverAuthMethod !== 'agent'
  const serverNeedsAddress = serverAuthNeedsConnection && !nativeTssh
  const sectionAutoSelected = useRef(false)
  const defaultsSyncedRef = useRef<SettingsDefaults | null>(null)

  const groupNames = connectionGroups
    .map((group) => group.name)
    .sort((left, right) => left.localeCompare(right, 'zh-CN'))
  const selectableSshAliases = sshHosts
    .filter(
      (host) => !host.error && !host.already_imported && !host.duplicate_of,
    )
    .map((host) => host.alias)
  const visibleServers = servers.filter((item) =>
    matchesGroup(item.group_name, groupFilter),
  )
  const visibleNodes = accessNodes.filter((item) =>
    matchesGroup(item.group_name, groupFilter),
  )
  const visibleConnections = connections.filter((item) =>
    matchesGroup(item.group_name, groupFilter),
  )
  const visibleOtpCredentials = otpCredentials.filter((item) =>
    matchesGroup(item.group_name, groupFilter),
  )

  useEffect(() => {
    if (isConnectionTab(initialSection)) {
      setSection('connections')
      setConnectionTab(initialSection)
    } else {
      setSection(initialSection)
    }
  }, [initialSection])

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const [
          providerList,
          serverList,
          nodeList,
          connectionList,
          connectionGroupList,
          interactionProfileList,
          otpList,
          mcpList,
          mcpPresetList,
          customList,
          defaultsData,
          statusData,
        ] = await Promise.all([
          api.listModelProviders(),
          api.listServerTargets(),
          api.listAccessNodes(),
          api.listConnections(),
          api.listConnectionGroups(),
          api.listInteractionProfiles(),
          api.listOtpCredentials(false),
          api.listMcpServers(),
          api.listMcpPresets(),
          api.listCustomTools(),
          api.getSettingsDefaults(),
          api.getSettingsStatus(),
        ])
        setProviders(providerList)
        setServers(serverList)
        setAccessNodes(nodeList)
        setConnections(connectionList)
        setConnectionGroups(connectionGroupList)
        setInteractionProfiles(interactionProfileList)
        setOtpCredentials(otpList)
        setMcpServers(mcpList)
        setMcpPresets(mcpPresetList)
        setCustomTools(customList)
        setDefaults(defaultsData)
        setStatus(statusData)
      } catch (error) {
        message.error(`读取设置失败：${errorText(error)}`)
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [],
  )

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!defaults || defaultsSyncedRef.current === defaults) return
    if (section !== 'defaults' && section !== 'approval') return
    defaultsSyncedRef.current = defaults
    defaultsForm.setFieldsValue({
      ...defaults,
      default_provider_id: defaults.default_provider_id ?? undefined,
      default_system_prompt: defaults.default_system_prompt ?? '',
    })
  }, [defaults, defaultsForm, section])

  useEffect(() => {
    if (loading || sectionAutoSelected.current) return
    sectionAutoSelected.current = true
    if (providers.length === 0) setSection('model')
    else if (servers.length === 0) setSection('servers')
  }, [loading, providers.length, servers.length])

  const currentNav = NAV_ITEMS.find((item) => item.key === section) ?? NAV_ITEMS[0]
  const defaultProvider =
    providers.find((provider) => provider.id === defaults?.default_provider_id) ??
    providers.find((provider) => provider.is_default) ??
    providers[0]

  const reloadAfterChange = useCallback(async () => {
    await load(true)
    onChanged()
  }, [load, onChanged])

  const openProviderModels = (provider: ModelProviderInfo) => {
    setModelsProvider(provider)
    setModelsModalOpen(true)
  }

  const openProviderModal = (provider?: ModelProviderInfo) => {
    setEditingProvider(provider ?? null)
    providerForm.resetFields()
    providerForm.setFieldsValue(
      provider
        ? {
            name: provider.name,
            base_url: provider.base_url,
            protocol: provider.protocol ?? 'openai',
            api_key: '',
            is_default: provider.is_default,
            enabled: provider.enabled,
            supports_tool_list_change: provider.supports_tool_list_change,
          }
        : {
            name: '',
            base_url: '',
            protocol: 'openai',
            api_key: '',
            is_default: providers.length === 0,
            supports_tool_list_change: true,
            enabled: true,
          },
    )
    setProviderModalOpen(true)
  }

  const saveProvider = async () => {
    const values = await providerForm.validateFields()
    const isNew = !editingProvider
    const payload: ModelProviderPayload = {
      name: values.name.trim(),
      base_url: values.base_url.trim(),
      protocol: values.protocol || 'openai',
      is_default: Boolean(values.is_default),
      enabled: Boolean(values.enabled),
      supports_tool_list_change: Boolean(values.supports_tool_list_change),
    }
    if (values.api_key?.trim()) payload.api_key = values.api_key.trim()
    setSaving(true)
    try {
      const saved = editingProvider
        ? await api.updateModelProvider(editingProvider.id, payload)
        : await api.createModelProvider(payload)
      setProviderModalOpen(false)
      message.success(
        payload.protocol === 'anthropic'
          ? '连接已保存；Anthropic 协议适配将在下一阶段接入'
          : isNew
            ? '连接已创建，请在模型目录中获取并添加模型'
            : '模型连接已更新',
      )
      await reloadAfterChange()
      if (isNew || saved.model_count === 0) {
        openProviderModels(saved)
      }
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const openServerModal = (target?: ServerTargetInfo) => {
    setEditingServer(target ?? null)
    serverForm.resetFields()
    serverForm.setFieldsValue(
      target
        ? {
            alias: target.alias,
            name: target.name ?? '',
            group_name: target.group_name ?? '',
            description: target.description ?? '',
            address: target.address ?? '',
            ssh_user: target.ssh_user ?? '',
            ssh_port: target.ssh_port,
            identity_file: target.identity_file ?? '',
            auth_method: target.auth_method ?? 'key',
            native_tssh: target.compat_mode === 'native_tssh',
            config_alias: target.config_alias ?? '',
            interaction_profile_id: target.interaction_profile_id ?? undefined,
            interaction_vars: formatInteractionVars(target.interaction_vars),
            compat_post_steps: target.compat_post_steps ?? '',
            password: '',
            otp_credential_id: target.otp_credential_id ?? undefined,
            otp_mode: target.otp_mode ?? 'interactive',
            restartable_services: target.restartable_services,
            enabled: target.enabled,
          }
        : {
            alias: '',
            name: '',
            group_name: '',
            address: '',
            ssh_port: 22,
            auth_method: 'key',
            native_tssh: false,
            config_alias: '',
            interaction_profile_id: undefined,
            interaction_vars: '',
            compat_post_steps: '',
            password: '',
            otp_mode: 'interactive',
            restartable_services: [],
            enabled: true,
          },
    )
    setServerModalOpen(true)
  }

  const saveServer = async () => {
    const values = await serverForm.validateFields()
    const authMethod = (values.auth_method || 'key') as
      | 'key'
      | 'password'
      | 'agent'
    let interactionVars: Record<string, string> = {}
    if (nativeTssh && values.interaction_profile_id) {
      try {
        interactionVars = parseInteractionVars(values.interaction_vars)
      } catch (error) {
        message.error(error instanceof Error ? error.message : String(error))
        return
      }
    }
    const payload: ServerTargetPayload = {
      alias: values.alias.trim(),
      name: values.name?.trim() || null,
      group_name: values.group_name?.trim() || null,
      description: values.description?.trim() || null,
      address: nativeTssh ? null : values.address?.trim() || null,
      ssh_user: nativeTssh ? null : values.ssh_user?.trim() || null,
      ssh_port: nativeTssh ? 22 : Number(values.ssh_port || 22),
      auth_method: nativeTssh ? 'agent' : authMethod,
      identity_file: nativeTssh
        ? null
        : authMethod === 'key'
          ? values.identity_file?.trim() || null
          : null,
      password: nativeTssh
        ? null
        : authMethod === 'password' && values.password
          ? values.password
          : null,
      otp_credential_id:
        nativeTssh || serverHasLink
          ? null
          : values.otp_credential_id || null,
      otp_mode:
        nativeTssh || serverHasLink
          ? 'interactive'
          : values.otp_mode || 'interactive',
      compat_mode: nativeTssh ? 'native_tssh' : 'native',
      config_alias: nativeTssh ? values.config_alias?.trim() || null : null,
      interaction_profile_id:
        nativeTssh && values.interaction_profile_id
          ? values.interaction_profile_id
          : null,
      interaction_vars: nativeTssh ? interactionVars : {},
      compat_post_steps:
        nativeTssh && !values.interaction_profile_id
          ? values.compat_post_steps || ''
          : undefined,
      restartable_services: values.restartable_services ?? [],
      enabled: Boolean(values.enabled),
    }
    setSaving(true)
    try {
      if (editingServer) {
        await api.updateServerTarget(editingServer.id, payload)
      } else {
        await api.createServerTarget(payload)
      }
      message.success(editingServer ? '服务器已更新' : '服务器已添加')
      setServerModalOpen(false)
      await reloadAfterChange()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const openMcpModal = (server?: McpServerInfo) => {
    setEditingMcp(server ?? null)
    mcpForm.resetFields()
    mcpForm.setFieldsValue(
      server
        ? {
            ...server,
            env: '',
            args: server.args,
            allowed_tools: server.allowed_tools,
          }
        : {
            name: '',
            description: '',
            command: '',
            args: [],
            env: '',
            approval_mode: 'auto',
            allowed_tools: [],
            trust_readonly_annotations: false,
            timeout_seconds: 30,
            enabled: true,
          },
    )
    setMcpModalOpen(true)
  }

  const saveMcp = async () => {
    const values = await mcpForm.validateFields()
    let env: Record<string, string> | undefined
    try {
      const envText = String(values.env || '').trim()
      if (envText) env = parseEnvText(envText)
    } catch (error) {
      message.error(errorText(error))
      return
    }
    const payload: McpServerPayload = {
      name: values.name.trim(),
      description: values.description?.trim() || null,
      command: values.command.trim(),
      args: values.args ?? [],
      approval_mode: values.approval_mode,
      allowed_tools: values.allowed_tools ?? [],
      trust_readonly_annotations: Boolean(values.trust_readonly_annotations),
      timeout_seconds: Number(values.timeout_seconds || 30),
      enabled: Boolean(values.enabled),
    }
    if (env) payload.env = env
    setSaving(true)
    try {
      if (editingMcp) {
        await api.updateMcpServer(editingMcp.id, payload)
      } else {
        await api.createMcpServer(payload)
      }
      message.success('MCP Server 已保存，下一条消息生效')
      setMcpModalOpen(false)
      await load(true)
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const discoverMcp = async (server: McpServerInfo) => {
    setDiscoveringMcpId(server.id)
    try {
      const tools = await api.discoverMcpTools(server.id)
      setMcpDiscovery({ serverName: server.name, tools })
    } catch (error) {
      message.error(`发现工具失败：${errorText(error)}`)
    } finally {
      setDiscoveringMcpId(null)
    }
  }

  const handleMcpPresetInstalled = async (server: McpServerInfo) => {
    setMcpPresetTarget(null)
    await load(true)
    await discoverMcp(server)
  }

  const openCustomModal = (tool?: CustomToolInfo) => {
    setEditingCustom(tool ?? null)
    customForm.resetFields()
    customForm.setFieldsValue(
      tool
        ? {
            ...tool,
            headers: '',
            input_schema: JSON.stringify(tool.input_schema, null, 2),
            domain: tool.domain ?? '',
            tags: tool.tags,
            allowed_hosts: tool.allowed_hosts,
          }
        : {
            name: '',
            description: '',
            method: 'GET',
            url: '',
            headers: '',
            input_schema: '{\n  "type": "object",\n  "properties": {}\n}',
            allowed_hosts: [],
            domain: '',
            tags: [],
            read_only: true,
            approval_mode: 'auto',
            timeout_seconds: 15,
            enabled: true,
            version: '1.0',
          },
    )
    setCustomModalOpen(true)
  }

  const saveCustom = async () => {
    const values = await customForm.validateFields()
    let schema: Record<string, unknown>
    try {
      schema = JSON.parse(values.input_schema || '{}') as Record<string, unknown>
    } catch {
      message.error('输入 Schema 不是合法 JSON')
      return
    }
    let headers: Record<string, string> | undefined
    try {
      const text = String(values.headers || '').trim()
      if (text) headers = parseHeaderText(text)
    } catch (error) {
      message.error(errorText(error))
      return
    }
    const payload: CustomToolPayload = {
      name: values.name.trim(),
      description: values.description?.trim() || null,
      method: values.method,
      url: values.url.trim(),
      input_schema: schema,
      allowed_hosts: values.allowed_hosts ?? [],
      domain: values.domain?.trim() || null,
      tags: values.tags ?? [],
      read_only: Boolean(values.read_only),
      approval_mode: values.approval_mode,
      timeout_seconds: Number(values.timeout_seconds || 15),
      enabled: Boolean(values.enabled),
      version: values.version?.trim() || '1.0',
    }
    if (headers) payload.headers = headers
    setSaving(true)
    try {
      if (editingCustom) {
        await api.updateCustomTool(editingCustom.id, payload)
      } else {
        await api.createCustomTool(payload)
      }
      message.success('自定义工具已保存，新运行直接生效')
      setCustomModalOpen(false)
      await load(true)
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const openCustomTest = (tool: CustomToolInfo) => {
    setCustomTestTarget(tool)
    setCustomTestArguments('{}')
    setCustomTestResult(null)
  }

  const sendCustomTest = async () => {
    if (!customTestTarget) return
    let args: Record<string, unknown>
    try {
      args = JSON.parse(customTestArguments || '{}') as Record<string, unknown>
    } catch {
      message.error('测试参数不是合法 JSON')
      return
    }
    setCustomTestLoading(true)
    try {
      setCustomTestResult(await api.testCustomTool(customTestTarget.id, args))
    } catch (error) {
      setCustomTestResult({ ok: false, error: errorText(error) })
    } finally {
      setCustomTestLoading(false)
    }
  }

  const saveDefaults = async () => {
    const values = defaultsForm.getFieldsValue()
    // 两个设置页共用一份配置，切页后未挂载的字段不会出现在 getFieldsValue 中
    const systemPrompt =
      values.default_system_prompt === undefined
        ? defaults?.default_system_prompt ?? null
        : values.default_system_prompt?.trim() || null
    setSaving(true)
    try {
      const updated = await api.updateSettingsDefaults({
        default_provider_id:
          values.default_provider_id || defaults?.default_provider_id || undefined,
        default_max_iterations: Number(
          values.default_max_iterations ?? defaults?.default_max_iterations ?? 12,
        ),
        default_knowledge_scope:
          values.default_knowledge_scope ?? defaults?.default_knowledge_scope ?? 'public',
        default_system_prompt: systemPrompt,
        approval_ttl_minutes: Number(
          values.approval_ttl_minutes ?? defaults?.approval_ttl_minutes ?? 30,
        ),
        context_max_tokens: Number(
          values.context_max_tokens ?? defaults?.context_max_tokens ?? 12000,
        ),
        context_ref_retention_days: Number(
          values.context_ref_retention_days ??
            defaults?.context_ref_retention_days ??
            30,
        ),
        run_max_total_tokens: Number(
          values.run_max_total_tokens ?? defaults?.run_max_total_tokens ?? 200000,
        ),
        run_max_active_seconds: Number(
          values.run_max_active_seconds ??
            defaults?.run_max_active_seconds ??
            900,
        ),
        run_max_tool_calls: Number(
          values.run_max_tool_calls ?? defaults?.run_max_tool_calls ?? 30,
        ),
        run_max_cost_usd: Number(
          values.run_max_cost_usd ?? defaults?.run_max_cost_usd ?? 0,
        ),
      })
      setDefaults(updated)
      defaultsForm.setFieldsValue({
        ...updated,
        default_provider_id: updated.default_provider_id ?? undefined,
        default_system_prompt: updated.default_system_prompt ?? '',
      })
      message.success('默认配置已保存')
      await reloadAfterChange()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const testProvider = async (provider: ModelProviderInfo) => {
    setTestingProviderId(provider.id)
    try {
      const result = await api.testModelProvider(provider.id)
      setTestModal({ kind: 'provider', title: `连接测试 · ${provider.name}`, result })
    } catch (error) {
      message.error(`测试失败：${errorText(error)}`)
    } finally {
      setTestingProviderId(null)
    }
  }

  const testServer = async (target: ServerTargetInfo) => {
    setTestingServerId(target.id)
    try {
      const result = await api.testServerTarget(target.id)
      setTestModal({
        kind: 'server',
        title: `${target.default_connection ? '链路测试' : 'SSH 测试'} · ${target.alias}`,
        result,
      })
    } catch (error) {
      message.error(`测试失败：${errorText(error)}`)
    } finally {
      setTestingServerId(null)
    }
  }

  const testAllServers = async () => {
    setTestingAllServers(true)
    try {
      const result = await api.testAllServerTargets()
      await load(true)
      if (result.failed > 0) {
        message.warning(
          `检测完成：${result.ok} 台在线，${result.failed} 台异常；可在卡片上查看失败原因`,
        )
      } else {
        message.success(`检测完成：${result.ok} 台全部在线`)
      }
    } catch (error) {
      message.error(`批量检测失败：${errorText(error)}`)
    } finally {
      setTestingAllServers(false)
    }
  }

  const getConnectSpec = async (
    target: ServerTargetInfo,
    launch: boolean,
  ): Promise<ConnectSessionSpec> =>
    api.connectServerTarget(target.id, { launch })

  const launchConnect = async (target: ServerTargetInfo) => {
    setConnectingServerId(target.id)
    try {
      const spec = await getConnectSpec(target, true)
      message.success(
        spec.agent_managed
          ? '已启动 Agent 托管连接，终端将接管后续交互'
          : `已在默认终端打开 ${target.alias}`,
      )
    } catch (error) {
      message.error(`连接失败：${errorText(error)}`)
    } finally {
      setConnectingServerId(null)
    }
  }

  const copyConnectCommand = async (target: ServerTargetInfo) => {
    setConnectingServerId(target.id)
    try {
      const spec = await getConnectSpec(target, false)
      await copyText(spec.command, '连接命令已复制')
    } catch (error) {
      message.error(`生成连接命令失败：${errorText(error)}`)
    } finally {
      setConnectingServerId(null)
    }
  }

  const downloadConnectScript = async (target: ServerTargetInfo) => {
    setConnectingServerId(target.id)
    try {
      const spec = await getConnectSpec(target, false)
      downloadText(spec.script, `connect-${target.alias}.command`)
      message.success('连接脚本已下载')
    } catch (error) {
      message.error(`生成连接脚本失败：${errorText(error)}`)
    } finally {
      setConnectingServerId(null)
    }
  }

  const resetRecording = () => {
    setRecordingTarget(null)
    setRecordingId(null)
    setRecordingData(null)
    setRecordingPhase('idle')
    setRecordingOpen(false)
    setRecordingName('')
    setRecordingSteps('')
    setRecordingBind(true)
  }

  const startRecording = async (
    target: ServerTargetInfo,
    force = false,
  ) => {
    if (!force && recordingTarget?.id === target.id && recordingId) {
      setRecordingOpen(true)
      return
    }
    resetRecording()
    setRecordingTarget(target)
    setRecordingPhase('starting')
    setRecordingOpen(true)
    setRecordingBind(true)
    try {
      const spec = await api.startInteractionRecording(target.id, {
        launch: true,
      })
      setRecordingId(spec.recording_id)
      setRecordingPhase('recording')
      setRecordingName(`${target.alias} 交互流程`)
      message.success('录制终端已打开，请完成一次登录')
    } catch (error) {
      setRecordingPhase('idle')
      setRecordingTarget(null)
      setRecordingOpen(false)
      message.error(`开始录制失败：${errorText(error)}`)
    }
  }

  const openRecordingReview = (data: InteractionRecording) => {
    setRecordingData(data)
    setRecordingPhase('review')
    setRecordingSteps(data.draft_steps || '')
    if (!recordingName) {
      setRecordingName(
        `${recordingTarget?.alias || data.target_alias} 交互流程`,
      )
    }
  }

  const saveRecording = async () => {
    if (!recordingTarget) return
    const steps = recordingSteps.trim()
    if (!steps) {
      message.warning('草稿为空，请先补全交互步骤')
      return
    }
    setRecordingSaving(true)
    try {
      const profile = await api.createInteractionProfile({
        name: recordingName.trim() || `${recordingTarget.alias} 交互流程`,
        description: `录制自 ${recordingTarget.alias}`,
        steps,
      })
      if (recordingBind) {
        await api.updateServerTarget(recordingTarget.id, {
          interaction_profile_id: profile.id,
        })
      }
      message.success(
        recordingBind
          ? '已保存交互流程并绑定到当前服务器'
          : '已保存交互流程',
      )
      resetRecording()
      await reloadAfterChange()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setRecordingSaving(false)
    }
  }

  useEffect(() => {
    if (!recordingId || recordingPhase === 'review' || recordingPhase === 'idle') {
      return
    }
    let cancelled = false
    const poll = async () => {
      try {
        const data = await api.getInteractionRecording(recordingId)
        if (cancelled) return
        setRecordingData(data)
        if (data.status !== 'recording') {
          openRecordingReview(data)
        }
      } catch {
        // 录制文件刚创建时可能短暂不可读，下一次轮询再试。
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordingId, recordingPhase])

  const loadSshHosts = async () => {
    setSshImportLoading(true)
    setSshImportError(null)
    try {
      const data = await api.listSshConfigHosts()
      setSshHosts(data.hosts)
      setSshImportError(data.error)
      setSelectedSshAliases([])
    } catch (error) {
      setSshHosts([])
      setSshImportError(errorText(error))
    } finally {
      setSshImportLoading(false)
    }
  }

  const openSshImport = () => {
    setSshImportOpen(true)
    setSshImportGroup('')
    void loadSshHosts()
  }

  const submitSshImport = async () => {
    if (selectedSshAliases.length === 0) {
      message.warning('请选择要导入的主机')
      return
    }
    setSshImporting(true)
    try {
      const result = await api.importSshConfig(
        selectedSshAliases,
        sshImportGroup.trim() || null,
      )
      const skipped = result.skipped.length
      message.success(
        `已导入 ${result.created.length} 台${
          skipped ? `，跳过 ${skipped} 台` : ''
        }`,
      )
      setSshImportOpen(false)
      await reloadAfterChange()
    } catch (error) {
      message.error(`导入失败：${errorText(error)}`)
    } finally {
      setSshImporting(false)
    }
  }

  const saveGroupRename = async () => {
    if (!renamingGroup) return
    const nextName = renamingGroup.value.trim()
    if (!nextName) {
      message.warning('请输入新的分组名称')
      return
    }
    setGroupSaving(true)
    try {
      await api.renameConnectionGroup(renamingGroup.name, nextName)
      if (groupFilter === renamingGroup.name) {
        setGroupFilter(nextName)
      }
      setRenamingGroup(null)
      message.success('分组已重命名')
      await load(true)
    } catch (error) {
      message.error(`重命名失败：${errorText(error)}`)
    } finally {
      setGroupSaving(false)
    }
  }

  const removeGroup = async (name: string) => {
    setGroupSaving(true)
    try {
      const result = await api.deleteConnectionGroup(name)
      if (groupFilter === name) {
        setGroupFilter(null)
      }
      message.success(`分组已删除，${result.updated} 个对象已改为未分组`)
      await load(true)
    } catch (error) {
      message.error(`删除失败：${errorText(error)}`)
    } finally {
      setGroupSaving(false)
    }
  }


  return {
    defaultsForm,
    customForm,
    mcpForm,
    serverForm,
    providerForm,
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
    mcpPresets,
    mcpPresetTarget,
    setMcpPresetTarget,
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
    handleMcpPresetInstalled,
    openCustomModal,
    saveCustom,
    openCustomTest,
    sendCustomTest,
    saveDefaults,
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
  }
}

export type SettingsController = ReturnType<typeof useSettingsController>
