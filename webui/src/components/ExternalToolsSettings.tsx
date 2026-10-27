import { useEffect, useMemo, useState } from 'react'
import { Button, Input, Modal, Select, Space, Spin, Tag, Tooltip, message } from 'antd'
import {
  ApiOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  ReloadOutlined,
  SaveOutlined,
  ToolOutlined,
} from '@ant-design/icons'

import {
  api,
  type ExternalToolCategory,
  type ExternalToolDefinition,
  type ExternalToolPreset,
  type ExternalToolsConfig,
} from '../api'
import { SettingsList, SettingsPanel, SettingsRow } from './settings/shared'

const CATEGORY_META: Record<
  ExternalToolCategory,
  { label: string; description: string; placeholders: string }
> = {
  terminal: {
    label: 'SSH 终端',
    description: '从当前会话环境打开 SSH 连接',
    placeholders: '{ssh_argv} 或 {host} {user} {port} {ssh_destination}',
  },
  sftp: {
    label: 'SFTP 客户端',
    description: '从当前会话环境打开文件传输连接',
    placeholders: '{sftp_url} 或 {host} {user} {port}',
  },
  editor: {
    label: '目录与编辑器',
    description: '打开当前工作区的本地目录',
    placeholders: '{path}',
  },
}

const CATEGORIES: ExternalToolCategory[] = ['terminal', 'sftp', 'editor']

function cloneTools(tools: ExternalToolDefinition[]): ExternalToolDefinition[] {
  return tools.map((tool) => ({ ...tool, argv_template: [...tool.argv_template] }))
}

