import { memo } from 'react'
import { Input, Modal, Space, Switch, Typography } from 'antd'

const { Text } = Typography

interface Props {
  open: boolean
  text: string
  replace: boolean
  importing: boolean
  onTextChange: (value: string) => void
  onReplaceChange: (value: boolean) => void
  onOk: () => void
  onCancel: () => void
}

export const AlertRuleImportModal = memo(function AlertRuleImportModal({
  open,
  text,
  replace,
  importing,
  onTextChange,
  onReplaceChange,
  onOk,
  onCancel,
}: Props) {
  return (
      <Modal
        title="导入告警规则"
        open={open}
        onCancel={onCancel}
        onOk={onOk}
        confirmLoading={importing}
        okText="导入"
        cancelText="取消"
        width={720}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Text type="secondary">
            支持规则数组或 {`{ "rules": [...] }`}；字段与导出一致。
          </Text>
          <Input.TextArea
            rows={12}
            value={text}
            onChange={(event) => onTextChange(event.target.value)}
            placeholder='[{"name":"CPU 高","metric":"cpu.percent","threshold":90,"consecutive":3,"severity":"warning","enabled":true}]'
          />
          <Space>
            <Switch
              checked={replace}
              onChange={onReplaceChange}
            />
            <Text>替换当前项目的自定义规则</Text>
          </Space>
        </Space>
      </Modal>
  )
})
