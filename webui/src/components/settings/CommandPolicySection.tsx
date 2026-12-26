import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Collapse,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import type { TableColumnsType } from 'antd'
import {
  CloudServerOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  FileProtectOutlined,
  FolderOpenOutlined,
  InfoCircleOutlined,
  LockOutlined,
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
  type LocalSettingsInfo,
  type ServerTargetInfo,
  type SessionInfo,
} from '../../api'
import {
  SettingsList,
  SettingsMeta,
  SettingsPanel,
  SettingsRow,
  errorText,
} from './shared'
import type { SettingsController } from './useSettingsController'
import { CommandPolicyDraftModal } from './CommandPolicyDraftModal'
import {
  getStoredDefaultPermissionMode,
  markFullAccessConfirmed,
  normalizePermissionMode,
  setStoredDefaultPermissionMode,
  type PermissionMode,
} from '../../app/permissionPrefs'

const { Text } = Typography

const EFFECT_META = {
  allow: { label: '允许', color: 'green' },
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

type RuleTableRow = {
  key: string
  source: 'mine' | 'system'
  name: string
  description?: string | null
  effect: 'deny' | 'ask'
  tools?: string[]
  hostAliases?: string[]
  condition: string
  enabled: boolean
  groupName?: string | null
  raw?: CommandPolicyRuleInfo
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

export function CommandPolicySection({ c }: { c: SettingsController }) {
  const [payload, setPayload] = useState<CommandPolicyPayload | null>(null)
  const [servers, setServers] = useState<ServerTargetInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [savingEnforcement, setSavingEnforcement] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [defaultPermissionMode, setDefaultPermissionMode] = useState<PermissionMode>(
    () =>
      normalizePermissionMode(
        c.defaults?.default_permission_mode ?? getStoredDefaultPermissionMode(),
      ),
  )
  const [savingDefaultMode, setSavingDefaultMode] = useState(false)

  useEffect(() => {
    if (!c.defaults?.default_permission_mode) return
    setDefaultPermissionMode(normalizePermissionMode(c.defaults.default_permission_mode))
  }, [c.defaults?.default_permission_mode])

  const handleDefaultPermissionChange = async (value: PermissionMode) => {
    const next = normalizePermissionMode(value)
    const prev = defaultPermissionMode
    setDefaultPermissionMode(next)
    setSavingDefaultMode(true)
    try {
      const updated = await api.updateSettingsDefaults({ default_permission_mode: next })
      const resolved = normalizePermissionMode(updated.default_permission_mode ?? next)
      setDefaultPermissionMode(resolved)
      setStoredDefaultPermissionMode(resolved)
      c.defaultsForm.setFieldValue('default_permission_mode', resolved)
      if (resolved === 'full') markFullAccessConfirmed()
      message.success('默认权限模式已更新，后续新建会话将自动使用')
    } catch (error) {
      setDefaultPermissionMode(prev)
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSavingDefaultMode(false)
    }
  }

  const [ruleModalOpen, setRuleModalOpen] = useState(false)
  const [draftOpen, setDraftOpen] = useState(false)
  const [editingRule, setEditingRule] = useState<CommandPolicyRuleInfo | null>(null)
  const [ruleSaving, setRuleSaving] = useState(false)
  const [ruleForm] = Form.useForm<RuleFormValues>()
  const hostMode = Form.useWatch('host_mode', ruleForm) ?? 'all'
  const toolKind = Form.useWatch('tool_kind', ruleForm) ?? 'shell'
  const pathPrefixes = Form.useWatch('path_prefixes', ruleForm)
  const redirectPrefixes = Form.useWatch('redirect_prefixes', ruleForm)

  const applyPayload = useCallback((next: CommandPolicyPayload) => {
    setPayload(next)
    setEnabled(next.enabled)
  }, [])

  const loadPolicy = useCallback(async () => {
    const next = await api.getCommandPolicy()
    applyPayload(next)
    return next
  }, [applyPayload])

  useEffect(() => {
    let mounted = true
    setLoading(true)
    Promise.allSettled([loadPolicy(), api.listServerTargets()]).then(
      ([policyResult, serverResult]) => {
      if (!mounted) return
      if (policyResult.status === 'rejected') {
        message.error(`读取命令策略失败：${errorText(policyResult.reason)}`)
      }
      if (serverResult.status === 'fulfilled') {
        setServers(serverResult.value)
      }
      },
    )
      .finally(() => {
        if (mounted) setLoading(false)
      })
    return () => {
      mounted = false
    }
  }, [loadPolicy])

  const saveEnforcement = async (options?: { silent?: boolean }) => {
    setSavingEnforcement(true)
    try {
      const result = await api.updateCommandPolicyEnforcement({ enabled })
      setPayload((current) => (current ? { ...current, ...result } : current))
      if (!options?.silent) {
        message.success(`已保存，策略修订 ${result.revision}`)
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
    const signature = String(enabled)
    if (!lastEnforcementRef.current) {
      lastEnforcementRef.current = String(payload.enabled)
      if (signature === lastEnforcementRef.current) return
    }
    if (signature === lastEnforcementRef.current) return
    const timer = window.setTimeout(() => {
      lastEnforcementRef.current = signature
      void saveEnforcement({ silent: true })
    }, 400)
    return () => window.clearTimeout(timer)
  }, [enabled, payload])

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

  const aliasOptions = useMemo(
    () => servers.map((server) => ({ value: server.alias, label: server.alias })),
    [servers],
  )

  const columns: TableColumnsType<RuleTableRow> = [
    {
      title: '规则',
      render: (_, rule) => (
        <div className="policy-rule-name">
          <span>{rule.name}</span>
          {rule.groupName ? <Tag color="blue">{rule.groupName}</Tag> : null}
          {rule.description && <small>{rule.description}</small>}
        </div>
      ),
    },
    {
      title: '来源',
      dataIndex: 'source',
      width: 84,
      render: (value: RuleTableRow['source']) =>
        value === 'system' ? (
          <Tag icon={<LockOutlined />}>系统</Tag>
        ) : (
          <Tag color="blue">我的</Tag>
        ),
    },
    {
      title: '效果',
      dataIndex: 'effect',
      width: 96,
      render: (value: 'deny' | 'ask') => (
        <Tag color={EFFECT_META[value].color}>{EFFECT_META[value].label}</Tag>
      ),
    },
    {
      title: '工具',
      dataIndex: 'tools',
      width: 106,
      render: (tools: string[] | undefined) => (
        <Tag>{tools ? toolsLabel(tools) : 'Shell 命令'}</Tag>
      ),
    },
    {
      title: '主机范围',
      dataIndex: 'hostAliases',
      width: 130,
      render: (aliases: string[] | undefined) =>
        aliases?.length ? (
          <span className="policy-scope">{aliases.join(' / ')}</span>
        ) : (
          <Text type="secondary">全部主机</Text>
        ),
    },
    {
      title: '条件',
      dataIndex: 'condition',
      render: (value: string) => (
        <div className="policy-matcher">
          <code>{value}</code>
        </div>
      ),
    },
    {
      title: '状态',
      width: 88,
      render: (_, rule) =>
        rule.source === 'system' ? (
          <Tag>内置</Tag>
        ) : (
          <Switch
            size="small"
            checked={rule.enabled}
            onChange={(next) => rule.raw && void toggleRule(rule.raw, next)}
          />
        ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 120,
      render: (_, rule) =>
        rule.source === 'system' || !rule.raw ? null : (
          <Space size={2}>
            <Tooltip title="编辑">
              <Button
                type="text"
                size="small"
                aria-label="编辑规则"
                icon={<EditOutlined />}
                onClick={() => openEdit(rule.raw as CommandPolicyRuleInfo)}
              />
            </Tooltip>
            <Tooltip title="复制为新规则">
              <Button
                type="text"
                size="small"
                aria-label="复制规则"
                icon={<CopyOutlined />}
                onClick={() => openDuplicate(rule.raw as CommandPolicyRuleInfo)}
              />
            </Tooltip>
            <Popconfirm
              title="删除这条规则？"
              description="历史审批与运行事件仍保留规则快照。"
              okText="删除"
              cancelText="取消"
              onConfirm={() => void deleteRule(rule.raw as CommandPolicyRuleInfo)}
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

  const userColumns: TableColumnsType<RuleTableRow> = [
    {
      title: '规则',
      render: (_, rule) => (
        <div className="policy-rule-name">
          <span>{rule.name}</span>
          {rule.groupName ? <Tag color="blue">{rule.groupName}</Tag> : null}
          {rule.description ? <small>{rule.description}</small> : null}
        </div>
      ),
    },
    {
      title: '匹配条件',
      dataIndex: 'condition',
      render: (value: string) => (
        <div className="policy-matcher">
          <code>{value}</code>
        </div>
      ),
    },
    {
      title: '主机',
      dataIndex: 'hostAliases',
      width: 130,
      render: (aliases: string[] | undefined) =>
        aliases?.length ? aliases.join(' / ') : <Text type="secondary">全部</Text>,
    },
    {
      title: '启用',
      width: 70,
      render: (_, rule) => (
        <Switch
          size="small"
          checked={rule.enabled}
          onChange={(next) => rule.raw && void toggleRule(rule.raw, next)}
        />
      ),
    },
    {
      title: '操作',
      width: 110,
      render: (_, rule) =>
        !rule.raw ? null : (
          <Space size={2}>
            <Tooltip title="编辑">
              <Button
                type="text"
                size="small"
                aria-label="编辑规则"
                icon={<EditOutlined />}
                onClick={() => openEdit(rule.raw as CommandPolicyRuleInfo)}
              />
            </Tooltip>
            <Tooltip title="复制为新规则">
              <Button
                type="text"
                size="small"
                aria-label="复制规则"
                icon={<CopyOutlined />}
                onClick={() => openDuplicate(rule.raw as CommandPolicyRuleInfo)}
              />
            </Tooltip>
            <Popconfirm
              title="删除这条规则？"
              description="历史审批与运行事件仍保留规则快照。"
              okText="删除"
              cancelText="取消"
              onConfirm={() => void deleteRule(rule.raw as CommandPolicyRuleInfo)}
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
  const systemRules = payload?.system_rules ?? []
  const systemDenyRules = systemRules.filter((item) => item.effect === 'deny')
  const systemAskRules = systemRules.filter((item) => item.effect === 'ask')

  const ruleRows: RuleTableRow[] = [
    ...rules.map((rule) => ({
      key: `mine:${rule.id}`,
      source: 'mine' as const,
      name: rule.name,
      description: rule.description,
      effect: rule.effect === 'deny' ? ('deny' as const) : ('ask' as const),
      tools: rule.tools,
      hostAliases: rule.host_scope?.aliases,
      condition: matcherSummary(rule.matcher),
      enabled: rule.enabled,
      groupName: rule.group_name,
      raw: rule,
    })),
    ...systemRules.map((rule) => ({
      key: `system:${rule.code}`,
      source: 'system' as const,
      name: rule.summary,
      description: null,
      effect: rule.effect,
      condition: rule.code,
      enabled: true,
    })),
  ]

  const userRows = ruleRows.filter((row) => row.source === 'mine')

  return (
    <div className="policy-page">
      <div className="policy-simple-head">
        <div className="policy-simple-title">
          <h2>我的规则</h2>
          <p>一句话生成或手动添加禁止规则；只对保存后的新运行生效，内置保护始终生效。</p>
        </div>
        <Space size={8} wrap>
          <label className="policy-toolbar-toggle" title="关闭后只保留内置保护">
            <Switch
              size="small"
              checked={enabled}
              disabled={savingEnforcement}
              onChange={setEnabled}
            />
            用户规则
          </label>
          <Button
            type="primary"
            icon={<ThunderboltOutlined />}
            onClick={() => setDraftOpen(true)}
          >
            一句话添加规则
          </Button>
          <Button icon={<PlusOutlined />} onClick={openCreate}>
            手动新建
          </Button>
        </Space>
      </div>

      {!enabled ? (
        <div className="policy-inline-note">
          用户规则已关闭，只有内置保护在生效。打开上面的开关后，已启用的规则会立即恢复。
        </div>
      ) : null}

      <SettingsPanel
        icon={<SafetyCertificateOutlined />}
        title="会话默认权限"
        description="新建会话默认沿用最近一次选择的权限模式；在这里修改会同步生效。"
      >
        <SettingsList>
          <SettingsRow
            icon={<SafetyCertificateOutlined />}
            title="新建会话默认权限模式"
            description="在输入框左下角切换权限模式时也会自动记住。"
            control={
              <Select<PermissionMode>
                aria-label="新建会话默认权限模式"
                style={{ width: 160 }}
                value={defaultPermissionMode}
                loading={savingDefaultMode}
                onChange={(value) => void handleDefaultPermissionChange(value)}
                options={[
                  { value: 'always_ask', label: '每次询问' },
                  { value: 'auto', label: '自动审批' },
                  { value: 'full', label: '完全访问' },
                ]}
              />
            }
          />
        </SettingsList>
      </SettingsPanel>

      <SettingsPanel
        icon={<FileProtectOutlined />}
        title="规则"
        description="按判定顺序：内置保护 → 我的规则 → 会话权限模式。"
        extra={
          <Space size={8}>
            <Tag>修订 {revision}</Tag>
            <Text type="secondary">{userRows.length} 条</Text>
          </Space>
        }
      >
        {userRows.length === 0 ? (
          <div className="policy-inline-empty">
            <Text type="secondary">
              还没有用户规则。可以用一句话描述要禁止的操作，系统会生成一组规则并先试跑。
            </Text>
            <Button
              size="small"
              type="primary"
              icon={<ThunderboltOutlined />}
              onClick={() => setDraftOpen(true)}
            >
              一句话添加规则
            </Button>
          </div>
        ) : (
          <Table<RuleTableRow>
            size="small"
            rowKey="key"
            columns={userColumns}
            dataSource={userRows}
            pagination={false}
            scroll={{ x: 760 }}
          />
        )}
      </SettingsPanel>

      <SettingsPanel
        icon={<LockOutlined />}
        title="内置保护"
        description="系统硬限制，不能关闭或编辑；只有完全访问模式下“禁止”类仍会拦截。"
        extra={
          <Text type="secondary">
            {systemDenyRules.length} 禁止 · {systemAskRules.length} 审批
          </Text>
        }
      >
        <Collapse
          size="small"
          items={[
            {
              key: 'builtin',
              label: `查看 ${systemRules.length} 条内置规则`,
              children: (
                <div className="policy-builtin-list">
                  {[...systemDenyRules, ...systemAskRules].map((rule) => (
                    <div className="policy-builtin-row" key={rule.code}>
                      <Tag color={EFFECT_META[rule.effect].color}>
                        {EFFECT_META[rule.effect].label}
                      </Tag>
                      <span>{rule.summary}</span>
                    </div>
                  ))}
                </div>
              ),
            },
          ]}
        />
      </SettingsPanel>

      <CommandPolicyDraftModal
        open={draftOpen}
        aliases={aliasOptions.map((item) => item.value)}
        onClose={() => setDraftOpen(false)}
        onSaved={async () => {
          await loadPolicy()
        }}
        onOpenModelSettings={() => {
          setDraftOpen(false)
          c.setSection('model')
        }}
      />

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
          <p className="policy-form-hint">
            字段之间 AND，同一字段内 OR；至少填写一个条件。
          </p>
        </Form>
      </Modal>
    </div>
  )
}
