import { useEffect, useRef } from 'react'
import { Button, Input, type InputRef } from 'antd'
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  CloseOutlined,
  SearchOutlined,
} from '@ant-design/icons'

interface Props {
  open: boolean
  query: string
  index: number
  total: number
  onQueryChange: (value: string) => void
  onNext: () => void
  onPrev: () => void
  onClose: () => void
}

export function ChatSearchBar({
  open,
  query,
  index,
  total,
  onQueryChange,
  onNext,
  onPrev,
  onClose,
}: Props) {
  const inputRef = useRef<InputRef>(null)

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [open])

  if (!open) return null

  return (
    <div className="chat-search-bar" role="search" aria-label="搜索本次对话">
      <SearchOutlined className="chat-search-icon" />
      <Input
        ref={inputRef}
        size="small"
        variant="borderless"
        placeholder="搜索本次对话…"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            if (event.shiftKey) onPrev()
            else onNext()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          }
        }}
      />
      <span className="chat-search-count">
        {total > 0 ? `${Math.min(index + 1, total)}/${total}` : '0/0'}
      </span>
      <Button
        size="small"
        type="text"
        icon={<ArrowUpOutlined />}
        disabled={total === 0}
        title="上一个（Shift+Enter）"
        aria-label="上一个匹配"
        onClick={onPrev}
      />
      <Button
        size="small"
        type="text"
        icon={<ArrowDownOutlined />}
        disabled={total === 0}
        title="下一个（Enter）"
        aria-label="下一个匹配"
        onClick={onNext}
      />
      <Button
        size="small"
        type="text"
        icon={<CloseOutlined />}
        title="关闭（Esc）"
        aria-label="关闭搜索"
        onClick={onClose}
      />
    </div>
  )
}
