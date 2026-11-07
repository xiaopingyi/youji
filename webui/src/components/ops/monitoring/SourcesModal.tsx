import { memo } from 'react'
import { Alert, Button, Input, Modal, Popconfirm, Select, Space, Table, Tag, Typography } from 'antd'

import type { OpsMonitorSourceInfo } from '../../../api'
import { formatTime } from '../../../status'

const { Text } = Typography

interface Props {
  open: boolean
  sources: OpsMonitorSourceInfo[]
  busyId: string | null
  kind: 'prometheus' | 'zabbix'
  name: string
  url: string
  token: string
  queries: string
  instanceMap: string
  editingId: string | null
  saving: boolean
  testText: string
  onKindChange: (value: 'prometheus' | 'zabbix') => void
  onNameChange: (value: string) => void
  onUrlChange: (value: string) => void
  onTokenChange: (value: string) => void
  onQueriesChange: (value: string) => void
  onInstanceMapChange: (value: string) => void
  onSave: () => void
  onReset: () => void
  onTest: (id: string) => void
  onSync: (id: string) => void
  onEdit: (source: OpsMonitorSourceInfo) => void
  onRemove: (id: string) => void
  onClose: () => void
}

export const SourcesModal = memo(function SourcesModal({
  open,
  sources,
  busyId,
  kind,
  name,
  url,
  token,
  queries,
  instanceMap,
  editingId,
  saving,
  testText,
  onKindChange,
  onNameChange,
  onUrlChange,
  onTokenChange,
  onQueriesChange,
  onInstanceMapChange,
  onSave,
  onReset,
  onTest,
  onSync,
  onEdit,
  onRemove,
  onClose,
}: Props) {
  return (
      <Modal
        title="监控数据源（Prometheus / Zabbix）"
        open={open}
        onCancel={onClose}
        footer={null}
        width={1000}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="拉取即时指标，写入与 SSH 采样同一套指标表"
            description="Prometheus 使用 PromQL；Zabbix 使用 item key。实例/主机名会自动匹配服务器地址，匹配不到时用实例映射显式指定。同步后与 SSH 采样共用阈值、去重、通知与路由。"
          />
          <Space wrap>
            <Select
              style={{ width: 140 }}
              value={kind}
              options={[
                { value: 'prometheus', label: 'Prometheus' },
                { value: 'zabbix', label: 'Zabbix' },
              ]}
              onChange={(value) => onKindChange(value as 'prometheus' | 'zabbix')}
            />
            <Input
              placeholder="名称，例如 生产 Prometheus"
              style={{ width: 220 }}
              value={name}
              onChange={(event) => onNameChange(event.target.value)}
            />
            <Input
              placeholder={
                kind === 'zabbix'
                  ? 'http://zabbix.example.com/zabbix'
                  : 'http://prom.example.com:9090'
              }
              style={{ width: 300 }}
              value={url}
              onChange={(event) => onUrlChange(event.target.value)}
            />
            <Input.Password
              placeholder={kind === 'zabbix' ? 'API Token（可选）' : 'Bearer Token（可选）'}
              style={{ width: 220 }}
              value={token}
              onChange={(event) => onTokenChange(event.target.value)}
            />
          </Space>
          <Input.TextArea
            rows={5}
            placeholder={
              kind === 'zabbix'
                ? 'item key，每行一条：metric=item key\ncpu.percent=system.cpu.util\nmemory.percent=vm.memory.utilization\ndisk.percent=vfs.fs.size[*,pused]'
                : 'PromQL，每行一条：metric=查询\ncpu.percent=100 - avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100'
            }
            value={queries}
            onChange={(event) => onQueriesChange(event.target.value)}
          />
          <Input.TextArea
            rows={2}
            placeholder={'实例映射（可选），每行 instance=服务器别名\n10.0.0.5:9100=web-1'}
            value={instanceMap}
            onChange={(event) => onInstanceMapChange(event.target.value)}
          />
          <Space>
            <Button
              type="primary"
              loading={saving}
              onClick={onSave}
            >
              {editingId ? '保存数据源' : '新增数据源'}
            </Button>
            {editingId && (
              <Button onClick={onReset}>取消编辑</Button>
            )}
          </Space>
          {testText && (
            <Input.TextArea
              readOnly
              rows={Math.min(8, testText.split('\n').length + 1)}
              value={testText}
            />
          )}
          <Table<OpsMonitorSourceInfo>
            size="small"
            rowKey="id"
            dataSource={sources}
            pagination={false}
            locale={{ emptyText: '还没有数据源' }}
            columns={[
              {
                title: '名称',
                render: (_, source) => (
                  <Space size={4}>
                    {source.name}
                    {!source.enabled && <Tag>停用</Tag>}
                  </Space>
                ),
              },
              {
                title: '类型',
                dataIndex: 'kind',
                width: 110,
              },
              { title: '地址', dataIndex: 'base_url', ellipsis: true },
              {
                title: '查询',
                width: 120,
                render: (_, source) => `${Object.keys(source.queries).length} 条`,
              },
              {
                title: '状态',
                width: 180,
                render: (_, source) =>
                  source.last_status ? (
                    <Space size={4}>
                      <Tag color={source.last_status === 'ok' ? 'green' : 'red'}>
                        {source.last_status}
                      </Tag>
                      <Text type="secondary">
                        {source.last_checked_at
                          ? formatTime(source.last_checked_at)
                          : ''}
                      </Text>
                    </Space>
                  ) : (
                    <Text type="secondary">未同步</Text>
                  ),
              },
              {
                title: '操作',
                width: 240,
                render: (_, source) => (
                  <Space size={0}>
                    <Button
                      size="small"
                      type="link"
                      loading={busyId === source.id}
                      onClick={() => onTest(source.id)}
                    >
                      测试
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      loading={busyId === source.id}
                      onClick={() => onSync(source.id)}
                    >
                      同步
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      onClick={() => onEdit(source)}
                    >
                      编辑
                    </Button>
                    <Popconfirm
                      title="删除数据源"
                      description={`确定删除「${source.name}」？`}
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => onRemove(source.id)}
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
