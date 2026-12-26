import { useEffect, useRef, type ReactNode } from 'react'
import { CheckOutlined } from '@ant-design/icons'

import { SLASH_TABS, type SlashTabKey } from './slashMenuUtils'

export interface SlashMenuItem {
  key: string
  kind: Exclude<SlashTabKey, 'recent'>
  id: string
  title: string
  description?: string
  icon: ReactNode
  badge?: string
  selected?: boolean
  disabled?: boolean
  keywords?: string[]
  onSelect: () => void
}

const KIND_LABELS: Record<Exclude<SlashTabKey, 'recent'>, string> = {
  expert: '专家',
  skill: '技能',
  mcp: '连接器',
  command: '命令',
}

export interface ComposerSlashMenuProps {
  open: boolean
  activeTab: SlashTabKey
  onTabChange: (tab: SlashTabKey) => void
  items: SlashMenuItem[]
  activeIndex: number
  onActiveIndexChange: (index: number) => void
  query: string
  crossCategorySearch: boolean
  onSelect: (item: SlashMenuItem) => void
}

export function ComposerSlashMenu({
  open,
  activeTab,
  onTabChange,
  items,
  activeIndex,
  onActiveIndexChange,
  query,
  crossCategorySearch,
  onSelect,
}: ComposerSlashMenuProps) {
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open || !listRef.current) return
    const activeEl = listRef.current.querySelector<HTMLElement>(
      `[data-slash-index="${activeIndex}"]`,
    )
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  if (!open) return null

  return (
    <div
      className="composer-slash-panel"
      role="dialog"
      aria-label="快捷选择面板"
      onMouseDown={(event) => {
        // 阻止点击面板导致输入框失焦
        event.preventDefault()
      }}
    >
      <div className="composer-slash-tabs" role="tablist" aria-label="快捷分类">
        {SLASH_TABS.map((tab) => {
          const isActive = activeTab === tab.key
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`composer-slash-tab${isActive ? ' is-active' : ''}`}
              onClick={() => onTabChange(tab.key)}
            >
              <span>{tab.label}</span>
              {isActive && <span className="composer-slash-tab-dot" aria-hidden="true" />}
            </button>
          )
        })}
        {query && (
          <span className="composer-slash-query-pill" title="当前搜索关键词">
            /{query}
          </span>
        )}
      </div>

      <div className="composer-slash-list" ref={listRef} role="listbox">
        {items.length === 0 ? (
          <div className="composer-slash-empty">
            {query
              ? `未找到与「${query}」匹配的内容`
              : activeTab === 'recent'
                ? '暂无最近使用记录，可从上方分类选择，使用过的内容会显示在这里。'
                : '当前分类暂无可用项'}
          </div>
        ) : (
          items.map((item, index) => {
            const highlighted = index === activeIndex
            return (
              <button
                key={item.key}
                type="button"
                role="option"
                aria-selected={highlighted}
                data-slash-index={index}
                disabled={item.disabled}
                className={`composer-slash-item${highlighted ? ' is-highlighted' : ''}${
                  item.selected ? ' is-selected' : ''
                }`}
                onMouseEnter={() => onActiveIndexChange(index)}
                onClick={() => {
                  if (item.disabled) return
                  onSelect(item)
                }}
              >
                <span className="composer-slash-item-icon">{item.icon}</span>
                <span className="composer-slash-item-body">
                  <span className="composer-slash-item-title">{item.title}</span>
                  {item.description && (
                    <span className="composer-slash-item-desc">{item.description}</span>
                  )}
                </span>
                <span className="composer-slash-item-meta">
                  {(crossCategorySearch || activeTab === 'recent') && (
                    <span className="composer-slash-kind-tag">
                      {KIND_LABELS[item.kind]}
                    </span>
                  )}
                  {item.badge && (
                    <span className="composer-slash-badge">{item.badge}</span>
                  )}
                  {item.selected && (
                    <CheckOutlined className="composer-slash-check" />
                  )}
                </span>
              </button>
            )
          })
        )}
      </div>

      <div className="composer-slash-footer" aria-hidden="true">
        <span className="composer-slash-hint">
          <kbd>↑↓</kbd> 选择
        </span>
        <span className="composer-slash-hint">
          <kbd>←→</kbd> 切换类别
        </span>
        <span className="composer-slash-hint">
          <kbd>Enter</kbd> / <kbd>Tab</kbd> 添加
        </span>
        <span className="composer-slash-hint composer-slash-hint-right">
          <kbd>Esc</kbd> 关闭
        </span>
      </div>
    </div>
  )
}