export function ExternalToolsSettings({ onChanged }: { onChanged: () => void }) {
  const [config, setConfig] = useState<ExternalToolsConfig | null>(null)
  const [presets, setPresets] = useState<ExternalToolPreset[]>([])
  const [draft, setDraft] = useState<ExternalToolDefinition[]>([])
  const [defaults, setDefaults] = useState<
    Record<ExternalToolCategory, string>
  >({ terminal: '', sftp: '', editor: '' })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [pickingId, setPickingId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)

  const load = async () => {
    setLoading(true)
    try {
      const [nextConfig, presetResult] = await Promise.all([
        api.getExternalToolsConfig(),
        api.listExternalToolPresets(),
      ])
      setConfig(nextConfig)
      setPresets(presetResult.presets)
      setDraft(cloneTools(nextConfig.tools))
      setDefaults({ ...nextConfig.defaults })
    } catch (error) {
      message.error(`读取外部工具配置失败：${String(error)}`)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const presetById = useMemo(
    () => new Map(presets.map((preset) => [preset.id, preset])),
    [presets],
  )

  const updateTool = (
    toolId: string,
    patch: Partial<ExternalToolDefinition>,
  ) => {
    setDraft((items) =>
      items.map((item) => (item.id === toolId ? { ...item, ...patch } : item)),
    )
  }

  const pickPath = async (toolId: string) => {
    setPickingId(toolId)
    try {
      const result = await api.selectExternalToolPath()
      if (result.path) {
        updateTool(toolId, { executable_path: result.path })
        message.success(`已选择：${result.path}`)
      }
    } catch (error) {
      message.error(`打开文件选择器失败：${String(error)}`)
    } finally {
      setPickingId(null)
    }
  }

  const addTool = (category: ExternalToolCategory) => {
    const id = `custom-${crypto.randomUUID()}`
    setDraft((items) => [
      ...items,
      {
        id,
        name: `自定义${CATEGORY_META[category].label}`,
        category,
        preset_id: null,
        executable_path: '',
        argv_template: [
          category === 'terminal'
            ? '{ssh_argv}'
            : category === 'sftp'
              ? '{sftp_url}'
              : '{path}',
        ],
      },
    ])
    setEditingId(id)
  }

  const save = async () => {
    setSaving(true)
    try {
      const next = await api.saveExternalToolsConfig({
        tools: draft.map((tool) => ({ ...tool, argv_template: tool.argv_template.filter((arg) => arg.length > 0) })),
        defaults,
      })
      setConfig(next)
      setDraft(cloneTools(next.tools))
      setDefaults({ ...next.defaults })
      onChanged()
      message.success('外部工具配置已保存')
    } catch (error) {
      message.error(`保存失败：${String(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const editingTool = editingId
    ? draft.find((tool) => tool.id === editingId) ?? null
    : null
  const editingMeta = editingTool ? CATEGORY_META[editingTool.category] : null
  const editingIsDefault = editingTool
    ? defaults[editingTool.category] === editingTool.id
    : false

  const removeEditingTool = () => {
    if (!editingTool || editingTool.preset_id || editingIsDefault) return
    setDraft((items) => items.filter((item) => item.id !== editingTool.id))
    setEditingId(null)
  }

  if (loading) {
    return (
      <div className="settings-section-loading">
        <Spin />
      </div>
    )
  }

  return (
    <>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {CATEGORIES.map((category) => {
          const meta = CATEGORY_META[category]
          const tools = draft.filter((tool) => tool.category === category)
          return (
            <SettingsPanel
              key={category}
              icon={
                category === 'editor' ? <FolderOpenOutlined /> : <ApiOutlined />
              }
              title={meta.label}
              description={meta.description}
            >
              <SettingsList>
                <SettingsRow
                  icon={<ApiOutlined />}
                  title="默认打开方式"
                  description="从当前会话启动时默认使用的应用。"
                  control={
                    <Select
                      aria-label={`${meta.label}默认打开方式`}
                      style={{ width: 180 }}
                      value={defaults[category]}
                      options={tools.map((tool) => ({
                        value: tool.id,
                        label: tool.name,
                      }))}
                      onChange={(value) =>
                        setDefaults((current) => ({
                          ...current,
                          [category]: value,
                        }))
                      }
                    />
                  }
                />
                {tools.map((tool) => {
                  const preset = tool.preset_id
                    ? presetById.get(tool.preset_id)
                    : undefined
                  const available = Boolean(config?.tool_availability[tool.id])
                  const isDefault = defaults[category] === tool.id
                  const hint =
                    preset?.available && preset.detected_path
                      ? `检测到：${preset.detected_path}`
                      : tool.executable_path || '未填写应用路径'
                  return (
                    <SettingsRow
                      key={tool.id}
                      icon={<ToolOutlined />}
                      title={
                        <Space size={6} wrap>
                          <span>{tool.name}</span>
                          {isDefault && <Tag color="blue">默认</Tag>}
                          <Tag
                            color={available ? 'green' : 'default'}
                            icon={
                              available ? <CheckCircleOutlined /> : undefined
                            }
                          >
                            {available ? '路径有效' : '未检测到'}
                          </Tag>
                        </Space>
                      }
                      description={hint}
                      control={
                        <Button
                          size="small"
                          icon={<EditOutlined />}
                          onClick={() => setEditingId(tool.id)}
                        >
                          编辑
                        </Button>
                      }
                    />
                  )
                })}
                <SettingsRow
                  icon={<PlusOutlined />}
                  title="添加自定义工具"
                  description="为当前分类添加一个自定义应用或脚本。"
                  control={
                    <Button size="small" onClick={() => addTool(category)}>
                      添加
                    </Button>
                  }
                />
              </SettingsList>
            </SettingsPanel>
          )
        })}

        <div className="settings-sticky-actions">
          <Button icon={<ReloadOutlined />} onClick={() => void load()}>
            恢复已保存配置
          </Button>
          <Button
            type="primary"
            icon={<SaveOutlined />}
            loading={saving}
            onClick={() => void save()}
          >
            保存外部工具
          </Button>
        </div>
      </Space>

      <Modal
        title={editingTool ? `编辑 ${editingTool.name}` : '编辑外部工具'}
        open={Boolean(editingTool)}
        onCancel={() => setEditingId(null)}
        footer={
          editingTool ? (
            <div className="external-tool-modal-footer">
              {!editingTool.preset_id && !editingIsDefault ? (
                <Button
                  danger
                  type="text"
                  icon={<DeleteOutlined />}
                  onClick={removeEditingTool}
                >
                  移除
                </Button>
              ) : (
                <span />
              )}
              <Button type="primary" onClick={() => setEditingId(null)}>
                完成
              </Button>
            </div>
          ) : null
        }
      >
        {editingTool && editingMeta && (
          <div className="external-tool-editor">
            {!editingTool.preset_id && (
              <label className="external-tool-field">
                <span>工具名称</span>
                <Input
                  value={editingTool.name}
                  placeholder="工具名称"
                  onChange={(event) =>
                    updateTool(editingTool.id, { name: event.target.value })
                  }
                />
              </label>
            )}
            <label className="external-tool-field">
              <span>应用 / 可执行文件路径</span>
              <Space.Compact style={{ width: '100%' }}>
                <Input
                  value={editingTool.executable_path}
                  placeholder="/Applications/Example.app"
                  onChange={(event) =>
                    updateTool(editingTool.id, {
                      executable_path: event.target.value,
                    })
                  }
                />
                <Tooltip title="在文件管理器中选取">
                  <Button
                    aria-label="在文件管理器中选取"
                    icon={<FolderOpenOutlined />}
                    loading={pickingId === editingTool.id}
                    onClick={() => void pickPath(editingTool.id)}
                  />
                </Tooltip>
              </Space.Compact>
            </label>
            <label className="external-tool-field">
              <span>启动参数（每行一个）</span>
              <Input.TextArea
                autoSize={{ minRows: 2, maxRows: 6 }}
                value={editingTool.argv_template.join('\n')}
                onChange={(event) =>
                  updateTool(editingTool.id, {
                    argv_template: event.target.value.split('\n'),
                  })
                }
              />
              <small>可用占位符：{editingMeta.placeholders}</small>
            </label>
          </div>
        )}
      </Modal>
    </>
  )
}
