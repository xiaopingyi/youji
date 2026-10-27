import { useState } from 'react'
import {
  Button,
  Divider,
  Popover,
  Progress,
  Space,
  Typography,
} from 'antd'
import { CompressOutlined } from '@ant-design/icons'

import type { SessionContextInfo } from '../api'

const { Text } = Typography

function formatK(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) {
    const millions = value / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}m`
  }
  if (value >= 1000) {
    const thousands = value / 1000
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`
  }
  return String(Math.round(value))
}

interface Props {
  info: SessionContextInfo
  compacting: boolean
  onCompact: () => Promise<void>
  onOpenDetails: () => void
  variant?: 'default' | 'inline'
}

export function ContextMeter({
  info,
  compacting,
  onCompact,
  onOpenDetails,
  variant = 'default',
}: Props) {
  const [open, setOpen] = useState(false)
  const percent = Math.min(100, Math.max(0, info.percent))
  const level = percent >= 85 ? 'danger' : percent >= 65 ? 'warn' : 'normal'
  const displayPercent =
    info.percent >= 100 ? '100%+' : `${Math.round(percent)}%`

  const compact = async () => {
    await onCompact()
    setOpen(false)
  }

  const content = (
    <div className="context-popover">
      <div className="context-popover-head">
        <Text strong>上下文占用</Text>
        <span className={`context-popover-percent is-${level}`}>
          {percent.toFixed(1)}%
        </span>
      </div>
      <Progress
        percent={percent}
        showInfo={false}
        status={percent >= 85 ? 'exception' : 'normal'}
      />
      <div className="context-popover-stats">
        <span>
          当前 {formatK(info.projected_tokens)} / 预算 {formatK(info.budget_tokens)}
        </span>
        <span>
          原始历史 {formatK(info.raw_tokens)} · {info.event_count} 个事件
        </span>
        {(info.dropped_turns > 0 ||
          info.folded_results > 0 ||
          info.truncated_results > 0) && (
          <span className="context-popover-warn">
            下一轮将丢弃 {info.dropped_turns} 轮、折叠 {info.folded_results} 条
            工具结果
          </span>
        )}
        {info.has_compaction && <span>已生成上下文摘要</span>}
      </div>
      <Divider style={{ margin: '10px 0' }} />
      <Space>
        <Button
          type="primary"
          size="small"
          icon={<CompressOutlined />}
          loading={compacting}
          disabled={info.active_run || info.live_event_count === 0}
          onClick={() => void compact()}
        >
          压缩
        </Button>
        <Button
          size="small"
          type="text"
          onClick={() => {
            setOpen(false)
            onOpenDetails()
          }}
        >
          详情
        </Button>
      </Space>
      {info.active_run && (
        <div className="context-popover-hint">运行中，完成后可压缩</div>
      )}
      {!info.active_run && info.live_event_count === 0 && info.event_count > 0 && (
        <div className="context-popover-hint">当前上下文已全部压缩，暂无新增内容</div>
      )}
    </div>
  )

  return (
    <Popover
      content={content}
      trigger="hover"
      placement="topRight"
      open={open}
      onOpenChange={setOpen}
      overlayClassName="context-popover-overlay"
    >
      <button
        type="button"
        className={`context-meter is-${level}${
          variant === 'inline' ? ' is-inline' : ''
        }`}
        title={`上下文占用 ${percent.toFixed(1)}%`}
        onClick={() => {
          setOpen(false)
          onOpenDetails()
        }}
      >
        {variant === 'inline' ? (
          <span
            className="context-ring"
            style={{
              background: `conic-gradient(var(--ring-color) ${percent}%, var(--border) 0)`,
            }}
            aria-hidden
          />
        ) : (
          <span className="context-meter-track">
            <span
              className="context-meter-fill"
              style={{ width: `${percent}%` }}
            />
          </span>
        )}
        <span className="context-meter-text">{displayPercent}</span>
      </button>
    </Popover>
  )
}
