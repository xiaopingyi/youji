import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  AppstoreOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  ToolOutlined,
} from '@ant-design/icons'

import {
  api,
  type CustomToolInfo,
  type CustomToolTestResult,
  type McpPresetInfo,
  type McpServerInfo,
  type McpToolInfo,
  type WorkspaceInfo,
} from '../api'
import { McpPresetModal, presetIcon } from './McpPresetModal'

const { Text } = Typography

/* ---------------- 小工具 ---------------- */

const parseEnvText = (text: string): Record<string, string> => {
  const result: Record<string, string> = {}
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .forEach((line) => {
      const index = line.indexOf('=')
      if (index <= 0) return
      result[line.slice(0, index).trim()] = line.slice(index + 1).trim()
    })
  return result
}

const parseHeaderText = (text: string): Record<string, string> =>
  parseEnvText(text.replace(/^\s*([^:]+):/gm, '$1='))

const splitList = (text: string): string[] =>
  text
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)

const DEFAULT_SCHEMA = '{\n  "type": "object",\n  "properties": {},\n  "required": []\n}'

/** 从参数 Schema 里推导一个字段的占位值：优先 default / enum，其次按类型给空值。 */
const schemaPlaceholder = (node: unknown): unknown => {
  if (!node || typeof node !== 'object') return ''
  const field = node as Record<string, unknown>
  if ('default' in field) return field.default
  if (Array.isArray(field.enum) && field.enum.length > 0) return field.enum[0]
  const type = Array.isArray(field.type) ? field.type[0] : field.type
  switch (type) {
    case 'integer':
    case 'number':
      return 0
    case 'boolean':
      return false
    case 'array':
      return []
    case 'object':
      return {}
    default:
      return ''
  }
}

/** 按 Schema 生成测试参数：默认只铺必填项，全量由调用方传 onlyRequired=false。 */
const buildArgsTemplate = (
  schema: Record<string, unknown> | undefined,
  onlyRequired = true,
): string => {
  const properties = (schema?.properties ?? {}) as Record<string, unknown>
  const required = Array.isArray(schema?.required)
    ? (schema?.required as string[])
    : []
  const args: Record<string, unknown> = {}
  Object.entries(properties).forEach(([key, value]) => {
    if (onlyRequired && required.length > 0 && !required.includes(key)) return
    args[key] = schemaPlaceholder(value)
  })
  return JSON.stringify(args, null, 2)
}

const schemaFieldSummary = (schema: Record<string, unknown> | undefined) => {
  const properties = (schema?.properties ?? {}) as Record<string, unknown>
  const required = Array.isArray(schema?.required)
    ? (schema?.required as string[])
    : []
  return Object.keys(properties).map((key) =>
    required.includes(key) ? `${key}（必填）` : key,
  )
}

/* ---------------- MCP 服务 ---------------- */

type CatalogFilter = 'all' | 'installed' | 'available'

/** 目录里的虚拟分组：放自定义命令，以及同一预设重复安装后没落到卡片上的服务 */
const CUSTOM_GROUP = '自定义'

interface McpDraft {
  id: string | null
  name: string
  description: string
  command: string
  args: string
  env: string
  enabled: boolean
  approvalMode: 'auto' | 'always'
  timeout: number
  allowedTools: string
  trustReadonly: boolean
  workspaceId: string | null
  envDirty: boolean
}

const emptyMcpDraft = (): McpDraft => ({
  id: null,
  name: '',
  description: '',
  command: '',
  args: '',
  env: '',
  enabled: true,
  approvalMode: 'auto',
  timeout: 60,
  allowedTools: '',
  trustReadonly: false,
  workspaceId: null,
  envDirty: false,
})

