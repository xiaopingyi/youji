import { memo } from 'react'
import { Alert, Button, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag } from 'antd'

import type { NotificationChannelInfo, OpsAlertEscalationInfo } from '../../../api'

interface Props {
  open: boolean
  escalations: OpsAlertEscalationInfo[]
  channels: NotificationChannelInfo[]
  name: string
  scope: 'project' | 'global'
  minutes: number
  channelIds: string[]
  editingId: string | null
  saving: boolean
  onNameChange: (value: string) => void
  onScopeChange: (value: 'project' | 'global') => void
  onMinutesChange: (value: number) => void
  onChannelIdsChange: (value: string[]) => void
  onSave: () => void
  onReset: () => void
  onEdit: (rule: OpsAlertEscalationInfo) => void
  onRemove: (id: string) => void
  onClose: () => void
}

export const EscalationModal = memo(function EscalationModal({
  open,
  escalations,
  channels,
  name,
  scope,
  minutes,
  channelIds,
  editingId,
  saving,
  onNameChange,
  onScopeChange,
  onMinutesChange,
  onChannelIdsChange,
  onSave,
  onReset,
  onEdit,
  onRemove,
  onClose,
}: Props) {
  return (
      <Modal
        title="告警升级策略"
        open={open}
        onCancel={onClose}
        footer={null}
        width={900}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="告警触发后仍未确认时，按级别逐级升级到指定渠道"
            description="策略按触发线升序排列为第 1..N 级；告警确认、处理中、已解决或抑制后不再升级。项目级策略存在时覆盖全局策略。"
          />
          <Space wrap>
            <Input
              placeholder="策略名称，例如 15 分钟升级主管"
              style={{ width: 240 }}
              value={name}
              onChange={(event) => onNameChange(event.target.value)}
            />
            <Select
              value={scope}
              onChange={(value) => onScopeChange(value)}
              style={{ width: 150 }}
              options={[
                { value: 'project', label: '当前项目' },
                { value: 'global', label: '全局（所有项目）' },
              ]}
            />
            <InputNumber
              min={1}
              max={1440}
              value={minutes}
              addonAfter="分钟"
              onChange={(value) => onMinutesChange(value ?? 15)}
            />
            <Select
              mode="multiple"
              value={channelIds}
              onChange={(values) => onChannelIdsChange(values)}
              placeholder="升级通知渠道"
              style={{ minWidth: 260 }}
              options={channels.map((channel) => ({
                value: channel.id,
                label: channel.name,
              }))}
            />
            <Button type="primary" loading={saving} onClick={onSave}>
              {editingId ? '保存' : '新增策略'}
            </Button>
            {editingId && (
              <Button onClick={onReset}>取消编辑</Button>
            )}
          </Space>
          <Table<OpsAlertEscalationInfo>
            size="small"
            rowKey="id"
            dataSource={escalations}
            pagination={false}
            locale={{ emptyText: '还没有升级策略' }}
            columns={[
              { title: '名称', dataIndex: 'name' },
              {
                title: '范围',
                width: 160,
                render: (_, rule) =>
                  rule.scope === 'global' ? (
                    <Tag>全局</Tag>
                  ) : (
                    <Tag color="blue">项目</Tag>
                  ),
              },
              {
                title: '触发线',
                width: 100,
                render: (_, rule) => `${rule.after_minutes} 分钟`,
              },
              {
                title: '渠道',
                render: (_, rule) =>
                  rule.channel_ids
                    .map(
                      (id) =>
                        channels.find((channel) => channel.id === id)?.name ?? id,
                    )
                    .join('、'),
              },
              {
                title: '状态',
                width: 90,
                render: (_, rule) =>
                  rule.enabled ? (
                    <Tag color="green">启用</Tag>
                  ) : (
                    <Tag>停用</Tag>
                  ),
              },
              {
                title: '操作',
                width: 140,
                render: (_, rule) => (
                  <Space size={0}>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => onEdit(rule)}
                    >
                      编辑
                    </Button>
                    <Popconfirm
                      title="删除升级策略"
                      description={`确定删除「${rule.name}」？`}
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => onRemove(rule.id)}
                    >
                      <Button size="small" type="link" danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
  )
})
