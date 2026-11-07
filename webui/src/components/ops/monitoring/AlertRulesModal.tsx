import { memo } from 'react'
import { Button, Modal, Popconfirm, Space, Switch, Table, Tag } from 'antd'
import { PlusOutlined } from '@ant-design/icons'

import type { OpsAlertRuleInfo } from '../../../api'

interface Props {
  open: boolean
  rules: OpsAlertRuleInfo[]
  onClose: () => void
  onCreate: () => void
  onExport: () => void
  onImport: () => void
  onReset: () => void
  onEdit: (rule: OpsAlertRuleInfo) => void
  onToggle: (rule: OpsAlertRuleInfo, enabled: boolean) => void
  onRemove: (rule: OpsAlertRuleInfo) => void
}

export const AlertRulesModal = memo(function AlertRulesModal({
  open,
  rules,
  onClose,
  onCreate,
  onExport,
  onImport,
  onReset,
  onEdit,
  onToggle,
  onRemove,
}: Props) {
  return (
      <Modal
        title="告警规则"
        open={open}
        onCancel={onClose}
        footer={null}
        width={1000}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Space wrap>
            <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>
              新增规则
            </Button>
            <Button onClick={onExport}>导出</Button>
            <Button onClick={onImport}>导入</Button>
            <Popconfirm
              title="删除所有自定义规则并恢复内置默认？"
              onConfirm={onReset}
            >
              <Button danger>恢复默认</Button>
            </Popconfirm>
          </Space>
          <Table<OpsAlertRuleInfo>
            size="small"
            rowKey="id"
            dataSource={rules}
            pagination={false}
            columns={[
              {
                title: '名称',
                render: (_, rule) => (
                  <Space size={4}>
                    {rule.name}
                    {rule.builtin && <Tag>内置</Tag>}
                  </Space>
                ),
              },
              { title: '指标', dataIndex: 'metric', width: 160 },
              {
                title: '触发 / 恢复',
                width: 160,
                render: (_, rule) =>
                  `${rule.comparator} ${rule.threshold}${
                    rule.metric.endsWith('.percent') ? '%' : ''
                  } / ${rule.recovery_threshold ?? '—'}`,
              },
              { title: '连续', dataIndex: 'consecutive', width: 70 },
              {
                title: '级别',
                dataIndex: 'severity',
                width: 90,
                render: (value) => (
                  <Tag
                    color={
                      value === 'critical'
                        ? 'red'
                        : value === 'warning'
                          ? 'orange'
                          : 'blue'
                    }
                  >
                    {value}
                  </Tag>
                ),
              },
              {
                title: '范围',
                width: 150,
                render: (_, rule) =>
                  rule.workspace_id
                    ? rule.path_glob
                      ? `路径 ${rule.path_glob}`
                      : rule.server_id
                        ? `服务器 ${rule.server_id}`
                        : '项目'
                    : '全局',
              },
              {
                title: '启用',
                width: 80,
                render: (_, rule) => (
                  <Switch
                    size="small"
                    checked={rule.enabled}
                    onChange={(checked) => onToggle(rule, checked)}
                  />
                ),
              },
              {
                title: '操作',
                width: 150,
                render: (_, rule) => (
                  <Space size={4}>
                    <Button size="small" onClick={() => onEdit(rule)}>
                      编辑
                    </Button>
                    {rule.builtin ? (
                      '—'
                    ) : (
                      <Popconfirm
                        title="删除该规则？"
                        onConfirm={() => onRemove(rule)}
                      >
                        <Button size="small" danger>
                          删除
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
  )
})
