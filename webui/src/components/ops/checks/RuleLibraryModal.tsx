import { memo } from 'react'
import { Alert, Button, Modal, Popconfirm, Space, Switch, Table, Tag, Typography } from 'antd'

import type { OpsCheckRuleInfo } from '../../../api'
import { checkSeverityColor } from '../shared'

const { Text } = Typography

interface Props {
  open: boolean
  rules: OpsCheckRuleInfo[]
  onClose: () => void
  onCreate: () => void
  onExport: () => void
  onOpenImport: () => void
  onReset: () => void
  onEdit: (rule: OpsCheckRuleInfo) => void
  onToggle: (rule: OpsCheckRuleInfo, enabled: boolean) => void
  onRemove: (rule: OpsCheckRuleInfo) => void
}

export const RuleLibraryModal = memo(function RuleLibraryModal({
  open,
  rules,
  onClose,
  onCreate,
  onExport,
  onOpenImport,
  onReset,
  onEdit,
  onToggle,
  onRemove,
}: Props) {
  return (
      <Modal
        title="巡检规则库"
        open={open}
        onCancel={onClose}
        footer={null}
        width={1180}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="内置规则可停用但不能删除；自定义规则按项目/服务器生效。"
            description="巡检命令固定为只读模板，规则只决定如何解释输出。"
          />
          <Space wrap>
            <Button type="primary" onClick={onCreate}>
              新建规则
            </Button>
            <Button onClick={onExport}>导出</Button>
            <Button onClick={onOpenImport}>导入</Button>
            <Popconfirm
              title="恢复默认规则"
              description="会删除当前项目的自定义规则，并重新启用全部内置规则。"
              okText="恢复"
              cancelText="取消"
              onConfirm={onReset}
            >
              <Button danger>恢复默认</Button>
            </Popconfirm>
          </Space>
          <Table<OpsCheckRuleInfo>
            size="small"
            rowKey="id"
            dataSource={rules}
            pagination={{ pageSize: 12, hideOnSinglePage: true }}
            columns={[
              {
                title: '规则',
                dataIndex: 'name',
                ellipsis: true,
                render: (value, record) => (
                  <Space direction="vertical" size={0}>
                    <Text>{value}</Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {record.id}
                    </Text>
                  </Space>
                ),
              },
              { title: '分类', dataIndex: 'category_title', width: 100 },
              {
                title: '级别',
                dataIndex: 'severity',
                width: 80,
                render: (value) => (
                  <Tag color={checkSeverityColor(String(value))}>{value}</Tag>
                ),
              },
              { title: '检查类型', dataIndex: 'check_type', width: 160 },
              {
                title: '标记',
                width: 120,
                render: (_, record) => (
                  <Space size={4}>
                    {record.builtin ? <Tag>内置</Tag> : <Tag color="blue">自定义</Tag>}
                    {record.heavy ? <Tag color="orange">重</Tag> : null}
                  </Space>
                ),
              },
              {
                title: '启用',
                width: 80,
                render: (_, record) => (
                  <Switch
                    size="small"
                    checked={record.enabled}
                    onChange={(checked) => onToggle(record, checked)}
                  />
                ),
              },
              {
                title: '操作',
                width: 130,
                render: (_, record) => (
                  <Space size={0}>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => onEdit(record)}
                    >
                      编辑
                    </Button>
                    {!record.builtin ? (
                      <Popconfirm
                        title="删除规则"
                        description={`确定删除「${record.name}」？`}
                        okText="删除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => onRemove(record)}
                      >
                        <Button size="small" type="link" danger>
                          删除
                        </Button>
                      </Popconfirm>
                    ) : null}
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
  )
})
