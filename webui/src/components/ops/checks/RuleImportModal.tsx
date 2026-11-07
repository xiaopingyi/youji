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

export const RuleImportModal = memo(function RuleImportModal({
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
        title="导入巡检规则"
        open={open}
        okText="导入"
        cancelText="取消"
        okButtonProps={{ loading: importing }}
        onOk={onOk}
        onCancel={onCancel}
        width={760}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Text type="secondary">
            粘贴规则数组或 {'{ rules: [...] }'}。导入的规则会绑定到当前项目。
          </Text>
          <Input.TextArea
            rows={12}
            spellCheck={false}
            value={text}
            onChange={(event) => onTextChange(event.target.value)}
          />
          <Space>
            <Switch
              checked={replace}
              onChange={onReplaceChange}
            />
            <Text>导入前删除当前项目的自定义规则</Text>
          </Space>
        </Space>
      </Modal>
  )
})
