import { useState, type ReactNode } from 'react'
import {
  Alert,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import {
  CloudServerOutlined,
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'

import {
  api,
  type AccessNodeInfo,
  type AccessNodePayload,
  type OtpCredentialInfo,
  type ServerAuthMethod,
} from '../api'
import { GroupSelect } from './GroupSelect'

const { Text } = Typography

const AUTH_LABELS: Record<string, string> = {
  key: 'SSH 密钥',
  password: '密码',
  agent: 'SSH Agent',
}

function nodeCardDetail(node: AccessNodeInfo) {
  const address = node.config_alias
    ? `SSH 配置别名 ${node.config_alias}`
    : node.address && node.ssh_user
      ? `${node.ssh_user}@${node.address}:${node.ssh_port}`
      : '未配置入口'
  const auth = AUTH_LABELS[node.auth_method] || node.auth_method
  const authLine = node.config_alias
    ? `SSH 配置${node.has_password ? ' · 登录密码已保存' : ''}`
    : node.auth_method === 'key'
      ? `${auth} · ${node.identity_file || '未配置私钥'}`
      : node.auth_method === 'password'
        ? `${auth} · ${node.has_password ? '密码已保存' : '未配置密码'}`
        : auth
  const flow =
    node.kind === 'bastion'
      ? node.flow?.mfa_pattern
        ? `MFA ${node.flow.mfa_pattern}`
        : '无 MFA'
      : 'SSH 直连'
  const usage = node.used_by_links.length
    ? node.used_by_links.join('、')
    : '未被引用'
  return { address, authLine, flow, usage }
}

function Section({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <div className="settings-form-section">
      <div className="settings-form-section-head">
        <span>{title}</span>
        {description && <small>{description}</small>}
      </div>
      {children}
    </div>
  )
}

function Meta({
  label,
  value,
  span = false,
}: {
  label: string
  value: ReactNode
  span?: boolean
}) {
  return (
    <div className={`settings-meta ${span ? 'settings-meta-span2' : ''}`.trim()}>
      <span className="settings-meta-label">{label}</span>
      <div className="settings-meta-value">{value}</div>
    </div>
  )
}

export function AccessNodesSettings({
  nodes,
  otpCredentials,
  groupNames,
  groupFilter,
  onClearGroupFilter,
  onChanged,
}: {
  nodes: AccessNodeInfo[]
  otpCredentials: OtpCredentialInfo[]
  groupNames: string[]
  groupFilter: string | null
  onClearGroupFilter: () => void
  onChanged: () => Promise<void> | void
}) {
  const [form] = Form.useForm()
  const [modalOpen, setModalOpen] = useState(false)
  const [editingNode, setEditingNode] = useState<AccessNodeInfo | null>(null)
  const [saving, setSaving] = useState(false)
  const kind = Form.useWatch('kind', form) ?? 'jump'
  const configAlias = (Form.useWatch('config_alias', form) ?? '') as string
  const authMethod = (Form.useWatch('auth_method', form) ?? 'password') as ServerAuthMethod
  const visibleNodes = nodes.filter((node) =>
    groupFilter === null
      ? true
      : (node.group_name || '').trim() === groupFilter,
  )

  const openModal = (node?: AccessNodeInfo) => {
    setEditingNode(node ?? null)
    form.resetFields()
    form.setFieldsValue(
      node
        ? {
            ...node,
            group_name: node.group_name ?? '',
            description: node.description ?? '',
            config_alias: node.config_alias ?? '',
            identity_file: node.identity_file ?? '',
            password: '',
            otp_credential_id: node.otp_credential_id ?? undefined,
            mfa_pattern: node.flow?.mfa_pattern ?? 'OTP',
            mfa_choice: node.flow?.mfa_choice ?? '1',
          }
        : {
            name: '',
            kind: 'jump',
            group_name: '',
            description: '',
            config_alias: '',
            address: '',
            ssh_user: '',
            ssh_port: 22,
            auth_method: 'password',
            identity_file: '',
            password: '',
            otp_credential_id: undefined,
            mfa_pattern: 'OTP',
            mfa_choice: '1',
            enabled: true,
          },
    )
    setModalOpen(true)
  }

  const saveNode = async () => {
    const values = await form.validateFields()
    const selectedAuth = (values.auth_method || 'password') as ServerAuthMethod
    const alias = values.config_alias?.trim() || ''
    const payload: AccessNodePayload = {
      name: values.name.trim(),
      kind: values.kind,
      group_name: values.group_name?.trim() || null,
      description: values.description?.trim() || null,
      config_alias: alias || null,
      address: alias ? null : values.address?.trim() || null,
      ssh_user: alias ? null : values.ssh_user?.trim() || null,
      ssh_port: Number(values.ssh_port || 22),
      auth_method: selectedAuth,
      identity_file:
        selectedAuth === 'key' && !alias
          ? values.identity_file?.trim() || null
          : null,
      enabled: Boolean(values.enabled),
    }
    if (selectedAuth === 'password' && values.password) {
      payload.password = values.password
    }
    if (values.kind === 'bastion') {
      payload.otp_credential_id = values.otp_credential_id || null
      payload.flow = {
        mfa_pattern: values.mfa_pattern?.trim() || '',
        mfa_choice: values.mfa_choice?.trim() || '1',
      }
    } else {
      payload.otp_credential_id = null
      payload.flow = {}
    }
    setSaving(true)
    try {
      if (editingNode) {
        await api.updateAccessNode(editingNode.id, payload)
      } else {
        await api.createAccessNode(payload)
      }
      message.success(editingNode ? '接入节点已更新' : '接入节点已添加')
      setModalOpen(false)
      await onChanged()
    } catch (error) {
      message.error(`保存失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const deleteNode = async (node: AccessNodeInfo) => {
    try {
      await api.deleteAccessNode(node.id)
      message.success('接入节点已删除')
      await onChanged()
    } catch (error) {
      message.error(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <Text type="secondary">
          跳板机提供网络通路，堡垒机提供入口、MFA 和资源登录流程；同一节点可被多条链路复用。
        </Text>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => openModal()}>
          添加入口节点
        </Button>
      </div>

      {nodes.length === 0 ? (
        <div className="settings-empty">
          <div className="settings-empty-icon">
            <CloudServerOutlined />
          </div>
          <div className="settings-empty-title">还没有接入节点</div>
          <div className="settings-empty-desc">
            添加上游跳板机或堡垒机后，在“连接链路”中把它们与目标服务器串起来。
          </div>
          <div className="settings-empty-action">
            <Button type="primary" icon={<PlusOutlined />} onClick={() => openModal()}>
              添加入口节点
            </Button>
          </div>
        </div>
      ) : visibleNodes.length === 0 ? (
        <div className="settings-empty">
          <div className="settings-empty-icon">
            <CloudServerOutlined />
          </div>
          <div className="settings-empty-title">当前分组下没有接入节点</div>
          <div className="settings-empty-desc">
            分组只影响列表展示，可以清除筛选查看全部节点。
          </div>
          <div className="settings-empty-action">
            <Button onClick={onClearGroupFilter}>显示全部</Button>
          </div>
        </div>
      ) : (
        <div className="settings-resource-list is-grid">
          {visibleNodes.map((node) => {
            const otp = otpCredentials.find(
              (item) => item.id === node.otp_credential_id,
            )
            const detail = nodeCardDetail(node)
            return (
              <article
                key={node.id}
                className="settings-resource-card settings-grid-card"
              >
                <div className="settings-card-head">
                  <div className="settings-card-identity">
                    <span className="settings-resource-icon">
                      {node.kind === 'bastion' ? (
                        <SafetyCertificateOutlined />
                      ) : (
                        <CloudServerOutlined />
                      )}
                    </span>
                    <div className="settings-card-title-block">
                      <div className="settings-card-title-row">
                        <span className="settings-card-title">{node.name}</span>
                        {node.group_name && (
                          <Tag color="purple">{node.group_name}</Tag>
                        )}
                        <Tag color={node.kind === 'bastion' ? 'gold' : 'blue'}>
                          {node.kind === 'bastion' ? '堡垒机' : '跳板机'}
                        </Tag>
                        {!node.enabled && <Tag>已停用</Tag>}
                        {node.otp_credential_id && (
                          <Tag color="gold">TOTP {otp?.name || '已关联'}</Tag>
                        )}
                      </div>
                      <div className="settings-card-subtitle settings-mono">
                        {detail.address}
                      </div>
                    </div>
                  </div>
                  <Space
                    wrap
                    className="settings-card-actions settings-grid-card-actions"
                  >
                    <Tooltip title="编辑接入节点">
                      <Button
                        size="small"
                        type="text"
                        aria-label="编辑接入节点"
                        icon={<EditOutlined />}
                        onClick={() => openModal(node)}
                      />
                    </Tooltip>
                    <Popconfirm
                      title={`删除接入节点「${node.name}」？`}
                      description={
                        node.used_by_links.length
                          ? `该节点仍被 ${node.used_by_links.join('、')} 使用，删除会被拒绝。`
                          : '删除后不会影响其他节点，但相关链路需要重新配置。'
                      }
                      onConfirm={() => void deleteNode(node)}
                    >
                      <Tooltip title="删除接入节点">
                        <Button
                          size="small"
                          type="text"
                          danger
                          aria-label="删除接入节点"
                          icon={<DeleteOutlined />}
                        />
                      </Tooltip>
                    </Popconfirm>
                  </Space>
                </div>
                <div className="settings-meta-grid">
                  <Meta label="认证" value={detail.authLine} />
                  <Meta label="登录流程" value={detail.flow} />
                  <Meta
                    label="被链路引用"
                    span
                    value={<span title={detail.usage}>{detail.usage}</span>}
                  />
                  {node.description && (
                    <Meta
                      label="说明"
                      span
                      value={
                        <span title={node.description}>
                          {node.description}
                        </span>
                      }
                    />
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}

      <Modal
        className="settings-modal"
        title={editingNode ? '编辑接入节点' : '添加入口节点'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={() => void saveNode()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={680}
        forceRender
      >
        <Form form={form} layout="vertical" className="settings-form">
          <Section title="节点信息" description="这里填写的是跳板机或堡垒机自身的 SSH 入口。">
            <div className="settings-form-grid">
              <Form.Item
                name="name"
                label="节点名称"
                rules={[{ required: true, message: '请输入节点名称' }]}
              >
                <Input placeholder="例如：hw-253 堡垒机" />
              </Form.Item>
              <Form.Item
                name="kind"
                label="节点类型"
                rules={[{ required: true, message: '请选择节点类型' }]}
              >
                <Select
                  options={[
                    { value: 'jump', label: '跳板机' },
                    { value: 'bastion', label: '堡垒机' },
                  ]}
                />
              </Form.Item>
              <Form.Item
                name="group_name"
                label="分组"
                extra="仅用于列表筛选和展示，不影响链路选择"
              >
                <GroupSelect
                  groups={groupNames}
                  placeholder="例如：公司内网"
                />
              </Form.Item>
              <Form.Item
                name="config_alias"
                label="SSH 配置别名"
                extra="填写后复用本机 ~/.ssh/config 的地址、用户和端口，可不再填写下面的连接字段"
              >
                <Input
                  placeholder="例如 tokyo"
                  onChange={(event) => {
                    if (
                      event.target.value.trim() &&
                      !form.getFieldValue('password') &&
                      !editingNode?.has_password
                    ) {
                      form.setFieldValue('auth_method', 'agent')
                    }
                  }}
                />
              </Form.Item>
              {!configAlias && (
                <>
                  <Form.Item
                    name="address"
                    label="地址"
                    rules={[{ required: true, message: '请输入地址' }]}
                  >
                    <Input placeholder="172.16.253.99" />
                  </Form.Item>
                  <Form.Item
                    name="ssh_user"
                    label="SSH 用户"
                    rules={[{ required: true, message: '请输入 SSH 用户' }]}
                  >
                    <Input placeholder="gxqggfwjlnryh002" />
                  </Form.Item>
                  <Form.Item name="ssh_port" label="端口">
                    <InputNumber min={1} max={65535} style={{ width: '100%' }} />
                  </Form.Item>
                </>
              )}
              <Form.Item name="description" label="说明">
                <Input placeholder="用途、网络位置或负责人" />
              </Form.Item>
            </div>
          </Section>

          <Section title="登录身份" description="堡垒机密码只用于登录堡垒机本身，不会用于下游服务器。">
            <div className="settings-form-grid">
              <Form.Item name="auth_method" label="认证方式">
                <Select
                  options={[
                    { value: 'password', label: '密码' },
                    { value: 'key', label: 'SSH 密钥' },
                    { value: 'agent', label: 'SSH Agent / SSH 配置' },
                  ]}
                />
              </Form.Item>
              {authMethod === 'key' && !configAlias && (
                <Form.Item
                  name="identity_file"
                  label="私钥路径"
                  rules={[{ required: true, message: '请输入私钥路径' }]}
                >
                  <Input placeholder="~/.ssh/id_ed25519" />
                </Form.Item>
              )}
              {authMethod === 'password' && (
                <Form.Item
                  name="password"
                  label="登录密码"
                  rules={
                    editingNode?.has_password
                      ? []
                      : [{ required: true, message: '请输入登录密码' }]
                  }
                  extra={
                    editingNode?.has_password
                      ? '留空保持现有密码；密码加密保存'
                      : '仅用于登录这个接入节点'
                  }
                >
                  <Input.Password
                    autoComplete="new-password"
                    placeholder={editingNode?.has_password ? '••••••••' : '节点登录密码'}
                  />
                </Form.Item>
              )}
            </div>
            {configAlias && (
              <Alert
                type="info"
                showIcon
                message="SSH 认证从本机配置读取"
                description="密钥、用户和端口以 SSH 配置为准；如果堡垒机菜单还需要单独输入登录密码，请选择“密码”并填写。"
              />
            )}
          </Section>

          {kind === 'bastion' && (
            <Section
              title="堡垒机流程"
              description="MFA 菜单和动态口令属于堡垒机节点；资源选择与下游凭据在连接链路中配置。"
            >
              <div className="settings-form-grid">
                <Form.Item name="otp_credential_id" label="关联动态口令">
                  <Select
                    allowClear
                    showSearch
                    optionFilterProp="label"
                    placeholder="不关联"
                    onChange={(value) => {
                      if (value) {
                        if (!form.getFieldValue('mfa_pattern')) {
                          form.setFieldValue('mfa_pattern', 'OTP')
                        }
                      } else {
                        form.setFieldValue('mfa_pattern', '')
                      }
                    }}
                    options={otpCredentials.map((item) => ({
                      value: item.id,
                      label: `${item.name}${item.issuer ? ` · ${item.issuer}` : ''}`,
                    }))}
                  />
                </Form.Item>
                <Form.Item
                  name="mfa_pattern"
                  label="MFA 菜单提示"
                  extra="留空表示无 MFA；默认匹配 OTP"
                >
                  <Input placeholder="OTP" />
                </Form.Item>
                <Form.Item name="mfa_choice" label="MFA 菜单选项">
                  <Input placeholder="1" />
                </Form.Item>
              </div>
              <Alert
                type="info"
                showIcon
                message="下游资源账户与密码不在节点上"
                description="在连接链路里选择资源并填写目标账户/密码提示，避免把堡垒机凭据和服务器凭据混在一起。"
              />
            </Section>
          )}

          <Section title="状态">
            <div className="settings-switch-row">
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
            </div>
          </Section>
        </Form>
      </Modal>
    </Space>
  )
}
