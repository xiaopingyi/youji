import { useEffect, useMemo, useState } from 'react'
import { Button, Input, Select, Space, Spin, Tag, Tooltip, message } from 'antd'
import {
  ApiOutlined,
  CheckCircleOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  DeleteOutlined,
  ReloadOutlined,
  SaveOutlined,
} from '@ant-design/icons'

import {
  api,
  type ExternalToolCategory,
  type ExternalToolDefinition,
  type ExternalToolPreset,
  type ExternalToolsConfig,
} from '../api'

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

  if (loading) {
    return (
      <div className="settings-section-loading">
        <Spin />
      </div>
    )
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {CATEGORIES.map((category) => {
        const meta = CATEGORY_META[category]
        const tools = draft.filter((tool) => tool.category === category)
        return (
          <section className="settings-panel" key={category}>
            <div className="settings-panel-head">
              <span className="settings-panel-icon">
                {category === 'editor' ? <FolderOpenOutlined /> : <ApiOutlined />}
              </span>
              <div className="settings-panel-heading">
                <div className="settings-panel-title">{meta.label}</div>
                <div className="settings-panel-desc">{meta.description}</div>
              </div>
              <div className="settings-panel-extra external-default-select">
                <span>默认打开方式</span>
                <Select
                  value={defaults[category]}
                  options={tools.map((tool) => ({
                    value: tool.id,
                    label: tool.name,
                  }))}
                  onChange={(value) =>
                    setDefaults((current) => ({ ...current, [category]: value }))
                  }
                />
              </div>
            </div>
            <div className="settings-panel-body">
              <div className="external-tools-grid">
                {tools.map((tool) => {
                  const preset = tool.preset_id
                    ? presetById.get(tool.preset_id)
                    : undefined
                  const available = Boolean(config?.tool_availability[tool.id])
                  const isDefault = defaults[category] === tool.id
                  return (
                    <article
                      className={`external-tool-card ${
                        isDefault ? 'is-default' : ''
                      }`}
                      key={tool.id}
                    >
                      <div className="external-tool-card-head">
                        <div className="external-tool-name">
                          {tool.preset_id ? (
                            tool.name
                          ) : (
                            <Input
                              size="small"
                              style={{ width: 150 }}
                              value={tool.name}
                              placeholder="工具名称"
                              onChange={(event) =>
                                updateTool(tool.id, {
                                  name: event.target.value,
                                })
                              }
                            />
                          )}
                          {isDefault && <Tag color="blue">默认</Tag>}
                          <Tag
                            color={available ? 'green' : 'default'}
                            icon={
                              available ? <CheckCircleOutlined /> : undefined
                            }
                          >
                            {available ? '路径有效' : '未检测到'}
                          </Tag>
                        </div>
                        {!tool.preset_id && (
                          <Tooltip title="移除草稿">
                            <Button
                              type="text"
                              size="small"
                              aria-label="移除草稿"
                              icon={<DeleteOutlined />}
                              disabled={isDefault}
                              onClick={() =>
                                setDraft((items) =>
                                  items.filter((item) => item.id !== tool.id),
                                )
                              }
                            />
                          </Tooltip>
                        )}
                      </div>
                      <div className="external-tool-hint">
                        {preset?.available && preset.detected_path
                          ? `检测到：${preset.detected_path}`
                          : '请填写本机应用或可执行文件的绝对路径'}
                      </div>
                      <label className="external-tool-field">
                        <span>应用 / 可执行文件路径</span>
                        <Space.Compact style={{ width: '100%' }}>
                          <Input
                            value={tool.executable_path}
                            placeholder="/Applications/Example.app"
                            onChange={(event) =>
                              updateTool(tool.id, {
                                executable_path: event.target.value,
                              })
                            }
                          />
                          <Tooltip title="在文件管理器中选取">
                            <Button
                              aria-label="在文件管理器中选取"
                              icon={<FolderOpenOutlined />}
                              loading={pickingId === tool.id}
                              onClick={() => void pickPath(tool.id)}
                            />
                          </Tooltip>
                        </Space.Compact>
                      </label>
                      <label className="external-tool-field">
                        <span>启动参数（每行一个）</span>
                        <Input.TextArea
                          autoSize={{ minRows: 1, maxRows: 3 }}
                          value={tool.argv_template.join('\n')}
                          onChange={(event) =>
                            updateTool(tool.id, {
                              argv_template: event.target.value.split('\n'),
                            })
                          }
                        />
                        <small>可用占位符：{meta.placeholders}</small>
                      </label>
                    </article>
                  )
                })}
              </div>
              <Button
                type="dashed"
                block
                className="external-tool-add"
                icon={<PlusOutlined />}
                onClick={() => {
                  setDraft((items) => [
                    ...items,
                    {
                      id: `custom-${crypto.randomUUID()}`,
                      name: `自定义${meta.label}`,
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
                }}
              >
                添加自定义工具
              </Button>
            </div>
          </section>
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
  )
}
