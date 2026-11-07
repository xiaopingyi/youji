import { memo } from 'react'
import { Button, Empty, Input, Modal, Space, Table, Tag, Typography } from 'antd'

import type { OpsFindingDetail } from '../../../api'
import { formatTime } from '../../../status'
import { FINDING_STATUS_LABELS, checkSeverityColor } from '../shared'

const { Text } = Typography

interface Props {
  open: boolean
  detail: OpsFindingDetail | null
  onClose: () => void
}

export const FindingDetailModal = memo(function FindingDetailModal({
  open,
  detail,
  onClose,
}: Props) {
  return (
      <Modal
        title="隐患详情"
        open={open}
        onCancel={onClose}
        footer={null}
        width={960}
      >
        {detail ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Space wrap>
              <Tag color={checkSeverityColor(detail.finding.severity)}>
                {detail.finding.severity}
              </Tag>
              <Tag>{FINDING_STATUS_LABELS[detail.finding.status] || detail.finding.status}</Tag>
              <Text strong>{detail.finding.title}</Text>
            </Space>
            <Text type="secondary">
              {detail.finding.server_id} · {detail.finding.category_title} ·{' '}
              {detail.finding.rule_id}
            </Text>
            <Text type="secondary">
              首次发现{' '}
              {detail.finding.first_seen_at
                ? formatTime(detail.finding.first_seen_at)
                : '—'}
              ；最近发现{' '}
              {detail.finding.last_seen_at
                ? formatTime(detail.finding.last_seen_at)
                : '—'}
              ；指纹 {detail.finding.fingerprint}
            </Text>
            <Text strong>判定详情</Text>
            <Input.TextArea
              readOnly
              rows={6}
              spellCheck={false}
              value={JSON.stringify(detail.finding.details, null, 2)}
            />
            <Text strong>最近检查记录</Text>
            <Table
              size="small"
              rowKey="id"
              dataSource={detail.results}
              pagination={false}
              columns={[
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 90,
                  render: (value) => <Tag>{value}</Tag>,
                },
                { title: '结论', dataIndex: 'summary', ellipsis: true },
                {
                  title: '时间',
                  dataIndex: 'checked_at',
                  width: 170,
                  render: (value) => (value ? formatTime(value) : '—'),
                },
              ]}
            />
            {detail.results.some((item) => item.evidence) ? (
              <>
                <Text strong>证据（已脱敏）</Text>
                <Input.TextArea
                  readOnly
                  rows={8}
                  spellCheck={false}
                  value={detail.results
                    .map((item) => item.evidence)
                    .filter(Boolean)
                    .join('\n---\n')}
                />
              </>
            ) : null}
          </Space>
        ) : (
          <Empty description="未加载详情" />
        )}
      </Modal>
  )
})
