import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Empty,
  Input,
  Modal,
  Select,
  Spin,
  Switch,
  Tag,
  message,
} from 'antd'
import {
  ArrowUpOutlined,
  CheckOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  LoadingOutlined,
} from '@ant-design/icons'

import {
  api,
  type ServerTargetInfo,
  type WorkspaceBrowseInfo,
  type WorkspaceInfo,
} from '../api'
import { isRemoteConnection } from '../api/client'
import {
  WORKSPACE_COLORS,
  WORKSPACE_ICONS,
  resolveWorkspaceColor,
  resolveWorkspaceIcon,
} from '../app/workspaceIcons'

interface Props {
  open: boolean
  workspace: WorkspaceInfo | null
  projects: ServerTargetInfo[]
  onClose: () => void
  onSaved: (workspace: WorkspaceInfo, created: boolean) => void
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

export function WorkspaceModal({
  open,
  workspace,
  projects,
  onClose,
  onSaved,
}: Props) {
  const editing = Boolean(workspace)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [instructions, setInstructions] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [folders, setFolders] = useState<string[]>([])
  const [icon, setIcon] = useState(WORKSPACE_ICONS[0].key)
  const [color, setColor] = useState(WORKSPACE_COLORS[0])
  const [indexEnabled, setIndexEnabled] = useState(true)
  const [serverIds, setServerIds] = useState<string[]>([])
  const [serversLoading, setServersLoading] = useState(false)
  const [serversLoaded, setServersLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [nativePicking, setNativePicking] = useState(false)
  const [pickerData, setPickerData] = useState<WorkspaceBrowseInfo | null>(null)
  const [pickerLoading, setPickerLoading] = useState(false)
  const serverRequest = useRef(0)

  useEffect(() => {
    if (!open) return
    serverRequest.current += 1
    if (workspace) {
      setName(workspace.name)
      setDescription(workspace.description ?? '')
      setInstructions(workspace.instructions ?? '')
      setAdvancedOpen(false)
      setFolders(workspace.folders)
      setIcon(workspace.icon || WORKSPACE_ICONS[0].key)
      setColor(resolveWorkspaceColor(workspace.color))
      setIndexEnabled(workspace.index_enabled !== false)
      setServerIds([])
      setServersLoaded(false)
      setServersLoading(true)
      const requestId = serverRequest.current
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
          message.error(`读取工作区服务器失败：${errorDetail(error)}`)
        })
        .finally(() => {
          if (serverRequest.current === requestId) setServersLoading(false)
        })
    } else {
      setName('')
      setDescription('')
      setInstructions('')
      setAdvancedOpen(false)
      setFolders([])
      setIcon(WORKSPACE_ICONS[0].key)
      setColor(WORKSPACE_COLORS[0])
      setIndexEnabled(true)
      setServerIds([])
      setServersLoading(false)
      setServersLoaded(false)
    }
  }, [open, workspace])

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

  const addFolders = (paths: string[]) => {
    setFolders((previous) => {
      const next = [...previous]
      for (const path of paths) {
        if (!next.includes(path)) next.push(path)
      }
      if (next.length > 12) {
        message.warning('一个工作区最多关联 12 个文件夹')
        return next.slice(0, 12)
      }
      return next
    })
  }

