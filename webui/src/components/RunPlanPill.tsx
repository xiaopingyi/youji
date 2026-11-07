import { Popover } from 'antd'
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  LoadingOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons'

import type { RunPlan } from '../runPlan'

const STATUS_TEXT: Record<string, string> = {
  pending: '待执行',
  in_progress: '进行中',
  completed: '已完成',
}

export function RunPlanPill({ plan }: { plan: RunPlan | null }) {
  if (!plan || plan.items.length === 0) return null

  const completed = plan.items.filter((item) => item.status === 'completed').length
  const active = plan.items.find((item) => item.status === 'in_progress')
  const heading = '执行待办'

  const content = (
    <div className="run-plan-popover">
      <div className="run-plan-popover-head">
        <span>{heading}</span>
        <small>
          {plan.active && active
            ? `当前：${active.title}`
            : `${completed}/${plan.items.length} 已完成`}
        </small>
      </div>
      <div className="run-plan-items">
        {plan.items.map((item, index) => (
          <div className={`run-plan-item is-${item.status}`} key={item.id}>
            <span className="run-plan-item-index">{index + 1}</span>
            <span className="run-plan-item-icon">
              {item.status === 'completed' ? (
                <CheckCircleFilled />
              ) : item.status === 'in_progress' ? (
                <LoadingOutlined spin />
              ) : (
                <ClockCircleOutlined />
              )}
            </span>
            <span className="run-plan-item-title" title={item.title}>
              {item.title}
            </span>
            <span className="run-plan-item-status">
              {STATUS_TEXT[item.status] || item.status}
            </span>
          </div>
        ))}
      </div>
    </div>
  )

  return (
    <Popover
      content={content}
      placement="topRight"
      trigger={['hover', 'focus', 'click']}
      mouseEnterDelay={0.12}
      overlayClassName="run-plan-popover-overlay"
    >
      <button
        type="button"
        className={`run-plan-pill${plan.active ? ' is-active' : ''}`}
        title={`${heading}：已完成 ${completed}/${plan.items.length}`}
        aria-label={`${heading}，已完成 ${completed}/${plan.items.length}`}
      >
        {plan.active && active ? (
          <LoadingOutlined spin />
        ) : (
          <UnorderedListOutlined />
        )}
        <span className="run-plan-pill-count">
          {completed}/{plan.items.length}
        </span>
        {active && <span className="run-plan-pill-dot" />}
      </button>
    </Popover>
  )
}
