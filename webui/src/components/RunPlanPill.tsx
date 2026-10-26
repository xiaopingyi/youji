import { Popover } from 'antd'
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  LoadingOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons'

import type { RunPlan } from '../runPlan'

export function RunPlanPill({ plan }: { plan: RunPlan | null }) {
  if (!plan || plan.items.length === 0) return null
  if (plan.source === 'steps') {
    if (!plan.active) return null
    return (
      <span
        className="run-plan-pill is-active is-steps"
        role="status"
        title="模型未提供待办计划，仅显示执行步数"
        aria-label={`执行中，已执行 ${plan.items.length} 个步骤`}
      >
        <LoadingOutlined spin />
        <span className="run-plan-pill-count">
          执行中 · {plan.items.length} 步
        </span>
      </span>
    )
  }
  const completed = plan.items.filter((item) => item.status === 'completed').length
  const active = plan.items.find((item) => item.status === 'in_progress')

  const content = (
    <div className="run-plan-popover">
      <div className="run-plan-popover-head">
        <span>执行待办</span>
        <small>{completed}/{plan.items.length} 已完成</small>
      </div>
      <div className="run-plan-items">
        {plan.items.map((item) => (
          <div className={`run-plan-item is-${item.status}`} key={item.id}>
            <span className="run-plan-item-icon">
              {item.status === 'completed' ? (
                <CheckCircleFilled />
              ) : item.status === 'in_progress' ? (
                <LoadingOutlined spin />
              ) : (
                <ClockCircleOutlined />
              )}
            </span>
            <span className="run-plan-item-title">{item.title}</span>
          </div>
        ))}
      </div>
    </div>
  )

  return (
    <Popover
      content={content}
      placement="topRight"
      trigger={['hover', 'focus']}
      mouseEnterDelay={0.12}
      overlayClassName="run-plan-popover-overlay"
    >
      <button
        type="button"
        className={`run-plan-pill${active ? ' is-active' : ''}`}
        aria-label={`执行待办，已完成 ${completed}/${plan.items.length}`}
      >
        <UnorderedListOutlined />
        <span className="run-plan-pill-count">
          {completed}/{plan.items.length}
        </span>
        {active && <span className="run-plan-pill-dot" />}
      </button>
    </Popover>
  )
}
