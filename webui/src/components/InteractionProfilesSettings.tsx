import { useState } from 'react'
import {
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Switch,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'

import {
  api,
  type InteractionProfileInfo,
  type InteractionProfilePayload,
} from '../api'

const { Text } = Typography

function errorText(error: unknown): string {
  const text = String(error)
  const match = text.match(/"detail"\s*:\s*"([^"]+)"/)
  return match ? match[1] : text
}

function stepCount(steps: string): number {
  return steps
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')).length
}

export function InteractionProfilesSettings({
  profiles,
  onChanged,
}: {
  profiles: InteractionProfileInfo[]
  onChanged: () => void | Promise<void>
}) {
  const [form] = Form.useForm()
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<InteractionProfileInfo | null>(null)
  const [saving, setSaving] = useState(false)

  const openModal = (profile?: InteractionProfileInfo) => {
    setEditing(profile ?? null)
    form.resetFields()
    form.setFieldsValue(
      profile
        ? {
            name: profile.name,
            description: profile.description ?? '',
            steps: profile.steps,
            timeout_seconds: profile.timeout_seconds,
            enabled: profile.enabled,
          }
        : {
            name: '',
            description: '',
            steps: '',
            timeout_seconds: 12,
            enabled: true,
          },
    )
    setModalOpen(true)
  }

  const saveProfile = async () => {
    const values = await form.validateFields()
    const payload: InteractionProfilePayload = {
      name: values.name.trim(),
      description: values.description?.trim() || null,
      steps: values.steps || '',
      timeout_seconds: Number(values.timeout_seconds || 12),
      enabled: Boolean(values.enabled),
    }
    setSaving(true)
    try {
      if (editing) await api.updateInteractionProfile(editing.id, payload)
      else await api.createInteractionProfile(payload)
      message.success(editing ? '交互流程已更新' : '交互流程已创建')
      setModalOpen(false)
      await onChanged()
    } catch (error) {
      message.error(`保存失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const removeProfile = async (profile: InteractionProfileInfo) => {
    try {
      await api.deleteInteractionProfile(profile.id)
      message.success('交互流程已删除')
      await onChanged()
    } catch (error) {
      message.error(`删除失败：${errorText(error)}`)
    }
  }

  return (
    <div className="settings-form-section">
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ flex: '1 1 auto', minWidth: 0 }}>
          <Text strong>可复用的登录交互流程</Text>
          <div>
            <Text type="secondary" style={{ fontSize: 12 }}>
              适用于本机 tssh 目标；目标只引用流程并填写变量，菜单变化时改这里即可。
              也可以在目标服务器卡片的连接菜单中选择「录制登录交互」，录制一次登录后自动生成草稿。
            </Text>
          </div>
        </div>
        <Button
          type="primary"
          icon={<PlusOutlined />}
          style={{ flex: 'none' }}
          onClick={() => openModal()}
        >
          新建交互流程
        </Button>
      </div>

      {profiles.length === 0 ? (
        <div className="settings-empty">
          <div className="settings-empty-icon">
            <ThunderboltOutlined />
          </div>
          <div className="settings-empty-title">还没有交互流程</div>
          <div className="settings-empty-desc">
            为菜单式网关创建步骤后，多个服务器可以复用同一流程。
          </div>
        </div>
      ) : (
        <div className="settings-resource-list is-grid">
          {profiles.map((profile) => (
            <article
              key={profile.id}
              className="settings-resource-card settings-grid-card interaction-profile-card"
            >
              <div className="settings-card-head">
                <div className="settings-card-identity">
                  <span className="settings-resource-icon">
                    <ThunderboltOutlined />
                  </span>
                  <div className="settings-card-title-block">
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{profile.name}</span>
                      {!profile.enabled && <Tag>已停用</Tag>}
                    </div>
                    <div className="settings-card-subtitle">
                      {profile.description || '暂无说明'}
                    </div>
                  </div>
                </div>
                <div className="settings-compact-actions">
                  <Tooltip title="编辑交互流程">
                    <Button
                      size="small"
                      type="text"
                      aria-label="编辑交互流程"
                      icon={<EditOutlined />}
                      onClick={() => openModal(profile)}
                    />
                  </Tooltip>
                  <Popconfirm
                    title={`删除交互流程「${profile.name}」？`}
                    description="仍被服务器引用时会被拒绝。"
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => void removeProfile(profile)}
                  >
                    <Tooltip title="删除交互流程">
                      <Button
                        size="small"
                        type="text"
                        danger
                        aria-label="删除交互流程"
                        icon={<DeleteOutlined />}
                      />
                    </Tooltip>
                  </Popconfirm>
                </div>
              </div>
              <div className="settings-meta-grid">
                <div className="settings-meta">
                  <span className="settings-meta-label">步骤数</span>
                  <div className="settings-meta-value">
                    {stepCount(profile.steps)} 步
                  </div>
                </div>
                <div className="settings-meta">
                  <span className="settings-meta-label">单步超时</span>
                  <div className="settings-meta-value">
                    {profile.timeout_seconds}s
                  </div>
                </div>
                <div className="settings-meta settings-meta-span2">
                  <span className="settings-meta-label">步骤</span>
                  <div className="settings-meta-value interaction-profile-steps">
                    {profile.steps || '未配置步骤'}
                  </div>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      <Modal
        title={editing ? '编辑交互流程' : '新建交互流程'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={() => void saveProfile()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={760}
        forceRender
      >
        <Form form={form} layout="vertical" className="settings-form">
          <div className="settings-form-grid">
            <Form.Item
              name="name"
              label="流程名称"
              rules={[{ required: true, message: '请输入流程名称' }]}
            >
              <Input placeholder="例如：残联设备网关" />
            </Form.Item>
            <Form.Item name="timeout_seconds" label="单步超时（秒）">
              <InputNumber min={3} max={120} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              name="description"
              label="说明"
              style={{ gridColumn: '1 / -1' }}
            >
              <Input placeholder="适用设备、来源或菜单说明" />
            </Form.Item>
            <Form.Item
              name="steps"
              label="交互步骤"
              style={{ gridColumn: '1 / -1' }}
              extra="每行格式：匹配提示 => 发送内容；支持 {enter}、{user}、{password} 和自定义变量（如 {device_index}）。"
            >
              <Input.TextArea
                rows={8}
                placeholder={
                  '选择要访问的设备 => 0\n{device_ip} => {device_index}\nSSH22 => 0\n1. root => 1\n确认使用已保存的密码连接 => {enter}'
                }
              />
            </Form.Item>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          </div>
        </Form>
      </Modal>
    </div>
  )
}
