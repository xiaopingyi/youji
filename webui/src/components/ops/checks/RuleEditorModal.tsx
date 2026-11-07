import { memo } from 'react'
import { Form, Input, Modal, Select, Space, Switch, type FormInstance } from 'antd'

import type { OpsCheckRuleInfo } from '../../../api'
import {
  CHECK_CATEGORY_OPTIONS,
  CHECK_TYPE_OPTIONS,
  SEVERITY_OPTIONS,
} from '../shared'

interface Props {
  open: boolean
  editing: OpsCheckRuleInfo | null
  form: FormInstance
  saving: boolean
  onOk: () => void
  onCancel: () => void
}

export const RuleEditorModal = memo(function RuleEditorModal({
  open,
  editing,
  form,
  saving,
  onOk,
  onCancel,
}: Props) {
  return (
      <Modal
        title={editing ? '编辑巡检规则' : '新建巡检规则'}
        open={open}
        okText="保存"
        cancelText="取消"
        okButtonProps={{ loading: saving }}
        onOk={onOk}
        onCancel={onCancel}
        width={720}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="name"
            label="规则名称"
            rules={[{ required: true, message: '请输入规则名称' }]}
          >
            <Input maxLength={120} />
          </Form.Item>
          <Space size="middle" style={{ width: '100%' }} align="start">
            <Form.Item name="category" label="分类" style={{ width: 220 }}>
              <Select
                options={CHECK_CATEGORY_OPTIONS}
                disabled={Boolean(editing?.builtin)}
              />
            </Form.Item>
            <Form.Item name="severity" label="级别" style={{ width: 160 }}>
              <Select options={SEVERITY_OPTIONS} />
            </Form.Item>
            <Form.Item
              name="check_type"
              label="检查类型"
              style={{ width: 260 }}
              rules={[{ required: true, message: '请选择检查类型' }]}
            >
              <Select
                showSearch
                optionFilterProp="label"
                options={CHECK_TYPE_OPTIONS}
                disabled={Boolean(editing?.builtin)}
              />
            </Form.Item>
          </Space>
          <Form.Item
            name="params"
            label="参数（JSON 对象）"
            tooltip="例如磁盘阈值：{&quot;warning&quot;: 80, &quot;critical&quot;: 90}"
          >
            <Input.TextArea rows={5} spellCheck={false} />
          </Form.Item>
          <Form.Item name="description" label="说明">
            <Input.TextArea rows={2} />
          </Form.Item>
          <Form.Item name="remediation" label="修复建议">
            <Input.TextArea rows={2} />
          </Form.Item>
          <Space size="large">
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
            <Form.Item name="heavy" label="重检查（耗时较长）" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
  )
})
