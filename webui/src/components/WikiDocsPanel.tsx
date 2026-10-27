import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Empty, Input, Space, Spin, Tag } from 'antd'
import {
  CloudServerOutlined,
  CodeOutlined,
  DownOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeOutlined,
  FileTextOutlined,
  HistoryOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  OrderedListOutlined,
  ReadOutlined,
  ReloadOutlined,
  RightOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { MarkdownPre } from './MarkdownCodeBlock'

import type {
  OpsResourceInfo,
  OpsWikiPageDetail,
  OpsWikiPageInfo,
} from '../api'
import { formatTime } from '../status'

const CATEGORY_ORDER = [
  'identity',
  'services',
  'network',
  'storage',
  'runtime',
  'security',
  'monitoring',
  'changes',
]

const CATEGORY_LABELS: Record<string, string> = {
  identity: '身份与访问',
  services: '服务与端口',
  network: '网络与暴露面',
  storage: '存储与容量',
  runtime: '运行时与依赖',
  security: '安全与合规',
  monitoring: '监控与健康',
  changes: '变更与事件',
}

const CATEGORY_SOURCES: Record<string, string> = {
  identity: 'OS、内核、架构、uptime、连接状态',
  services: 'systemd 单元、失败服务、容器摘要、监听端口',
  network: '网卡、路由、DNS、监听范围、证书',
  storage: 'df、inode、挂载点、容量风险',
  runtime: '运行时版本、包版本、定时器',
  security: '当前用户、sshd 指令、登录用户、sudo 规则',
  monitoring: '指标摘要、告警、采样缺口',
  changes: '系统启动时间、最近登录、已记录变更',
}

type ChapterKey = 'overview' | 'quickstart' | 'servers' | 'ai' | 'appendix'

const CHAPTERS: { key: ChapterKey; label: string }[] = [
  { key: 'overview', label: '项目概览' },
  { key: 'quickstart', label: '快速开始' },
  { key: 'servers', label: '服务器' },
  { key: 'ai', label: 'AI 手册' },
  { key: 'appendix', label: '附录' },
]

interface TocItem {
  level: number
  text: string
  id: string
}

interface ServerGroup {
  serverId: string
  role: string | null
  environment: string | null
  pages: OpsWikiPageInfo[]
}

interface Props {
  workspaceId: string | null
  pages: OpsWikiPageInfo[]
  resources: OpsResourceInfo[]
  selectedPageId: string | null
  pageDetail: OpsWikiPageDetail | null
  note: string
  searchValue: string
  searchResults: OpsWikiPageInfo[] | null
  refreshing: boolean
  aiGenerating: boolean
  onSearchValue: (value: string) => void
  onSearch: () => void
  onClearSearch: () => void
  onSelectPage: (pageId: string | null) => void
  onNoteChange: (value: string) => void
  onSaveNote: () => void
  onExport: () => void
  onOpenVersions: () => void
  onReload: () => void
  onGenerateAi: () => void
}

function categoryLabel(category: string) {
  return CATEGORY_LABELS[category] ?? category
}

function flattenText(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join('')
  if (typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: unknown } }).props
    return flattenText(props?.children)
  }
  return ''
}

function headingId(text: string) {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return `wiki-${normalized || 'section'}`
}

function stripInlineMarkdown(text: string) {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim()
}

