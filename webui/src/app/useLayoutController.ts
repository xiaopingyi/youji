/* 布局、列宽、输入框高度与侧栏/右栏开关。 */

import {
  useCallback,
  useEffect,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'

import {
  DEFAULT_COMPOSER_HEIGHT,
  MAX_COMPOSER_HEIGHT,
  MAX_PANEL_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_COMPOSER_HEIGHT,
  MIN_PANEL_WIDTH,
  MIN_SIDEBAR_WIDTH,
  storedNumber,
} from './shared'

export function useLayoutController() {
  const [composerHeight, setComposerHeight] = useState(DEFAULT_COMPOSER_HEIGHT)
  const [panelOpen, setPanelOpen] = useState(false)
  const [resourceSearchOpen, setResourceSearchOpen] = useState(false)
  // key 带 v2：默认宽度从 232 调到 300，旧值留着会让新默认不生效
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    storedNumber('ops-agent.sidebar-width.v2', 300),
  )
  const [panelWidth, setPanelWidth] = useState(() =>
    storedNumber('ops-agent.panel-width', 320),
  )
  // 窄窗口默认收起，展开时以浮层显示完整列表（见 responsive.css）。
  // 内嵌/隐藏视图可能报告 0 宽，此时不做自动收起，避免误判。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () =>
      typeof window !== 'undefined' &&
      window.innerWidth > 0 &&
      Boolean(window.matchMedia?.('(max-width: 980px)').matches),
  )

  const startComposerResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      const input = document.getElementById(
        'composer-input',
      ) as HTMLTextAreaElement | null
      const startY = event.clientY
      const actualHeight = input
        ? input.getBoundingClientRect().height
        : composerHeight
      const startHeight = Math.min(
        MAX_COMPOSER_HEIGHT,
        Math.max(MIN_COMPOSER_HEIGHT, actualHeight),
      )
      let currentHeight = startHeight
      document.documentElement.style.setProperty(
        '--composer-input-height',
        `${startHeight}px`,
      )
      if (input) input.style.height = `${startHeight}px`
      let frame = 0
      const applyHeight = () => {
        frame = 0
        document.documentElement.style.setProperty(
          '--composer-input-height',
          `${currentHeight}px`,
        )
        if (input) input.style.height = `${currentHeight}px`
      }
      document.body.classList.add('is-resizing-composer')
      const handleMove = (moveEvent: PointerEvent) => {
        const maxHeight = Math.min(
          MAX_COMPOSER_HEIGHT,
          Math.max(MIN_COMPOSER_HEIGHT, window.innerHeight * 0.45),
        )
        currentHeight = Math.min(
          maxHeight,
          Math.max(
            MIN_COMPOSER_HEIGHT,
            startHeight + startY - moveEvent.clientY,
          ),
        )
        if (!frame) frame = window.requestAnimationFrame(applyHeight)
      }
      const handleEnd = () => {
        if (frame) {
          window.cancelAnimationFrame(frame)
          frame = 0
        }
        applyHeight()
        if (input) {
          input.style.height = 'var(--composer-input-height, 78px)'
        }
        setComposerHeight(currentHeight)
        window.removeEventListener('pointermove', handleMove)
        window.removeEventListener('pointerup', handleEnd)
        window.removeEventListener('pointercancel', handleEnd)
        document.body.classList.remove('is-resizing-composer')
      }
      window.addEventListener('pointermove', handleMove)
      window.addEventListener('pointerup', handleEnd)
      window.addEventListener('pointercancel', handleEnd)
    },
    [composerHeight],
  )

  const startColumnResize = useCallback(
    (
      event: ReactPointerEvent<HTMLDivElement>,
      side: 'sidebar' | 'panel',
    ) => {
      event.preventDefault()
      const startX = event.clientX
      const startWidth = side === 'sidebar' ? sidebarWidth : panelWidth
      document.body.classList.add('is-resizing-column')
      const handleMove = (moveEvent: PointerEvent) => {
        const delta = moveEvent.clientX - startX
        if (side === 'sidebar') {
          setSidebarWidth(
            Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, startWidth + delta)),
          )
        } else {
          setPanelWidth(
            Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, startWidth - delta)),
          )
        }
      }
      const handleEnd = () => {
        window.removeEventListener('pointermove', handleMove)
        window.removeEventListener('pointerup', handleEnd)
        window.removeEventListener('pointercancel', handleEnd)
        document.body.classList.remove('is-resizing-column')
      }
      window.addEventListener('pointermove', handleMove)
      window.addEventListener('pointerup', handleEnd)
      window.addEventListener('pointercancel', handleEnd)
    },
    [panelWidth, sidebarWidth],
  )


  useEffect(() => {
    document.documentElement.style.setProperty(
      '--composer-input-height',
      `${composerHeight}px`,
    )
  }, [composerHeight])

  useEffect(() => {
    window.localStorage.setItem('ops-agent.sidebar-width.v2', String(sidebarWidth))
  }, [sidebarWidth])

  useEffect(() => {
    window.localStorage.setItem('ops-agent.panel-width', String(panelWidth))
  }, [panelWidth])

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (!event.metaKey && !event.ctrlKey) return
      const key = event.key.toLowerCase()
      if (key === 'b') {
        event.preventDefault()
        setSidebarCollapsed((value) => !value)
      } else if (key === 'j') {
        event.preventDefault()
        setPanelOpen((value) => !value)
      } else if (key === 'f' && event.shiftKey) {
        event.preventDefault()
        setPanelOpen(true)
        setResourceSearchOpen(true)
      }
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [])

  return {
    panelOpen,
    setPanelOpen,
    resourceSearchOpen,
    setResourceSearchOpen,
    sidebarWidth,
    setSidebarWidth,
    panelWidth,
    setPanelWidth,
    sidebarCollapsed,
    setSidebarCollapsed,
    composerHeight,
    setComposerHeight,
    startComposerResize,
    startColumnResize,
  }
}
