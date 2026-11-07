import { memo } from 'react'
import { Alert, Button, Card, Modal, Space, Typography } from 'antd'

import type { OpsAlertDetail } from '../../../api'
import { formatTime } from '../../../status'
import {
  CONDITION_STATE_LABELS,
  EnumTag,
  JOB_STATUS_LABELS,
  SEVERITY_LABELS,
  WORKFLOW_STATE_LABELS,
  statusColor,
} from '../shared'

type WorkflowState =
  | 'open'
  | 'acknowledged'
  | 'investigating'
  | 'resolved'
  | 'suppressed'

const { Text } = Typography

interface Props {
  open: boolean
  detail: OpsAlertDetail | null
  onWorkflow: (state: WorkflowState) => void
  onOpenSession?: (sessionId: string) => void | Promise<void>
  onExit?: () => void
  onClose: () => void
}

export const AlertDetailModal = memo(function AlertDetailModal({
  open,
  detail,
  onWorkflow,
  onOpenSession,
  onExit,
  onClose,
}: Props) {
  return (
      <Modal
        title="告警详情"
        open={open}
        onCancel={onClose}
        footer={null}
        width={820}
      >
        {detail ? (
          <div className="ops-alert-detail">
            {/* 头部：一句话说清「哪台机器的什么问题、现在什么状态」 */}
            <div className="ops-alert-detail-head">
              <div className="ops-alert-detail-title">
                <EnumTag
                  value={detail.severity}
                  labels={SEVERITY_LABELS}
                  color={detail.severity === 'critical' ? 'red' : 'orange'}
                />
                <strong>{detail.rule_name || detail.metric}</strong>
                <EnumTag
                  value={detail.condition_state}
                  labels={CONDITION_STATE_LABELS}
                  color={
                    detail.condition_state === 'firing' ? 'red' : 'default'
                  }
                />
                <EnumTag
                  value={detail.workflow_state}
                  labels={WORKFLOW_STATE_LABELS}
                  color={
                    detail.workflow_state === 'resolved' ? 'green' : 'blue'
                  }
                />
              </div>
              {(detail.escalation_level ?? 0) > 0 ? (
                <span className="ops-alert-escalation">
                  已升级 {detail.escalation_level} 级
                  {detail.last_escalated_at
                    ? ` · ${formatTime(detail.last_escalated_at)}`
                    : ''}
                </span>
              ) : null}
            </div>

            {/* 事实区：键值对齐，不再用「服务器：x；指标：y」这种流水句 */}
            <div className="ops-fact-list">
              <div className="ops-fact-row">
                <span className="ops-fact-label">主机</span>
                <span className="ops-fact-value">
                  <span className="ops-cell-mono">{detail.server_id}</span>
                </span>
              </div>
              <div className="ops-fact-row">
                <span className="ops-fact-label">指标</span>
                <span className="ops-fact-value">
                  <span className="ops-cell-mono">{detail.metric}</span>
                  {Object.keys(detail.dimensions || {}).length ? (
                    <span className="ops-dim-list" style={{ marginLeft: 8 }}>
                      {Object.entries(detail.dimensions || {}).map(
                        ([key, value]) => (
                          <span className="ops-dim-chip" key={key}>
                            {key}={String(value)}
                          </span>
                        ),
                      )}
                    </span>
                  ) : null}
                </span>
              </div>
              <div className="ops-fact-row">
                <span className="ops-fact-label">当前值</span>
                <span className="ops-fact-value">
                  <strong>
                    {detail.value === null
                      ? '—'
                      : Number(detail.value).toFixed(1)}
                  </strong>
                  <span className="ops-value-sep">/ 阈值 </span>
                  {detail.threshold}
                </span>
              </div>
              <div className="ops-fact-row">
                <span className="ops-fact-label">时间线</span>
                <span className="ops-fact-value">
                  首次{' '}
                  {detail.first_fired_at
                    ? formatTime(detail.first_fired_at)
                    : '—'}
                  <span className="ops-value-sep"> · </span>
                  最近{' '}
                  {detail.last_fired_at
                    ? formatTime(detail.last_fired_at)
                    : '—'}
                  {detail.recovered_at ? (
                    <>
                      <span className="ops-value-sep"> · </span>
                      恢复 {formatTime(detail.recovered_at)}
                    </>
                  ) : null}
                </span>
              </div>
            </div>

            {/* 处置：只给出当前状态下合法的下一步，不再五个按钮全平铺。
                open → 确认 / 抑制；acknowledged → 开始处理；investigating → 标记已解决；
                resolved / suppressed → 只能重新打开。 */}
            <div className="ops-alert-actions">
              <span className="ops-alert-actions-label">
                当前状态
                <EnumTag
                  value={detail.workflow_state}
                  labels={WORKFLOW_STATE_LABELS}
                />
              </span>
              <div className="ops-alert-actions-btns">
                {detail.workflow_state === 'open' ? (
                  <>
                    <Button
                      size="small"
                      type="primary"
                      onClick={() => void onWorkflow('acknowledged')}
                    >
                      确认收到
                    </Button>
                    <Button
                      size="small"
                      onClick={() => void onWorkflow('suppressed')}
                    >
                      抑制
                    </Button>
                  </>
                ) : null}
                {detail.workflow_state === 'acknowledged' ? (
                  <>
                    <Button
                      size="small"
                      type="primary"
                      onClick={() => void onWorkflow('investigating')}
                    >
                      开始处理
                    </Button>
                    <Button
                      size="small"
                      onClick={() => void onWorkflow('resolved')}
                    >
                      直接标记已解决
                    </Button>
                  </>
                ) : null}
                {detail.workflow_state === 'investigating' ? (
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => void onWorkflow('resolved')}
                  >
                    标记已解决
                  </Button>
                ) : null}
                {detail.workflow_state === 'resolved' ||
                detail.workflow_state === 'suppressed' ? (
                  <Button
                    size="small"
                    onClick={() => void onWorkflow('open')}
                  >
                    重新打开
                  </Button>
                ) : null}
              </div>
            </div>

            <Card size="small" title="自动排查">
              {detail.diagnostic ? (
                <Space direction="vertical" style={{ width: '100%' }}>
                  <Space wrap size={8}>
                    <EnumTag
                      value={detail.diagnostic.status}
                      labels={JOB_STATUS_LABELS}
                      color={statusColor(detail.diagnostic.status)}
                    />
                    <span className="ops-cell-mono ops-cell-muted">
                      {detail.diagnostic.run_id}
                    </span>
                    {detail.diagnostic.finished_at ? (
                      <span className="ops-cell-muted">
                        {formatTime(detail.diagnostic.finished_at)}
                      </span>
                    ) : null}
                  </Space>
                  {detail.diagnostic.error ? (
                    <Alert
                      type="error"
                      showIcon
                      message={detail.diagnostic.error}
                    />
                  ) : null}
                  {detail.diagnostic.answer_preview ? (
                    <pre className="ops-pre-block">
                      {detail.diagnostic.answer_preview}
                    </pre>
                  ) : null}
                  <Button
                    size="small"
                    disabled={!onOpenSession}
                    onClick={() => {
                      if (detail.diagnostic && onOpenSession) {
                        void onOpenSession(detail.diagnostic.session_id)
                        onExit?.()
                      }
                    }}
                  >
                    打开排查会话
                  </Button>
                </Space>
              ) : (
                <Text type="secondary">
                  未启动自动排查（开关关闭或模型未配置）。
                </Text>
              )}
            </Card>
          </div>
        ) : null}
      </Modal>
  )
})
