import { useState, type ReactNode } from 'react'
import {
  Alert,
  Button,
  Form,
  Input,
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
  ArrowDownOutlined,
  ArrowUpOutlined,
  DeleteOutlined,
  EditOutlined,
  PlayCircleOutlined,
  LinkOutlined,
  PlusOutlined,
} from '@ant-design/icons'

import {
  api,
  type AccessNodeInfo,
  type ConnectionLinkInfo,
  type ConnectionLinkPayload,
  type ServerTargetInfo,
  type ServerTestResult,
} from '../api'
import { GroupSelect } from './GroupSelect'

const { Text } = Typography

const STAGE_LABELS: Record<string, string> = {
  resolve: '链路解析',
  tcp: 'TCP 连接',
  direct: 'SSH 直连',
  tunnel: '跳板隧道',
  ssh: 'SSH 协议',
  hostkey: '主机指纹',
  auth: '身份认证',
  exec: '执行命令',
  compat: '兼容通道',
  tssh: '启动 tssh',
  login: '登录交互',
}

function linkCardDetail(link: ConnectionLinkInfo) {
  const target = `${link.target_alias || '未关联'}${
    link.target_address ? ` · ${link.target_address}` : ''
  }`
  const resource = link.resource_value || '无需'
  const resourceTitle = link.resource_value
    ? `${link.resource_strategy === 'index' ? '固定序号' : '按 IP/名称匹配'} · ${link.resource_value}`
    : '不需要（无堡垒机）'
  const promptText = [
    link.account_prompt ? `账户提示 ${link.account_prompt}` : '',
    link.password_prompt ? `密码提示 ${link.password_prompt}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const login = promptText
    ? link.account_prompt && link.password_prompt
      ? '账户/密码提示'
      : link.account_prompt
        ? '账户提示'
        : '密码提示'
    : 'SSO / 无需凭据'
  const tooltip = [link.summary, promptText, link.description || '']
    .filter(Boolean)
    .join(' · ')
  return { target, resource, resourceTitle, login, promptText, tooltip }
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

type TestState = {
  link: ConnectionLinkInfo
  result: ServerTestResult | null
  error?: string
}

export function ConnectionsSettings({
  connections,
  targets,
  nodes,
  groupNames,
  groupFilter,
  onClearGroupFilter,
  onChanged,
}: {
  connections: ConnectionLinkInfo[]
  targets: ServerTargetInfo[]
  nodes: AccessNodeInfo[]
  groupNames: string[]
  groupFilter: string | null
  onClearGroupFilter: () => void
  onChanged: () => Promise<void> | void
}) {
  const [form] = Form.useForm()
  const [modalOpen, setModalOpen] = useState(false)
  const [editingLink, setEditingLink] = useState<ConnectionLinkInfo | null>(null)
  const [saving, setSaving] = useState(false)
  const [nodeIds, setNodeIds] = useState<string[]>([])
  const [addNodeId, setAddNodeId] = useState<string | undefined>()
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testState, setTestState] = useState<TestState | null>(null)
  const targetId = Form.useWatch('target_id', form) as string | undefined
  const strategy = (Form.useWatch('resource_strategy', form) ?? 'match') as
    | 'match'
    | 'index'
  const selectedTarget = targets.find((item) => item.id === targetId)
  const selectedNodes = nodeIds
    .map((id) => nodes.find((node) => node.id === id))
    .filter((node): node is AccessNodeInfo => Boolean(node))
  const lastNode = selectedNodes[selectedNodes.length - 1]
  const hasBastion = lastNode?.kind === 'bastion'
  const availableNodes = nodes.filter(
    (node) => node.enabled && !nodeIds.includes(node.id),
  )
  const visibleConnections = connections.filter((link) =>
    groupFilter === null
      ? true
      : (link.group_name || '').trim() === groupFilter,
  )

  const openModal = (link?: ConnectionLinkInfo) => {
    setEditingLink(link ?? null)
    setNodeIds(link?.node_ids?.filter((id) => nodes.some((n) => n.id === id)) ?? [])
    setAddNodeId(undefined)
    form.resetFields()
    form.setFieldsValue(
      link
        ? {
            name: link.name,
            group_name: link.group_name ?? '',
            description: link.description ?? '',
            target_id: link.target_id,
            resource_strategy: link.resource_strategy || 'match',
            resource_value: link.resource_value ?? '',
            resource_pattern: link.resource_pattern || '退出',
            expected_address: link.expected_address ?? '',
            account_prompt: link.account_prompt ?? '账户:',
            password_prompt: link.password_prompt ?? '密码:',
            is_default: link.is_default,
            enabled: link.enabled,
          }
        : {
            name: '',
            group_name: '',
            description: '',
            target_id: undefined,
            resource_strategy: 'match',
            resource_value: '',
            resource_pattern: '退出',
            expected_address: '',
            account_prompt: '账户:',
            password_prompt: '密码:',
            is_default: false,
            enabled: true,
          },
    )
    setModalOpen(true)
  }

  const moveNode = (index: number, delta: number) => {
    const next = [...nodeIds]
    const targetIndex = index + delta
    if (targetIndex < 0 || targetIndex >= next.length) return
    ;[next[index], next[targetIndex]] = [next[targetIndex], next[index]]
    setNodeIds(next)
  }

  const saveLink = async () => {
    const values = await form.validateFields()
    if (nodeIds.length === 0) {
      message.warning('请至少添加一个接入节点')
      return
    }
    if (!hasBastion && nodeIds.some((id) => nodes.find((n) => n.id === id)?.kind === 'bastion')) {
      message.warning('堡垒机必须是链路的最后一级')
      return
    }
    const payload: ConnectionLinkPayload = {
      name: values.name.trim(),
      group_name: values.group_name?.trim() || null,
      description: values.description?.trim() || null,
      target_id: values.target_id,
      node_ids: nodeIds,
      resource_strategy: values.resource_strategy || 'match',
      resource_value: values.resource_value?.trim() || '',
      resource_pattern: values.resource_pattern?.trim() || '退出',
      expected_address: values.expected_address?.trim() || null,
      account_prompt: values.account_prompt ?? '',
      password_prompt: values.password_prompt ?? '',
      is_default: Boolean(values.is_default),
      enabled: Boolean(values.enabled),
    }
    setSaving(true)
    try {
      if (editingLink) {
        await api.updateConnection(editingLink.id, payload)
      } else {
        await api.createConnection(payload)
      }
      message.success(editingLink ? '连接链路已更新' : '连接链路已创建')
      setModalOpen(false)
      await onChanged()
    } catch (error) {
      message.error(`保存失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const deleteLink = async (link: ConnectionLinkInfo) => {
    try {
      await api.deleteConnection(link.id)
      message.success('连接链路已删除')
      await onChanged()
    } catch (error) {
      message.error(`删除失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const testLink = async (link: ConnectionLinkInfo) => {
    setTestingId(link.id)
    try {
      const result = await api.testConnection(link.id)
      setTestState({ link, result })
    } catch (error) {
      setTestState({
        link,
        result: null,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setTestingId(null)
    }
  }

  const preview = [
    '本机',
    ...selectedNodes.map(
      (node) => `${node.kind === 'bastion' ? '堡垒机' : '跳板'} ${node.name}`,
    ),
    selectedTarget
      ? `目标 ${selectedTarget.address || selectedTarget.alias}`
      : '目标服务器',
  ].join(' → ')

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <Text type="secondary">
          链路定义“经过哪些接入节点”和“目标在堡垒机里对应哪个资源”；同一节点可被多条链路复用。
        </Text>
        <Button
          type="primary"
          icon={<PlusOutlined />}
          disabled={nodes.length === 0 || targets.length === 0}
          onClick={() => openModal()}
        >
          新建连接链路
        </Button>
      </div>

      {nodes.length === 0 && (
        <Alert
          type="info"
          showIcon
          message="先添加入口节点"
          description="连接链路至少需要一个跳板机或堡垒机节点；添加后再回来组装链路。"
        />
      )}

      {connections.length === 0 ? (
        <div className="settings-empty">
          <div className="settings-empty-icon">
            <LinkOutlined />
          </div>
          <div className="settings-empty-title">还没有连接链路</div>
          <div className="settings-empty-desc">
            如果目标服务器需要经过跳板机或堡垒机，就在这里把节点、资源映射和目标服务器串起来。
          </div>
          <div className="settings-empty-action">
            <Button
              type="primary"
              icon={<PlusOutlined />}
              disabled={nodes.length === 0 || targets.length === 0}
              onClick={() => openModal()}
            >
              新建连接链路
            </Button>
          </div>
        </div>
      ) : visibleConnections.length === 0 ? (
        <div className="settings-empty">
          <div className="settings-empty-icon">
            <LinkOutlined />
          </div>
          <div className="settings-empty-title">当前分组下没有连接链路</div>
          <div className="settings-empty-desc">
            分组只影响列表展示，可以清除筛选查看全部链路。
          </div>
          <div className="settings-empty-action">
            <Button onClick={onClearGroupFilter}>显示全部</Button>
          </div>
        </div>
      ) : (
        <div className="settings-resource-list is-grid">
          {visibleConnections.map((link) => {
            const detail = linkCardDetail(link)
            return (
              <article
                key={link.id}
                className="settings-resource-card settings-grid-card"
              >
                <div className="settings-card-head">
                  <div className="settings-card-identity">
                    <span className="settings-resource-icon">
                      <LinkOutlined />
                    </span>
                    <div className="settings-card-title-block">
                      <div className="settings-card-title-row">
                        <span className="settings-card-title">{link.name}</span>
                        {link.group_name && (
                          <Tag color="purple">{link.group_name}</Tag>
                        )}
                        {link.is_default && <Tag color="blue">默认链路</Tag>}
                        {!link.enabled && <Tag>已停用</Tag>}
                        {link.target_alias && (
                          <Tag color="geekblue">目标 {link.target_alias}</Tag>
                        )}
                      </div>
                      <div
                        className="settings-card-subtitle"
                        title={detail.tooltip}
                      >
                        {link.summary}
                      </div>
                    </div>
                  </div>
                  <Space
                    wrap
                    className="settings-card-actions settings-grid-card-actions"
                  >
                    <Tooltip title="测试链路">
                      <Button
                        size="small"
                        type="text"
                        aria-label="测试链路"
                        icon={<PlayCircleOutlined />}
                        loading={testingId === link.id}
                        onClick={() => void testLink(link)}
                      />
                    </Tooltip>
                    <Tooltip title="编辑连接链路">
                      <Button
                        size="small"
                        type="text"
                        aria-label="编辑连接链路"
                        icon={<EditOutlined />}
                        onClick={() => openModal(link)}
                      />
                    </Tooltip>
                    <Popconfirm
                      title={`删除连接链路「${link.name}」？`}
                      description="删除后该目标服务器会回到直连或旧版连接配置。"
                      onConfirm={() => void deleteLink(link)}
                    >
                      <Tooltip title="删除连接链路">
                        <Button
                          size="small"
                          type="text"
                          danger
                          aria-label="删除连接链路"
                          icon={<DeleteOutlined />}
                        />
                      </Tooltip>
                    </Popconfirm>
                  </Space>
                </div>
                <div className="settings-meta-grid">
                  <Meta
                    label="目标服务器"
                    span
                    value={
                      <span className="settings-mono" title={detail.target}>
                        {detail.target}
                      </span>
                    }
                  />
                  <Meta
                    label="目标登录"
                    value={
                      <span title={detail.promptText || detail.login}>
                        {detail.login}
                      </span>
                    }
                  />
                  <Meta
                    label="资源映射"
                    value={
                      <span title={detail.resourceTitle}>
                        {detail.resource}
                      </span>
                    }
                  />
                  {link.description && (
                    <Meta
                      label="说明"
                      span
                      value={
                        <span title={link.description}>
                          {link.description}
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
        title={editingLink ? '编辑连接链路' : '新建连接链路'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={() => void saveLink()}
        confirmLoading={saving}
        okText="保存"
        cancelText="取消"
        width={760}
        forceRender
      >
        <Form form={form} layout="vertical" className="settings-form">
          <Section title="目标与路径" description="目标服务器是最终执行命令的真实主机。">
            <div className="settings-form-grid">
              <Form.Item
                name="name"
                label="链路名称"
                rules={[{ required: true, message: '请输入链路名称' }]}
              >
                <Input placeholder="例如：hw-253 标准链路" />
              </Form.Item>
              <Form.Item
                name="group_name"
                label="分组"
                extra="仅用于列表筛选和展示，不影响链路选择"
              >
                <GroupSelect
                  groups={groupNames}
                  placeholder="例如：HW 253"
                />
              </Form.Item>
              <Form.Item
                name="target_id"
                label="目标服务器"
                rules={[{ required: true, message: '请选择目标服务器' }]}
              >
                <Select
                  showSearch
                  optionFilterProp="label"
                  disabled={Boolean(editingLink)}
                  placeholder="选择目标服务器"
                  onChange={(value) => {
                    const target = targets.find((item) => item.id === value)
                    if (target) {
                      const targetAddress =
                        target.address || target.resolved_ssh?.hostname || ''
                      if (!form.getFieldValue('resource_value')) {
                        form.setFieldValue('resource_value', targetAddress)
                      }
                      if (!form.getFieldValue('expected_address')) {
                        form.setFieldValue('expected_address', targetAddress)
                      }
                    }
                  }}
                  options={targets.map((target) => {
                    const targetAddress =
                      target.address || target.resolved_ssh?.hostname || ''
                    return {
                      value: target.id,
                      label: `${target.group_name ? `[${target.group_name}] ` : ''}${target.alias}${
                        targetAddress
                          ? ` · ${targetAddress}`
                          : ' · SSH 配置别名'
                      }`,
                    }
                  })}
                />
              </Form.Item>
              <Form.Item name="description" label="说明">
                <Input placeholder="网络位置、用途或负责人" />
              </Form.Item>
            </div>

            <Form.Item label="接入节点顺序">
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <Select
                  showSearch
                  optionFilterProp="label"
                  value={addNodeId}
                  placeholder="添加跳板机 / 堡垒机"
                  style={{ width: '100%' }}
                  onChange={(value) => {
                    setNodeIds((current) => [...current, value])
                    setAddNodeId(undefined)
                  }}
                  options={availableNodes.map((node) => ({
                    value: node.id,
                    label: `${node.group_name ? `[${node.group_name}] ` : ''}${node.kind === 'bastion' ? '堡垒机' : '跳板机'} · ${node.name} · ${
                      node.config_alias
                        ? `SSH 配置别名 ${node.config_alias}`
                        : `${node.ssh_user}@${node.address}`
                    }`,
                  }))}
                />
                {selectedNodes.length === 0 ? (
                  <Text type="secondary">
                    请至少添加一个接入节点；如果目标不需要跳板或堡垒机，可以不创建链路。
                  </Text>
                ) : (
                  selectedNodes.map((node, index) => (
                    <div
                      key={node.id}
                      className="settings-link-node-row"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '8px 10px',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: 8,
                      }}
                    >
                      <Tag color={node.kind === 'bastion' ? 'gold' : 'blue'}>
                        {node.kind === 'bastion' ? '堡垒机' : '跳板机'}
                      </Tag>
                      <span style={{ flex: 1 }}>
                        {node.name}
                        <Text type="secondary" className="settings-mono" style={{ marginLeft: 8 }}>
                          {node.config_alias
                            ? `SSH 配置别名 ${node.config_alias}`
                            : `${node.ssh_user}@${node.address}`}
                        </Text>
                      </span>
                      <Button
                        size="small"
                        type="text"
                        icon={<ArrowUpOutlined />}
                        disabled={index === 0}
                        onClick={() => moveNode(index, -1)}
                      />
                      <Button
                        size="small"
                        type="text"
                        icon={<ArrowDownOutlined />}
                        disabled={index === selectedNodes.length - 1}
                        onClick={() => moveNode(index, 1)}
                      />
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() =>
                          setNodeIds((current) =>
                            current.filter((id) => id !== node.id),
                          )
                        }
                      />
                    </div>
                  ))
                )}
                <Text type="secondary" className="settings-mono">
                  {preview}
                </Text>
              </Space>
            </Form.Item>
          </Section>

          {hasBastion && (
            <Section
              title="堡垒机资源与目标登录"
              description="资源映射会从菜单里按 IP/名称找到对应序号；目标凭据来自目标服务器本身，不会复用堡垒机密码。"
            >
              <div className="settings-form-grid">
                <Form.Item name="resource_strategy" label="资源匹配方式">
                  <Select
                    options={[
                      { value: 'match', label: '按 IP / 名称匹配（推荐）' },
                      { value: 'index', label: '固定菜单序号' },
                    ]}
                  />
                </Form.Item>
                <Form.Item
                  name="resource_value"
                  label={strategy === 'index' ? '菜单序号' : '资源 IP / 名称'}
                  rules={[
                    {
                      required: true,
                      message:
                        strategy === 'index' ? '请输入菜单序号' : '请输入资源 IP 或名称',
                    },
                  ]}
                >
                  <Input
                    placeholder={
                      strategy === 'index'
                        ? '1'
                        : selectedTarget?.address || '192.168.228.5'
                    }
                  />
                </Form.Item>
                <Form.Item
                  name="expected_address"
                  label="目标地址核对"
                  extra="连接前确认资源菜单中出现这个地址，避免选错资源"
                >
                  <Input placeholder={selectedTarget?.address || '192.168.228.5'} />
                </Form.Item>
                <Form.Item
                  name="resource_pattern"
                  label="资源菜单提示"
                  extra="等待这个文本出现后再选择资源；默认匹配菜单末尾的“退出”"
                >
                  <Input placeholder="退出" />
                </Form.Item>
                <Form.Item
                  name="account_prompt"
                  label="目标账户提示"
                  extra="留空表示不发送账户（例如堡垒机 SSO）"
                >
                  <Input placeholder="账户:" />
                </Form.Item>
                <Form.Item
                  name="password_prompt"
                  label="目标密码提示"
                  extra="留空表示不发送密码；密码提示存在时目标服务器必须已保存密码"
                >
                  <Input placeholder="密码:" />
                </Form.Item>
              </div>
              {selectedTarget && (
                <Alert
                  type="info"
                  showIcon
                  message={`目标服务器凭据：${selectedTarget.alias}`}
                  description={
                    selectedTarget.has_password
                      ? `会使用目标服务器的 SSH 用户 ${selectedTarget.ssh_user || '（未配置）'} 和已加密密码；不是堡垒机密码。`
                      : '目标服务器还没有密码。如果堡垒机要求输入目标密码，请先在目标服务器里补充；如果使用 SSO，请清空“目标密码提示”。'
                  }
                />
              )}
            </Section>
          )}

          <Section title="状态">
            <div className="settings-form-grid">
              <Form.Item name="is_default" label="设为默认链路" valuePropName="checked">
                <Switch />
              </Form.Item>
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
            </div>
          </Section>
        </Form>
      </Modal>

      <Modal
        className="settings-modal"
        title={`测试连接链路 · ${testState?.link.name ?? ''}`}
        open={Boolean(testState)}
        onCancel={() => setTestState(null)}
        footer={
          <Button type="primary" onClick={() => setTestState(null)}>
            关闭
          </Button>
        }
        width={680}
      >
        {testState?.error ? (
          <Alert type="error" showIcon message="链路测试失败" description={testState.error} />
        ) : testState?.result ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={testState.result.ok ? 'success' : 'error'}
              showIcon
              message={
                testState.result.ok
                  ? `链路连接正常${testState.result.latency_ms ? `（${testState.result.latency_ms} ms）` : ''}`
                  : '链路连接失败'
              }
              description={testState.result.error}
            />
            {testState.result.steps?.length ? (
              <div className="ssh-test-steps">
                {testState.result.steps.map((step, index) => (
                  <div
                    key={`${step.stage}-${step.node ?? 'chain'}-${index}`}
                    className={`ssh-test-step is-${step.status}`}
                  >
                    <span className="ssh-test-step-dot" />
                    <div className="ssh-test-step-main">
                      <div className="ssh-test-step-title">
                        <strong>{STAGE_LABELS[step.stage] ?? step.stage}</strong>
                        {step.node && <Tag>{step.node}</Tag>}
                        {typeof step.duration_ms === 'number' && (
                          <small>{step.duration_ms} ms</small>
                        )}
                      </div>
                      <span>{step.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {testState.result.output && (
              <pre className="code">{testState.result.output}</pre>
            )}
          </Space>
        ) : null}
      </Modal>
    </Space>
  )
}
