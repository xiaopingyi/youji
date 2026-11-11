import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import type { TableColumnsType } from 'antd'
import {
  BarChartOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  FileProtectOutlined,
  InfoCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  ThunderboltOutlined,
  ToolOutlined,
} from '@ant-design/icons'

import {
  api,
  type CommandPolicyDecision,
  type CommandPolicyMatcher,
  type CommandPolicyObservability,
  type CommandPolicyPayload,
  type CommandPolicyRuleInfo,
  type CommandPolicyRulePayload,
  type CommandPolicyTestResult,
  type ServerTargetInfo,
  type ToolPolicyInfo,
  type ToolPolicyPayload,
} from '../../api'
import {
  SettingsEmpty,
  SettingsList,
  SettingsMeta,
  SettingsPanel,
  SettingsRow,
  errorText,
} from './shared'

const { Text } = Typography

const EFFECT_META = {
  deny: { label: '禁止', color: 'red' },
  ask: { label: '需要审批', color: 'orange' },
} as const

const DECISION_META = {
  allow: { label: '允许', color: 'green' },
  ask: { label: '需要审批', color: 'orange' },
  deny: { label: '拒绝', color: 'red' },
} as const

type RuleToolKind = 'shell' | 'service' | 'docker' | 'kubernetes'

type RuleFormValues = {
  name: string
  description?: string
  effect: 'deny' | 'ask'
  tool_kind: RuleToolKind
  host_mode: 'all' | 'custom'
  aliases?: string[]
  services?: string[]
  containers?: string[]
  kinds?: string[]
  namespaces?: string[]
  names?: string[]
  executables?: string[]
  subcommands?: string[]
  flags_any?: string[]
  flags_all?: string[]
  path_prefixes?: string[]
  redirect_prefixes?: string[]
  path_match?: 'within' | 'within_or_ancestor'
  reason: string
}

function splitTags(values?: string[]) {
  return (values ?? []).map((item) => item.trim()).filter(Boolean)
}

const TOOL_KIND_TOOLS: Record<RuleToolKind, string[]> = {
  shell: ['run_command', 'run_shell'],
  service: ['restart_service'],
  docker: ['docker_ps', 'docker_logs', 'docker_container_action'],
  kubernetes: ['k8s_get', 'k8s_logs', 'k8s_rollout', 'k8s_delete_pod'],
}

function ruleToolKind(rule: CommandPolicyRuleInfo): RuleToolKind {
  if (rule.tools.includes('restart_service')) return 'service'
  if (rule.tools.some((tool) => tool.startsWith('docker_'))) return 'docker'
  if (rule.tools.some((tool) => tool.startsWith('k8s_'))) return 'kubernetes'
  return 'shell'
}

function toolsLabel(tools: string[]) {
  if (tools.includes('restart_service')) return '重启服务'
  if (tools.some((tool) => tool.startsWith('docker_'))) return 'Docker'
  if (tools.some((tool) => tool.startsWith('k8s_'))) return 'Kubernetes'
  return 'Shell 命令'
}

function matcherPayload(values: RuleFormValues): CommandPolicyMatcher {
  if (values.tool_kind === 'service') {
    return { services: splitTags(values.services) }
  }
  if (values.tool_kind === 'docker') {
    return { containers: splitTags(values.containers) }
  }
  if (values.tool_kind === 'kubernetes') {
    const matcher: CommandPolicyMatcher = {}
    if (splitTags(values.kinds).length) matcher.kinds = splitTags(values.kinds)
    if (splitTags(values.namespaces).length) {
      matcher.namespaces = splitTags(values.namespaces)
    }
    if (splitTags(values.names).length) matcher.names = splitTags(values.names)
    return matcher
  }
  const matcher: CommandPolicyMatcher = {}
  for (const key of [
    'executables',
    'subcommands',
    'flags_any',
    'flags_all',
    'path_prefixes',
    'redirect_prefixes',
  ] as const) {
    const items = splitTags(values[key])
    if (items.length) matcher[key] = items
  }
  if (matcher.path_prefixes || matcher.redirect_prefixes) {
    matcher.path_match = values.path_match ?? 'within'
  }
  return matcher
}

function matcherSummary(matcher: CommandPolicyMatcher) {
  const parts: string[] = []
  if (matcher.services?.length) parts.push(`服务 ${matcher.services.join(' / ')}`)
  if (matcher.containers?.length) {
    parts.push(`容器 ${matcher.containers.join(' / ')}`)
  }
  if (matcher.kinds?.length) parts.push(`类型 ${matcher.kinds.join('/')}`)
  if (matcher.namespaces?.length) {
    parts.push(`命名空间 ${matcher.namespaces.join(' / ')}`)
  }
  if (matcher.names?.length) parts.push(`资源名 ${matcher.names.join(' / ')}`)
  if (matcher.executables?.length) parts.push(matcher.executables.join(' / '))
  if (matcher.subcommands?.length) parts.push(`子命令 ${matcher.subcommands.join('/')}`)
  if (matcher.flags_any?.length) parts.push(`任一 ${matcher.flags_any.join(' ')}`)
  if (matcher.flags_all?.length) parts.push(`同时 ${matcher.flags_all.join(' ')}`)
  if (matcher.path_prefixes?.length) {
    const mode = matcher.path_match === 'within_or_ancestor' ? '含上级' : '仅内部'
    parts.push(`路径 ${matcher.path_prefixes.join(' / ')}（${mode}）`)
  }
  if (matcher.redirect_prefixes?.length) {
    parts.push(`重定向 ${matcher.redirect_prefixes.join(' / ')}`)
  }
  return parts.join(' · ') || '无匹配条件'
}

function shortFingerprint(value: string | null | undefined) {
  if (!value) return '—'
  return `${value.slice(0, 10)}…${value.slice(-4)}`
}