function splitDocument(markdown: string) {
  const lines = markdown.split('\n')
  if (lines[0]?.startsWith('# ')) {
    lines.shift()
    while (lines.length && !lines[0].trim()) lines.shift()
  }
  const body = lines.join('\n')
  const toc: TocItem[] = []
  for (const line of body.split('\n')) {
    const match = /^(#{2,3})\s+(.+)$/.exec(line.trim())
    if (!match) continue
    const text = stripInlineMarkdown(match[2])
    if (!text) continue
    toc.push({ level: match[1].length, text, id: headingId(text) })
  }
  return { body, toc }
}

const markdownComponents: Components = {
  pre: MarkdownPre,
  h2: ({ children }) => (
    <h2 id={headingId(flattenText(children))}>{children}</h2>
  ),
  h3: ({ children }) => (
    <h3 id={headingId(flattenText(children))}>{children}</h3>
  ),
  table: ({ children }) => (
    <div className="wiki-docs-table">
      <table>{children}</table>
    </div>
  ),
}

function latestPageTime(pages: OpsWikiPageInfo[]) {
  const values = pages
    .map((page) => page.freshness_at)
    .filter((value): value is string => Boolean(value))
    .sort()
  return values.at(-1) ?? null
}

export function WikiDocsPanel({
  workspaceId,
  pages,
  resources,
  selectedPageId,
  pageDetail,
  note,
  searchValue,
  searchResults,
  refreshing,
  aiGenerating,
  onSearchValue,
  onSearch,
  onClearSearch,
  onSelectPage,
  onNoteChange,
  onSaveNote,
  onExport,
  onOpenVersions,
  onReload,
  onGenerateAi,
}: Props) {
  const [chapter, setChapter] = useState<ChapterKey>('overview')
  const [view, setView] = useState<'preview' | 'source'>('preview')
  const [tocVisible, setTocVisible] = useState(true)
  const [noteOpen, setNoteOpen] = useState(false)
  const [collapsedServers, setCollapsedServers] = useState<Set<string>>(
    new Set(),
  )
  const [treeCollapsed, setTreeCollapsed] = useState(false)
  const initializedWorkspace = useRef<string | null>(null)

  useEffect(() => {
    setChapter('overview')
    setView('preview')
    setTocVisible(true)
    setNoteOpen(false)
    setCollapsedServers(new Set())
  }, [workspaceId])

  useEffect(() => {
    if (!workspaceId || initializedWorkspace.current === workspaceId) return
    const projectPage = pages.find(
      (page) => page.scope_type === 'project' && page.workspace_id === workspaceId,
    )
    if (!projectPage) return
    initializedWorkspace.current = workspaceId
    setChapter('overview')
    onSelectPage(projectPage.id)
  }, [workspaceId, pages, onSelectPage])

  useEffect(() => {
    if (!selectedPageId) return
    const page = pages.find((item) => item.id === selectedPageId)
    if (!page) return
    setChapter(
      page.category === 'manual'
        ? 'ai'
        : page.scope_type === 'project'
          ? 'overview'
          : 'servers',
    )
  }, [selectedPageId, pages])

  const groups = useMemo<ServerGroup[]>(() => {
    const map = new Map<string, ServerGroup>()
    for (const resource of resources) {
      if (resource.resource_type !== 'server') continue
      map.set(resource.resource_id, {
        serverId: resource.resource_id,
        role: resource.role,
        environment: resource.environment,
        pages: [],
      })
    }
    for (const page of pages) {
      if (page.scope_type !== 'server' || page.category === 'manual') continue
      const existing = map.get(page.scope_id)
      if (existing) existing.pages.push(page)
      else {
        map.set(page.scope_id, {
          serverId: page.scope_id,
          role: null,
          environment: null,
          pages: [page],
        })
      }
    }
    return [...map.values()].map((group) => ({
      ...group,
      pages: [...group.pages].sort(
        (left, right) =>
          CATEGORY_ORDER.indexOf(left.category) -
          CATEGORY_ORDER.indexOf(right.category),
      ),
    }))
  }, [pages, resources])

  const projectPage =
    pages.find(
      (page) => page.scope_type === 'project' && page.category === 'overview',
    ) ?? null
  const aiPages = pages.filter((page) => page.category === 'manual')
  const projectAiPage =
    aiPages.find((page) => page.scope_type === 'project') ?? null
  const serverAiPages = aiPages.filter((page) => page.scope_type === 'server')
  const missingCount = groups.filter((group) => group.pages.length === 0).length
  const scannedCount = groups.length - missingCount
  const parsed = useMemo(
    () => splitDocument(pageDetail?.content_md ?? ''),
    [pageDetail?.content_md],
  )
  const lastUpdated =
    pageDetail?.freshness_at ??
    pageDetail?.updated_at ??
    (chapter === 'ai' ? latestPageTime(aiPages) : null)

  const openPage = (page: OpsWikiPageInfo) => {
    setChapter(
      page.category === 'manual'
        ? 'ai'
        : page.scope_type === 'project'
          ? 'overview'
          : 'servers',
    )
    onSelectPage(page.id)
    if (page.scope_type === 'server') {
      setCollapsedServers((previous) => {
        if (!previous.has(page.scope_id)) return previous
        const next = new Set(previous)
        next.delete(page.scope_id)
        return next
      })
    }
  }

  const openChapter = (next: ChapterKey) => {
    setChapter(next)
    if (next === 'overview') onSelectPage(projectPage?.id ?? null)
    else onSelectPage(null)
  }

  const toggleServer = (serverId: string) => {
    setCollapsedServers((previous) => {
      const next = new Set(previous)
      if (next.has(serverId)) next.delete(serverId)
      else next.add(serverId)
      return next
    })
  }

  const showLanding = chapter === 'servers' && !selectedPageId
  const showQuickstart = chapter === 'quickstart'
  const showAppendix = chapter === 'appendix'
  const showAi = chapter === 'ai' && !selectedPageId
  const waitingDetail = Boolean(selectedPageId) && !pageDetail

  const quickstart = (
    <div className="wiki-docs-doc">
      <div className="wiki-docs-doc-head">
        <div className="wiki-docs-eyebrow">指南</div>
        <h1>快速开始</h1>
      </div>
      <div className="wiki-docs-body">
        <h2>Wiki 从哪里来</h2>
        <p>
          左侧页面由只读采集器根据服务器实际状态确定性生成，不调用模型，也不写入推断结论。
          采集器读取 OS、服务、端口、网络、磁盘、运行时、SSH 配置与登录记录，再按八个类别投影成 Markdown。
        </p>
        <h2>生成与刷新</h2>
        <ol>
          <li>在「工作区」里把服务器加入当前空间，绑定后会自动提交一次只读快扫。</li>
          <li>快扫完成后自动生成项目概览和每台服务器的八类页面。</li>
          <li>需要重新采集时，到「任务」页点击「采集全部服务器」。</li>
          <li>只读取已有事实重新生成，可以点左上角的刷新按钮重新加载页面。</li>
          <li>需要模型综述时，到「AI 手册」页生成；内容带证据索引与推断标记，会消耗模型额度。</li>
        </ol>
        <h2>阅读约定</h2>
        <ul>
          <li>每页顶部标记最后采集时间；没有采集到的字段显示为空，不做猜测。</li>
          <li>监听 0.0.0.0 不等于互联网可达；没有外部连通验证时不会推断公网暴露。</li>
          <li>权限不足或缺少软件记为未知，不当作通过或安全。</li>
          <li>人工备注与采集事实分开保存，备注不会覆盖事实字段。</li>
        </ul>
        <h2>当前覆盖</h2>
        {groups.length === 0 ? (
          <p className="wiki-docs-muted">当前空间还没有绑定服务器。</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>服务器</th>
                <th>角色 / 环境</th>
                <th>页面</th>
                <th>最后采集</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <tr key={group.serverId}>
                  <td>{group.serverId}</td>
                  <td>{group.role || group.environment || '—'}</td>
                  <td>{group.pages.length} / 8</td>
                  <td>
                    {group.pages.length
                      ? formatTime(latestPageTime(group.pages))
                      : '—'}
                  </td>
                  <td>
                    {group.pages.length === 0 ? (
                      <Tag color="orange">待采集</Tag>
                    ) : group.pages.length < 8 ? (
                      <Tag color="blue">部分采集</Tag>
                    ) : (
                      <Tag color="green">已生成</Tag>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )

  const appendix = (
    <div className="wiki-docs-doc">
      <div className="wiki-docs-doc-head">
        <div className="wiki-docs-eyebrow">附录</div>
        <h1>章节与数据来源</h1>
      </div>
      <div className="wiki-docs-body">
        <h2>八类服务器页面</h2>
        <table>
          <thead>
            <tr>
              <th>章节</th>
              <th>包含内容</th>
            </tr>
          </thead>
          <tbody>
            {CATEGORY_ORDER.map((category) => (
              <tr key={category}>
                <td>{categoryLabel(category)}</td>
                <td>{CATEGORY_SOURCES[category]}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h2>确定性说明</h2>
        <p>
          本 Wiki 是采集事实的确定性投影：相同输入生成相同内容，不包含模型推断。
          拓扑关系只记录已声明或已观测的连接，不根据地址和端口猜测业务依赖。
        </p>
        <h2>版本与备注</h2>
        <p>
          每个页面按有效事实变化生成版本，支持查看、pin 和恢复历史版本；
          人工备注单独保存，可随页面导出 Markdown。
        </p>
      </div>
    </div>
  )

  const landing = (
    <div className="wiki-docs-doc">
      <div className="wiki-docs-doc-head">
        <div className="wiki-docs-eyebrow">章节</div>
        <h1>服务器</h1>
      </div>
      <p className="wiki-docs-lead">
        已绑定 {groups.length} 台服务器，已生成页面 {scannedCount} 台
        {missingCount > 0 ? `，待采集 ${missingCount} 台` : ''}。
      </p>
      {groups.length === 0 ? (
        <Empty description="当前空间还没有绑定服务器" />
      ) : (
        <div className="wiki-server-grid">
          {groups.map((group) => (
            <div key={group.serverId} className="wiki-server-card">
              <div className="wiki-server-card-head">
                <span className="wiki-server-icon">
                  <CloudServerOutlined />
                </span>
                <div>
                  <strong>{group.serverId}</strong>
                  <div className="wiki-server-meta">
                    {group.role || group.environment || '未设置角色'}
                    {group.pages.length
                      ? ` · 最后采集 ${formatTime(latestPageTime(group.pages))}`
                      : ' · 尚未采集'}
                  </div>
                </div>
                <Tag>{group.pages.length} / 8</Tag>
              </div>
              <div className="wiki-server-pages">
                {CATEGORY_ORDER.map((category) => {
                  const page = group.pages.find(
                    (item) => item.category === category,
                  )
                  return page ? (
                    <button
                      key={category}
                      type="button"
                      onClick={() => openPage(page)}
                    >
                      {categoryLabel(category)}
                    </button>
                  ) : (
                    <span key={category} className="is-missing">
                      {categoryLabel(category)}
                    </span>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )

  const renderAiCard = (page: OpsWikiPageInfo, label: string) => {
    const meta = (page.content_json ?? {}) as {
      model?: string
      fact_count?: number
      server_count?: number
    }
    return (
      <div key={page.id} className="wiki-ai-card">
        <div className="wiki-ai-card-head">
          <span className="wiki-ai-card-icon">
            <ThunderboltOutlined />
          </span>
          <strong>{label}</strong>
          <Tag color="purple">AI</Tag>
        </div>
        <div className="wiki-ai-card-meta">
          {meta.model ? `模型 ${meta.model}` : '模型未知'}
          {typeof meta.fact_count === 'number'
            ? ` · ${meta.fact_count} 条事实`
            : ''}
          {typeof meta.server_count === 'number'
            ? ` · ${meta.server_count} 台服务器`
            : ''}
          {page.freshness_at ? ` · ${formatTime(page.freshness_at)}` : ''}
        </div>
        <Button size="small" onClick={() => openPage(page)}>
          查看手册
        </Button>
      </div>
    )
  }

  const aiLanding = (
    <div className="wiki-docs-doc">
      <div className="wiki-docs-doc-head">
        <div className="wiki-docs-eyebrow">AI</div>
        <h1>AI 运维手册</h1>
      </div>
      <p className="wiki-docs-lead">
        由模型基于已采集事实生成；事实性结论附证据索引，推测以“推断”标注。
        关键状态请重新采集确认，确定性事实以服务器页面为准。
      </p>
      <div className="wiki-docs-ai-actions">
        <Button
          type="primary"
          icon={<ThunderboltOutlined />}
          loading={aiGenerating}
          disabled={groups.length === 0}
          onClick={onGenerateAi}
        >
          生成 / 更新 AI 手册
        </Button>
        <span>调用默认模型，消耗额度；不会修改确定性事实页</span>
      </div>
      {aiPages.length === 0 ? (
        <Empty description="尚未生成 AI 手册；采集事实后点击上方按钮生成" />
      ) : (
        <div className="wiki-ai-grid">
          {projectAiPage ? renderAiCard(projectAiPage, '项目手册') : null}
          {serverAiPages.map((page) => renderAiCard(page, page.scope_id))}
        </div>
      )}
    </div>
  )

  const document = pageDetail ? (
    <div className="wiki-docs-doc">
      <div className="wiki-docs-doc-head">
        <div className="wiki-docs-eyebrow">
          {pageDetail.scope_type === 'server'
            ? `服务器 · ${pageDetail.scope_id}`
            : '项目'}
          {(pageDetail.content_json as { ai?: boolean } | undefined)?.ai ? (
            <span className="wiki-ai-tag">
              <ThunderboltOutlined /> AI 生成 · 含推断
            </span>
          ) : null}
        </div>
        <h1>{pageDetail.title}</h1>
      </div>
      {tocVisible && parsed.toc.length > 0 ? (
        <div className="wiki-docs-toc">
          <div className="wiki-docs-toc-title">目录</div>
          <ol>
            {parsed.toc.map((item, index) => (
              <li key={`${item.id}-${index}`} className={item.level === 3 ? 'is-sub' : undefined}>
                <a href={`#${item.id}`}>{item.text}</a>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {view === 'preview' ? (
        <div className="wiki-docs-body">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={markdownComponents}
          >
            {parsed.body}
          </ReactMarkdown>
        </div>
      ) : (
        <pre className="wiki-docs-source">{pageDetail.content_md}</pre>
      )}
      {noteOpen ? (
        <div className="wiki-docs-note">
          <div className="wiki-docs-note-head">
            <span>人工备注</span>
            <Button type="link" size="small" onClick={onSaveNote}>
              保存备注
            </Button>
          </div>
          <Input.TextArea
            rows={4}
            value={note}
            onChange={(event) => onNoteChange(event.target.value)}
            placeholder="备注与采集事实分开保存；支持 Markdown"
          />
          <div className="wiki-docs-note-hint">
            版本：
            {pageDetail.versions.map((item) => `v${item.version}`).join('、') ||
              '—'}
          </div>
        </div>
      ) : null}
    </div>
  ) : null

  return (
    <div className={`wiki-docs ${treeCollapsed ? 'is-tree-collapsed' : ''}`}>
      <aside className="wiki-docs-sidebar">
        <div className="wiki-docs-search">
          <Input.Search
            placeholder="搜索 Wiki 页面"
            allowClear
            value={searchValue}
            onChange={(event) => onSearchValue(event.target.value)}
            onSearch={() => onSearch()}
          />
          <Button
            type="text"
            icon={<ReloadOutlined />}
            loading={refreshing}
            title="重新加载 Wiki"
            onClick={onReload}
          />
        </div>
        {searchResults !== null ? (
          <div className="wiki-docs-results">
            <div className="wiki-docs-results-head">
              <span>搜索结果（{searchResults.length}）</span>
              <Button type="link" size="small" onClick={onClearSearch}>
                返回目录
              </Button>
            </div>
            {searchResults.length === 0 ? (
              <div className="wiki-docs-empty">没有匹配页面</div>
            ) : (
              searchResults.map((page) => (
                <button
                  key={page.id}
                  type="button"
                  className="wiki-docs-result"
                  onClick={() => openPage(page)}
                >
                  <strong>{page.title}</strong>
                  <span>
                    {page.category === 'manual'
                      ? 'AI 手册'
                      : page.scope_type === 'server'
                        ? '服务器页'
                        : '项目页'}
                    {page.freshness_at
                      ? ` · ${formatTime(page.freshness_at)}`
                      : ''}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : (
          <div className="wiki-docs-tree">
            <div className="wiki-docs-tree-head">
              <span className="wiki-docs-tree-title">
                <ReadOutlined />
                <strong>Server Wiki</strong>
              </span>
              <span
                className={`wiki-docs-tree-badge ${
                  missingCount > 0 ? 'is-warn' : ''
                }`}
              >
                {missingCount > 0 ? `待采集 ${missingCount}` : '已同步'}
              </span>
            </div>
            <button
              type="button"
              className={`wiki-docs-nav ${
                chapter === 'overview' ? 'is-active' : ''
              }`}
              onClick={() => openChapter('overview')}
            >
              <FileTextOutlined /> 项目概览
            </button>
            <button
              type="button"
              className={`wiki-docs-nav ${
                chapter === 'quickstart' ? 'is-active' : ''
              }`}
              onClick={() => openChapter('quickstart')}
            >
              <ReadOutlined /> 快速开始
            </button>
            <div className="wiki-docs-group">
              <button
                type="button"
                className={`wiki-docs-nav ${
                  chapter === 'servers' ? 'is-active' : ''
                }`}
                onClick={() => openChapter('servers')}
              >
                <CloudServerOutlined /> 服务器
                <span className="wiki-docs-count">{groups.length}</span>
              </button>
              {groups.map((group) => {
                const collapsed = collapsedServers.has(group.serverId)
                return (
                  <div key={group.serverId} className="wiki-docs-server-group">
                    <button
                      type="button"
                      className="wiki-docs-server"
                      onClick={() => toggleServer(group.serverId)}
                    >
                      {collapsed ? <RightOutlined /> : <DownOutlined />}
                      <span className="wiki-docs-server-name">
                        {group.serverId}
                      </span>
                      {group.pages.length === 0 ? (
                        <span className="wiki-docs-muted">未采集</span>
                      ) : (
                        <span className="wiki-docs-count">
                          {group.pages.length}
                        </span>
                      )}
                    </button>
                    {!collapsed ? (
                      <div className="wiki-docs-server-pages">
                        {group.pages.length === 0 ? (
                          <div className="wiki-docs-empty">尚未采集</div>
                        ) : (
                          group.pages.map((page) => (
                            <button
                              key={page.id}
                              type="button"
                              className={`wiki-docs-page ${
                                selectedPageId === page.id ? 'is-active' : ''
                              }`}
                              onClick={() => openPage(page)}
                            >
                              {categoryLabel(page.category)}
                            </button>
                          ))
                        )}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
            <div className="wiki-docs-group">
              <button
                type="button"
                className={`wiki-docs-nav ${
                  chapter === 'ai' ? 'is-active' : ''
                }`}
                onClick={() => openChapter('ai')}
              >
                <ThunderboltOutlined /> AI 手册
                <span className="wiki-docs-count">{aiPages.length}</span>
              </button>
              {aiPages.length === 0 ? (
                <div className="wiki-docs-empty">尚未生成</div>
              ) : (
                <>
                  {projectAiPage ? (
                    <button
                      type="button"
                      className={`wiki-docs-page ${
                        selectedPageId === projectAiPage.id ? 'is-active' : ''
                      }`}
                      onClick={() => openPage(projectAiPage)}
                    >
                      项目手册
                    </button>
                  ) : null}
                  {serverAiPages.map((page) => (
                    <button
                      key={page.id}
                      type="button"
                      className={`wiki-docs-page ${
                        selectedPageId === page.id ? 'is-active' : ''
                      }`}
                      onClick={() => openPage(page)}
                    >
                      {page.scope_id}
                    </button>
                  ))}
                </>
              )}
            </div>
            <button
              type="button"
              className={`wiki-docs-nav ${
                chapter === 'appendix' ? 'is-active' : ''
              }`}
              onClick={() => openChapter('appendix')}
            >
              <OrderedListOutlined /> 附录
            </button>
          </div>
        )}
      </aside>
      <section className="wiki-docs-main">
        <nav className="wiki-docs-tabs" aria-label="Wiki 章节">
          {CHAPTERS.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`wiki-docs-tab ${
                chapter === item.key ? 'is-active' : ''
              }`}
              onClick={() => openChapter(item.key)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="wiki-docs-toolbar">
          <span className="wiki-docs-updated">
            最近更新：{lastUpdated ? formatTime(lastUpdated) : '—'}
          </span>
          <Space size={2}>
            <Button
              type="text"
              size="small"
              className="wiki-docs-tool"
              icon={
                treeCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />
              }
              title={treeCollapsed ? '显示页面目录' : '隐藏页面目录'}
              onClick={() => setTreeCollapsed((value) => !value)}
            />
            <Button
              type="text"
              size="small"
              className={`wiki-docs-tool ${view === 'preview' ? 'is-active' : ''}`}
              icon={<EyeOutlined />}
              title="预览"
              onClick={() => setView('preview')}
            />
            <Button
              type="text"
              size="small"
              className={`wiki-docs-tool ${view === 'source' ? 'is-active' : ''}`}
              icon={<CodeOutlined />}
              title="查看 Markdown 源码"
              onClick={() => setView('source')}
            />
            <Button
              type="text"
              size="small"
              className={`wiki-docs-tool ${tocVisible ? 'is-active' : ''}`}
              icon={<OrderedListOutlined />}
              title="显示目录"
              onClick={() => setTocVisible((value) => !value)}
            />
            <Button
              type="text"
              size="small"
              className="wiki-docs-tool"
              icon={<ThunderboltOutlined />}
              title="生成 AI 运维手册"
              loading={aiGenerating}
              disabled={groups.length === 0}
              onClick={onGenerateAi}
            />
            <Button
              type="text"
              size="small"
              className={`wiki-docs-tool ${noteOpen ? 'is-active' : ''}`}
              icon={<EditOutlined />}
              title="人工备注"
              disabled={!pageDetail}
              onClick={() => setNoteOpen((value) => !value)}
            />
            <Button
              type="text"
              size="small"
              className="wiki-docs-tool"
              icon={<HistoryOutlined />}
              title="版本历史"
              disabled={!pageDetail}
              onClick={onOpenVersions}
            />
            <Button
              type="text"
              size="small"
              className="wiki-docs-tool"
              icon={<DownloadOutlined />}
              title="导出 Markdown"
              disabled={!pageDetail}
              onClick={onExport}
            />
          </Space>
        </div>
        <div className="wiki-docs-scroll">
          {showQuickstart
            ? quickstart
            : showAppendix
              ? appendix
              : showAi
                ? aiLanding
                : showLanding
                  ? landing
                  : waitingDetail
                    ? (
                        <div className="wiki-docs-loading">
                          <Spin />
                        </div>
                      )
                    : document ?? (
                        <Empty
                          description={
                            pages.length === 0
                              ? '当前空间还没有 Wiki 页面；绑定服务器并采集后会自动生成'
                              : '选择左侧页面查看确定性事实'
                          }
                        />
                      )}
        </div>
      </section>
    </div>
  )
}