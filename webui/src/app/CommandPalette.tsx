import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { Modal } from 'antd'
import {
  ApiOutlined,
  BarChartOutlined,
  BookOutlined,
  CloudServerOutlined,
  DesktopOutlined,
  EnterOutlined,
  FileTextOutlined,
  FolderOutlined,
  HddOutlined,
  HistoryOutlined,
  MessageOutlined,
  RobotOutlined,
  ScheduleOutlined,
  SearchOutlined,
  SettingOutlined,
  TeamOutlined,
  ToolOutlined,
} from '@ant-design/icons'

import { NAV_ITEMS } from '../components/settings/navItems'
import {
  api,
  type CustomToolInfo,
  type LibraryItemInfo,
  type McpServerInfo,
  type ProjectContextItem,
} from '../api'
import { useExtensionsController } from './useExtensionsController'
import type { AppController } from './useAppController'
import { countRunningSessions } from './connectionProfiles'
import {
  ConnectionSwitchingOverlay,
  useConnectionSwitch,
} from './useConnectionSwitch'

/** 外层搜索的检索类型：每种类型对应一条独立通道，不再对所有内容做一次全局扫描。 */
type SearchTab = 'all' | 'knowledge' | 'memory' | 'history' | 'capability' | 'nav'

const TABS: { key: SearchTab; label: string; hint: string }[] = [
  { key: 'all', label: '全部', hint: '文档、记忆、会话各取少量，按类型配额返回' },
  { key: 'knowledge', label: '文档', hint: '知识库文档正文（工作区 + 全局）' },
  { key: 'memory', label: '记忆', hint: '项目记忆中的稳定事实与决策' },
  { key: 'history', label: '会话', hint: '同项目其他会话的历史片段' },
  { key: 'capability', label: '能力', hint: '技能、提示词、MCP、自定义工具、专家' },
  { key: 'nav', label: '功能', hint: '功能入口、设置项、工作区、服务器、会话' },
]

const TAB_GROUPS: Record<SearchTab, string[]> = {
  all: ['功能', '连接', '文档', '记忆', '会话历史', '设置项', '能力', '工作区', '服务器', '会话'],
  knowledge: ['文档'],
  memory: ['记忆'],
  history: ['会话历史'],
  capability: ['能力'],
  nav: ['功能', '连接', '设置项', '工作区', '服务器', '会话'],
}

/** null 表示该类型不走正文检索（纯本地索引）。 */
const TAB_TYPES: Record<SearchTab, Array<'memory' | 'knowledge' | 'history'> | null> = {
  all: ['knowledge', 'memory', 'history'],
  knowledge: ['knowledge'],
  memory: ['memory'],
  history: ['history'],
  capability: null,
  nav: null,
}

const GROUP_ORDER = TAB_GROUPS.all

const GROUP_LIMIT: Record<string, number> = {
  功能: 8,
  连接: 8,
  文档: 6,
  记忆: 6,
  会话历史: 6,
  设置项: 8,
  能力: 8,
  工作区: 6,
  服务器: 6,
  会话: 6,
}

const DEBOUNCE_MS = 320
const CACHE_TTL_MS = 30_000
const MIN_QUERY = 2

interface PaletteItem {
  id: string
  label: string
  hint: string
  group: string
  icon: ReactNode
  keywords?: string
  /** 服务端已按类型检索过的命中，不再参与本地关键词过滤。 */
  serverHit?: boolean
  run: () => void
}

