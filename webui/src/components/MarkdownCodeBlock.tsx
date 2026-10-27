import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { CheckOutlined, CopyOutlined } from '@ant-design/icons'
import { Tooltip } from 'antd'

async function writeClipboard(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = value
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(area)
      return ok
    } catch {
      return false
    }
  }
}

export function MarkdownPre({
  children,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<'pre'> & { node?: unknown }) {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current)
    },
    [],
  )

  const copy = async () => {
    const value = preRef.current?.textContent ?? ''
    if (!value || !(await writeClipboard(value))) return
    setCopied(true)
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1400)
  }

  return (
    <div className="md-code-block">
      <pre {...props} ref={preRef}>
        {children}
      </pre>
      <Tooltip title={copied ? '已复制' : '复制代码'}>
        <button
          type="button"
          className={`md-code-copy ${copied ? 'is-copied' : ''}`}
          aria-label={copied ? '已复制' : '复制代码'}
          onClick={() => void copy()}
        >
          {copied ? <CheckOutlined /> : <CopyOutlined />}
        </button>
      </Tooltip>
    </div>
  )
}