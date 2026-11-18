import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Dropdown, Empty, Input, Space, Spin } from 'antd'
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
  SearchOutlined,
  ReloadOutlined,
} from '@ant-design/icons'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { MarkdownPre } from './MarkdownCodeBlock'
import { HoverScrollArea } from './HoverScrollArea'
import {
  SERVER_WIKI_CATEGORIES,
  composeServerMarkdown,
  isServerSectionCategory,
  latestFreshness,
  serverCategoryLabel,
  serverSectionIsEmpty,
  serverSectionMarkdown,
  sortServerSections,
} from './wiki-sections'

import type {
  OpsResourceInfo,
  OpsWikiPageDetail,
  OpsWikiPageInfo,
} from '../api'
import { formatTime } from '../status'

interface TocItem {
  level: number
  text: string
  id: string
  sectionId?: string
}

interface ParsedMarkdown {
  body: string
  toc: TocItem[]
  headingIds: Map<number, string>
}

interface ServerGroup {
  serverId: string
  role: string | null
  environment: string | null
  page: OpsWikiPageInfo | null
  freshness: string | null
}

interface Props {
  workspaceId: string | null
  pages: OpsWikiPageInfo[]
  resources: OpsResourceInfo[]
  selectedPageId: string | null
  pageDetail: OpsWikiPageDetail | null
  serverSections: OpsWikiPageDetail[]
  note: string
  searchValue: string
  searchResults: OpsWikiPageInfo[] | null
  refreshing: boolean
  onSearchValue: (value: string) => void
  onSearch: () => void
  onClearSearch: () => void
  onSelectPage: (pageId: string | null) => void
  onNoteChange: (value: string) => void
  onSaveNote: () => void
  onExport: () => void
  onOpenVersions: (pageId: string) => void
  onReload: () => void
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

function headingId(text: string, prefix = 'wiki') {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return `${prefix}-${normalized || 'section'}`
}

function stripInlineMarkdown(text: string) {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim()
}

function sectionAnchor(category: string) {
  return `wiki-sec-${category}`
}

/** 行号从 1 开始，与 react-markdown 的 node.position.start.line 对齐；代码块内的 # 不算标题。 */
function parseMarkdown(body: string, prefix = 'wiki'): ParsedMarkdown {
  const toc: TocItem[] = []
  const headingIds = new Map<number, string>()
  const seen = new Map<string, number>()
  let fenced = false
  body.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced
      return
    }
    if (fenced) return
    const match = /^(#{2,3})\s+(.+)$/.exec(trimmed)
    if (!match) return
    const text = stripInlineMarkdown(match[2])
    if (!text) return
    const base = headingId(text, prefix)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    const id = count === 0 ? base : `${base}-${count}`
    toc.push({ level: match[1].length, text, id })
    headingIds.set(index + 1, id)
  })
  return { body, toc, headingIds }
}