export function McpPanel() {
  const [servers, setServers] = useState<McpServerInfo[]>([])
  const [presets, setPresets] = useState<McpPresetInfo[]>([])
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [draft, setDraft] = useState<McpDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [presetTarget, setPresetTarget] = useState<McpPresetInfo | null>(null)
  const [toolsTarget, setToolsTarget] = useState<McpServerInfo | null>(null)
  const [tools, setTools] = useState<McpToolInfo[]>([])
  const [toolsLoading, setToolsLoading] = useState(false)
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilter>('all')
  const [categoryFilter, setCategoryFilter] = useState('全部')

  useEffect(() => {
    void api
      .listWorkspaces()
      .then(setWorkspaces)
      .catch(() => setWorkspaces([]))
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [list, presetList] = await Promise.all([
        api.listMcpServers(),
        api.listMcpPresets().catch(() => [] as McpPresetInfo[]),
      ])
      setServers(list)
      setPresets(presetList)
    } catch (error) {
      console.error(error)
      message.error('MCP 服务加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /* 目录里标「已安装」靠 preset_id 对上；同一预设装了多个只取第一个 */
  const installedByPreset = useMemo(() => {
    const map = new Map<string, McpServerInfo>()
    servers.forEach((server) => {
      if (server.preset_id && !map.has(server.preset_id)) {
        map.set(server.preset_id, server)
      }
    })
    return map
  }, [servers])

  const installedPresetCount = useMemo(
    () => presets.filter((preset) => installedByPreset.has(preset.id)).length,
    [presets, installedByPreset],
  )

  /* 分类顺序按目录里的出现顺序，不按字母排，保证「云服务」这类主战场在前 */
  const presetCategories = useMemo(() => {
    const order: string[] = []
    presets.forEach((preset) => {
      if (preset.category && !order.includes(preset.category)) {
        order.push(preset.category)
      }
    })
    return order
  }, [presets])

  const groupedPresets = useMemo(() => {
    const visible = presets.filter((preset) => {
      if (categoryFilter !== '全部' && preset.category !== categoryFilter) {
        return false
      }
      if (catalogFilter === 'installed' && !installedByPreset.has(preset.id)) {
        return false
      }
      if (catalogFilter === 'available' && installedByPreset.has(preset.id)) {
        return false
      }
      return true
    })
    const groups = new Map<string, McpPresetInfo[]>()
    visible.forEach((preset) => {
      const list = groups.get(preset.category) ?? []
      list.push(preset)
      groups.set(preset.category, list)
    })
    /* 组内已装的排前面：进页面第一屏就能看到自己的状态 */
    return Array.from(groups, ([category, list]) => [
      category,
      [...list].sort(
        (left, right) =>
          Number(installedByPreset.has(right.id)) -
          Number(installedByPreset.has(left.id)),
      ),
    ] as [string, McpPresetInfo[]])
  }, [presets, installedByPreset, catalogFilter, categoryFilter])

  /* 没落到任何预设卡上的服务：自定义命令，以及同一预设重复安装后剩下的那几台 */
  const customServers = useMemo(() => {
    const shown = new Set(Array.from(installedByPreset.values(), (item) => item.id))
    return servers.filter((server) => !shown.has(server.id))
  }, [servers, installedByPreset])

  const totalCount = presets.length + customServers.length
  const installedTotal = installedPresetCount + customServers.length

  const showCustomGroup =
    customServers.length > 0 &&
    catalogFilter !== 'available' &&
    (categoryFilter === '全部' || categoryFilter === CUSTOM_GROUP)

  const renderStateTags = (server: McpServerInfo) => (
    <>
      {server.enabled ? (
        <Tag color="green" className="kb-tag">
          已启用
        </Tag>
      ) : (
        <Tag className="kb-tag">已停用</Tag>
      )}
      {server.approval_mode === 'always' && (
        <Tag color="orange" className="kb-tag">
          需审批
        </Tag>
      )}
      {server.workspace_id && (
        <Tag color="blue" className="kb-tag">
          仅{' '}
          {workspaces.find((item) => item.id === server.workspace_id)?.name ||
            '指定工作区'}
        </Tag>
      )}
    </>
  )

  /* 卡片底栏：左边开关 + 放行范围，右边工具/编辑/删除，一屏内完成全部常用操作 */
  const renderInstalledFoot = (server: McpServerInfo) => (
    <div className="cap-tile-foot">
      <span className="cap-tile-state">
        <Switch
          size="small"
          checked={server.enabled}
          loading={busyId === server.id}
          onChange={(value) => void toggle(server, value)}
        />
        <span className="cap-tile-meta">
          {server.allowed_tools.length > 0
            ? `放行 ${server.allowed_tools.length} 个`
            : '放行全部'}
        </span>
      </span>
      <span className="cap-tile-actions">
        <Tooltip title="发现可用工具">
          <Button
            type="text"
            size="small"
            icon={<AppstoreOutlined />}
            aria-label={`查看 ${server.name} 的工具`}
            onClick={() => void openTools(server)}
          />
        </Tooltip>
        <Tooltip title="复制实例（含环境变量）">
          <Button
            type="text"
            size="small"
            icon={<CopyOutlined />}
            aria-label={`复制 ${server.name}`}
            onClick={() => duplicate(server)}
          />
        </Tooltip>
        <Tooltip title="编辑">
          <Button
            type="text"
            size="small"
            icon={<EditOutlined />}
            aria-label={`编辑 ${server.name}`}
            onClick={() => openEdit(server)}
          />
        </Tooltip>
        <Popconfirm
          title="删除 MCP 服务"
          description={`确定删除「${server.name}」？`}
          okText="删除"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          onConfirm={() => void remove(server)}
        >
          <Tooltip title="删除">
            <Button
              type="text"
              danger
              size="small"
              className="kb-quiet-danger"
              icon={<DeleteOutlined />}
              aria-label={`删除 ${server.name}`}
            />
          </Tooltip>
        </Popconfirm>
      </span>
    </div>
  )

  const renderPresetTile = (preset: McpPresetInfo) => {
    const server = installedByPreset.get(preset.id)
    return (
      <div key={preset.id} className={`cap-tile${server ? ' is-installed' : ''}`}>
        <div className="cap-tile-top">
          <span className="cap-tile-icon">{presetIcon(preset.id)}</span>
          <span className="cap-tile-title">{preset.title}</span>
          {server ? (
            <span className="cap-tile-tags">{renderStateTags(server)}</span>
          ) : (
            <Button
              size="small"
              type="text"
              className="cap-tile-add"
              icon={<PlusOutlined />}
              disabled={!preset.runtime_available}
              title={preset.runtime_available ? '安装' : preset.runtime_hint}
              aria-label={`安装 ${preset.title}`}
              onClick={() => setPresetTarget(preset)}
            />
          )}
        </div>
        <div className="cap-tile-desc">{preset.description}</div>
        {/* 分类已由分组标题承担，卡片里不再重复；装好之后这里直接放开关和操作 */}
        {server ? (
          renderInstalledFoot(server)
        ) : (
          /* 未安装卡也要有底部一行，否则卡片被 min-height 撑开后下半截是空的 */
          <div className="cap-tile-foot">
            <span className="cap-tile-meta cap-mono">{preset.command}</span>
            <span className="cap-tile-meta">
              {!preset.runtime_available
                ? '环境不可用'
                : preset.fields.length > 0
                  ? `${preset.fields.length} 项配置`
                  : '无需配置'}
            </span>
          </div>
        )}
      </div>
    )
  }

  /* 自定义命令没有目录条目，单独铺一张同规格的卡片，别再退回下面那套列表 */
  const renderCustomTile = (server: McpServerInfo) => (
    <div key={server.id} className="cap-tile is-installed">
      <div className="cap-tile-top">
        <span className="cap-tile-icon">
          <ToolOutlined />
        </span>
        <span className="cap-tile-title" title={server.name}>
          {server.name}
        </span>
        <span className="cap-tile-tags">{renderStateTags(server)}</span>
      </div>
      <div className="cap-tile-desc">
        {server.description?.trim() || (
          <span className="cap-mono">
            {server.command} {server.args.join(' ')}
          </span>
        )}
      </div>
      {renderInstalledFoot(server)}
    </div>
  )

  const toggle = async (server: McpServerInfo, enabled: boolean) => {
    setBusyId(server.id)
    try {
      await api.updateMcpServer(server.id, { enabled })
      await refresh()
    } catch (error) {
      console.error(error)
      message.error('更新失败')
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (server: McpServerInfo) => {
    setBusyId(server.id)
    try {
      await api.deleteMcpServer(server.id)
      await refresh()
      message.success('已删除 MCP 服务')
    } catch (error) {
      console.error(error)
      message.error('删除失败')
    } finally {
      setBusyId(null)
    }
  }

  const duplicate = (server: McpServerInfo) => {
    let nextName = `${server.name}-copy`
    Modal.confirm({
      title: `复制 MCP 实例：${server.name}`,
      content: (
        <div>
          <Input
            defaultValue={nextName}
            onChange={(event) => {
              nextName = event.target.value
            }}
            placeholder="新实例名称"
          />
          <div className="kb-hint" style={{ marginTop: 8 }}>
            会复制启动命令、参数和已加密的环境变量；复制后可在编辑里改工作区与配置。
          </div>
        </div>
      ),
      okText: '复制',
      cancelText: '取消',
      onOk: async () => {
        const name = nextName.trim()
        if (!name) {
          message.warning('请输入实例名称')
          throw new Error('name required')
        }
        try {
          await api.duplicateMcpServer(server.id, name)
          await refresh()
          message.success('已复制 MCP 实例')
        } catch (error) {
          console.error(error)
          message.error('复制失败')
          throw error
        }
      },
    })
  }

  const openCreate = () => setDraft(emptyMcpDraft())

  const openEdit = (server: McpServerInfo) =>
    setDraft({
      id: server.id,
      name: server.name,
      description: server.description ?? '',
      command: server.command,
      args: server.args.join(' '),
      env: server.env_keys.map((key) => `${key}=`).join('\n'),
      enabled: server.enabled,
      approvalMode: server.approval_mode,
      timeout: server.timeout_seconds,
      allowedTools: server.allowed_tools.join(', '),
      trustReadonly: server.trust_readonly_annotations,
      workspaceId: server.workspace_id,
      envDirty: false,
    })

  const submitDraft = async () => {
    if (!draft) return
    if (!draft.name.trim() || !draft.command.trim()) {
      message.warning('名称与启动命令必填')
      return
    }
    setSaving(true)
    try {
      const env = parseEnvText(draft.env)
      const keepEnv = Boolean(draft.id) && !draft.envDirty
      const payload = {
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        command: draft.command.trim(),
        args: splitList(draft.args),
        ...(keepEnv
          ? {}
          : { env, clear_env: Object.keys(env).length === 0 }),
        enabled: draft.enabled,
        approval_mode: draft.approvalMode,
        timeout_seconds: draft.timeout,
        allowed_tools: splitList(draft.allowedTools),
        trust_readonly_annotations: draft.trustReadonly,
        workspace_id: draft.workspaceId,
      }
      if (draft.id) await api.updateMcpServer(draft.id, payload)
      else await api.createMcpServer(payload)
      setDraft(null)
      await refresh()
      message.success(draft.id ? 'MCP 服务已保存' : 'MCP 服务已添加')
    } catch (error) {
      console.error(error)
      message.error('保存失败')
    } finally {
      setSaving(false)
    }
  }

  const openTools = async (server: McpServerInfo) => {
    setToolsTarget(server)
    setTools([])
    setToolsLoading(true)
    try {
      setTools(await api.discoverMcpTools(server.id))
    } catch (error) {
      console.error(error)
      message.error('工具发现失败，检查启动命令与运行环境')
    } finally {
      setToolsLoading(false)
    }
  }

  return (
    <div className="kb-tab">
      <div className="kb-head">
        <div className="kb-head-main">
          <span className="kb-head-title">MCP 服务</span>
          <span className="kb-head-sub">
            目录 {presets.length} 个 · 已安装 {servers.length} 个 · 启用{' '}
            {servers.filter((item) => item.enabled).length} 个
          </span>
        </div>
        <Space size={8} wrap>
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void refresh()}
          >
            刷新
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            自定义 MCP
          </Button>
        </Space>
      </div>

      <div className="cap-section">
        <div className="cap-section-head">
          <span className="cap-section-title">服务目录</span>
          <Segmented
            size="small"
            value={catalogFilter}
            onChange={(value) => setCatalogFilter(value as CatalogFilter)}
            options={[
              { value: 'all', label: `全部 ${totalCount}` },
              { value: 'installed', label: `已安装 ${installedTotal}` },
              {
                value: 'available',
                label: `未安装 ${presets.length - installedPresetCount}`,
              },
            ]}
          />
        </div>
        {/* 分类一行铺开：20 个预设平铺会让人只看见前几个 */}
        <div className="cap-category-tags">
          {[
            '全部',
            ...presetCategories,
            ...(customServers.length > 0 ? [CUSTOM_GROUP] : []),
          ].map((category) => (
            <Tag.CheckableTag
              key={category}
              checked={categoryFilter === category}
              onChange={() => setCategoryFilter(category)}
            >
              {category}
              {category !== '全部' && (
                <span className="cap-category-count">
                  {category === CUSTOM_GROUP
                    ? customServers.length
                    : presets.filter((preset) => preset.category === category).length}
                </span>
              )}
            </Tag.CheckableTag>
          ))}
        </div>
        {loading ? (
          <div className="kb-loading">
            <Spin size="small" />
            <span>正在加载 MCP 服务…</span>
          </div>
        ) : groupedPresets.length === 0 && !showCustomGroup ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              catalogFilter === 'installed'
                ? '还没有安装任何服务，点右上角「自定义 MCP」或从「未安装」里挑一个'
                : catalogFilter === 'available'
                  ? '该分类下的服务都已安装'
                  : '该分类下暂时没有服务'
            }
          >
            {servers.length === 0 && (
              <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
                自定义 MCP
              </Button>
            )}
          </Empty>
        ) : (
          <>
            {groupedPresets.map(([category, list]) => (
              <div className="cap-group" key={category}>
                <div className="cap-group-head">
                  <span className="cap-group-title">{category}</span>
                  <span className="cap-tile-meta">{list.length} 个</span>
                </div>
                <div className="cap-grid">{list.map(renderPresetTile)}</div>
              </div>
            ))}
            {showCustomGroup && (
              <div className="cap-group">
                <div className="cap-group-head">
                  <span className="cap-group-title">{CUSTOM_GROUP}</span>
                  <span className="cap-tile-meta">{customServers.length} 个</span>
                </div>
                <div className="cap-grid">{customServers.map(renderCustomTile)}</div>
              </div>
            )}
          </>
        )}
      </div>

      <Modal
        open={Boolean(draft)}
        onCancel={() => setDraft(null)}
        title={draft?.id ? '编辑 MCP 服务' : '添加 MCP 服务'}
        width={640}
        okText={draft?.id ? '保存' : '添加'}
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => void submitDraft()}
      >
        {draft && (
          <div className="kb-form">
            <div className="kb-form-grid">
              <div className="kb-field">
                <span className="kb-field-label">名称</span>
                <Input
                  autoFocus
                  placeholder="例如 filesystem"
                  value={draft.name}
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.target.value })
                  }
                />
              </div>
              <div className="kb-field">
                <span className="kb-field-label">超时（秒）</span>
                <InputNumber
                  min={5}
                  max={600}
                  style={{ width: '100%' }}
                  value={draft.timeout}
                  onChange={(value) =>
                    setDraft({ ...draft, timeout: Number(value) || 60 })
                  }
                />
              </div>
            </div>
            <div className="kb-field">
              <span className="kb-field-label">说明（可选）</span>
              <Input
                placeholder="这个 MCP 提供什么能力"
                value={draft.description}
                onChange={(event) =>
                  setDraft({ ...draft, description: event.target.value })
                }
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">适用工作区</span>
              <Select
                allowClear
                value={draft.workspaceId ?? undefined}
                placeholder="全部工作区（全局）"
                onChange={(value) =>
                  setDraft({ ...draft, workspaceId: value ?? null })
                }
                options={workspaces.map((item) => ({
                  value: item.id,
                  label: item.name,
                }))}
              />
              <Text type="secondary" className="kb-hint">
                限定后只在对应工作区的会话中可用；同一个 MCP 需要多套服务器配置时，用「复制实例」建多条并分别填写环境变量。
              </Text>
            </div>
            <div className="kb-field">
              <span className="kb-field-label">启动命令</span>
              <Input
                placeholder="例如 npx"
                value={draft.command}
                onChange={(event) =>
                  setDraft({ ...draft, command: event.target.value })
                }
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">参数（空格分隔）</span>
              <Input
                placeholder="-y @modelcontextprotocol/server-filesystem /data"
                value={draft.args}
                onChange={(event) =>
                  setDraft({ ...draft, args: event.target.value })
                }
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">环境变量（每行 KEY=VALUE）</span>
              <Input.TextArea
                rows={3}
                placeholder={'API_KEY=xxx\nBASE_URL=https://…'}
                value={draft.env}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    env: event.target.value,
                    envDirty: true,
                  })
                }
              />
            </div>
            <div className="kb-form-grid">
              <div className="kb-field">
                <span className="kb-field-label">审批模式</span>
                <Select
                  value={draft.approvalMode}
                  onChange={(value) =>
                    setDraft({ ...draft, approvalMode: value })
                  }
                  options={[
                    { value: 'auto', label: '自动：只读工具免审批，其余需审批' },
                    { value: 'always', label: '全部工具都需要审批' },
                  ]}
                />
              </div>
              <div className="kb-field">
                <span className="kb-field-label">启用</span>
                <Switch
                  checked={draft.enabled}
                  onChange={(value) => setDraft({ ...draft, enabled: value })}
                />
              </div>
            </div>
            <div className="kb-field">
              <span className="kb-field-label">允许工具（换行或逗号分隔）</span>
              <Input.TextArea
                rows={2}
                placeholder="read_file\nlist_directory"
                value={draft.allowedTools}
                onChange={(event) =>
                  setDraft({ ...draft, allowedTools: event.target.value })
                }
              />
              <Text type="secondary" className="kb-hint">
                留空表示放行该 Server 发现的所有工具；开启下面的「信任只读注解」后，
                自称只读的工具免审批，其余工具仍需审批。
              </Text>
            </div>
            <div className="kb-field">
              <span className="kb-field-label">信任只读注解</span>
              <Space size={8}>
                <Switch
                  checked={draft.trustReadonly}
                  onChange={(value) =>
                    setDraft({ ...draft, trustReadonly: value })
                  }
                />
                <Text type="secondary" className="kb-hint">
                  开启后，已放行且 MCP 自称只读的工具免审批；请只对可信 Server 开启
                </Text>
              </Space>
            </div>
            <Text type="secondary" className="kb-hint">
              编辑时不动环境变量会保留原值；只有清空内容并保存才会清除。已保存的密钥在列表中只显示键名。
            </Text>
          </div>
        )}
      </Modal>

      <McpPresetModal
        preset={presetTarget}
        onClose={() => setPresetTarget(null)}
        onInstalled={(server) => {
          setPresetTarget(null)
          void refresh()
          void openTools(server)
        }}
      />

      <Modal
        open={Boolean(toolsTarget)}
        onCancel={() => setToolsTarget(null)}
        title={toolsTarget ? `${toolsTarget.name} 的可用工具` : '可用工具'}
        width={640}
        footer={null}
      >
        {toolsLoading ? (
          <div className="kb-loading">
            <Spin size="small" />
            <span>正在连接 MCP 服务…</span>
          </div>
        ) : tools.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="没有发现工具，检查启动命令、依赖与环境变量"
          />
        ) : (
          <div className="kb-list">
            {tools.map((tool) => (
              <div className="kb-hit-card" key={tool.name}>
                <div className="kb-hit-head">
                  <span className="kb-card-title">{tool.name}</span>
                  {tool.allowed ? (
                    <Tag color="green" className="kb-tag">
                      可用
                    </Tag>
                  ) : (
                    <Tag className="kb-tag">未放行</Tag>
                  )}
                  {tool.requires_approval && (
                    <Tag color="orange" className="kb-tag">
                      需审批
                    </Tag>
                  )}
                </div>
                <div className="kb-card-meta">{tool.description || '无说明'}</div>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  )
}

/* ---------------- 自定义工具 ---------------- */

interface CustomDraft {
  id: string | null
  name: string
  description: string
  method: CustomToolInfo['method']
  url: string
  headers: string
  schema: string
  allowedHosts: string
  tags: string
  readOnly: boolean
  approvalMode: 'auto' | 'always'
  timeout: number
  enabled: boolean
}

const emptyCustomDraft = (): CustomDraft => ({
  id: null,
  name: '',
  description: '',
  method: 'POST',
  url: '',
  headers: '',
  schema: DEFAULT_SCHEMA,
  allowedHosts: '',
  tags: '',
  readOnly: true,
  approvalMode: 'auto',
  timeout: 30,
  enabled: true,
})

export function CustomToolsPanel() {
  const [tools, setTools] = useState<CustomToolInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [draft, setDraft] = useState<CustomDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [testTarget, setTestTarget] = useState<CustomToolInfo | null>(null)
  const [testArgs, setTestArgs] = useState('{}')
  const [testArgsByTool, setTestArgsByTool] = useState<Record<string, string>>({})
  const [testResult, setTestResult] = useState<CustomToolTestResult | null>(null)
  const [testing, setTesting] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setTools(await api.listCustomTools())
    } catch (error) {
      console.error(error)
      message.error('自定义工具加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const toggle = async (tool: CustomToolInfo, enabled: boolean) => {
    setBusyId(tool.id)
    try {
      await api.updateCustomTool(tool.id, { enabled })
      await refresh()
    } catch (error) {
      console.error(error)
      message.error('更新失败')
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (tool: CustomToolInfo) => {
    setBusyId(tool.id)
    try {
      await api.deleteCustomTool(tool.id)
      await refresh()
      message.success('已删除工具')
    } catch (error) {
      console.error(error)
      message.error('删除失败')
    } finally {
      setBusyId(null)
    }
  }

  const openTest = (tool: CustomToolInfo) => {
    setTestTarget(tool)
    /* 上次填过的参数优先，其次按 Schema 铺一份必填模板，避免每次都从空对象手写 */
    setTestArgs(
      testArgsByTool[tool.id] ?? buildArgsTemplate(tool.input_schema),
    )
    setTestResult(null)
  }

  const runTest = async () => {
    if (!testTarget) return
    let args: Record<string, unknown>
    try {
      args = testArgs.trim()
        ? (JSON.parse(testArgs) as Record<string, unknown>)
        : {}
    } catch {
      message.error('测试参数不是合法 JSON')
      return
    }
    const required = Array.isArray(testTarget.input_schema?.required)
      ? (testTarget.input_schema.required as string[])
      : []
    const missing = required.filter((key) => !(key in args))
    if (missing.length > 0) {
      message.warning(`缺少必填参数：${missing.join('、')}`)
      return
    }
    setTestArgsByTool((previous) => ({ ...previous, [testTarget.id]: testArgs }))
    setTesting(true)
    setTestResult(null)
    try {
      setTestResult(await api.testCustomTool(testTarget.id, args))
    } catch (error) {
      console.error(error)
      message.error('测试失败')
    } finally {
      setTesting(false)
    }
  }

  const openEdit = (tool: CustomToolInfo) =>
    setDraft({
      id: tool.id,
      name: tool.name,
      description: tool.description,
      method: tool.method,
      url: tool.url,
      headers: '',
      schema: JSON.stringify(tool.input_schema ?? {}, null, 2),
      allowedHosts: tool.allowed_hosts.join('\n'),
      tags: tool.tags.join(', '),
      readOnly: tool.read_only,
      approvalMode: tool.approval_mode,
      timeout: tool.timeout_seconds,
      enabled: tool.enabled,
    })

  const submitDraft = async () => {
    if (!draft) return
    if (!draft.name.trim() || !draft.url.trim()) {
      message.warning('名称与请求地址必填')
      return
    }
    let schema: Record<string, unknown>
    try {
      schema = draft.schema.trim()
        ? (JSON.parse(draft.schema) as Record<string, unknown>)
        : { type: 'object', properties: {} }
    } catch {
      message.error('参数 Schema 不是合法 JSON')
      return
    }
    setSaving(true)
    try {
      const headers = parseHeaderText(draft.headers)
      const payload = {
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        method: draft.method,
        url: draft.url.trim(),
        headers,
        clear_headers: Object.keys(headers).length === 0,
        input_schema: schema,
        allowed_hosts: splitList(draft.allowedHosts),
        tags: splitList(draft.tags),
        read_only: draft.readOnly,
        approval_mode: draft.approvalMode,
        timeout_seconds: draft.timeout,
        enabled: draft.enabled,
        version: '1.0.0',
      }
      if (draft.id) await api.updateCustomTool(draft.id, payload)
      else await api.createCustomTool(payload)
      setDraft(null)
      await refresh()
      message.success(draft.id ? '工具已保存' : '工具已添加')
    } catch (error) {
      console.error(error)
      message.error('保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="kb-tab">
      <div className="kb-head">
        <div className="kb-head-main">
          <span className="kb-head-title">自定义工具</span>
          <span className="kb-head-sub">
            已配置 {tools.length} 个 · 启用{' '}
            {tools.filter((item) => item.enabled).length} 个
          </span>
        </div>
        <Space size={8} wrap>
          <Button
            icon={<ReloadOutlined />}
            onClick={() => void refresh()}
            loading={loading}
          >
            刷新
          </Button>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => setDraft(emptyCustomDraft())}
          >
            新增工具
          </Button>
        </Space>
      </div>

      {loading ? (
        <div className="kb-loading">
          <Spin size="small" />
          <span>正在加载自定义工具…</span>
        </div>
      ) : tools.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="把内部 HTTP 接口包装成工具，Agent 就能直接调用"
        >
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => setDraft(emptyCustomDraft())}
          >
            新增工具
          </Button>
        </Empty>
      ) : (
        <div className="kb-list">
          {tools.map((tool) => (
            <div className="kb-card" key={tool.id}>
              <div className="kb-card-main">
                <div className="kb-card-title-row">
                  <span className="kb-card-title">{tool.name}</span>
                  <Tag color="blue" className="kb-tag">
                    {tool.method}
                  </Tag>
                  {tool.read_only ? (
                    <Tag color="green" className="kb-tag">
                      只读
                    </Tag>
                  ) : (
                    <Tag color="orange" className="kb-tag">
                      可写
                    </Tag>
                  )}
                  {!tool.enabled && <Tag className="kb-tag">已停用</Tag>}
                </div>
                <div className="kb-card-meta">
                  <span className="cap-mono">{tool.url}</span>
                  {tool.tags.length > 0 && (
                    <>
                      <span className="kb-dot">·</span>
                      <span>{tool.tags.join(' / ')}</span>
                    </>
                  )}
                </div>
                {tool.description && (
                  <div className="kb-card-meta">{tool.description}</div>
                )}
              </div>
              <div className="cap-card-actions">
                <Switch
                  size="small"
                  checked={tool.enabled}
                  loading={busyId === tool.id}
                  onChange={(value) => void toggle(tool, value)}
                />
                <Button
                  type="text"
                  size="small"
                  onClick={() => openTest(tool)}
                  disabled={!tool.enabled}
                >
                  测试
                </Button>
                <Button
                  type="text"
                  size="small"
                  icon={<EditOutlined />}
                  onClick={() => openEdit(tool)}
                  aria-label={`编辑 ${tool.name}`}
                />
                <Popconfirm
                  title="删除工具"
                  description={`确定删除「${tool.name}」？`}
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void remove(tool)}
                >
                  <Button
                    type="text"
                    danger
                    size="small"
                    className="kb-quiet-danger"
                    icon={<DeleteOutlined />}
                    aria-label={`删除 ${tool.name}`}
                  />
                </Popconfirm>
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal
        open={Boolean(draft)}
        onCancel={() => setDraft(null)}
        title={draft?.id ? '编辑自定义工具' : '新增自定义工具'}
        width={680}
        okText={draft?.id ? '保存' : '添加'}
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => void submitDraft()}
      >
        {draft && (
          <div className="kb-form">
            <div className="kb-form-grid">
              <div className="kb-field">
                <span className="kb-field-label">工具名称</span>
                <Input
                  autoFocus
                  placeholder="例如 restart_app"
                  value={draft.name}
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.target.value })
                  }
                />
              </div>
              <div className="kb-field">
                <span className="kb-field-label">请求方法</span>
                <Select
                  value={draft.method}
                  onChange={(value) => setDraft({ ...draft, method: value })}
                  options={['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(
                    (method) => ({ value: method, label: method }),
                  )}
                />
              </div>
            </div>
            <div className="kb-field">
              <span className="kb-field-label">说明</span>
              <Input
                placeholder="这个工具做什么、什么时候用"
                value={draft.description}
                onChange={(event) =>
                  setDraft({ ...draft, description: event.target.value })
                }
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">请求地址</span>
              <Input
                placeholder="https://internal.api/ops/restart"
                value={draft.url}
                onChange={(event) =>
                  setDraft({ ...draft, url: event.target.value })
                }
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">
                请求头（每行 Key: Value，可留空沿用已保存的密钥）
              </span>
              <Input.TextArea
                rows={2}
                placeholder={'Authorization: Bearer ***'}
                value={draft.headers}
                onChange={(event) =>
                  setDraft({ ...draft, headers: event.target.value })
                }
              />
            </div>
            <div className="kb-field">
              <span className="kb-field-label">参数 Schema（JSON）</span>
              <Input.TextArea
                rows={7}
                className="cap-mono-input"
                value={draft.schema}
                onChange={(event) =>
                  setDraft({ ...draft, schema: event.target.value })
                }
              />
            </div>
            <div className="kb-form-grid">
              <div className="kb-field">
                <span className="kb-field-label">允许域名（换行或逗号分隔）</span>
                <Input.TextArea
                  rows={2}
                  placeholder={'internal.api\napi.example.com'}
                  value={draft.allowedHosts}
                  onChange={(event) =>
                    setDraft({ ...draft, allowedHosts: event.target.value })
                  }
                />
              </div>
              <div className="kb-field">
                <span className="kb-field-label">标签（逗号分隔）</span>
                <Input.TextArea
                  rows={2}
                  placeholder="运维, 发布"
                  value={draft.tags}
                  onChange={(event) =>
                    setDraft({ ...draft, tags: event.target.value })
                  }
                />
              </div>
            </div>
            <div className="kb-form-grid">
              <div className="kb-field">
                <span className="kb-field-label">审批模式</span>
                <Select
                  value={draft.approvalMode}
                  onChange={(value) =>
                    setDraft({ ...draft, approvalMode: value })
                  }
                  options={[
                    { value: 'auto', label: '自动执行' },
                    { value: 'always', label: '每次都要审批' },
                  ]}
                />
              </div>
              <div className="kb-field">
                <span className="kb-field-label">超时（秒）</span>
                <InputNumber
                  min={5}
                  max={600}
                  style={{ width: '100%' }}
                  value={draft.timeout}
                  onChange={(value) =>
                    setDraft({ ...draft, timeout: Number(value) || 30 })
                  }
                />
              </div>
            </div>
            <div className="kb-form-grid">
              <div className="kb-field">
                <span className="kb-field-label">只读工具</span>
                <Switch
                  checked={draft.readOnly}
                  onChange={(value) => setDraft({ ...draft, readOnly: value })}
                />
              </div>
              <div className="kb-field">
                <span className="kb-field-label">启用</span>
                <Switch
                  checked={draft.enabled}
                  onChange={(value) => setDraft({ ...draft, enabled: value })}
                />
              </div>
            </div>
            <Text type="secondary" className="kb-hint">
              只读工具无需审批即可执行；写操作建议开启审批。请求头留空保存会清空已存密钥。
            </Text>
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(testTarget)}
        onCancel={() => setTestTarget(null)}
        title={testTarget ? `测试 ${testTarget.name}` : '测试工具'}
        width={560}
        okText="执行"
        cancelText="关闭"
        confirmLoading={testing}
        onOk={() => void runTest()}
      >
        <div className="kb-form">
          <Text type="secondary" className="kb-hint">
            {testTarget
              ? `${testTarget.method} ${testTarget.url}`
              : ''}
          </Text>
          <div className="kb-field">
            <span className="kb-field-label">调用参数（JSON，工具无参数时保持 {'{}'}）</span>
            <Input.TextArea
              rows={6}
              className="cap-mono-input"
              value={testArgs}
              onChange={(event) => setTestArgs(event.target.value)}
            />
            <div className="kb-test-actions">
              <Button
                size="small"
                type="link"
                onClick={() =>
                  testTarget &&
                  setTestArgs(buildArgsTemplate(testTarget.input_schema, false))
                }
              >
                按 Schema 补齐全部字段
              </Button>
              <Button size="small" type="link" onClick={() => setTestArgs('{}')}>
                清空
              </Button>
            </div>
            {testTarget && schemaFieldSummary(testTarget.input_schema).length > 0 && (
              <Text type="secondary" className="kb-hint">
                {`参数：${schemaFieldSummary(testTarget.input_schema).join('、')}`}
              </Text>
            )}
          </div>
          {testResult && (
            <div className="kb-project-result">
              <div className="kb-card-meta">
                <Tag
                  color={testResult.ok ? 'green' : 'red'}
                  className="kb-tag"
                >
                  {testResult.ok ? '调用成功' : '调用失败'}
                </Tag>
              </div>
              <div className="kb-project-text">
                {testResult.ok
                  ? testResult.output || '（无输出）'
                  : testResult.error || '未知错误'}
              </div>
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
