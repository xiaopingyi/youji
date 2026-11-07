import { memo } from 'react'
import { Alert, Input, InputNumber, Modal, Space, Typography } from 'antd'

import type { OpsFindingInfo } from '../../../api'

const { Text } = Typography

interface Props {
  target: OpsFindingInfo | null
  reason: string
  days: number
  saving: boolean
  onReasonChange: (value: string) => void
  onDaysChange: (value: number) => void
  onOk: () => void
  onClose: () => void
}

export const ExceptionModal = memo(function ExceptionModal({
  target,
  reason,
  days,
  saving,
  onReasonChange,
  onDaysChange,
  onOk,
  onClose,
}: Props) {
  return (
      <Modal
        title={target ? `为隐患添加例外：${target.title}` : '添加隐患例外'}
        open={Boolean(target)}
        okText="确认例外"
        cancelText="取消"
        okButtonProps={{ loading: saving }}
        onOk={onOk}
        onCancel={onClose}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="warning"
            showIcon
            message="例外只抑制这一条「规则 + 指纹」，不会关闭规则本身。"
            description="到期后自动失效；删除例外后隐患会在下一次巡检重新打开。"
          />
          <Input.TextArea
            rows={3}
            placeholder="填写例外原因，例如：该目录用于构建缓存，已由安全组隔离"
            value={reason}
            onChange={(event) => onReasonChange(event.target.value)}
          />
          <Space>
            <Text>有效期</Text>
            <InputNumber
              min={0}
              max={3650}
              value={days}
              addonAfter="天"
              onChange={(value) => onDaysChange(value ?? 0)}
            />
            <Text type="secondary">0 表示长期有效</Text>
          </Space>
        </Space>
      </Modal>
  )
})