function relativeTime(value: string | null) {
  if (!value) return '尚未采集'
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return value
  const minutes = Math.round((Date.now() - time) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} 天前`
  return formatTime(value)
}

function stripTitle(markdown: string) {
  const lines = markdown.split('\n')
  if (lines[0]?.startsWith('# ')) {
    lines.shift()
    while (lines.length && !lines[0].trim()) lines.shift()
  }
  return lines.join('\n')
}

// 按源码行号取 id：避免渲染期计数在 StrictMode 下被重复执行
function makeMarkdownComponents(headingIds: Map<number, string>, prefix = 'wiki'): Components {
  const idFor = (children: unknown, line: number | undefined) =>
    (line !== undefined ? headingIds.get(line) : undefined) ??
    headingId(flattenText(children), prefix)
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

export function WikiDocsPanel({
  workspaceId,
  pages,
  resources,
  selectedPageId,
  pageDetail,
  serverSections,
  note,
  searchValue,
  searchResults,
  refreshing,
  onSearchValue,
  onSearch,
  onClearSearch,
  onSelectPage,
  onNoteChange,
  onSaveNote,
  onExport,
  onOpenVersions,
  onReload,
}: Props) {
  const [view, setView] = useState<'preview' | 'source'>('preview')
  const [noteOpen, setNoteOpen] = useState(false)
  const [treeCollapsed, setTreeCollapsed] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [activeHeading, setActiveHeading] = useState<string | null>(null)
  const [pendingAnchor, setPendingAnchor] = useState<{ serverId: string; anchor: string } | null>(
    null,
  )
  const scrollRef = useRef<HTMLDivElement>(null)
  const initializedWorkspace = useRef<string | null>(null)

  useEffect(() => {
    setView('preview')
    setNoteOpen(false)
    setActiveHeading(null)
    setPendingAnchor(null)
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

  const projectPage =
    pages.find(
      (page) =>
        page.scope_type === 'project' &&
        (page.category === 'overview' || page.category === 'handbook'),
    ) ?? null
  const architecturePage =
    pages.find(
      (page) => page.scope_type === 'project' && page.category === 'architecture',
    ) ?? null

  useEffect(() => {
    if (!workspaceId || initializedWorkspace.current === workspaceId) return
    if (!projectPage) return
    initializedWorkspace.current = workspaceId
    onSelectPage(projectPage.id)
  }, [workspaceId, projectPage, onSelectPage])

  const groups = useMemo<ServerGroup[]>(() => {
    const map = new Map<string, ServerGroup & { pages: OpsWikiPageInfo[] }>()
    const ensure = (serverId: string) => {
      let group = map.get(serverId)
      if (!group) {
        group = { serverId, role: null, environment: null, page: null, freshness: null, pages: [] }
        map.set(serverId, group)
      }
      return group
    }
    for (const resource of resources) {
      if (resource.resource_type !== 'server') continue
      const group = ensure(resource.resource_id)
      group.role = resource.role
      group.environment = resource.environment
    }
    for (const page of pages) {
      if (page.scope_type !== 'server' || !isServerSectionCategory(page.category)) continue
      ensure(page.scope_id).pages.push(page)
    }
    return [...map.values()].map(({ pages: serverPages, ...group }) => {
      const ordered = sortServerSections(serverPages)
      return {
        ...group,
        page: ordered.find((page) => page.category === 'identity') ?? ordered[0] ?? null,
        freshness: latestFreshness(ordered),
      }
    })
  }, [pages, resources])

  const serverView = serverSections.length > 0 && pageDetail?.scope_type === 'server'
  const activeServerId = serverView ? pageDetail.scope_id : null
  const activeGroup = groups.find((group) => group.serverId === activeServerId) ?? null
  const missingCount = groups.filter((group) => !group.page).length

  const sections = useMemo(() => {
    if (!serverView) return []
    return serverSections
      .filter((page) => !serverSectionIsEmpty(page))
      .map((page) => {
        const parsed = parseMarkdown(
          serverSectionMarkdown(page.content_md),
          `wiki-${page.category}`,
        )
        return {
          page,
          anchor: sectionAnchor(page.category),
          parsed,
          components: makeMarkdownComponents(parsed.headingIds, `wiki-${page.category}`),
        }
      })
  }, [serverView, serverSections])

  const absentLabels = useMemo(() => {
    if (!serverView) return []
    return [
      ...serverSections
        .filter((page) => serverSectionIsEmpty(page))
        .map((page) => serverCategoryLabel(page.category)),
      ...SERVER_WIKI_CATEGORIES.filter(
        (item) => !serverSections.some((page) => page.category === item.code),
      ).map((item) => item.label),
    ]
  }, [serverView, serverSections])

  const documentParsed = useMemo(
    () => parseMarkdown(stripTitle(pageDetail?.content_md ?? '')),
    [pageDetail?.content_md],
  )
  const documentComponents = useMemo(
    () => makeMarkdownComponents(documentParsed.headingIds),
    [documentParsed.headingIds],
  )

  const toc = useMemo<TocItem[]>(() => {
    if (!serverView) return documentParsed.toc
    return sections.flatMap((section) => [
      {
        level: 2,
        text: serverCategoryLabel(section.page.category),
        id: section.anchor,
        sectionId: section.anchor,
      },
      ...section.parsed.toc
        .filter((item) => item.level === 3)
        .map((item) => ({ ...item, sectionId: section.anchor })),
    ])
  }, [serverView, sections, documentParsed.toc])

  const activeSectionId = useMemo(() => {
    if (!serverView) return null
    const index = toc.findIndex((item) => item.id === activeHeading)
    for (let cursor = Math.max(0, index); cursor >= 0; cursor -= 1) {
      if (toc[cursor]?.level === 2) return toc[cursor]?.id ?? null
    }
    return toc[0]?.id ?? null
  }, [serverView, toc, activeHeading])

  const composedSource = useMemo(
    () =>
      serverView && pageDetail
        ? composeServerMarkdown(pageDetail.scope_id, serverSections, pageDetail.note_md || '')
        : (pageDetail?.content_md ?? ''),
    [serverView, pageDetail, serverSections],
  )

  const lastUpdated = serverView
    ? latestFreshness(serverSections)
    : (pageDetail?.freshness_at ?? pageDetail?.updated_at ?? null)

  const scrollToHeading = (id: string) => {
    const container = scrollRef.current
    if (!container) return
    const target = container.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
    if (!target) return
    // 服务器页有常驻节标题，跳到 h3 时要给 sticky 标题留出高度。
    const offset = serverView && !id.startsWith('wiki-sec-') ? 56 : 12
    const top =
      target.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop -
      offset
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    container.scrollTo({ top, behavior: reduceMotion ? 'auto' : 'smooth' })
  }

  const jumpToHeading = (id: string) => {
    setActiveHeading(id)
    if (view !== 'preview') {
      setView('preview')
      requestAnimationFrame(() => requestAnimationFrame(() => scrollToHeading(id)))
      return
    }
    scrollToHeading(id)
  }

  const openServer = (group: ServerGroup, category?: string) => {
    if (!group.page) return
    setPendingAnchor(
      category ? { serverId: group.serverId, anchor: sectionAnchor(category) } : null,
    )
    if (selectedPageId === group.page.id) {
      if (category) jumpToHeading(sectionAnchor(category))
      else scrollRef.current?.scrollTo({ top: 0 })
      return
    }
    onSelectPage(group.page.id)
  }

  const openSearchResult = (page: OpsWikiPageInfo) => {
    if (page.scope_type === 'server' && isServerSectionCategory(page.category)) {
      const group = groups.find((item) => item.serverId === page.scope_id)
      if (group) {
        openServer(group, page.category)
        return
      }
    }
    setPendingAnchor(null)
    onSelectPage(page.id)
  }

  useEffect(() => {
    if (!pendingAnchor || pendingAnchor.serverId !== activeServerId) return
    if (!sections.some((section) => section.anchor === pendingAnchor.anchor)) return
    const { anchor } = pendingAnchor
    setPendingAnchor(null)
    jumpToHeading(anchor)
  }, [pendingAnchor, activeServerId, sections])

  useEffect(() => {
    if (!pendingAnchor) scrollRef.current?.scrollTo({ top: 0 })
  }, [pageDetail?.id])

  useEffect(() => {
    const container = scrollRef.current
    const ids = toc.map((item) => item.id)
    if (!container || ids.length === 0) {
      setActiveHeading(null)
      return
    }
    let frame = 0
    const update = () => {
      frame = 0
      const threshold = container.getBoundingClientRect().top + (serverView ? 56 : 24)
      let current = ids[0]
      for (const id of ids) {
        const target = container.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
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
  }, [toc, view, pageDetail?.id])

  const notePanel = pageDetail && noteOpen ? (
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
    </div>
  ) : null

  const serverDocument = serverView && pageDetail ? (
    <div className="wiki-docs-doc">
      {view === 'preview' ? (
        <>
          {sections.map((section) => (
            <section
              key={section.page.id}
              className="wiki-docs-section"
              data-category={section.page.category}
            >
              <div className="wiki-docs-section-head">
                <div className="wiki-docs-section-title">
                  <h2 id={section.anchor}>{serverCategoryLabel(section.page.category)}</h2>
                  <span className="wiki-docs-section-meta">
                    {section.page.freshness_at
                      ? '更新于 ' + formatTime(section.page.freshness_at)
                      : '未记录更新时间'}
                  </span>
                </div>
                <button
                  type="button"
                  className="wiki-docs-section-history"
                  title="查看本节版本历史"
                  aria-label={'查看' + serverCategoryLabel(section.page.category) + '的版本历史'}
                  onClick={() => onOpenVersions(section.page.id)}
                >
                  <HistoryOutlined /> v{section.page.current_version}
                </button>
              </div>
              <div className="wiki-docs-body">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={section.components}>
                  {section.parsed.body}
                </ReactMarkdown>
              </div>
            </section>
          ))}
          {absentLabels.length > 0 ? (
            <div className="wiki-docs-absent">
              <span className="wiki-docs-absent-label">暂无数据</span>
              {absentLabels.map((label) => (
                <span key={label} className="wiki-docs-absent-chip">
                  {label}
                </span>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <pre className="wiki-docs-source">{composedSource}</pre>
      )}
      {notePanel}
    </div>
  ) : null

  const singleDocument = !serverView && pageDetail ? (
    <div className="wiki-docs-doc">
      {view === 'preview' ? (
        <div className="wiki-docs-body">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={documentComponents}>
            {documentParsed.body}
          </ReactMarkdown>
        </div>
      ) : (
        <pre className="wiki-docs-source">{pageDetail.content_md}</pre>
      )}
      {notePanel}
    </div>
  ) : null

  const renderTreeItem = ({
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
      aria-current={active ? 'page' : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="wiki-docs-nav-icon">{icon}</span>
      <span className="wiki-docs-nav-main">
        <b>{label}</b>
        <small>{meta}</small>
      </span>
      {tag ? <span className="wiki-docs-nav-tag">{tag}</span> : null}
    </button>
  )

  const waitingDetail = Boolean(selectedPageId) && !pageDetail

  // 只列出左侧树能到达的页面，旧版整页手册等遗留页不再出现。
  const visibleResults = (searchResults ?? []).filter((page) =>
    page.scope_type === 'server'
      ? isServerSectionCategory(page.category)
      : page.id === projectPage?.id || page.id === architecturePage?.id,
  )

  const pageEyebrow = serverView
    ? '服务器'
    : pageDetail?.scope_type === 'server'
      ? `服务器 · ${pageDetail.scope_id}`
      : pageDetail
        ? '项目'
        : 'Wiki'
  const pageTitle = serverView ? pageDetail?.scope_id : (pageDetail?.title ?? 'Wiki')
  const tocSectionCount = toc.filter((item) => item.level === 2).length

  return (
    <div
      className={`wiki-docs${treeCollapsed ? ' is-tree-collapsed' : ''}${
        fullscreen ? ' is-fullscreen' : ''
      }`}
    >
      <aside className="wiki-docs-sidebar">
        <div className="wiki-docs-search">
          <Input
            className="wiki-docs-search-input"
            prefix={<SearchOutlined />}
            placeholder="搜索 Wiki"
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
            aria-label="重新加载 Wiki"
            onClick={onReload}
          />
        </div>
        {searchResults !== null ? (
          <div className="wiki-docs-results">
            <div className="wiki-docs-results-head">
              <span>搜索结果（{visibleResults.length}）</span>
              <Button type="link" size="small" onClick={onClearSearch}>
                返回目录
              </Button>
            </div>
            {visibleResults.length === 0 ? (
              <div className="wiki-docs-empty">没有匹配页面</div>
            ) : (
              visibleResults.map((page) => (
                <button
                  key={page.id}
                  type="button"
                  className="wiki-docs-result"
                  onClick={() => openSearchResult(page)}
                >
                  <strong>
                    {page.scope_type === 'server' && isServerSectionCategory(page.category)
                      ? page.scope_id
                      : page.title}
                  </strong>
                  <span>
                    {page.scope_type === 'server'
                      ? serverCategoryLabel(page.category)
                      : '项目'}
                    {' · '}
                    {relativeTime(page.freshness_at)}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : (
          <HoverScrollArea className="wiki-docs-nav">
            <div className="wiki-docs-nav-section">
              <div className="wiki-docs-nav-label">
                <span>项目</span>
              </div>
              {renderTreeItem({
                itemKey: 'project-overview',
                label: '项目概览',
                meta: projectPage ? relativeTime(projectPage.freshness_at) : '尚未生成',
                icon: <BookOutlined />,
                active: Boolean(projectPage && selectedPageId === projectPage.id),
                disabled: !projectPage,
                onClick: () => {
                  if (projectPage) onSelectPage(projectPage.id)
                },
              })}
              {architecturePage
                ? renderTreeItem({
                    itemKey: 'project-architecture',
                    label: '架构与接入',
                    meta: relativeTime(architecturePage.freshness_at),
                    icon: <BookOutlined />,
                    active: selectedPageId === architecturePage.id,
                    onClick: () => onSelectPage(architecturePage.id),
                  })
                : null}
            </div>
            <div className="wiki-docs-nav-section">
              <div className="wiki-docs-nav-label">
                <span>服务器</span>
                <span>{groups.length}</span>
              </div>
              {groups.length === 0 ? (
                <div className="wiki-docs-empty">尚未绑定服务器</div>
              ) : (
                groups.map((group) =>
                  renderTreeItem({
                    itemKey: group.serverId,
                    label: group.serverId,
                    meta: group.page
                      ? [group.role || group.environment, relativeTime(group.freshness)]
                          .filter(Boolean)
                          .join(' · ')
                      : '尚未采集',
                    icon: <CloudServerOutlined />,
                    active: activeServerId === group.serverId,
                    disabled: !group.page,
                    tag: group.page ? undefined : '未采集',
                    onClick: () => openServer(group),
                  }),
                )
              )}
            </div>
          </HoverScrollArea>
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
        <header className="wiki-docs-header">
          <div className="wiki-docs-head-main">
            <div className="wiki-docs-eyebrow">{pageEyebrow}</div>
            <h1>{pageTitle}</h1>
            <div className="wiki-docs-meta-row">
              {serverView ? (
                <>
                  {activeGroup?.role ? (
                    <span className="wiki-docs-meta-chip">角色 {activeGroup.role}</span>
                  ) : null}
                  {activeGroup?.environment ? (
                    <span className="wiki-docs-meta-chip">环境 {activeGroup.environment}</span>
                  ) : null}
                  <span className="wiki-docs-meta-item">
                    最后采集 {lastUpdated ? formatTime(lastUpdated) : '尚未采集'}
                  </span>
                  <span className="wiki-docs-meta-item">只读采集 · 8 类投影</span>
                </>
              ) : pageDetail ? (
                <>
                  <span className="wiki-docs-meta-item">
                    最后更新 {lastUpdated ? formatTime(lastUpdated) : '—'}
                  </span>
                  <span className="wiki-docs-meta-item">确定性投影</span>
                </>
              ) : null}
            </div>
          </div>
          <Space size={4} className="wiki-docs-head-actions">
            <Button
              type="text"
              size="small"
              className="wiki-docs-tool"
              icon={treeCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              title={treeCollapsed ? '显示目录栏' : '隐藏目录栏'}
              aria-label={treeCollapsed ? '显示目录栏' : '隐藏目录栏'}
              onClick={() => setTreeCollapsed((value) => !value)}
            />
            <div className="wiki-docs-view-switch" role="group" aria-label="视图">
              <button
                type="button"
                className={view === 'preview' ? 'is-active' : ''}
                aria-pressed={view === 'preview'}
                onClick={() => setView('preview')}
              >
                <EyeOutlined /> 预览
              </button>
              <button
                type="button"
                className={view === 'source' ? 'is-active' : ''}
                aria-pressed={view === 'source'}
                disabled={!pageDetail}
                onClick={() => setView('source')}
              >
                <CodeOutlined /> 源码
              </button>
            </div>
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  {
                    key: 'note',
                    icon: <EditOutlined />,
                    label: noteOpen ? '关闭人工备注' : '人工备注',
                    disabled: !pageDetail,
                  },
                  ...(serverView
                    ? []
                    : [
                        {
                          key: 'history',
                          icon: <HistoryOutlined />,
                          label: '版本历史',
                          disabled: !pageDetail,
                        },
                      ]),
                  {
                    key: 'export',
                    icon: <DownloadOutlined />,
                    label: '导出 Markdown',
                    disabled: !pageDetail,
                  },
                  { type: 'divider' as const },
                  {
                    key: 'fullscreen',
                    icon: fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />,
                    label: fullscreen ? '退出全屏' : '全屏阅读',
                  },
                ],
                onClick: ({ key }) => {
                  if (key === 'note') setNoteOpen((value) => !value)
                  else if (key === 'history' && pageDetail) onOpenVersions(pageDetail.id)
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
        </header>
        <div className="wiki-docs-content">
          <div className="wiki-docs-scroll" ref={scrollRef}>
            {waitingDetail ? (
              <div className="wiki-docs-loading">
                <Spin />
              </div>
            ) : (
              (serverDocument ?? singleDocument) ?? (
                <Empty
                  description={
                    pages.length === 0
                      ? '当前空间还没有 Wiki 页面；绑定服务器并采集后会自动生成'
                      : '从左侧选择项目概览或服务器'
                  }
                />
              )
            )}
          </div>
          {toc.length > 0 && view === 'preview' && !waitingDetail ? (
            <nav className="wiki-docs-toc" aria-label="本页目录">
              <div className="wiki-docs-toc-head">
                <span>本页</span>
                <span>{tocSectionCount} 节</span>
              </div>
              <HoverScrollArea className="wiki-docs-toc-list">
                {toc.map((item) => {
                  const visible =
                    !serverView || item.level === 2 || item.sectionId === activeSectionId
                  if (!visible) return null
                  const active = activeHeading === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`wiki-docs-outline-link ${
                        item.level === 2 ? 'is-section' : 'is-sub'
                      } ${active ? 'is-active' : ''}`}
                      title={item.text}
                      aria-current={active ? 'location' : undefined}
                      onClick={() => jumpToHeading(item.id)}
                    >
                      {item.text}
                    </button>
                  )
                })}
              </HoverScrollArea>
            </nav>
          ) : null}
        </div>
      </section>
    </div>
  )
}
