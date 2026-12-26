import { useEffect, useMemo, useState } from 'react'
import { Button, Dropdown, Input, Modal, Tag, Tooltip, message } from 'antd'
import {
  CloudServerOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DownloadOutlined,
  EditOutlined,
  ImportOutlined,
  MoreOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SearchOutlined,
  SyncOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'

import { api, type ServerTargetInfo } from '../../api'
import { isRemoteConnection } from '../../api/client'
import { HoverScrollArea } from '../HoverScrollArea'
import {
  SettingsEmpty,
  SettingsPanel,
  errorText,
  formatTestedAt,
  serverCardDetail,
} from './shared'
import { useSettingsController, type SettingsController } from './useSettingsController'

function serverStatus(target: ServerTargetInfo) {
  if (target.last_test_ok === true) return { label: '在线', className: 'is-ok' }
  if (target.last_test_ok === false) return { label: '离线', className: 'is-error' }
  return { label: '未检测', className: '' }
}

function compatLabel(mode: ServerTargetInfo['compat_mode']) {
  if (mode === 'tssh') return 'tssh'
  if (mode === 'native_tssh') return '原生 + tssh'
  return '原生 SSH'
}

export function ServersSection({ c }: { c: SettingsController }) {
  const {
    servers,
    otpCredentials,
    testingServerId,
    connectingServerId,
    testingAllServers,
    visibleServers,
    setGroupFilter,
    setConnectionTab,
    reloadAfterChange,
    openServerModal,
    testServer,
    testAllServers,
    launchConnect,
    copyConnectCommand,
    downloadConnectScript,
    startRecording,
    openSshImport,
  } = c
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  const filteredServers = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return visibleServers
    return visibleServers.filter((target) =>
      `${target.alias}${target.name}${target.address || ''}${target.group_name || ''}`
        .toLowerCase()
        .includes(keyword),
    )
  }, [visibleServers, query])

  const groups = useMemo(() => {
    const map = new Map<string, ServerTargetInfo[]>()
    filteredServers.forEach((target) => {
      const key = target.group_name || '未分组'
      const list = map.get(key)
      if (list) list.push(target)
      else map.set(key, [target])
    })
    return Array.from(map.entries())
  }, [filteredServers])

  useEffect(() => {
    if (!visibleServers.length) {
      setSelectedId(null)
      return
    }
    if (!visibleServers.some((target) => target.id === selectedId)) {
      setSelectedId(visibleServers[0].id)
    }
  }, [visibleServers, selectedId])

  const selected =
    visibleServers.find((target) => target.id === selectedId) ??
    filteredServers[0] ??
    visibleServers[0] ??
    null

  const confirmDelete = (target: ServerTargetInfo) => {
    Modal.confirm({
      title: `删除服务器「${target.alias}」？`,
      content: '删除后智能体将不能再操作该主机。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await api.deleteServerTarget(target.id)
          message.success('已删除')
          await reloadAfterChange()
        } catch (error) {
          message.error(`删除失败：${errorText(error)}`)
        }
      },
    })
  }

  if (!servers.length) {
    return (
      <SettingsPanel
        icon={<CloudServerOutlined />}
        title="SSH 主机"
        description="只有加入白名单的主机才能被运维工具访问，对话中的环境选择也复用这里的别名。"
      >
        <SettingsEmpty
          icon={<CloudServerOutlined />}
          title="还没有授权服务器"
          description="添加 SSH 目标后，诊断、日志检索和受控命令才能访问对应主机。"
          action={
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => openServerModal()}
            >
              添加服务器
            </Button>
          }
        />
      </SettingsPanel>
    )
  }

  if (!visibleServers.length) {
    return (
      <div className="settings-empty">
        <div className="settings-empty-icon">
          <CloudServerOutlined />
        </div>
        <div className="settings-empty-title">当前分组下没有目标服务器</div>
        <div className="settings-empty-desc">
          分组只影响列表展示，可以清除筛选查看全部服务器。
        </div>
        <div className="settings-empty-action">
          <Button onClick={() => setGroupFilter(null)}>显示全部</Button>
        </div>
      </div>
    )
  }

  const status = selected ? serverStatus(selected) : null
  const detail = selected ? serverCardDetail(selected) : null
  const otp = selected?.otp_credential_id
    ? otpCredentials.find((item) => item.id === selected.otp_credential_id)
    : null
  const chainNodes = selected?.default_connection?.nodes ?? []
  const connectionTag = selected?.default_connection
    ? '经链路'
    : selected?.compat_mode === 'native_tssh'
      ? 'tssh'
      : '直连'
  const statusColor =
    status?.className === 'is-ok'
      ? 'var(--success-text)'
      : status?.className === 'is-error'
        ? 'var(--danger-text)'
        : 'var(--text-muted)'

  const menuItems = selected
    ? [
        { key: 'copy', icon: <CopyOutlined />, label: '复制连接命令' },
        { key: 'script', icon: <DownloadOutlined />, label: '下载连接脚本' },
        ...(selected.compat_mode === 'native_tssh' && !isRemoteConnection()
          ? [
              { type: 'divider' as const },
              {
                key: 'record',
                icon: <VideoCameraOutlined />,
                label: '录制登录交互',
              },
            ]
          : []),
        { type: 'divider' as const },
        {
          key: 'delete',
          icon: <DeleteOutlined />,
          label: '删除服务器',
          danger: true,
        },
      ]
    : []

  return (
    <>
      <div className="settings-workbench-toolbar">
        <Button icon={<ImportOutlined />} onClick={openSshImport}>
          从 SSH 导入
        </Button>
        <Button
          icon={<SyncOutlined />}
          loading={testingAllServers}
          onClick={() => void testAllServers()}
        >
          批量检测
        </Button>
        <Button
          type="primary"
          icon={<PlusOutlined />}
          onClick={() => openServerModal()}
        >
          添加服务器
        </Button>
      </div>

      <div className="settings-workbench">
        <aside className="settings-list-pane">
          <div className="settings-list-head">
            <Input
              allowClear
              aria-label="搜索服务器"
              className="settings-list-search"
              placeholder="搜索主机、地址或分组"
              prefix={<SearchOutlined />}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Tooltip title="添加服务器">
              <Button
                type="text"
                className="settings-list-add"
                aria-label="添加服务器"
                icon={<PlusOutlined />}
                onClick={() => openServerModal()}
              />
            </Tooltip>
          </div>
          <HoverScrollArea className="settings-list-scroll">
            {groups.map(([groupName, items]) => (
              <div key={groupName}>
                <div className="settings-list-label">
                  <span>{groupName}</span>
                  <span>{items.length}</span>
                </div>
                {items.map((target) => {
                  const itemStatus = serverStatus(target)
                  const addressLine =
                    target.address ||
                    target.resolved_ssh?.hostname ||
                    (target.config_alias && target.config_alias !== target.alias
                      ? target.config_alias
                      : 'SSH 配置')
                  return (
                    <button
                      key={target.id}
                      type="button"
                      className={`settings-list-item ${
                        selected?.id === target.id ? 'active' : ''
                      }`}
                      onClick={() => setSelectedId(target.id)}
                    >
                      <span className="settings-list-icon">
                        <CloudServerOutlined />
                      </span>
                      <span className="settings-list-main">
                        <b>
                          {target.alias}
                          {!target.enabled && <Tag>停用</Tag>}
                        </b>
                        <small className="mono">{addressLine}</small>
                        <small>{serverCardDetail(target).connection}</small>
                      </span>
                      <span className={`settings-list-status ${itemStatus.className}`} />
                    </button>
                  )
                })}
              </div>
            ))}
            {filteredServers.length === 0 && (
              <div className="settings-detail-empty" style={{ minHeight: 180 }}>
                <b>没有匹配的服务器</b>
                <p>换一个关键词，或清空搜索。</p>
              </div>
            )}
          </HoverScrollArea>
          <div className="settings-list-foot">
            <span>
              共 {visibleServers.length} 台 · 在线{' '}
              {visibleServers.filter((target) => target.last_test_ok === true).length}
            </span>
            <span>{groups.length} 个分组</span>
          </div>
        </aside>

        <section className="settings-detail-pane">
          {selected && detail && status ? (
            <>
              <div className="settings-detail-head">
                <span className="settings-detail-icon">
                  <CloudServerOutlined />
                </span>
                <div className="settings-detail-title">
                  <h2>
                    {selected.alias}
                    {selected.group_name && <Tag>{selected.group_name}</Tag>}
                    <Tag>{connectionTag}</Tag>
                    {!selected.enabled && <Tag>未启用</Tag>}
                    {otp && <Tag color="gold">TOTP</Tag>}
                  </h2>
                  <p>
                    {detail.address} ·{' '}
                    <span style={{ color: statusColor }}>{status.label}</span>
                    {selected.last_tested_at
                      ? ` · 最近 ${formatTestedAt(selected.last_tested_at)}`
                      : ''}
                  </p>
                </div>
                <div className="settings-detail-actions">
                  <Button
                    icon={<DesktopOutlined />}
                    loading={connectingServerId === selected.id}
                    onClick={() => void launchConnect(selected)}
                  >
                    打开终端
                  </Button>
                  <Button
                    icon={<PlayCircleOutlined />}
                    loading={testingServerId === selected.id}
                    onClick={() => void testServer(selected)}
                  >
                    测试
                  </Button>
                  <Button onClick={() => openServerModal(selected)}>编辑</Button>
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: menuItems,
                      onClick: ({ key }) => {
                        if (key === 'copy') void copyConnectCommand(selected)
                        else if (key === 'script') void downloadConnectScript(selected)
                        else if (key === 'record') startRecording(selected)
                        else if (key === 'delete') confirmDelete(selected)
                      },
                    }}
                  >
                    <Button
                      type="text"
                      aria-label="更多操作"
                      icon={<MoreOutlined />}
                    />
                  </Dropdown>
                </div>
              </div>

              <div className="settings-detail-body">
                <div className="settings-detail-section">
                  <div className="settings-detail-section-head">
                    <b>连接</b>
                    <span>
                      {selected.last_tested_at
                        ? `最近检测 ${formatTestedAt(selected.last_tested_at)}`
                        : '尚未检测'}
                    </span>
                  </div>
                  <div className="settings-kv-grid">
                    <div className="settings-kv-row">
                      <span>主机</span>
                      <b className="mono">
                        {selected.address ||
                          selected.resolved_ssh?.hostname ||
                          selected.config_alias ||
                          '—'}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>端口</span>
                      <b className="mono">
                        {selected.ssh_port || selected.resolved_ssh?.port || 22}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>用户</span>
                      <b className="mono">
                        {selected.ssh_user || selected.resolved_ssh?.user || '—'}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>认证</span>
                      <b className="sans" title={detail.authLine}>
                        {detail.authLine}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>连接方式</span>
                      <b className="sans" title={detail.connection}>
                        {detail.connection}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>兼容模式</span>
                      <b className="sans">{compatLabel(selected.compat_mode)}</b>
                    </div>
                  </div>
                  {selected.last_test_error && (
                    <div
                      className="settings-detail-note"
                      style={{ color: 'var(--danger-text)' }}
                    >
                      {selected.last_test_error}
                    </div>
                  )}
                </div>

                <div className="settings-detail-section">
                  <div className="settings-detail-section-head">
                    <b>连接链路</b>
                    <Button
                      size="small"
                      onClick={() => setConnectionTab('nodes')}
                    >
                      管理节点
                    </Button>
                  </div>
                  <div className="settings-chain">
                    {chainNodes.map((node) => (
                      <span
                        key={node.id}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                      >
                        <span className="settings-chain-node">{node.name}</span>
                        <span className="settings-chain-arrow">→</span>
                      </span>
                    ))}
                    {!chainNodes.length && selected.compat_mode === 'native_tssh' && (
                      <>
                        <span className="settings-chain-node">本机 tssh 配置</span>
                        <span className="settings-chain-arrow">→</span>
                      </>
                    )}
                    <span className="settings-chain-node is-target">{selected.address || selected.alias}</span>
                  </div>
                  <div className="settings-detail-note">
                    {selected.default_connection
                      ? `${selected.default_connection.summary}。链路节点与口令在「接入节点」中维护。`
                      : selected.compat_mode === 'native_tssh'
                        ? '通过本机 tssh 配置连接；如需跳板，请在「连接链路」中配置。'
                        : '直连；如需跳板或堡垒机，请在「连接链路」中配置。'}
                  </div>
                </div>

                <div className="settings-detail-section">
                  <div className="settings-detail-section-head">
                    <b>归属与权限</b>
                    <span>影响任务上下文</span>
                  </div>
                  <div className="settings-kv-grid">
                    <div className="settings-kv-row">
                      <span>工作区</span>
                      <b className="sans">{selected.group_name || '未分组'}</b>
                    </div>
                    <div className="settings-kv-row">
                      <span>说明</span>
                      <b className="sans" title={selected.description || ''}>
                        {selected.description || '—'}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>可重启服务</span>
                      <b className="sans" title={detail.restart}>
                        {detail.restart}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>读取范围</span>
                      <b
                        className="sans"
                        title={selected.read_roots.join('、') || '未限制'}
                      >
                        {selected.read_roots.length
                          ? selected.read_roots.join('、')
                          : '未限制'}
                      </b>
                    </div>
                    <div className="settings-kv-row">
                      <span>动态口令</span>
                      <b className="sans">{otp?.name || '未关联'}</b>
                    </div>
                    <div className="settings-kv-row">
                      <span>交互流程</span>
                      <b className="sans">
                        {selected.interaction_profile_name || '—'}
                      </b>
                    </div>
                  </div>
                </div>
              </div>

              <div className="settings-detail-foot">
                <span>
                  {selected.updated_at
                    ? `更新于 ${formatTestedAt(selected.updated_at)}`
                    : '配置保存后立即生效'}
                </span>
                <span>{selected.default_connection ? '经链路连接' : '直连'}</span>
              </div>
            </>
          ) : (
            <div className="settings-detail-empty">
              <CloudServerOutlined />
              <b>选择一个服务器</b>
              <p>从左侧选择主机，查看连接、链路与权限。</p>
            </div>
          )}
        </section>
      </div>
    </>
  )
}
