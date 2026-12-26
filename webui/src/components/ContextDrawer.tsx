import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Drawer,
  Empty,
  List,
  Popconfirm,
  Progress,
  Space,
  Spin,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  CompressOutlined,
  ReloadOutlined,
} from '@ant-design/icons'

import {
  api,
  type ContextCompactResult,
  type SessionContextInfo,
} from '../api'

const { Text, Title } = Typography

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

function methodLabel(method: string | null): string {
  if (method === 'llm') return '模型摘要'
  if (method === 'deterministic') return '确定性摘要'
  return method || '摘要'
}

function eventColor(kind: string): string {
  if (kind === 'compaction') return 'gold'
  if (kind === 'tool_result') return 'blue'
  if (kind === 'tool_call') return 'cyan'
  return 'default'
}

interface Props {
  open: boolean
  sessionId: string | null
  sessionTitle: string | null
  onClose: () => void
}

export function ContextDrawer({
  open,
  sessionId,
  sessionTitle,
  onClose,
}: Props) {
  const [info, setInfo] = useState<SessionContextInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setError(null)
    try {
      setInfo(await api.getSessionContext(sessionId))
    } catch (err) {
      console.error(err)
      setError(String(err))
      setInfo(null)
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    if (open && sessionId) void refresh()
  }, [open, sessionId, refresh])

  const compact = useCallback(async () => {
    if (!sessionId) return
    setCompacting(true)
    try {
      const result: ContextCompactResult =
        await api.compactSessionContext(sessionId)
      setInfo(result.context)
      message.success(
        `上下文已压缩：${formatK(result.before_tokens)} → ${formatK(result.after_tokens)}（${methodLabel(result.method)}）`,
      )
    } catch (err) {
      console.error(err)
      message.error(`压缩失败：${String(err)}`)
    } finally {
      setCompacting(false)
    }
  }, [sessionId])

  const saved = info ? Math.max(0, info.raw_tokens - info.projected_tokens) : 0

  return (
    <Drawer
      width={780}
      open={open}
      onClose={onClose}
      title={
        <div className="drawer-title-block">
          <span className="drawer-title-main">会话上下文</span>
          <span className="drawer-title-sub">
            {sessionTitle || '当前会话'} · 只影响模型视图，不删除原始消息
          </span>
        </div>
      }
    >
      {loading ? (
        <div className="context-loading">
          <Spin />
        </div>
      ) : error ? (
        <Alert
          type="error"
          showIcon
          message="上下文读取失败"
          description={error}
          action={
            <Button size="small" onClick={() => void refresh()}>
              重试
            </Button>
          }
        />
      ) : info ? (
        <div className="context-panel">
          <div className="context-stat-grid">
            <div className="context-stat">
              <span className="context-stat-label">当前上下文</span>
              <strong>{formatK(info.projected_tokens)}</strong>
              <span>预算 {formatK(info.budget_tokens)}</span>
            </div>
            <div className="context-stat">
              <span className="context-stat-label">模型窗口</span>
              <strong>{formatK(info.model_window)}</strong>
              <span>{info.model || '当前模型'}</span>
            </div>
            <div className="context-stat">
              <span className="context-stat-label">原始历史</span>
              <strong>{formatK(info.raw_tokens)}</strong>
              <span>{info.event_count} 个事件</span>
            </div>
            <div className="context-stat">
              <span className="context-stat-label">压缩节省</span>
              <strong>{formatK(saved)}</strong>
              <span>{info.has_compaction ? '已生成摘要' : '尚未压缩'}</span>
            </div>
          </div>

          <div className="context-budget">
            <div className="context-budget-head">
              <span>上下文占用</span>
              <span>{info.percent.toFixed(1)}%</span>
            </div>
            <Progress
              percent={Math.min(100, Math.max(0, info.percent))}
              showInfo={false}
              status={info.percent >= 85 ? 'exception' : 'normal'}
            />
            <Text type="secondary" className="context-note">
              这里是按预算投影后的历史视图估算；实际运行还会加入系统提示词、工具定义和输出预留。
              {info.dropped_turns > 0 || info.folded_results > 0 || info.truncated_results > 0
                ? ` 若现在运行，将丢弃 ${info.dropped_turns} 轮旧对话、折叠 ${info.folded_results} 条工具结果、截断 ${info.truncated_results} 条工具结果。`
                : ' 当前历史没有触发丢弃或折叠。'}
            </Text>
          </div>

          <div className="context-compaction">
            <div className="context-compaction-head">
              <div>
                <Title level={5} style={{ margin: 0 }}>
                  压缩上下文
                </Title>
                <Text type="secondary">
                  把较早的消息和工具结果折叠成摘要检查点，原始事件仍保留。
                </Text>
              </div>
              <Space>
                <Button
                  icon={<ReloadOutlined />}
                  onClick={() => void refresh()}
                >
                  刷新
                </Button>
                <Popconfirm
                  title="压缩当前会话上下文"
                  description="将追加一条摘要检查点；原始消息和工具结果不会删除，下一轮对话使用压缩后的视图。"
                  okText="压缩"
                  cancelText="取消"
                  disabled={info.active_run || info.live_event_count === 0}
                  onConfirm={() => void compact()}
                >
                  <Button
                    type="primary"
                    icon={<CompressOutlined />}
                    loading={compacting}
                    disabled={info.active_run || info.live_event_count === 0}
                    title={
                      info.active_run
                        ? '会话有运行中的任务，请等待完成后再压缩'
                        : undefined
                    }
                  >
                    压缩上下文
                  </Button>
                </Popconfirm>
              </Space>
            </div>
            {info.active_run && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                会话有运行中的任务，等待完成后即可压缩上下文。
              </Text>
            )}
            {info.last_compaction ? (
              <div className="context-summary-card">
                <Space wrap>
                  <Tag color="gold">已压缩</Tag>
                  <Tag>{methodLabel(info.last_compaction.method)}</Tag>
                  <Text type="secondary">
                    覆盖 {info.last_compaction.event_count ?? 0} 个事件 · 检查点 #
                    {info.last_compaction.covers_through_event_id}
                  </Text>
                </Space>
                <div className="context-summary-text">
                  {info.last_compaction.summary || '摘要为空'}
                </div>
              </div>
            ) : (
              <div className="context-empty-summary">尚未生成上下文摘要</div>
            )}
          </div>

          <div className="context-segments">
            <div className="context-segments-head">
              <Title level={5} style={{ margin: 0 }}>
                当前模型视图
              </Title>
              <Text type="secondary">
                {info.live_event_count} 个保留事件
                {info.dropped_event_count > 0
                  ? ` · 预算外 ${info.dropped_event_count} 条`
                  : ''}
                {info.hidden_segments > 0
                  ? ` · 列表隐藏 ${info.hidden_segments} 条`
                  : ''}
              </Text>
            </div>
            {info.segments.length === 0 ? (
              <Empty description="当前没有可展示的上下文" />
            ) : (
              <List
                size="small"
                dataSource={info.segments}
                renderItem={(segment) => (
                  <List.Item className="context-segment-item">
                    <div className="context-segment-head">
                      <Space size={4} wrap>
                        <Tag color={eventColor(segment.kind)}>
                          {segment.label}
                        </Tag>
                        {segment.tool_name && (
                          <Text className="settings-mono">
                            {segment.tool_name}
                          </Text>
                        )}
                        <Text type="secondary">{formatK(segment.tokens)}</Text>
                      </Space>
                      <Text type="secondary" className="context-segment-id">
                        #{segment.id}
                      </Text>
                    </div>
                    <div className="context-segment-preview">
                      {segment.preview || '（空内容）'}
                    </div>
                    {segment.ref && (
                      <Text type="secondary" className="context-segment-ref">
                        工具原文已归档：{segment.ref}
                      </Text>
                    )}
                  </List.Item>
                )}
              />
            )}
          </div>
        </div>
      ) : (
        <Empty description="暂无会话" />
      )}
    </Drawer>
  )
}