const clip = (text: string, max = 60) => {
  const value = text.replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

interface Props {
  open: boolean
  onClose: () => void
  c: AppController
}

/**
 * 全局命令面板（⌘K）：按类型检索的兜底入口。
 *
 * 设计要点：
 * 1. 正文检索走「统一项目召回」并按类型限定通道（文档/记忆/会话），单类型时只打一条通道；
 * 2. 不再预取全部文档与记忆到前端做全量匹配，只保留体量有限的能力清单；
 * 3. 请求防抖 + 可取消 + 30 秒结果缓存，输入变化时中止在途请求；
 * 4. 命中按类型分组并各自限流，避免某一类（通常是文档块）挤掉其他类型。
 */
export function CommandPalette({ open, onClose, c }: Props) {
  const { sectionEnabled } = useExtensionsController()
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<SearchTab>('all')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [library, setLibrary] = useState<LibraryItemInfo[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([])
  const [customTools, setCustomTools] = useState<CustomToolInfo[]>([])
  const [hits, setHits] = useState<ProjectContextItem[]>([])
  const [hitKey, setHitKey] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<DesktopConnection | null>(null)
  const cacheRef = useRef(new Map<string, { at: number; items: ProjectContextItem[] }>())
  const abortRef = useRef<AbortController | null>(null)

  const {
    sessions,
    activeRun,
    workspaces,
    projects,
    agents,
    activeSessionId,
    contextWorkspaceId,
    openSession,
    selectWorkspace,
    updateSessionSettings,
    openSettings,
    openOps,
    setKnowledgeOpen,
    setKnowledgeTab,
    setKnowledgeQuery,
    setAutomationOpen,
    setWorkshopOpen,
    setWorkshopTab,
    handleUseExpert,
  } = c

  const workspaceName =
    workspaces.find((item) => item.id === contextWorkspaceId)?.name ?? ''
  const runningCount = useMemo(
    () => countRunningSessions(sessions, activeRun),
    [sessions, activeRun],
  )
  const { switchTo, switchingLabel, contextHolder } = useConnectionSwitch(runningCount)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void window.opsDesktop
      ?.getConnection?.()
      .then((current) => {
        if (!cancelled) setConnection(current)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setTab('all')
    setHits([])
    setHitKey('')
    setError(null)
    setIndex(0)
    const timer = window.setTimeout(() => inputRef.current?.focus(), 60)
    return () => window.clearTimeout(timer)
  }, [open])

  /* 只预取体量有限、且不随数据增长的能力清单；文档与记忆改为按需检索 */
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void Promise.all([
      api.listLibrary().catch(() => [] as LibraryItemInfo[]),
      api.listMcpServers().catch(() => [] as McpServerInfo[]),
      api.listCustomTools().catch(() => [] as CustomToolInfo[]),
    ]).then(([libraryItems, servers, tools]) => {
      if (cancelled) return
      setLibrary(libraryItems)
      setMcpServers(servers)
      setCustomTools(tools)
    })
    return () => {
      cancelled = true
    }
  }, [open])

  /* 分类型正文检索：单类型只打一条通道；全部时每类型各自限流 */
  useEffect(() => {
    const types = TAB_TYPES[tab]
    const keyword = query.trim()
    const key = `${tab}|${keyword}`

    if (!open || !types || keyword.length < MIN_QUERY) {
      abortRef.current?.abort()
      abortRef.current = null
      setHits([])
      setHitKey('')
      setLoading(false)
      setError(null)
      return
    }

    const cacheKey = `${contextWorkspaceId ?? 'global'}|${types.join(',')}|${keyword}`
    const cached = cacheRef.current.get(cacheKey)
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      setHits(cached.items)
      setHitKey(key)
      setLoading(false)
      setError(null)
      return
    }

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setError(null)

    const timer = window.setTimeout(() => {
      const run = async () => {
        try {
          let items: ProjectContextItem[] = []
          if (!contextWorkspaceId) {
            /* 没有工作区时只搜全局文档，不去扫全库 */
            if (!types.includes('knowledge')) {
              items = []
            } else {
              const globalHits = await api.searchKnowledge(
                keyword,
                6,
                null,
                controller.signal,
              )
              items = globalHits.map((hit) => ({
                type: 'knowledge',
                document_id: hit.document_id,
                chunk_id: hit.chunk_id,
                title: hit.title,
                content: hit.content,
                workspace_id: hit.workspace_id ?? null,
                score: hit.score,
              }))
            }
          } else {
            const result = await api.searchProjectContext(
              contextWorkspaceId,
              {
                query: keyword,
                types,
                limit: tab === 'all' ? 9 : 8,
                per_type_limit: tab === 'all' ? 3 : 6,
              },
              controller.signal,
            )
            items = result.items
          }
          if (controller.signal.aborted) return
          cacheRef.current.set(cacheKey, { at: Date.now(), items })
          while (cacheRef.current.size > 60) {
            const oldest = cacheRef.current.keys().next().value
            if (oldest === undefined) break
            cacheRef.current.delete(oldest)
          }
          setHits(items)
          setHitKey(key)
        } catch (err) {
          if (controller.signal.aborted) return
          console.error(err)
          setHits([])
          setHitKey(key)
          setError('检索失败，请检查知识检索配置')
        } finally {
          if (!controller.signal.aborted) setLoading(false)
        }
      }
      void run()
    }, DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, query, tab, contextWorkspaceId])

  const contentItems = useMemo<PaletteItem[]>(() => {
    if (!hits.length || hitKey !== `${tab}|${query.trim()}`) return []
    const keyword = query.trim()
    const list: PaletteItem[] = hits.map((hit) => {
      if (hit.type === 'memory') {
        const scope = hit.environment_alias ? ` · ${hit.environment_alias}` : ''
        return {
          id: `memory-${hit.memory_id ?? clip(hit.content ?? '', 24)}`,
          label: clip(hit.content ?? '项目记忆', 68),
          hint: `项目记忆 · ${hit.entity ?? ''} · ${hit.predicate ?? ''}${scope}`,
          group: '记忆',
          icon: <BookOutlined />,
          serverHit: true,
          run: () => {
            setKnowledgeTab('memory')
            setKnowledgeOpen(true)
          },
        }
      }
      if (hit.type === 'knowledge') {
        const scope = hit.workspace_id ? '工作区文档' : '全局文档'
        return {
          id: `chunk-${hit.chunk_id}`,
          label: hit.title ?? '知识文档',
          hint: `${scope} · ${clip(hit.content ?? '', 80)}`,
          group: '文档',
          icon: <FileTextOutlined />,
          serverHit: true,
          run: () => {
            setKnowledgeTab('documents')
            setKnowledgeQuery(keyword)
            setKnowledgeOpen(true)
          },
        }
      }
      const when = (hit.created_at ?? '').slice(0, 10)
      const role = hit.role ? ` · ${hit.role}` : ''
      return {
        id: `history-${hit.event_id}`,
        label: `会话片段 · ${when || '未知时间'}${role}`,
        hint: clip(hit.snippet ?? hit.content ?? '', 88),
        group: '会话历史',
        icon: <HistoryOutlined />,
        serverHit: true,
        run: () => {
          if (hit.session_id) void openSession(hit.session_id, contextWorkspaceId)
        },
      }
    })

    /* 每个检索类型给一条“去完整视图继续找”的出口 */
    if (tab !== 'history' && tab !== 'capability' && tab !== 'nav') {
      if (tab === 'memory') {
        list.push({
          id: 'open-memory',
          label: `在项目记忆中查找“${clip(keyword, 18)}”`,
          hint: '打开知识库 · 项目记忆页签',
          group: '记忆',
          icon: <BookOutlined />,
          run: () => {
            setKnowledgeTab('memory')
            setKnowledgeOpen(true)
          },
        })
      } else {
        list.push({
          id: 'search-in-knowledge',
          label: `在知识库中检索“${clip(keyword, 18)}”`,
          hint: '打开知识库，查看完整片段与相似度',
          group: '文档',
          icon: <BookOutlined />,
          run: () => {
            setKnowledgeTab('documents')
            setKnowledgeQuery(keyword)
            setKnowledgeOpen(true)
          },
        })
      }
    }
    return list
  }, [
    hits,
    hitKey,
    query,
    tab,
    contextWorkspaceId,
    openSession,
    setKnowledgeOpen,
    setKnowledgeQuery,
    setKnowledgeTab,
  ])

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [
      {
        /* 连接配置统一由下方「设置项 → 连接管理」承载，这里不再重复一条 */
        id: 'nav-ops',
        label: '运维控制台',
        hint: '服务器资产、监控、巡检、变更、备份、报表、手册',
        group: '功能',
        icon: <HddOutlined />,
        keywords: '服务器 主机 资产 节点 监控 巡检 告警 变更 回滚 备份 恢复 报表 wiki 手册 磁盘 服务',
        run: () => openOps('monitoring'),
      },
      {
        id: 'nav-knowledge',
        label: '知识库',
        hint: '知识文档与项目记忆',
        group: '功能',
        icon: <BookOutlined />,
        keywords: '文档 记忆 检索 语义 rag 知识 手册 沉淀',
        run: () => {
          setKnowledgeTab('documents')
          setKnowledgeOpen(true)
        },
      },
      {
        id: 'nav-automation',
        label: '自动化',
        hint: '定时任务与通知渠道',
        group: '功能',
        icon: <ScheduleOutlined />,
        keywords: '定时 任务 cron 计划 通知 渠道 钉钉 飞书 企业微信 slack 邮件 webhook',
        run: () => setAutomationOpen(true),
      },
      {
        id: 'nav-capability',
        label: '专家·技能·MCP',
        hint: '专家、技能、MCP 与自定义工具',
        group: '功能',
        icon: <RobotOutlined />,
        keywords: '专家 技能 skill 提示词 prompt mcp 工具 插件 能力 能力中心 智能体 agent',
        run: () => {
          setWorkshopTab('experts')
          setWorkshopOpen(true)
        },
      },
      {
        id: 'nav-usage',
        label: '用量与审计',
        hint: 'Token 消耗、费用估算与操作记录',
        group: '功能',
        icon: <BarChartOutlined />,
        keywords: '用量 token 费用 计费 成本 失败 运行记录 审计 日志 审批记录',
        run: () => openSettings(false, 'monitor'),
      },
      {
        id: 'nav-settings',
        label: '设置',
        hint: '模型、工具、策略与外观',
        group: '功能',
        icon: <SettingOutlined />,
        keywords: '设置 配置 模型 外观 主题 审批 策略 审计 高级',
        run: () => openSettings(false),
      },
    ]

    if (connection) {
      if (connection.mode !== 'local') {
        list.push({
          id: 'connection-local',
          label: '切换到本机模式',
          hint: '使用这台电脑上的内置后端与数据',
          group: '连接',
          icon: <DesktopOutlined />,
          keywords: '连接 切换 本机 本地 local 模式 服务器',
          run: () => switchTo({ kind: 'local', label: '本机模式' }),
        })
      }
      for (const profile of connection.profiles) {
        if (connection.mode === 'remote' && connection.activeProfileId === profile.id) {
          continue
        }
        list.push({
          id: `connection-profile-${profile.id}`,
          label: `切换到 ${profile.name}`,
          hint: profile.baseUrl,
          group: '连接',
          icon: <CloudServerOutlined />,
          keywords: `连接 切换 服务器 远程 ${profile.name} ${profile.baseUrl}`,
          run: () =>
            switchTo({
              kind: 'profile',
              profileId: profile.id,
              label: profile.name,
            }),
        })
      }
      list.push({
        id: 'connection-manage',
        label: '管理服务器配置',
        hint: '添加、编辑或删除已保存的服务器',
        group: '连接',
        icon: <SettingOutlined />,
        keywords: '连接 服务器 配置 管理 添加 删除 编辑',
        run: () => openSettings(false, 'devices'),
      })
    }

    for (const item of NAV_ITEMS) {
      if (!sectionEnabled(item.key)) continue
      list.push({
        id: `settings-${item.key}`,
        label: item.label,
        hint: item.hint,
        group: '设置项',
        icon: item.icon,
        keywords: item.description,
        run: () => openSettings(false, item.key),
      })
    }

    for (const item of library) {
      const isSkill = item.kind === 'skill'
      list.push({
        id: `library-${item.id}`,
        label: item.name,
        hint: `${isSkill ? '技能' : '提示词'} · ${item.latest_version ? `v${item.latest_version}` : '未发布'}`,
        group: '能力',
        icon: isSkill ? <ToolOutlined /> : <RobotOutlined />,
        keywords: `${isSkill ? 'skill 技能' : 'prompt 提示词'} ${item.draft_content.slice(0, 80)}`,
        run: () => {
          setWorkshopTab('skills')
          setWorkshopOpen(true)
        },
      })
    }

    for (const server of mcpServers) {
      list.push({
        id: `mcp-${server.id}`,
        label: server.name,
        hint: `MCP 服务 · ${server.enabled ? '已启用' : '已停用'}`,
        group: '能力',
        icon: <ApiOutlined />,
        keywords: `${server.command} ${server.args.join(' ')} mcp`,
        run: () => {
          setWorkshopTab('mcp')
          setWorkshopOpen(true)
        },
      })
    }

    for (const tool of customTools) {
      list.push({
        id: `custom-${tool.id}`,
        label: tool.name,
        hint: `自定义工具 · ${tool.method} ${tool.url}`,
        group: '能力',
        icon: <ToolOutlined />,
        keywords: `${tool.description} ${tool.tags.join(' ')} http 工具`,
        run: () => {
          setWorkshopTab('custom')
          setWorkshopOpen(true)
        },
      })
    }

    for (const agent of agents) {
      if (!agent.published_version_id) continue
      list.push({
        id: `agent-${agent.id}`,
        label: agent.name,
        hint: '专家 · 用这位专家开始新会话',
        group: '能力',
        icon: <TeamOutlined />,
        keywords: `${agent.description ?? ''} 专家 agent 角色`,
        run: () => handleUseExpert(agent.id, agent.name),
      })
    }

    for (const workspace of workspaces) {
      list.push({
        id: `workspace-${workspace.id}`,
        label: workspace.name,
        hint: '切换当前工作区',
        group: '工作区',
        icon: <FolderOutlined />,
        run: () => void selectWorkspace(workspace.id),
      })
    }

    if (activeSessionId) {
      for (const server of projects) {
        if (server.enabled === false) continue
        list.push({
          id: `server-${server.alias}`,
          label: server.name || server.alias,
          hint:
            server.name && server.name !== server.alias
              ? `切换当前会话服务器 · ${server.alias}`
              : '切换当前会话服务器',
          group: '服务器',
          icon: <CloudServerOutlined />,
          run: () =>
            void updateSessionSettings({ project_alias: server.alias }),
        })
      }
    }

    for (const session of sessions) {
      list.push({
        id: `session-${session.id}`,
        label: session.title || '未命名会话',
        hint: session.workspace_id ? '打开会话' : '打开会话 · 未归类',
        group: '会话',
        icon: <MessageOutlined />,
        run: () => void openSession(session.id, session.workspace_id),
      })
    }

    return list
  }, [
    activeSessionId,
    agents,
    connection,
    customTools,
    handleUseExpert,
    library,
    mcpServers,
    openSession,
    openSettings,
    projects,
    sectionEnabled,
    selectWorkspace,
    sessions,
    setAutomationOpen,
    setKnowledgeOpen,
    setKnowledgeTab,
    openOps,
    setWorkshopOpen,
    setWorkshopTab,
    switchTo,
    updateSessionSettings,
    workspaces,
  ])

  const groups = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const visible = TAB_GROUPS[tab]
    const pool = [...contentItems, ...items]
    const matched = keyword
      ? pool.filter(
          (item) =>
            item.serverHit ||
            `${item.label} ${item.hint} ${item.keywords ?? ''}`
              .toLowerCase()
              .includes(keyword),
        )
      : pool
    const buckets: { label: string; items: PaletteItem[] }[] = []
    for (const label of GROUP_ORDER) {
      if (!visible.includes(label)) continue
      const limit = GROUP_LIMIT[label] ?? 6
      const groupItems = matched
        .filter((item) => item.group === label)
        .slice(0, limit)
      if (groupItems.length > 0) buckets.push({ label, items: groupItems })
    }
    let cursor = 0
    return buckets.map((bucket) => ({
      label: bucket.label,
      items: bucket.items.map((item) => ({ ...item, index: cursor++ })),
    }))
  }, [contentItems, items, query, tab])

  const flat = useMemo(() => groups.flatMap((group) => group.items), [groups])

  useEffect(() => {
    setIndex(0)
  }, [query, tab])

  useEffect(() => {
    if (!open) return
    const node = document.querySelector('.palette-item.is-active')
    if (node instanceof HTMLElement) node.scrollIntoView({ block: 'nearest' })
  }, [open, index, query])

  const scopeText = useMemo(() => {
    if (tab === 'capability' || tab === 'nav') return ''
    if (!contextWorkspaceId) return '未选择工作区 · 仅检索全局文档'
    const counts: Record<string, number> = {}
    for (const hit of hits) {
      counts[hit.type] = (counts[hit.type] ?? 0) + 1
    }
    const parts = [
      `范围：${workspaceName || '当前工作区'} + 全局文档`,
      counts.knowledge ? `文档 ${counts.knowledge}` : '',
      counts.memory ? `记忆 ${counts.memory}` : '',
      counts.history ? `会话 ${counts.history}` : '',
    ].filter(Boolean)
    return parts.join(' · ')
  }, [tab, contextWorkspaceId, workspaceName, hits])

  const runItem = (item: PaletteItem | undefined) => {
    if (!item) return
    onClose()
    item.run()
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setIndex((prev) => Math.min(flat.length - 1, prev + 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex((prev) => Math.max(0, prev - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      runItem(flat[index])
    } else if (event.key === 'Tab') {
      event.preventDefault()
      const current = TABS.findIndex((item) => item.key === tab)
      const next = TABS[(current + (event.shiftKey ? TABS.length - 1 : 1)) % TABS.length]
      setTab(next.key)
    }
  }

  const placeholder =
    tab === 'capability'
      ? '搜索技能、提示词、MCP、自定义工具、专家…'
      : tab === 'nav'
        ? '搜索功能、设置项、工作区、服务器、会话…'
        : tab === 'knowledge'
          ? '搜索知识库文档正文…'
          : tab === 'memory'
            ? '搜索项目记忆中的事实与决策…'
            : tab === 'history'
              ? '搜索同项目会话的历史片段…'
              : '搜索文档、记忆、会话、功能、技能…'

  return (
    <>
      <Modal
        open={open}
        onCancel={onClose}
        footer={null}
        closable={false}
        width={620}
        destroyOnHidden
        className="command-palette"
        styles={{
          content: { padding: 0, overflow: 'hidden' },
          body: { padding: 0 },
        }}
      >
      <div className="palette">
        <div className="palette-search">
          <SearchOutlined />
          <input
            ref={inputRef}
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-label={placeholder}
          />
          <kbd>ESC</kbd>
        </div>
        <div className="palette-types" role="tablist" aria-label="检索类型">
          {TABS.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              title={item.hint}
              aria-selected={item.key === tab}
              className={`palette-type${item.key === tab ? ' is-active' : ''}`}
              onClick={() => setTab(item.key)}
            >
              {item.label}
            </button>
          ))}
          <span className="palette-scope">{scopeText}</span>
        </div>
        <div className="palette-results" role="listbox">
          {loading && <div className="palette-status">正在按类型检索…</div>}
          {error && <div className="palette-status is-error">{error}</div>}
          {!loading && !error && !contextWorkspaceId && query.trim().length >= MIN_QUERY && (TAB_TYPES[tab] ?? []).some((type) => type !== 'knowledge') && (
            <div className="palette-status">
              选择工作区后可搜索项目记忆与会话历史。
            </div>
          )}
          {groups.map((group) => (
            <div key={group.label} className="palette-group">
              <div className="palette-group-label">{group.label}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={item.index === index}
                  className={`palette-item${
                    item.index === index ? ' is-active' : ''
                  }`}
                  onMouseEnter={() => setIndex(item.index)}
                  onClick={() => runItem(item)}
                >
                  <span className="palette-icon">{item.icon}</span>
                  <span className="palette-text">
                    <span className="palette-label">{item.label}</span>
                    <span className="palette-hint">{item.hint}</span>
                  </span>
                  {item.index === index && (
                    <EnterOutlined className="palette-enter" />
                  )}
                </button>
              ))}
            </div>
          ))}
          {flat.length === 0 && !loading && !error && (
            <div className="palette-empty">没有匹配的功能或对象</div>
          )}
        </div>
        <div className="palette-foot">
          <span>↑↓ 选择</span>
          <span>↵ 打开</span>
          <span>tab 切换类型</span>
          <span>esc 关闭</span>
        </div>
      </div>
      </Modal>
      {contextHolder}
      <ConnectionSwitchingOverlay label={switchingLabel} />
    </>
  )
}
