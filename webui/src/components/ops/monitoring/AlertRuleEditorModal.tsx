import { memo } from 'react'
import { Form, Input, InputNumber, Modal, Select, Space, Switch, type FormInstance } from 'antd'

import type { OpsAlertRuleInfo, OpsResourceInfo } from '../../../api'
import { SEVERITY_OPTIONS } from '../shared'

const METRIC_OPTIONS = [
  { value: 'cpu.percent', label: 'CPU 使用率 (%)' },
  { value: 'memory.percent', label: '内存使用率 (%)' },
  { value: 'disk.percent', label: '磁盘使用率 (%)' },
  { value: 'load.1', label: '负载 1 分钟' },
  { value: 'services.failed_count', label: '失败服务数' },
  { value: 'sample.failed', label: '采样失败（不可达）' },
]

interface Props {
  open: boolean
  editing: OpsAlertRuleInfo | null
  form: FormInstance
  saving: boolean
  resources: OpsResourceInfo[]
  onOk: () => void
  onCancel: () => void
}

export const AlertRuleEditorModal = memo(function AlertRuleEditorModal({
  open,
  editing,
  form,
  saving,
  resources,
  onOk,
  onCancel,
}: Props) {
  return (
      <Modal
        title={editing ? '编辑告警规则' : '新增告警规则'}
        open={open}
        onCancel={onCancel}
        onOk={onOk}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={620}
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="name"
            label="名称"
            rules={[{ required: true, message: '请输入规则名称' }]}
          >
            <Input maxLength={100} />
          </Form.Item>
          <Form.Item name="metric" label="指标" rules={[{ required: true }]}>
            <Select options={METRIC_OPTIONS} />
          </Form.Item>
          <Space wrap>
            <Form.Item name="server_id" label="服务器（可选）">
              <Select
                allowClear
                style={{ width: 200 }}
                options={resources.map((item) => ({
                  value: item.resource_id,
                  label: item.resource_id,
                }))}
              />
            </Form.Item>
            <Form.Item name="path_glob" label="路径匹配（可选，匹配磁盘挂载点）">
              <Input style={{ width: 260 }} maxLength={500} placeholder="/data*" />
            </Form.Item>
          </Space>
          <Space wrap>
            <Form.Item name="comparator" label="比较符">
              <Select
                style={{ width: 80 }}
                options={[
                  { value: '>', label: '>' },
                  { value: '>=', label: '>=' },
                ]}
              />
            </Form.Item>
            <Form.Item
              name="threshold"
              label="触发阈值"
              rules={[{ required: true, message: '请输入阈值' }]}
            >
              <InputNumber style={{ width: 120 }} />
            </Form.Item>
            <Form.Item name="recovery_threshold" label="恢复阈值">
              <InputNumber style={{ width: 120 }} />
            </Form.Item>
            <Form.Item
              name="consecutive"
              label="连续次数"
              rules={[{ required: true }]}
            >
              <InputNumber min={1} max={30} style={{ width: 100 }} />
            </Form.Item>
          </Space>
          <Space wrap>
            <Form.Item name="severity" label="级别">
              <Select style={{ width: 120 }} options={SEVERITY_OPTIONS} />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
  )
})
