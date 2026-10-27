import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Drawer,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  ArrowUpOutlined,
  CheckOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderOpenOutlined,
  FolderOutlined,
} from '@ant-design/icons'

import {
  api,
  type ServerTargetInfo,
  type WorkspaceBrowseInfo,
  type WorkspaceInfo,
} from '../api'

const { Text, Title } = Typography

interface Props {
  open: boolean
  onClose: () => void
  activeWorkspaceId: string | null
  projects: ServerTargetInfo[]
  onChanged: () => void
  onSelectWorkspace: (workspaceId: string) => void
}

function errorDetail(error: unknown) {
  const text = error instanceof Error ? error.message : String(error)
  const start = text.indexOf('{')
  if (start >= 0) {
    try {
      const body = JSON.parse(text.slice(start))
      if (typeof body.detail === 'string') return body.detail
    } catch {
      // 保留原始错误
    }
  }
  return text
}

export function WorkspaceDrawer({
  open,
  onClose,
  activeWorkspaceId,
  projects,
  onChanged,
  onSelectWorkspace,
}: Props) {
  const [items, setItems] = useState<WorkspaceInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [folders, setFolders] = useState<string[]>([])
  const [instructions, setInstructions] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [serverIds, setServerIds] = useState<string[]>([])
  const [serversLoading, setServersLoading] = useState(false)
  const [serversLoaded, setServersLoaded] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerData, setPickerData] = useState<WorkspaceBrowseInfo | null>(null)
  const [pickerLoading, setPickerLoading] = useState(false)
  const serverRequest = useRef(0)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setItems(await api.listWorkspaces())
    } catch (error) {
      console.error(error)
      message.error('工作区加载失败')
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const resetForm = () => {
    serverRequest.current += 1
    setEditingId(null)
    setName('')
    setDescription('')
    setFolders([])
    setInstructions('')
    setEnabled(true)
    setServerIds([])
    setServersLoading(false)
    setServersLoaded(false)
  }

  const startEdit = (workspace: WorkspaceInfo) => {
    setEditingId(workspace.id)
    setName(workspace.name)
    setDescription(workspace.description ?? '')
    setFolders(workspace.folders)
    setInstructions(workspace.instructions ?? '')
    setEnabled(workspace.enabled)
    setServerIds([])
    setServersLoaded(false)
    setServersLoading(true)
    const requestId = serverRequest.current + 1
    serverRequest.current = requestId
    api
      .listProjectResources(workspace.id)
      .then((resources) => {
        if (serverRequest.current !== requestId) return
        setServerIds(
          resources
            .filter((item) => item.resource_type === 'server')
            .map((item) => item.resource_id),
        )
        setServersLoaded(true)
      })
      .catch((error) => {
        if (serverRequest.current !== requestId) return
        console.error(error)
        message.error(`读取空间服务器失败：${errorDetail(error)}`)
      })
      .finally(() => {
        if (serverRequest.current === requestId) setServersLoading(false)
      })
  }

  const syncWorkspaceServers = async (
    workspaceId: string,
    currentIds: string[],
    selectedIds: string[],
  ) => {
    const added = selectedIds.filter((item) => !currentIds.includes(item))
    const removed = currentIds.filter((item) => !selectedIds.includes(item))
    const results = await Promise.allSettled([
      ...added.map((serverId) =>
        api.addProjectResource(workspaceId, { server_id: serverId }),
      ),
      ...removed.map((serverId) =>
        api.removeProjectResource(workspaceId, serverId),
      ),
    ])
    return {
      added: added.length,
      removed: removed.length,
      failed: results.filter((item) => item.status === 'rejected').length,
    }
  }

  const loadBrowse = useCallback(async (path?: string) => {
    setPickerLoading(true)
    try {
      setPickerData(await api.browseWorkspaceFolders(path))
    } catch (error) {
      console.error(error)
      message.error(`读取文件夹失败：${errorDetail(error)}`)
      setPickerData(null)
    } finally {
      setPickerLoading(false)
    }
  }, [])

  const openPicker = () => {
    setPickerOpen(true)
    setPickerData(null)
    void loadBrowse(folders[0] || undefined)
  }

  const chooseCurrentFolder = () => {
    if (!pickerData) return
    setFolders((previous) =>
      previous.includes(pickerData.path)
        ? previous
        : [...previous, pickerData.path],
    )
    setPickerOpen(false)
  }

  const submit = useCallback(async () => {
    if (!name.trim()) {
      message.warning('请填写工作区名称')
      return
    }
    if (folders.length === 0) {
      message.warning('至少关联一个本地文件夹')
      return
    }
    setSaving(true)
    const payload = {
      name: name.trim(),
      description: description.trim() || null,
      folders,
      instructions: instructions.trim() || null,
      enabled,
    }
    try {
      if (editingId) {
        await api.updateWorkspace(editingId, payload)
        if (serversLoaded) {
          const current = await api.listProjectResources(editingId)
          const currentIds = current
            .filter((item) => item.resource_type === 'server')
            .map((item) => item.resource_id)
          const result = await syncWorkspaceServers(
            editingId,
            currentIds,
            serverIds,
          )
          if (result.failed > 0) {
            message.warning(
              `工作区已更新，${result.failed} 台服务器同步失败，请稍后重试`,
            )
          } else {
            message.success('工作区已更新')
          }
        } else {
          message.warning('服务器列表未加载完成，已跳过服务器同步')
        }
        resetForm()
        await load()
        onChanged()
      } else {
        const created = await api.createWorkspace(payload)
        let bound = 0
        let failed = 0
        if (serverIds.length > 0) {
          const results = await Promise.allSettled(
            serverIds.map((serverId) =>
              api.addProjectResource(created.id, { server_id: serverId }),
            ),
          )
          bound = results.filter((item) => item.status === 'fulfilled').length
          failed = results.length - bound
        }
        if (failed > 0) {
          message.warning(`工作区已创建，${failed} 台服务器绑定失败`)
        } else if (bound > 0) {
          message.success(
            `工作区已创建，${bound} 台服务器已加入并开始采集`,
          )
        } else {
          message.success('工作区已创建')
        }
        resetForm()
        await load()
        onChanged()
        onSelectWorkspace(created.id)
        onClose()
      }
    } catch (error) {
      console.error(error)
      message.error(`保存失败：${errorDetail(error)}`)
    } finally {
      setSaving(false)
    }
  }, [
    name,
    description,
    folders,
    instructions,
    enabled,
    serverIds,
    serversLoaded,
    editingId,
    load,
    onChanged,
    onSelectWorkspace,
    onClose,
  ])

  const remove = useCallback(
    async (workspace: WorkspaceInfo) => {
      try {
        await api.deleteWorkspace(workspace.id)
        if (editingId === workspace.id) resetForm()
        await load()
        onChanged()
        if (activeWorkspaceId === workspace.id) onSelectWorkspace('')
        message.success('工作区已归档，数据与会话保留；恢复后可继续检索')
      } catch (error) {
        console.error(error)
        message.error('归档失败')
      }
    },
    [activeWorkspaceId, editingId, load, onChanged, onSelectWorkspace],
  )

  const restore = useCallback(
    async (workspace: WorkspaceInfo) => {
      try {
        await api.restoreWorkspace(workspace.id)
        await load()
        onChanged()
        message.success('工作区已恢复')
      } catch (error) {
        console.error(error)
        message.error('恢复失败')
      }
    },
    [load, onChanged],
  )

  const serverOptions = projects
    .filter((item) => item.enabled !== false && !item.jump_only)
    .map((item) => ({
      value: item.alias,
      label:
        item.name && item.name !== item.alias
          ? `${item.name} · ${item.alias}`
          : item.alias,
    }))
  const knownServers = new Set(serverOptions.map((item) => item.value))
  for (const serverId of serverIds) {
    if (!knownServers.has(serverId)) {
      serverOptions.push({ value: serverId, label: `${serverId}（未启用）` })
    }
  }

  return (
    <Drawer
      title={
        <div className="drawer-title-block">
          <span className="drawer-title-main">工作区</span>
          <span className="drawer-title-sub">
            把本地文件夹关联成工作区，在所属工作区里对话
          </span>
        </div>
      }
      width={820}
      open={open}
      onClose={onClose}
    >
      <div className="workspace-form">
        <Title level={5} style={{ margin: 0 }}>
          {editingId ? '编辑工作区' : '新建工作区'}
        </Title>
        <Input
          placeholder="工作区名称，例如：embykeeper 运维资料"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Input
          placeholder="一句话说明这个工作区里有什么（可选）"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
        <div className="workspace-folder-picker">
          <div className="workspace-folder-selected">
            {folders.length > 0 ? (
              folders.map((folder) => (
                <Tag
                  key={folder}
                  icon={<FolderOpenOutlined />}
                  closable
                  onClose={() =>
                    setFolders((previous) =>
                      previous.filter((item) => item !== folder),
                    )
                  }
                >
                  {folder}
                </Tag>
              ))
            ) : (
              <Text type="secondary">尚未选择文件夹</Text>
            )}
          </div>
          <Button icon={<FolderOpenOutlined />} onClick={openPicker}>
            选择文件夹
          </Button>
        </div>
        <Text type="secondary" className="workspace-hint">
          通过目录选择器添加真实存在的文件夹；Agent 只能通过 workspace 工具访问这些目录。写文件和本地命令会按权限策略请求审批。
        </Text>
        <div className="workspace-server-picker">
          <Select
            mode="multiple"
            allowClear
            loading={serversLoading}
            placeholder="选择这个空间下的服务器（可多选）"
            value={serverIds}
            onChange={(values) => setServerIds(values)}
            options={serverOptions}
            optionFilterProp="label"
            maxTagCount={3}
            notFoundContent="还没有可用服务器，请先在设置里添加"
          />
        </div>
        <Text type="secondary" className="workspace-hint">
          选中的服务器会加入该空间的运维范围，并立即提交一次只读快扫；扫描成功后自动生成服务器 Wiki。之后也可以在「运维 Wiki」中调整。
        </Text>
        <Input.TextArea
          rows={3}
          placeholder="工作区补充说明（可选）：例如优先阅读 README、禁止修改 .env"
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
        />
        <Space>
          <span>
            <Text type="secondary">启用 </Text>
            <Switch checked={enabled} onChange={setEnabled} />
          </span>
          <Button
            type="primary"
            loading={saving}
            disabled={serversLoading}
            onClick={() => void submit()}
          >
            {editingId ? '保存工作区' : '创建工作区'}
          </Button>
          {editingId && <Button onClick={resetForm}>取消编辑</Button>}
        </Space>
      </div>

      <div className="workspace-list-head">
        <Title level={5} style={{ margin: 0 }}>
          已配置工作区（{items.length}）
        </Title>
        <Text type="secondary">切换后只会看到该工作区的会话</Text>
      </div>

      {loading ? (
        <div className="workspace-loading">
          <Spin />
        </div>
      ) : items.length === 0 ? (
        <Empty description="还没有工作区，先关联一个本地文件夹" />
      ) : (
        <div className="workspace-list">
          {items.map((workspace) => {
            const active = workspace.id === activeWorkspaceId
            return (
              <div
                key={workspace.id}
                className={`workspace-card ${active ? 'is-active' : ''}`}
              >
                <div className="workspace-card-head">
                  <div className="workspace-card-title">
                    <span className="workspace-card-icon">
                      <FolderOpenOutlined />
                    </span>
                    <div>
                      <Space wrap size={4}>
                        <Text strong>{workspace.name}</Text>
                        {active && <Tag color="blue">当前工作区</Tag>}
                        {workspace.archived_at && <Tag color="orange">已归档</Tag>}
                        {!workspace.enabled && !workspace.archived_at && (
                          <Tag>已停用</Tag>
                        )}
                        <Tag>{workspace.session_count ?? 0} 个会话</Tag>
                      </Space>
                      <div className="workspace-card-desc">
                        {workspace.description || '暂无说明'}
                      </div>
                    </div>
                  </div>
                  <Space wrap>
                    {workspace.archived_at ? (
                      <Button
                        size="small"
                        type="primary"
                        onClick={() => void restore(workspace)}
                      >
                        恢复
                      </Button>
                    ) : (
                      <>
                        {!active && workspace.enabled && (
                          <Button
                            size="small"
                            icon={<CheckOutlined />}
                            onClick={() => onSelectWorkspace(workspace.id)}
                          >
                            切换
                          </Button>
                        )}
                        <Button
                          size="small"
                          icon={<EditOutlined />}
                          onClick={() => startEdit(workspace)}
                        >
                          编辑
                        </Button>
                        <Popconfirm
                          title="归档工作区"
                          description="会话、知识文档和项目记忆都会保留，但停止参与检索；可随时恢复。"
                          okText="归档"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void remove(workspace)}
                        >
                          <Button size="small" danger icon={<DeleteOutlined />}>
                            归档
                          </Button>
                        </Popconfirm>
                      </>
                    )}
                  </Space>
                </div>
                <div className="workspace-folders">
                  {workspace.folders.map((folder) => (
                    <Tag key={folder} icon={<FolderOpenOutlined />}>
                      {folder}
                    </Tag>
                  ))}
                </div>
                {workspace.instructions && (
                  <div className="workspace-instructions">
                    {workspace.instructions}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      <Modal
        open={pickerOpen}
        title="选择文件夹"
        width={720}
        zIndex={1200}
        destroyOnHidden
        onCancel={() => setPickerOpen(false)}
        footer={[
          <Button key="cancel" onClick={() => setPickerOpen(false)}>
            取消
          </Button>,
          <Button
            key="select"
            type="primary"
            disabled={!pickerData}
            onClick={chooseCurrentFolder}
          >
            选择此文件夹
          </Button>,
        ]}
      >
        <div className="folder-picker-toolbar">
          <Button
            icon={<ArrowUpOutlined />}
            disabled={!pickerData?.parent}
            onClick={() =>
              pickerData?.parent && void loadBrowse(pickerData.parent)
            }
          >
            上一级
          </Button>
          <div className="folder-picker-path" title={pickerData?.path}>
            {pickerData?.path || '正在读取…'}
          </div>
        </div>
        <div className="folder-picker-shortcuts">
          {pickerData?.shortcuts.map((shortcut) => (
            <Button
              key={shortcut.path}
              size="small"
              type="text"
              onClick={() => void loadBrowse(shortcut.path)}
            >
              {shortcut.label}
            </Button>
          ))}
        </div>
        {pickerLoading ? (
          <div className="folder-picker-loading">
            <Spin />
          </div>
        ) : pickerData ? (
          <div className="folder-picker-list">
            {pickerData.entries.length === 0 ? (
              <Empty description="当前目录没有子文件夹" />
            ) : (
              pickerData.entries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className={`folder-picker-entry ${
                    entry.hidden ? 'is-hidden' : ''
                  }`}
                  onClick={() => void loadBrowse(entry.path)}
                >
                  <FolderOutlined />
                  <span>{entry.name}</span>
                </button>
              ))
            )}
          </div>
        ) : (
          <Empty description="无法读取目录" />
        )}
        <div className="folder-picker-hint">
          进入目标文件夹后点击“选择此文件夹”；可重复选择多个文件夹。
        </div>
      </Modal>
    </Drawer>
  )
}
