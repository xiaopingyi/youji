import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'

interface HoverScrollAreaProps {
  className?: string
  children: ReactNode
}

/**
 * 自定义悬浮滚动条：滚动区域本身隐藏原生滚动条，
 * 悬停或键盘聚焦时在右侧显示一条细指示条。
 */
export function HoverScrollArea({
  className = '',
  children,
}: HoverScrollAreaProps) {
  const viewRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [thumb, setThumb] = useState({ top: 0, height: 0, visible: false })

  const update = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    const { scrollTop, scrollHeight, clientHeight } = view
    if (scrollHeight <= clientHeight + 1) {
      setThumb({ top: 0, height: 0, visible: false })
      return
    }
    const trackHeight = Math.max(0, clientHeight - 4)
    // 标准比例滚动条：内容少时滑块长，内容多时滑块短。
    // 只保留一个最小长度，避免内容极多时滑块细到看不见。
    const proportional = (clientHeight / scrollHeight) * trackHeight
    const height = Math.min(trackHeight, Math.max(28, proportional))
    const maxTop = Math.max(0, trackHeight - height)
    const top =
      scrollHeight > clientHeight
        ? (scrollTop / (scrollHeight - clientHeight)) * maxTop
        : 0
    setThumb((previous) =>
      previous.visible &&
      previous.top === top &&
      previous.height === height
        ? previous
        : { top, height, visible: true },
    )
  }, [])

  useEffect(() => {
    update()
    const view = viewRef.current
    const content = contentRef.current
    if (!view) return
    const observer = new ResizeObserver(update)
    observer.observe(view)
    if (content) observer.observe(content)
    return () => observer.disconnect()
  }, [update])

  return (
    <div className={`hover-scroll ${className}`}>
      <div ref={viewRef} className="hover-scroll-view" onScroll={update}>
        <div ref={contentRef} className="hover-scroll-content">
          {children}
        </div>
      </div>
      {thumb.visible && (
        <div className="hover-scroll-track" aria-hidden="true">
          <div
            className="hover-scroll-thumb"
            style={{ height: thumb.height, transform: `translateY(${thumb.top}px)` }}
          />
        </div>
      )}
    </div>
  )
}