export function CommandPolicySection() {
  const [payload, setPayload] = useState<CommandPolicyPayload | null>(null)
  const [servers, setServers] = useState<ServerTargetInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [savingEnforcement, setSavingEnforcement] = useState(false)
  const [enforcement, setEnforcement] = useState<'enforce' | 'observe'>('enforce')
  const [strict, setStrict] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [toolPolicy, setToolPolicy] = useState<ToolPolicyPayload | null>(null)
  const [toolPolicySaving, setToolPolicySaving] = useState<string | null>(null)

  const [ruleModalOpen, setRuleModalOpen] = useState(false)
  const [editingRule, setEditingRule] = useState<CommandPolicyRuleInfo | null>(null)
  const [ruleSaving, setRuleSaving] = useState(false)
  const [ruleForm] = Form.useForm<RuleFormValues>()
  const hostMode = Form.useWatch('host_mode', ruleForm) ?? 'all'
  const toolKind = Form.useWatch('tool_kind', ruleForm) ?? 'shell'
  const pathPrefixes = Form.useWatch('path_prefixes', ruleForm)
  const redirectPrefixes = Form.useWatch('redirect_prefixes', ruleForm)

  const [observability, setObservability] =
    useState<CommandPolicyObservability | null>(null)
  const [obsDays, setObsDays] = useState(7)
  const [obsLoading, setObsLoading] = useState(false)

  const [testTool, setTestTool] = useState<string>('run_shell')
  const [testMode, setTestMode] = useState<'full' | 'auto' | 'always_ask'>('full')
  const [testHost, setTestHost] = useState<string | undefined>()
  const [testUnattended, setTestUnattended] = useState(false)
  const [testCommand, setTestCommand] = useState('')
  const [testService, setTestService] = useState('')
  const [testContainer, setTestContainer] = useState('')
  const [testNamespace, setTestNamespace] = useState('default')
  const [testName, setTestName] = useState('')
  const [testKind, setTestKind] = useState('pods')
  const [testAction, setTestAction] = useState('restart')
  const [testReplicas, setTestReplicas] = useState(2)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<CommandPolicyTestResult | null>(null)

  const applyPayload = useCallback((next: CommandPolicyPayload) => {
    setPayload(next)
    setEnforcement(next.enforcement)
    setStrict(next.strict)
    setEnabled(next.enabled)
  }, [])

  const loadPolicy = useCallback(async () => {
    const next = await api.getCommandPolicy()
    applyPayload(next)
    return next
  }, [applyPayload])

  const loadObservability = useCallback(async (days: number) => {
    setObsLoading(true)
    try {
      setObservability(await api.getCommandPolicyObservability(days))
    } catch (error) {
      message.error(`读取策略看板失败：${errorText(error)}`)
    } finally {
      setObsLoading(false)
    }
  }, [])

  useEffect(() => {
    let mounted = true
    setLoading(true)
    Promise.allSettled([
      loadPolicy(),
      api.listServerTargets(),
      api.getToolPolicy(),
    ])
      .then(([policyResult, serverResult, toolPolicyResult]) => {
        if (!mounted) return
        if (policyResult.status === 'rejected') {
          message.error(`读取命令策略失败：${errorText(policyResult.reason)}`)
        }
        if (serverResult.status === 'fulfilled') {
          setServers(serverResult.value)
        }
        if (toolPolicyResult.status === 'fulfilled') {
          setToolPolicy(toolPolicyResult.value)
        } else {
          message.error(
            `读取按工具策略失败：${errorText(toolPolicyResult.reason)}`,
          )
        }
      })
      .finally(() => {
        if (mounted) setLoading(false)
      })
    return () => {
      mounted = false
    }
  }, [loadPolicy])

  useEffect(() => {
    void loadObservability(obsDays)
  }, [obsDays, loadObservability])

  const saveEnforcement = async (options?: { silent?: boolean }) => {
    setSavingEnforcement(true)
    try {
      const result = await api.updateCommandPolicyEnforcement({
        enforcement,
        strict,
        enabled,
      })
      setPayload((current) => (current ? { ...current, ...result } : current))
      if (!options?.silent) {
        message.success(`已保存，策略修订 ${result.revision}`)
        void loadObservability(obsDays)
      }
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSavingEnforcement(false)
    }
  }

  /* 生效方式/严格档/总开关改变后自动保存，不再需要手动点保存 */
  const lastEnforcementRef = useRef('')
  useEffect(() => {
    if (!payload) return
    const signature = `${enforcement}|${strict}|${enabled}`
    if (!lastEnforcementRef.current) {
      lastEnforcementRef.current = `${payload.enforcement}|${payload.strict}|${payload.enabled}`
      if (signature === lastEnforcementRef.current) return
    }
    if (signature === lastEnforcementRef.current) return
    const timer = window.setTimeout(() => {
      lastEnforcementRef.current = signature
      void saveEnforcement({ silent: true })
    }, 400)
    return () => window.clearTimeout(timer)
  }, [enabled, enforcement, payload, strict])

  const saveToolPolicy = async (
    tool: ToolPolicyInfo,
    effect: 'direct' | 'ask' | 'deny',
    riskThreshold: ToolPolicyInfo['risk_threshold'] = null,
  ) => {
    setToolPolicySaving(tool.tool_name)
    try {
      await api.updateToolPolicy(tool.tool_name, {
        effect,
        risk_threshold: effect === 'direct' ? riskThreshold : null,
        enabled: true,
        note: tool.note,
      })
      setToolPolicy(await api.getToolPolicy())
      message.success(`已更新「${tool.label}」为 ${effect}`)
    } catch (error) {
      message.error(`保存按工具策略失败：${errorText(error)}`)
    } finally {
      setToolPolicySaving(null)
    }
  }

  const resetToolPolicy = async (tool: ToolPolicyInfo) => {
    setToolPolicySaving(tool.tool_name)
    try {
      await api.deleteToolPolicy(tool.tool_name)
      setToolPolicy(await api.getToolPolicy())
      message.success(`「${tool.label}」已恢复为跟随命令策略`)
    } catch (error) {
      message.error(`恢复默认失败：${errorText(error)}`)
    } finally {
      setToolPolicySaving(null)
    }
  }

  const resetAllToolPolicies = async () => {
    setToolPolicySaving('*')
    try {
      const result = await api.resetToolPolicies()
      setToolPolicy(await api.getToolPolicy())
      message.success(`已重置 ${result.deleted} 条按工具策略`)
    } catch (error) {
      message.error(`重置失败：${errorText(error)}`)
    } finally {
      setToolPolicySaving(null)
    }
  }

  const openCreate = () => {
    setEditingRule(null)
    ruleForm.resetFields()
    ruleForm.setFieldsValue({
      effect: 'deny',
      tool_kind: 'shell',
      host_mode: 'all',
      path_match: 'within',
    })
    setRuleModalOpen(true)
  }

  const openEdit = (rule: CommandPolicyRuleInfo) => {
    setEditingRule(rule)
    ruleForm.resetFields()
    const aliases = rule.host_scope.aliases ?? []
    ruleForm.setFieldsValue({
      name: rule.name,
      description: rule.description ?? '',
      effect: rule.effect,
      tool_kind: ruleToolKind(rule),
      host_mode: aliases.length ? 'custom' : 'all',
      aliases,
      ...rule.matcher,
      path_match: rule.matcher.path_match ?? 'within',
      reason: rule.reason,
    })
    setRuleModalOpen(true)
  }

  const openDuplicate = (rule: CommandPolicyRuleInfo) => {
    setEditingRule(null)
    ruleForm.resetFields()
    const aliases = rule.host_scope.aliases ?? []
    ruleForm.setFieldsValue({
      name: `${rule.name}（副本）`,
      description: rule.description ?? '',
      effect: rule.effect,
      tool_kind: ruleToolKind(rule),
      host_mode: aliases.length ? 'custom' : 'all',
      aliases,
      ...rule.matcher,
      path_match: rule.matcher.path_match ?? 'within',
      reason: rule.reason,
    })
    setRuleModalOpen(true)
  }

  const saveRule = async () => {
    let values: RuleFormValues
    try {
      values = await ruleForm.validateFields()
    } catch {
      return
    }
    const matcher = matcherPayload(values)
    if (values.tool_kind === 'service') {
      if (!splitTags(values.services).length) {
        message.error('至少填写一个服务名')
        return
      }
    } else if (values.tool_kind === 'docker') {
      if (!splitTags(values.containers).length) {
        message.error('至少填写一个容器名')
        return
      }
    } else if (values.tool_kind === 'kubernetes') {
      if (!Object.keys(matcher).length) {
        message.error('至少填写类型、命名空间或资源名之一')
        return
      }
    } else if (!Object.keys(matcher).length) {
      message.error('至少填写一个匹配条件')
      return
    }
    if (values.host_mode === 'custom' && !splitTags(values.aliases).length) {
      message.error('自定义主机范围至少填写一个别名')
      return
    }
    const rulePayload: CommandPolicyRulePayload = {
      name: values.name.trim(),
      description: values.description?.trim() || null,
      effect: values.effect,
      tools: TOOL_KIND_TOOLS[values.tool_kind],
      reason: values.reason.trim(),
      matcher,
      host_scope:
        values.host_mode === 'custom'
          ? { aliases: splitTags(values.aliases) }
          : {},
    }
    setRuleSaving(true)
    try {
      if (editingRule) {
        await api.updateCommandPolicyRule(editingRule.id, rulePayload)
      } else {
        await api.createCommandPolicyRule(rulePayload)
      }
      setRuleModalOpen(false)
      await loadPolicy()
      void loadObservability(obsDays)
      message.success(editingRule ? '规则已更新' : '规则已创建')
    } catch (error) {
      message.error(`保存规则失败：${errorText(error)}`)
    } finally {
      setRuleSaving(false)
    }
  }

  const toggleRule = async (rule: CommandPolicyRuleInfo, next: boolean) => {
    try {
      await api.toggleCommandPolicyRule(rule.id, next)
      await loadPolicy()
      message.success(next ? '规则已启用' : '规则已停用')
    } catch (error) {
      message.error(`更新规则失败：${errorText(error)}`)
    }
  }

  const deleteRule = async (rule: CommandPolicyRuleInfo) => {
    try {
      await api.deleteCommandPolicyRule(rule.id)
      await loadPolicy()
      message.success('规则已删除')
    } catch (error) {
      message.error(`删除规则失败：${errorText(error)}`)
    }
  }

  const runTest = async () => {
    const args: Record<string, unknown> = {}
    if (testTool === 'restart_service') {
      if (!testService.trim()) {
        message.error('请输入要测试的服务名')
        return
      }
      args.service = testService
    } else if (testTool === 'docker_container_action' || testTool === 'docker_logs') {
      if (!testContainer.trim()) {
        message.error('请输入容器名')
        return
      }
      args.container = testContainer
      if (testTool === 'docker_container_action') args.action = testAction
    } else if (testTool.startsWith('k8s_')) {
      args.namespace = testNamespace || 'default'
      if (testTool === 'k8s_get') {
        args.kind = testKind
        if (testName.trim()) args.name = testName
      } else if (testTool === 'k8s_logs' || testTool === 'k8s_delete_pod') {
        if (!testName.trim()) {
          message.error('请输入 Pod 名称')
          return
        }
        args.pod = testName
      } else if (testTool === 'k8s_rollout') {
        if (!testName.trim()) {
          message.error('请输入 Deployment 名称')
          return
        }
        args.deployment = testName
        args.action = testAction
        if (testAction === 'scale') args.replicas = testReplicas
      }
    } else if (!testCommand.trim()) {
      message.error('请输入要测试的命令')
      return
    } else {
      args.command = testCommand
    }
    setTesting(true)
    try {
      const result = await api.testCommandPolicy({
        arguments: args,
        host: testHost ?? null,
        tool: testTool,
        mode: testMode,
        unattended: testUnattended,
      })
      setTestResult(result)
    } catch (error) {
      message.error(`测试失败：${errorText(error)}`)
    } finally {
      setTesting(false)
    }
  }

  const aliasOptions = useMemo(
    () => servers.map((server) => ({ value: server.alias, label: server.alias })),
    [servers],
  )

  const columns: TableColumnsType<CommandPolicyRuleInfo> = [
    {
      title: '规则',
      dataIndex: 'name',
      render: (_value, rule) => (
        <div className="policy-rule-name">
          <span>{rule.name}</span>
          {rule.description && <small>{rule.description}</small>}
        </div>
      ),
    },
    {
      title: '效果',
      dataIndex: 'effect',
      width: 100,
      render: (value: 'deny' | 'ask') => (
        <Tag color={EFFECT_META[value].color}>{EFFECT_META[value].label}</Tag>
      ),
    },
    {
      title: '工具',
      dataIndex: 'tools',
      width: 106,
      render: (tools: string[]) => {
        const label = toolsLabel(tools)
        return (
          <Tag color={label === 'Shell 命令' ? undefined : 'geekblue'}>
            {label}
          </Tag>
        )
      },
    },
    {
      title: '主机范围',
      dataIndex: 'host_scope',
      width: 150,
      render: (scope: { aliases?: string[] }) =>
        scope.aliases?.length ? (
          <span className="policy-scope">{scope.aliases.join(' / ')}</span>
        ) : (
          <Text type="secondary">全部主机</Text>
        ),
    },
    {
      title: '匹配条件',
      dataIndex: 'matcher',
      render: (matcher: CommandPolicyMatcher) => (
        <div className="policy-matcher">
          <code>{matcherSummary(matcher)}</code>
        </div>
      ),
    },
    {
      title: '状态',
      dataIndex: 'enabled',
      width: 88,
      render: (value: boolean, rule) => (
        <Switch size="small" checked={value} onChange={(next) => void toggleRule(rule, next)} />
      ),
    },
    {
      title: '版本',
      dataIndex: 'version',
      width: 76,
      render: (value: number, rule) => (
        <Tooltip title={rule.updated_at ? `更新于 ${rule.updated_at}` : undefined}>
          <span>v{value}</span>
        </Tooltip>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 132,
      render: (_value, rule) => (
        <Space size={2}>
          <Tooltip title="编辑">
            <Button
              type="text"
              size="small"
              aria-label="编辑规则"
              icon={<EditOutlined />}
              onClick={() => openEdit(rule)}
            />
          </Tooltip>
          <Tooltip title="复制为新规则">
            <Button
              type="text"
              size="small"
              aria-label="复制规则"
              icon={<CopyOutlined />}
              onClick={() => openDuplicate(rule)}
            />
          </Tooltip>
          <Popconfirm
            title="删除这条规则？"
            description="历史审批与运行事件仍保留规则快照。"
            okText="删除"
            cancelText="取消"
            onConfirm={() => void deleteRule(rule)}
          >
            <Button
              type="text"
              size="small"
              danger
              aria-label="删除规则"
              icon={<DeleteOutlined />}
            />
          </Popconfirm>
        </Space>
      ),
    },
  ]

  if (loading && !payload) {
    return (
      <div className="policy-page">
        <SettingsPanel title="命令执行策略" icon={<SafetyCertificateOutlined />}>
          <Empty description="正在读取命令策略…" />
        </SettingsPanel>
      </div>
    )
  }

  const revision = payload?.revision ?? 0
  const rules = payload?.rules ?? []

  return (
    <div className="policy-page">
      <SettingsPanel
        icon={<SafetyCertificateOutlined />}
        title="生效方式"
        description="模式能力是硬门；用户规则只能增加限制，不能打开被模式关闭的能力。"
        extra={<Tag>策略修订 {revision}</Tag>}
      >
        <SettingsList>
          <SettingsRow
            icon={<SafetyCertificateOutlined />}
            title="执行方式"
            description="观察模式只记录用户规则命中，不改变执行结果；系统硬规则仍然生效。"
            control={
              <Segmented
                value={enforcement}
                onChange={(value) =>
                  setEnforcement(value as 'enforce' | 'observe')
                }
                options={[
                  { value: 'enforce', label: '强制拦截' },
                  { value: 'observe', label: '观察模式' },
                ]}
              />
            }
          />
          <SettingsRow
            icon={<FileProtectOutlined />}
            title="严格档"
            description="开启后，无法静态确认的命令（opaque/unresolved）直接拒绝。"
            control={<Switch checked={strict} onChange={setStrict} />}
          />
          <SettingsRow
            icon={<ToolOutlined />}
            title="用户规则总开关"
            description="紧急恢复时可临时停用全部用户规则；系统硬规则不可关闭。"
            control={<Switch checked={enabled} onChange={setEnabled} />}
          />
        </SettingsList>
        <div className="settings-row-actions">
          <span className="settings-action-hint">
            <InfoCircleOutlined /> {savingEnforcement ? '正在自动保存…' : '改动自动保存，立即对新运行生效'}
          </span>
        </div>
      </SettingsPanel>

      <SettingsPanel
        icon={<ToolOutlined />}
        title="按工具审批"
        description="在命令策略之上按工具选择直接执行、每次审批或禁止执行；系统硬拒绝永远优先，direct 只对确定性低风险结论生效。"
        extra={
          <Space>
            <Tag>策略修订 {toolPolicy?.revision ?? 0}</Tag>
            <Button
              size="small"
              loading={toolPolicySaving === '*'}
              onClick={() => void resetAllToolPolicies()}
            >
              全部恢复默认
            </Button>
          </Space>
        }
      >
        <Table<ToolPolicyInfo>
          size="small"
          rowKey="tool_name"
          dataSource={toolPolicy?.tools ?? []}
          pagination={false}
          scroll={{ x: 860 }}
          columns={[
            {
              title: '工具',
              dataIndex: 'label',
              render: (value, record) => (
                <Space direction="vertical" size={0}>
                  <Text>{value}</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {record.group} · {record.tool_name}
                  </Text>
                </Space>
              ),
            },
            {
              title: '当前状态',
              width: 110,
              render: (_, record) =>
                record.configured ? (
                  <Tag color="blue">已设置</Tag>
                ) : (
                  <Tag>跟随策略</Tag>
                ),
            },
            {
              title: '审批方式',
              width: 170,
              render: (_, record) => (
                <Select
                  style={{ width: 150 }}
                  value={record.effect ?? undefined}
                  placeholder="跟随命令策略"
                  loading={toolPolicySaving === record.tool_name}
                  onChange={(value) =>
                    void saveToolPolicy(
                      record,
                      value as 'direct' | 'ask' | 'deny',
                      record.risk_threshold ?? 'low',
                    )
                  }
                  options={(toolPolicy?.effects ?? []).map((item) => ({
                    value: item.value,
                    label: item.label,
                  }))}
                />
              ),
            },
            {
              title: '风险阈值（direct）',
              width: 190,
              render: (_, record) => (
                <Select
                  allowClear
                  style={{ width: 170 }}
                  value={record.risk_threshold ?? undefined}
                  disabled={record.effect !== 'direct'}
                  placeholder="低风险"
                  onChange={(value) =>
                    void saveToolPolicy(
                      record,
                      'direct',
                      (value as ToolPolicyInfo['risk_threshold']) ?? 'low',
                    )
                  }
                  options={(toolPolicy?.risk_levels ?? []).map((level) => ({
                    value: level,
                    label: level,
                  }))}
                />
              ),
            },
            {
              title: '操作',
              width: 120,
              render: (_, record) =>
                record.configured ? (
                  <Popconfirm
                    title="恢复默认"
                    description="恢复后该工具重新跟随命令策略。"
                    okText="恢复"
                    cancelText="取消"
                    onConfirm={() => void resetToolPolicy(record)}
                  >
                    <Button
                      size="small"
                      type="link"
                      loading={toolPolicySaving === record.tool_name}
                    >
                      恢复默认
                    </Button>
                  </Popconfirm>
                ) : null,
            },
          ]}
        />
      </SettingsPanel>

      <SettingsPanel
        icon={<FileProtectOutlined />}
        title="用户规则"
        description="按可执行文件、子命令、选项和路径描述禁止或需要审批的命令。保存后对新运行立即生效。"
        extra={
          <Space>
            <span className="policy-count">{rules.length} 条</span>
            <Button type="primary" size="small" icon={<PlusOutlined />} onClick={openCreate}>
              新建规则
            </Button>
          </Space>
        }
      >
        {rules.length === 0 ? (
          <SettingsEmpty
            icon={<SafetyCertificateOutlined />}
            title="还没有用户规则"
            description="可以先配置一条“禁止 find -delete”或“审批 rm -rf 业务目录”的规则。"
            action={
              <Button icon={<PlusOutlined />} onClick={openCreate}>
                新建规则
              </Button>
            }
          />
        ) : (
          <Table
            size="small"
            rowKey="id"
            columns={columns}
            dataSource={rules}
            pagination={false}
            scroll={{ x: 760 }}
          />
        )}
      </SettingsPanel>

      <SettingsPanel
        icon={<BarChartOutlined />}
        title="观察看板"
        description="统计最近一段时间内每次命令策略决策；观察模式下会单独记录“若强制会怎样”。"
        extra={
          <Space>
            <Segmented
              size="small"
              value={obsDays}
              onChange={(value) => setObsDays(Number(value))}
              options={[
                { value: 7, label: '7 天' },
                { value: 14, label: '14 天' },
                { value: 30, label: '30 天' },
              ]}
            />
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={obsLoading}
              onClick={() => void loadObservability(obsDays)}
            >
              刷新
            </Button>
          </Space>
        }
      >
        {!observability || observability.decisions === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无策略决策记录" />
        ) : (
          <>
            <div className="policy-kpis">
              <div className="policy-kpi">
                <small>决策总数</small>
                <strong>{observability.decisions}</strong>
              </div>
              <div className="policy-kpi is-allow">
                <small>允许</small>
                <strong>{observability.allow}</strong>
              </div>
              <div className="policy-kpi is-ask">
                <small>需审批</small>
                <strong>{observability.ask}</strong>
              </div>
              <div className="policy-kpi is-deny">
                <small>拒绝</small>
                <strong>{observability.deny}</strong>
              </div>
              <div className="policy-kpi is-observed">
                <small>观察命中</small>
                <strong>{observability.observed_hits}</strong>
              </div>
            </div>
            <div className="policy-obs-grid">
              <div className="policy-obs-card">
                <h4>命中规则</h4>
                {observability.top_rules.length === 0 ? (
                  <Text type="secondary">暂无规则命中</Text>
                ) : (
                  observability.top_rules.map((item) => (
                    <div className="policy-bar-row" key={`${item.rule_id}-${item.effect}`}>
                      <span className="policy-bar-label" title={item.rule_name}>
                        {item.rule_name || '未命名规则'}
                      </span>
                      <div className="policy-bar-track">
                        <i
                          className={`policy-bar-fill is-${item.effect}`}
                          style={{
                            width: `${
                              (item.count / observability.top_rules[0].count) * 100
                            }%`,
                          }}
                        />
                      </div>
                      <b>{item.count}</b>
                    </div>
                  ))
                )}
              </div>
              <div className="policy-obs-card">
                <h4>高频命令</h4>
                {observability.top_commands.length === 0 ? (
                  <Text type="secondary">暂无命令记录</Text>
                ) : (
                  observability.top_commands.map((item) => (
                    <div className="policy-command-row" key={item.command}>
                      <code title={item.command}>{item.command}</code>
                      <b>{item.count}</b>
                    </div>
                  ))
                )}
              </div>
              <div className="policy-obs-card">
                <h4>最近趋势</h4>
                <div className="policy-days">
                  {observability.by_day.slice(-14).map((day) => {
                    const max = Math.max(
                      ...observability.by_day.map((item) => item.decisions),
                      1,
                    )
                    return (
                      <div
                        className="policy-day"
                        key={day.date}
                        title={`${day.date}\n决策 ${day.decisions} · 允许 ${day.allow} · 审批 ${day.ask} · 拒绝 ${day.deny} · 观察 ${day.observed}`}
                      >
                        <div className="policy-day-bars">
                          <i className="is-allow" style={{ height: `${(day.allow / max) * 100}%` }} />
                          <i className="is-ask" style={{ height: `${(day.ask / max) * 100}%` }} />
                          <i className="is-deny" style={{ height: `${(day.deny / max) * 100}%` }} />
                        </div>
                        <small>{day.date.slice(5)}</small>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
            {observability.observed_hits > 0 && (
              <Alert
                className="policy-observe-note"
                type="warning"
                showIcon
                message={`观察模式记录到 ${observability.observed_hits} 次用户规则命中`}
                description={`其中若强制会拒绝 ${observability.observed_deny} 次、需审批 ${observability.observed_ask} 次。确认误杀率后可切换为强制拦截。`}
              />
            )}
            {observability.truncated && (
              <Text type="secondary">统计已截断到最近 5000 条决策。</Text>
            )}
          </>
        )}
      </SettingsPanel>

      <SettingsPanel
        icon={<PlayCircleOutlined />}
        title="策略测试"
        description="输入命令查看会被允许、审批还是拒绝。测试只做解析与匹配，不会执行命令、也不会创建审批。"
      >
        <div className="policy-test-controls">
          <Select
            allowClear
            placeholder="主机（可选）"
            value={testHost}
            onChange={setTestHost}
            options={aliasOptions}
            className="policy-test-host"
          />
          <Select
            value={testTool}
            onChange={setTestTool}
            className="policy-test-tool"
            options={[
              { value: 'run_shell', label: 'run_shell' },
              { value: 'run_command', label: 'run_command' },
              { value: 'restart_service', label: 'restart_service' },
              { value: 'docker_ps', label: 'docker_ps' },
              { value: 'docker_logs', label: 'docker_logs' },
              { value: 'docker_container_action', label: 'docker_container_action' },
              { value: 'k8s_get', label: 'k8s_get' },
              { value: 'k8s_logs', label: 'k8s_logs' },
              { value: 'k8s_rollout', label: 'k8s_rollout' },
              { value: 'k8s_delete_pod', label: 'k8s_delete_pod' },
            ]}
          />
          <Select
            value={testMode}
            onChange={setTestMode}
            options={[
              { value: 'full', label: '完全访问' },
              { value: 'auto', label: '自动模式' },
              { value: 'always_ask', label: '每次审批' },
            ]}
          />
          <label className="policy-test-unattended">
            <Switch size="small" checked={testUnattended} onChange={setTestUnattended} />
            无人值守
          </label>
          <Button
            type="primary"
            icon={<PlayCircleOutlined />}
            loading={testing}
            onClick={() => void runTest()}
          >
            测试
          </Button>
        </div>
        <div className="policy-test-fields">
          {testTool === 'restart_service' && (
            <div className="policy-test-field">
              <label>服务名</label>
              <Input
                value={testService}
                onChange={(event) => setTestService(event.target.value)}
                placeholder="例如 nginx 或 embykeeper"
              />
            </div>
          )}
          {(testTool === 'docker_container_action' ||
            testTool === 'docker_logs') && (
            <div className="policy-test-field">
              <label>容器</label>
              <Input
                value={testContainer}
                onChange={(event) => setTestContainer(event.target.value)}
                placeholder="容器名或 ID"
              />
            </div>
          )}
          {testTool === 'docker_container_action' && (
            <div className="policy-test-field">
              <label>操作</label>
              <Select
                value={testAction}
                onChange={setTestAction}
                options={[
                  { value: 'start', label: 'start' },
                  { value: 'stop', label: 'stop' },
                  { value: 'restart', label: 'restart' },
                  { value: 'remove', label: 'remove' },
                ]}
              />
            </div>
          )}
          {testTool.startsWith('k8s_') && (
            <div className="policy-test-field">
              <label>命名空间</label>
              <Input
                value={testNamespace}
                onChange={(event) => setTestNamespace(event.target.value)}
                placeholder="default"
              />
            </div>
          )}
          {testTool === 'k8s_get' && (
            <div className="policy-test-field">
              <label>资源类型</label>
              <Select
                value={testKind}
                onChange={setTestKind}
                options={[
                  { value: 'pods', label: 'pods' },
                  { value: 'deployments', label: 'deployments' },
                  { value: 'services', label: 'services' },
                  { value: 'nodes', label: 'nodes' },
                  { value: 'events', label: 'events' },
                ]}
              />
            </div>
          )}
          {(testTool === 'k8s_get' ||
            testTool === 'k8s_logs' ||
            testTool === 'k8s_rollout' ||
            testTool === 'k8s_delete_pod') && (
            <div className="policy-test-field">
              <label>
                {testTool === 'k8s_rollout'
                  ? 'Deployment'
                  : testTool === 'k8s_get'
                    ? '资源名（可选）'
                    : 'Pod'}
              </label>
              <Input
                value={testName}
                onChange={(event) => setTestName(event.target.value)}
                placeholder={
                  testTool === 'k8s_rollout' ? '例如 web' : '例如 web-1'
                }
              />
            </div>
          )}
          {testTool === 'k8s_rollout' && (
            <div className="policy-test-field">
              <label>操作</label>
              <Select
                value={testAction}
                onChange={setTestAction}
                options={[
                  { value: 'restart', label: 'restart' },
                  { value: 'scale', label: 'scale' },
                ]}
              />
            </div>
          )}
          {testTool === 'k8s_rollout' && testAction === 'scale' && (
            <div className="policy-test-field">
              <label>副本数</label>
              <InputNumber
                min={0}
                max={100}
                value={testReplicas}
                onChange={(value) => setTestReplicas(Number(value ?? 0))}
                style={{ width: '100%' }}
              />
            </div>
          )}
          {!testTool.startsWith('docker_') &&
            !testTool.startsWith('k8s_') &&
            testTool !== 'restart_service' && (
              <div className="policy-test-field policy-test-field-wide">
                <label>命令</label>
                <Input.TextArea
                  className="policy-test-input"
                  value={testCommand}
                  onChange={(event) => setTestCommand(event.target.value)}
                  autoSize={{ minRows: 3, maxRows: 8 }}
                  placeholder="例如：sudo find /opt/app -exec rm -f {} \\;"
                />
              </div>
            )}
        </div>
        {testResult?.decision && (
          <PolicyDecisionCard result={testResult} />
        )}
      </SettingsPanel>

      <SettingsPanel
        icon={<ToolOutlined />}
        title="系统硬限制"
        description="代码内置、不可关闭；用户规则只能增加限制，不能把系统禁止改成审批。"
        extra={<Tag>{(payload?.system_rules ?? []).length} 条</Tag>}
      >
        <div className="policy-system-grid">
          {(payload?.system_rules ?? []).map((rule) => (
            <div className="policy-system-row" key={rule.code}>
              <Tag color={EFFECT_META[rule.effect].color}>
                {EFFECT_META[rule.effect].label}
              </Tag>
              <div>
                <span>{rule.summary}</span>
                <code>{rule.code}</code>
              </div>
            </div>
          ))}
        </div>
        <Alert
          className="policy-boundary"
          type="info"
          showIcon
          icon={<InfoCircleOutlined />}
          message="规则覆盖范围 vs 系统权限保证"
          description="规则只能覆盖被解析并命中的命令，无法理解任意脚本、解释器或容器内行为。若要绝对保证某目录不可删除，应使用只读 SSH 账号或远端目录权限。"
        />
      </SettingsPanel>

      <Modal
        open={ruleModalOpen}
        title={editingRule ? `编辑规则 · ${editingRule.name}` : '新建命令策略规则'}
        width={760}
        okText={editingRule ? '保存修改' : '创建规则'}
        cancelText="取消"
        confirmLoading={ruleSaving}
        onOk={() => void saveRule()}
        onCancel={() => setRuleModalOpen(false)}
        destroyOnHidden
      >
        <Form form={ruleForm} layout="vertical" className="policy-rule-form">
          <div className="policy-form-grid">
            <Form.Item
              name="name"
              label="规则名称"
              rules={[{ required: true, message: '请输入规则名称' }]}
            >
              <Input maxLength={100} placeholder="例如：禁止 find 批量删除" />
            </Form.Item>
            <Form.Item name="effect" label="效果" rules={[{ required: true }]}>
              <Segmented
                options={[
                  { value: 'deny', label: '禁止执行' },
                  { value: 'ask', label: '需要审批' },
                ]}
              />
            </Form.Item>
            <Form.Item name="tool_kind" label="适用工具" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'shell', label: 'Shell 命令' },
                  { value: 'service', label: '重启服务' },
                  { value: 'docker', label: 'Docker' },
                  { value: 'kubernetes', label: 'Kubernetes' },
                ]}
              />
            </Form.Item>
          </div>
          <Form.Item name="description" label="说明">
            <Input maxLength={500} placeholder="可选，给团队成员看的背景说明" />
          </Form.Item>

          <div className="policy-form-section">主机范围</div>
          <div className="policy-form-grid">
            <Form.Item name="host_mode" label="适用范围" rules={[{ required: true }]}>
              <Segmented
                options={[
                  { value: 'all', label: '全部主机' },
                  { value: 'custom', label: '指定别名' },
                ]}
              />
            </Form.Item>
            {hostMode === 'custom' && (
              <Form.Item
                name="aliases"
                label="主机别名"
                rules={[{ required: true, message: '至少填写一个别名' }]}
                extra="支持通配符，例如 prod-*。"
              >
                <Select
                  mode="tags"
                  options={aliasOptions}
                  placeholder="选择或输入别名"
                  tokenSeparators={[',', ' ']}
                />
              </Form.Item>
            )}
          </div>

          <div className="policy-form-section">匹配条件</div>
          {toolKind === 'service' ? (
            <Form.Item
              name="services"
              label="服务名"
              rules={[{ required: true, message: '至少填写一个服务名' }]}
              extra="按 systemd 单元名匹配，支持通配符，例如 nginx*、embykeeper。"
            >
              <Select
                mode="tags"
                placeholder="nginx / embykeeper"
                tokenSeparators={[',', ' ']}
              />
            </Form.Item>
          ) : toolKind === 'docker' ? (
            <Form.Item
              name="containers"
              label="容器"
              rules={[{ required: true, message: '至少填写一个容器名' }]}
              extra="匹配容器名或 ID，支持通配符，例如 web*、redis。"
            >
              <Select
                mode="tags"
                placeholder="web / redis"
                tokenSeparators={[',', ' ']}
              />
            </Form.Item>
          ) : toolKind === 'kubernetes' ? (
            <div className="policy-form-grid">
              <Form.Item
                name="kinds"
                label="资源类型"
                extra="例如 pods、deployments、services；留空表示不限。"
              >
                <Select
                  mode="tags"
                  placeholder="pods / deployments"
                  tokenSeparators={[',', ' ']}
                  options={[
                    { value: 'pods', label: 'pods' },
                    { value: 'deployments', label: 'deployments' },
                    { value: 'services', label: 'services' },
                    { value: 'nodes', label: 'nodes' },
                    { value: 'events', label: 'events' },
                  ]}
                />
              </Form.Item>
              <Form.Item
                name="namespaces"
                label="命名空间"
                extra="支持通配符，例如 prod*；留空表示不限。"
              >
                <Select
                  mode="tags"
                  placeholder="prod / default"
                  tokenSeparators={[',', ' ']}
                />
              </Form.Item>
              <Form.Item
                name="names"
                label="资源名"
                extra="Pod、Deployment 或资源名称，支持通配符。"
              >
                <Select
                  mode="tags"
                  placeholder="web* / api-*"
                  tokenSeparators={[',', ' ']}
                />
              </Form.Item>
            </div>
          ) : (
            <>
              <div className="policy-form-grid">
                <Form.Item
                  name="executables"
                  label="可执行文件"
                  extra="基名匹配，例如 find、docker、rm。"
                >
                  <Select mode="tags" placeholder="find / rm" tokenSeparators={[',', ' ']} />
                </Form.Item>
                <Form.Item
                  name="subcommands"
                  label="子命令"
                  extra="仅对 docker/systemctl/ip 等有专属语法的程序生效。"
                >
                  <Select mode="tags" placeholder="rm / stop" tokenSeparators={[',', ' ']} />
                </Form.Item>
                <Form.Item name="flags_any" label="任一选项" extra="出现任意一个即命中。">
                  <Select
                    mode="tags"
                    placeholder="-delete / --force"
                    tokenSeparators={[',', ' ']}
                  />
                </Form.Item>
                <Form.Item
                  name="flags_all"
                  label="同时包含选项"
                  extra="列出的选项必须全部出现。"
                >
                  <Select mode="tags" placeholder="-r / -f" tokenSeparators={[',', ' ']} />
                </Form.Item>
                <Form.Item
                  name="path_prefixes"
                  label="路径前缀"
                  extra="必须是绝对路径；按路径段边界匹配。"
                >
                  <Select mode="tags" placeholder="/opt/app" tokenSeparators={[',', ' ']} />
                </Form.Item>
                <Form.Item
                  name="redirect_prefixes"
                  label="重定向前缀"
                  extra="匹配 >、>>、2> 等重定向目标。"
                >
                  <Select mode="tags" placeholder="/etc" tokenSeparators={[',', ' ']} />
                </Form.Item>
              </div>
              <Form.Item
                name="path_match"
                label="路径匹配方式"
                extra="删除、移动、递归改权限等操作建议使用“包含上级路径”。"
              >
                <Select
                  disabled={!(pathPrefixes?.length || redirectPrefixes?.length)}
                  options={[
                    { value: 'within', label: '仅路径内部（目标等于或位于前缀之下）' },
                    {
                      value: 'within_or_ancestor',
                      label: '包含上级路径（目标为前缀的祖先也算）',
                    },
                  ]}
                />
              </Form.Item>
            </>
          )}
          <Form.Item
            name="reason"
            label="命中原因"
            rules={[{ required: true, message: '请填写展示给用户的原因' }]}
          >
            <Input.TextArea
              autoSize={{ minRows: 2, maxRows: 4 }}
              maxLength={300}
              placeholder="例如：禁止在生产主机批量删除业务目录。"
            />
          </Form.Item>
          <Alert
            type="info"
            showIcon
            icon={<InfoCircleOutlined />}
            message="匹配语义：字段之间 AND，同一字段内 OR；至少填写一个条件。"
          />
        </Form>
      </Modal>
    </div>
  )
}

function PolicyDecisionCard({ result }: { result: CommandPolicyTestResult }) {
  const decision = result.decision as CommandPolicyDecision
  const meta = DECISION_META[decision.decision]
  const observed = decision.observed_effect
  return (
    <div className={`policy-test-result is-${decision.decision}`}>
      <div className="policy-test-head">
        <Tag color={meta.color}>{meta.label}</Tag>
        <code>{decision.code}</code>
        {observed && (
          <Tag color={DECISION_META[observed].color}>
            若强制：{DECISION_META[observed].label}
          </Tag>
        )}
        <span className="policy-test-executed">未执行</span>
      </div>
      <p className="policy-test-reason">{decision.reason}</p>
      <div className="policy-test-meta">
        <SettingsMeta label="主机" value={decision.host || '未指定'} />
        <SettingsMeta
          label="解析"
          value={`${decision.parser_status} · ${decision.parser_version}`}
        />
        <SettingsMeta label="策略修订" value={decision.policy_revision} />
        <SettingsMeta label="指纹" value={shortFingerprint(decision.fingerprint)} mono />
        <SettingsMeta label="生效方式" value={decision.enforcement} />
        <SettingsMeta label="解析模式" value={decision.tool} />
      </div>
      {decision.command_preview && (
        <div className="policy-test-command">
          <small>规范化命令（已脱敏）</small>
          <pre>{decision.command_preview}</pre>
        </div>
      )}
      {decision.matched_rules.length > 0 && (
        <div className="policy-test-rules">
          <small>命中规则</small>
          {decision.matched_rules.map((item) => (
            <div className="policy-test-rule" key={`${item.rule_id}-${item.confidence}`}>
              <Tag color={EFFECT_META[item.effect].color}>
                {EFFECT_META[item.effect].label}
              </Tag>
              <span>{item.rule_name || '未命名规则'}</span>
              <code>v{item.rule_version}</code>
              <em>{item.confidence}</em>
            </div>
          ))}
        </div>
      )}
      {decision.observed_reason && (
        <Alert
          type="warning"
          showIcon
          message="观察模式：本次不会拦截"
          description={decision.observed_reason}
        />
      )}
    </div>
  )
}