  const openNativePicker = async () => {
    // 远程模式下系统对话框会在服务器上弹出（容器里通常不可用），直接走服务端目录浏览。
    if (isRemoteConnection()) {
      openPicker()
      return
    }
    if (nativePicking) return
    setNativePicking(true)
    try {
      const result = await api.pickWorkspaceFolders()
      if (result.paths.length > 0) addFolders(result.paths)
    } catch (error) {
      console.error(error)
      message.warning(`无法打开系统文件夹选择器：${errorDetail(error)}`)
      openPicker()
    } finally {
      setNativePicking(false)
    }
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

  const syncServers = async (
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
      instructions: instructions.trim() || null,
      folders,
      icon,
      color,
      index_enabled: indexEnabled,
    }
    try {
      if (workspace) {
        const updated = await api.updateWorkspace(workspace.id, payload)
        if (serversLoaded) {
          const current = await api.listProjectResources(workspace.id)
          const currentIds = current
            .filter((item) => item.resource_type === 'server')
            .map((item) => item.resource_id)
          const result = await syncServers(workspace.id, currentIds, serverIds)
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
        onSaved(updated, false)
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
          message.success(`工作区已创建，${bound} 台服务器已加入并开始采集`)
        } else {
          message.success('工作区已创建')
        }
        onSaved(created, true)
      }
      onClose()
    } catch (error) {
      console.error(error)
      message.error(`保存失败：${errorDetail(error)}`)
    } finally {
      setSaving(false)
    }
  }, [
    color,
    description,
    folders,
    icon,
    indexEnabled,
    instructions,
    name,
    onClose,
    onSaved,
    serverIds,
    serversLoaded,
    workspace,
  ])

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
    <>
      <Modal
        open={open}
        title={editing ? '编辑工作区' : '新建工作区'}
        width={620}
        destroyOnHidden
        onCancel={onClose}
        footer={[
          <Button key="cancel" onClick={onClose}>
            取消
          </Button>,
          <Button
            key="submit"
            type="primary"
            loading={saving}
            disabled={!name.trim() || folders.length === 0 || serversLoading}
            onClick={() => void submit()}
          >
            {editing ? '保存' : '创建'}
          </Button>,
        ]}
      >
        <div className="workspace-modal-form">
          <label className="workspace-modal-label">源文件夹</label>
          <div
            className={`workspace-folder-dropzone${
              nativePicking ? ' is-picking' : ''
            }`}
            role="button"
            tabIndex={0}
            aria-busy={nativePicking}
            onClick={() =>
              isRemoteConnection() ? openPicker() : void openNativePicker()
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                if (isRemoteConnection()) openPicker()
                else void openNativePicker()
              }
            }}
          >
            {folders.length > 0 ? (
              <div className="workspace-folder-chips">
                {folders.map((folder) => (
                  <Tag
                    key={folder}
                    icon={<FolderOpenOutlined />}
                    closable
                    onClose={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      setFolders((previous) =>
                        previous.filter((item) => item !== folder),
                      )
                    }}
                  >
                    {folder}
                  </Tag>
                ))}
                <span className="workspace-folder-add">
                  {nativePicking ? '正在打开…' : '添加文件夹'}
                </span>
              </div>
            ) : (
              <div className="workspace-folder-empty">
                {nativePicking ? (
                  <LoadingOutlined spin />
                ) : (
                  <FolderOpenOutlined />
                )}
                <span>
                  {nativePicking
                    ? '正在打开系统文件夹选择器…'
                    : isRemoteConnection()
                      ? '点击选择服务器上的文件夹'
                      : '点击添加可读写文件夹'}
                </span>
              </div>
            )}
          </div>
          <div className="workspace-folder-hint">
            {isRemoteConnection() ? (
              '工作区文件夹位于服务器上，点击上方浏览服务器目录。'
            ) : (
              <>
                默认打开系统文件夹选择器
                <button
                  type="button"
                  className="workspace-folder-link"
                  disabled={nativePicking}
                  onClick={openPicker}
                >
                  使用内置目录选择
                </button>
              </>
            )}
          </div>

          <label className="workspace-modal-label">工作区名称</label>
          <Input
            placeholder="输入名称…"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onPressEnter={() => void submit()}
          />

          <label className="workspace-modal-label">工作区图标</label>
          <div className="workspace-icon-grid">
            {WORKSPACE_ICONS.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`workspace-icon-option${
                  item.key === icon ? ' is-selected' : ''
                }`}
                title={item.label}
                aria-label={item.label}
                aria-pressed={item.key === icon}
                onClick={() => setIcon(item.key)}
              >
                {item.icon}
              </button>
            ))}
          </div>

          <label className="workspace-modal-label">工作区颜色</label>
          <div className="workspace-color-row">
            {WORKSPACE_COLORS.map((value) => (
              <button
                key={value}
                type="button"
                className={`workspace-color-dot${
                  value === color ? ' is-selected' : ''
                }`}
                style={{ background: value }}
                aria-label={`颜色 ${value}`}
                aria-pressed={value === color}
                onClick={() => setColor(value)}
              >
                {value === color && <CheckOutlined />}
              </button>
            ))}
          </div>

          <div className="workspace-index-row">
            <div>
              <div className="workspace-modal-label is-inline">工作区索引</div>
              <div className="workspace-modal-hint">
                建立工作区索引可增强上下文理解能力，从而提升智能体回复准确性。
              </div>
            </div>
            <Switch checked={indexEnabled} onChange={setIndexEnabled} />
          </div>

          <label className="workspace-modal-label">服务器</label>
          <Select
            mode="multiple"
            allowClear
            loading={serversLoading}
            placeholder="选择这个工作区下的服务器（可多选）"
            value={serverIds}
            onChange={(values) => setServerIds(values)}
            options={serverOptions}
            optionFilterProp="label"
            maxTagCount={3}
            notFoundContent="还没有可用服务器，请先在设置里添加"
          />
          <div className="workspace-modal-hint">
            选中的服务器会加入该工作区的运维范围，并提交一次只读快扫；扫描成功后自动生成服务器 Wiki。
          </div>

          <button
            type="button"
            className="workspace-advanced-toggle"
            onClick={() => setAdvancedOpen((value) => !value)}
          >
            {advancedOpen ? '收起高级设置' : '高级设置（说明 / 补充提示）'}
          </button>
          {advancedOpen && (
            <>
              <Input
                placeholder="一句话说明这个工作区里有什么（可选）"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              <Input.TextArea
                rows={3}
                placeholder="补充提示（可选）：例如优先阅读 README、禁止修改 .env"
                value={instructions}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </>
          )}
        </div>
      </Modal>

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
    </>
  )
}
