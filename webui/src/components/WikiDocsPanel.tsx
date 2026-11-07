import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Dropdown, Empty, Input, Space, Spin, Tag } from 'antd'
import {
  BookOutlined,
  CloudServerOutlined,
  CodeOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  HistoryOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MoreOutlined,
  OrderedListOutlined,
  SearchOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { MarkdownPre } from './MarkdownCodeBlock'
import { HoverScrollArea } from './HoverScrollArea'

import type {
  OpsResourceInfo,
  OpsWikiPageDetail,
  OpsWikiPageInfo,
} from '../api'
import { formatTime } from '../status'

type ChapterKey = 'overview' | 'architecture' | 'servers' | 'ai'


interface TocItem {
  level: number
  text: string
  id: string
}

interface ServerGroup {
  serverId: string
  role: string | null
  environment: string | null
  page: OpsWikiPageInfo | null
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

function nextHeadingId(text: string, seen: Map<string, number>) {
  const base = headingId(text)
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}-${count}`
}

function splitDocument(markdown: string) {
  const lines = markdown.split('\n')
  if (lines[0]?.startsWith('# ')) {
    lines.shift()
    while (lines.length && !lines[0].trim()) lines.shift()
  }
  const body = lines.join('\n')
  const toc: TocItem[] = []
  // 行号从 1 开始，与 react-markdown 的 node.position.start.line 对齐
  const headingIds = new Map<number, string>()
  const seen = new Map<string, number>()
  body.split('\n').forEach((line, index) => {
    const match = /^(#{2,3})\s+(.+)$/.exec(line.trim())
    if (!match) return
    const text = stripInlineMarkdown(match[2])
    if (!text) return
    const id = nextHeadingId(text, seen)
    toc.push({ level: match[1].length, text, id })
    headingIds.set(index + 1, id)
  })
  return { body, toc, headingIds }
}

// 按源码行号取 id：避免渲染期计数在 StrictMode 下被重复执行
function makeMarkdownComponents(headingIds: Map<number, string>): Components {
  const idFor = (children: unknown, line: number | undefined) =>
    (line !== undefined ? headingIds.get(line) : undefined) ??
    headingId(flattenText(children))
  return {
    pre: MarkdownPre,
    h2: ({ children, node }) => (
      <h2 id={idFor(children, node?.position?.start.line)}>{children}</h2>
    ),
    h3: ({ children, node }) => (
      <h3 id={idFor(children, node?.position?.start.line)}>{children}</h3>
    ),
    table: ({ children }) => (
      <div className="wiki-docs-table">
        <table>{children}</table>
      </div>
    ),
  }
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
  const [noteOpen, setNoteOpen] = useState(false)
  const [treeCollapsed, setTreeCollapsed] = useState(false)
  const [sidebarTab, setSidebarTab] = useState<'outline' | 'docs'>('outline')
  const [fullscreen, setFullscreen] = useState(false)
  const [activeHeading, setActiveHeading] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const initializedWorkspace = useRef<string | null>(null)

  useEffect(() => {
    setChapter('overview')
    setView('preview')
    setNoteOpen(false)
    setActiveHeading(null)
    setSidebarTab('outline')
  }, [workspaceId])

  useEffect(() => {
    if (!fullscreen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [fullscreen])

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
        : page.category === 'architecture'
          ? 'architecture'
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
        page: null,
      })
    }
    // 合并后每台服务器只有一份手册，不再按九类页面拆分
    for (const page of pages) {
      if (page.scope_type !== 'server' || page.category !== 'handbook') continue
      const existing = map.get(page.scope_id)
      if (existing) existing.page = page
      else {
        map.set(page.scope_id, {
          serverId: page.scope_id,
          role: null,
          environment: null,
          page,
        })
      }
    }
    return [...map.values()]
  }, [pages, resources])

  const projectPage =
    pages.find(
      (page) => page.scope_type === 'project' && page.category === 'overview',
    ) ?? null
  const architecturePage =
    pages.find(
      (page) =>
        page.scope_type === 'project' && page.category === 'architecture',
    ) ?? null
  const aiPages = pages.filter((page) => page.category === 'manual')
  const projectAiPage =
    aiPages.find((page) => page.scope_type === 'project') ?? null
  const serverAiPages = aiPages.filter((page) => page.scope_type === 'server')
  const missingCount = groups.filter((group) => !group.page).length
  const parsed = useMemo(
    () => splitDocument(pageDetail?.content_md ?? ''),
    [pageDetail?.content_md],
  )
  const markdownComponents = useMemo(
    () => makeMarkdownComponents(parsed.headingIds),
    [parsed.headingIds],
  )
  const lastUpdated =
    pageDetail?.freshness_at ??
    pageDetail?.updated_at ??
    (chapter === 'ai' ? latestPageTime(aiPages) : null)

  const openPage = (page: OpsWikiPageInfo) => {
    setChapter(
      page.category === 'manual'
        ? 'ai'
        : page.category === 'architecture'
          ? 'architecture'
          : page.scope_type === 'project'
            ? 'overview'
            : 'servers',
    )
    onSelectPage(page.id)
  }

  const openChapter = (next: ChapterKey) => {
    setChapter(next)
    if (next === 'overview') onSelectPage(projectPage?.id ?? null)
    else if (next === 'architecture') onSelectPage(architecturePage?.id ?? null)
    else onSelectPage(null)
  }

  const showAi = chapter === 'ai' && !selectedPageId
  const waitingDetail = Boolean(selectedPageId) && !pageDetail

  const scrollToHeading = (id: string) => {
    const container = scrollRef.current
    if (!container) return
    const target = container.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
    if (!target) return
    const top =
      target.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop -
      12
    container.scrollTo({ top, behavior: 'smooth' })
  }

  const jumpToHeading = (id: string) => {
    setActiveHeading(id)
    if (view !== 'preview') {
      setView('preview')
      requestAnimationFrame(() =>
        requestAnimationFrame(() => scrollToHeading(id)),
      )
      return
    }
    scrollToHeading(id)
  }

  useEffect(() => {
    const container = scrollRef.current
    const ids = parsed.toc.map((item) => item.id)
    if (!container || ids.length === 0) {
      setActiveHeading(null)
      return
    }
    let frame = 0
    const update = () => {
      frame = 0
      const threshold = container.getBoundingClientRect().top + 24
      let current = ids[0]
      for (const id of ids) {
        const target = container.querySelector<HTMLElement>(
          `#${CSS.escape(id)}`,
        )
        if (!target) continue
        if (target.getBoundingClientRect().top <= threshold) current = id
        else break
      }
      setActiveHeading(current)
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      container.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [parsed.toc, view, pageDetail?.id])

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

  const documentView = pageDetail ? (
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

  const renderDocItem = ({
    itemKey,
    label,
    meta,
    icon,
    active = false,
    disabled = false,
    tag,
    onClick,
  }: {
    itemKey: string
    label: string
    meta: string
    icon: ReactNode
    active?: boolean
    disabled?: boolean
    tag?: string
    onClick: () => void
  }) => (
    <button
      key={itemKey}
      type="button"
      className={`wiki-docs-nav-item${active ? ' is-active' : ''}${
        disabled ? ' is-disabled' : ''
      }`}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="wiki-docs-nav-icon">{icon}</span>
      <span className="wiki-docs-nav-main">
        <b>{label}</b>
        <small>{meta}</small>
      </span>
      {tag ? (
        <span className={`wiki-docs-nav-tag${tag === 'AI' ? ' is-ai' : ''}`}>
          {tag}
        </span>
      ) : null}
    </button>
  )

  return (
    <div
      className={`wiki-docs${treeCollapsed ? ' is-tree-collapsed' : ''}${
        fullscreen ? ' is-fullscreen' : ''
      }`}
    >
      <aside className="wiki-docs-sidebar">
        <div className="wiki-docs-sidebar-head">
          <div>
            <div className="wiki-docs-sidebar-title">Wiki</div>
            <div className="wiki-docs-sidebar-meta">
              {groups.length} 台服务器 · {pages.length} 篇文档
            </div>
          </div>
        </div>
        <div className="wiki-docs-search">
          <Input
            className="wiki-docs-search-input"
            prefix={<SearchOutlined />}
            placeholder="搜索 Wiki 页面"
            allowClear
            value={searchValue}
            onChange={(event) => onSearchValue(event.target.value)}
            onPressEnter={() => onSearch()}
          />
          <Button
            type="text"
            size="small"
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
                        ? '服务器手册'
                        : '项目信息'}
                    {page.freshness_at
                      ? ` · ${formatTime(page.freshness_at)}`
                      : ''}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : (
          <>
            <div className="wiki-docs-side-tabs">
              <button
                type="button"
                className={sidebarTab === 'outline' ? 'is-active' : ''}
                onClick={() => setSidebarTab('outline')}
              >
                目录
              </button>
              <button
                type="button"
                className={sidebarTab === 'docs' ? 'is-active' : ''}
                onClick={() => setSidebarTab('docs')}
              >
                文档 <span>{pages.length}</span>
              </button>
            </div>
            {sidebarTab === 'docs' ? (
            <HoverScrollArea className="wiki-docs-nav">
              <div className="wiki-docs-nav-section">
                <div className="wiki-docs-nav-label">
                  <span>项目</span>
                  <span>2</span>
                </div>
                {renderDocItem({
                  itemKey: 'project-overview',
                  label: '项目概览',
                  meta: projectPage?.freshness_at
                    ? `项目 · ${formatTime(projectPage.freshness_at)}`
                    : '尚未生成',
                  icon: <BookOutlined />,
                  active: selectedPageId === projectPage?.id,
                  disabled: !projectPage,
                  onClick: () => openChapter('overview'),
                })}
                {renderDocItem({
                  itemKey: 'project-architecture',
                  label: '架构与接入',
                  meta: architecturePage?.freshness_at
                    ? `项目 · ${formatTime(architecturePage.freshness_at)}`
                    : '尚未生成',
                  icon: <BookOutlined />,
                  active: selectedPageId === architecturePage?.id,
                  disabled: !architecturePage,
                  onClick: () => openChapter('architecture'),
                })}
              </div>
              <div className="wiki-docs-nav-section">
                <div className="wiki-docs-nav-label">
                  <span>AI 手册</span>
                  <span>{aiPages.length + 1}</span>
                </div>
                {renderDocItem({
                  itemKey: 'ai-landing',
                  label: 'AI 手册总览',
                  meta: `${aiPages.length} 份手册`,
                  icon: <ThunderboltOutlined />,
                  active: showAi,
                  onClick: () => openChapter('ai'),
                })}
                {projectAiPage
                  ? renderDocItem({
                      itemKey: projectAiPage.id,
                      label: '项目 AI 手册',
                      meta: 'AI 生成 · 项目',
                      icon: <ThunderboltOutlined />,
                      active: selectedPageId === projectAiPage.id,
                      tag: 'AI',
                      onClick: () => openPage(projectAiPage),
                    })
                  : null}
                {serverAiPages.map((page) =>
                  renderDocItem({
                    itemKey: page.id,
                    label: page.title,
                    meta: `AI 生成 · ${page.scope_id}`,
                    icon: <ThunderboltOutlined />,
                    active: selectedPageId === page.id,
                    tag: 'AI',
                    onClick: () => openPage(page),
                  }),
                )}
              </div>
              <div className="wiki-docs-nav-section">
                <div className="wiki-docs-nav-label">
                  <span>服务器手册</span>
                  <span>{groups.length}</span>
                </div>
                {groups.map((group) =>
                  renderDocItem({
                    itemKey: group.serverId,
                    label: group.serverId,
                    meta: group.page
                      ? `${group.role || group.environment || '服务器'} · ${
                          group.page.freshness_at
                            ? formatTime(group.page.freshness_at)
                            : '已采集'
                        }`
                      : '尚未采集',
                    icon: <CloudServerOutlined />,
                    active: Boolean(
                      group.page && selectedPageId === group.page.id,
                    ),
                    disabled: !group.page,
                    tag: group.page ? undefined : '未采集',
                    onClick: () => {
                      if (group.page) openPage(group.page)
                    },
                  }),
                )}
              </div>
            </HoverScrollArea>
            ) : (
            <HoverScrollArea className="wiki-docs-outline-pane">
              <div className="wiki-docs-current">
                <div>
                  <b>
                    {showAi
                      ? 'AI 手册总览'
                      : pageDetail?.title || '选择文档'}
                  </b>
                  <span>
                    {showAi
                      ? `${aiPages.length} 份手册`
                      : pageDetail?.scope_type === 'server'
                        ? `服务器 · ${pageDetail.scope_id}`
                        : pageDetail
                          ? '项目文档'
                          : '从文档列表选择'}
                  </span>
                </div>
                <button type="button" onClick={() => setSidebarTab('docs')}>
                  切换
                </button>
              </div>
              <div className="wiki-docs-outline">
              <div className="wiki-docs-outline-head">
                <span>
                  <OrderedListOutlined /> 本文目录
                </span>
                {parsed.toc.length > 0 ? <span>{parsed.toc.length}</span> : null}
              </div>
              {showAi ? (
                <div className="wiki-docs-empty">
                  AI 手册总览没有章节；选择一份手册查看目录
                </div>
              ) : parsed.toc.length === 0 ? (
                <div className="wiki-docs-empty">
                  {waitingDetail ? '正在加载文档…' : '当前文档没有章节'}
                </div>
              ) : (
                <nav aria-label="文档目录">
                  {parsed.toc.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`wiki-docs-outline-link ${
                        item.level === 3 ? 'is-sub' : ''
                      } ${activeHeading === item.id ? 'is-active' : ''}`}
                      title={item.text}
                      onClick={() => jumpToHeading(item.id)}
                    >
                      {item.text}
                    </button>
                  ))}
                </nav>
              )}
            </div>
          </HoverScrollArea>
            )}
          </>
        )}
        <div className="wiki-docs-sidebar-foot">
          <span>{groups.length} 台服务器</span>
          <span>
            {groups.length === 0
              ? '尚未绑定服务器'
              : missingCount > 0
                ? `${missingCount} 台未采集`
                : '全部已采集'}
          </span>
        </div>
      </aside>
      <section className="wiki-docs-main">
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
              title={treeCollapsed ? '显示目录栏' : '隐藏目录栏'}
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
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  {
                    key: 'ai',
                    icon: <ThunderboltOutlined />,
                    label: '生成 AI 运维手册',
                    disabled: groups.length === 0,
                  },
                  {
                    key: 'note',
                    icon: <EditOutlined />,
                    label: noteOpen ? '关闭人工备注' : '人工备注',
                    disabled: !pageDetail,
                  },
                  {
                    key: 'history',
                    icon: <HistoryOutlined />,
                    label: '版本历史',
                    disabled: !pageDetail,
                  },
                  {
                    key: 'export',
                    icon: <DownloadOutlined />,
                    label: '导出 Markdown',
                    disabled: !pageDetail,
                  },
                  { type: 'divider' as const },
                  {
                    key: 'fullscreen',
                    icon: fullscreen ? (
                      <FullscreenExitOutlined />
                    ) : (
                      <FullscreenOutlined />
                    ),
                    label: fullscreen ? '退出全屏' : '全屏阅读',
                  },
                ],
                onClick: ({ key }) => {
                  if (key === 'ai') onGenerateAi()
                  else if (key === 'note') setNoteOpen((value) => !value)
                  else if (key === 'history') onOpenVersions()
                  else if (key === 'export') onExport()
                  else if (key === 'fullscreen') setFullscreen((value) => !value)
                },
              }}
            >
              <Button
                type="text"
                size="small"
                className={`wiki-docs-tool${noteOpen ? ' is-active' : ''}`}
                icon={<MoreOutlined />}
                title="更多操作"
                aria-label="更多操作"
              />
            </Dropdown>
          </Space>
        </div>
        <div className="wiki-docs-scroll" ref={scrollRef}>
          {showAi
            ? aiLanding
            : waitingDetail
              ? (
                  <div className="wiki-docs-loading">
                    <Spin />
                  </div>
                )
              : documentView ?? (
                  <Empty
                    description={
                      pages.length === 0
                        ? '当前空间还没有 Wiki 页面；绑定服务器并采集后会自动生成'
                        : '选择左侧页面查看运维手册'
                    }
                  />
                )}
        </div>
      </section>
    </div>
  )
}