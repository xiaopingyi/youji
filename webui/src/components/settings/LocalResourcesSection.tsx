import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Checkbox,
  Input,
  InputNumber,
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
  DeleteOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
} from '@ant-design/icons'

import { api, type LocalRootInfo, type LocalRuleInfo, type LocalSettingsInfo } from '../../api'
import { SettingsList, SettingsPanel, SettingsRow } from './shared'

const DEFAULT_CONFIG: LocalSettingsInfo = {
  enabled: true,
  mode: 'ask',
  roots: [],
  rules: [],
  sensitive_paths: [],
  limits: {
    read_max_bytes: 1024 * 1024,
    write_max_bytes: 256 * 1024,
    upload_max_bytes: 2 * 1024 * 1024 * 1024,
  },
}

const MODE_OPTIONS = [
  { value: 'ask', label: '询问（推荐）：读自动，写与上传需审批' },
  { value: 'auto', label: '自动：目录内读写放行，上传仍需审批' },
  { value: 'readonly', label: '只读：禁止写入与上传' },
  { value: 'deny', label: '关闭：禁止所有本机访问' },
]

export function LocalResourcesSection() {
  const [config, setConfig] = useState<LocalSettingsInfo | null>(null)
  const [path, setPath] = useState('')
  const [rulePrefix, setRulePrefix] = useState('')
  const [ruleEffect, setRuleEffect] = useState<LocalRuleInfo['effect']>('deny')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setConfig(await api.getLocalSettings())
  }, [])

  useEffect(() => {
    void load().catch((error) => message.error(String(error)))
  }, [load])

  const patch = (changes: Partial<LocalSettingsInfo>) => {
    setConfig((current) =>
      current ? { ...current, ...changes } : current,
    )
  }

  const updateRoot = (index: number, changes: Partial<LocalRootInfo>) => {
    setConfig((current) => {
      if (!current) return current
      const roots = current.roots.map((item, position) =>
        position === index ? { ...item, ...changes } : item,
      )
      return { ...current, roots }
    })
  }

  const addRoot = () => {
    const value = path.trim()
    if (!value.startsWith('/')) {
      message.warning('请输入绝对路径')
      return
    }
    setConfig((current) =>
      current
        ? {
            ...current,
            roots: [
              ...current.roots,
              { path: value, read: true, write: false, upload: true },
            ],
          }
        : current,
    )
    setPath('')
  }

  const removeRoot = (index: number) => {
    setConfig((current) =>
      current
        ? {
            ...current,
            roots: current.roots.filter((_, position) => position !== index),
          }
        : current,
    )
  }

  const addRule = () => {
    const value = rulePrefix.trim()
    if (!value.startsWith('/')) {
      message.warning('规则路径前缀必须是绝对路径')
      return
    }
    setConfig((current) =>
      current
        ? {
            ...current,
            rules: [
              ...current.rules,
              { path_prefix: value, effect: ruleEffect },
            ],
          }
        : current,
    )
    setRulePrefix('')
  }

  const removeRule = (index: number) => {
    setConfig((current) =>
      current
        ? {
            ...current,
            rules: current.rules.filter((_, position) => position !== index),
          }
        : current,
    )
  }

  const save = async () => {
    if (!config) return
    setSaving(true)
    try {
      setConfig(await api.updateLocalSettings(config))
      message.success('本地资源权限已保存')
    } catch (error) {
      message.error(String(error))
    } finally {
      setSaving(false)
    }
  }

  if (!config) {
    return (
      <div className="settings-loading">
        <Spin />
      </div>
    )
  }

  return (
    <div className="settings-form-panels">
      <Alert
        type="info"
        showIcon
        message="本机访问默认关闭目录授权"
        description="只有下面列出的绝对路径允许访问；写与上传始终需要人工审批，敏感目录即使位于授权目录内也会被拒绝。"
      />
      <SettingsPanel
        icon={<FolderOpenOutlined />}
        title="本地磁盘"
        description="控制智能体能否读取、写入和上传本机文件。"
      >
        <SettingsList>
          <SettingsRow
            icon={<SafetyCertificateOutlined />}
            title="启用本地访问"
            description="关闭后所有本机文件工具都会被拒绝。"
            control={
              <Switch
                checked={config.enabled}
                onChange={(value) => patch({ enabled: value })}
              />
            }
          />
          <SettingsRow
            icon={<FolderOpenOutlined />}
            title="权限模式"
            description="决定目录内读写与上传的默认行为。"
            control={
              <Select
                aria-label="本地权限模式"
                value={config.mode}
                style={{ width: 360 }}
                options={MODE_OPTIONS}
                onChange={(value: LocalSettingsInfo['mode']) =>
                  patch({ mode: value })
                }
              />
            }
          />
          <SettingsRow
            icon={<FolderOpenOutlined />}
            title="读取上限"
            description="单次读取文本文件的最大字节数。"
            control={
              <InputNumber
                aria-label="读取上限字节"
                min={1}
                max={64 * 1024 * 1024}
                value={config.limits.read_max_bytes}
                onChange={(value) =>
                  patch({
                    limits: {
                      ...config.limits,
                      read_max_bytes: Number(value || 1),
                    },
                  })
                }
              />
            }
          />
          <SettingsRow
            icon={<FolderOpenOutlined />}
            title="写入上限"
            description="单次写入文本内容的最大字节数。"
            control={
              <InputNumber
                aria-label="写入上限字节"
                min={1}
                max={64 * 1024 * 1024}
                value={config.limits.write_max_bytes}
                onChange={(value) =>
                  patch({
                    limits: {
                      ...config.limits,
                      write_max_bytes: Number(value || 1),
                    },
                  })
                }
              />
            }
          />
          <SettingsRow
            icon={<FolderOpenOutlined />}
            title="上传上限"
            description="单个文件允许上传的最大字节数。"
            control={
              <InputNumber
                aria-label="上传上限字节"
                min={1}
                max={10 * 1024 * 1024 * 1024}
                value={config.limits.upload_max_bytes}
                onChange={(value) =>
                  patch({
                    limits: {
                      ...config.limits,
                      upload_max_bytes: Number(value || 1),
                    },
                  })
                }
              />
            }
          />
        </SettingsList>
      </SettingsPanel>

      <SettingsPanel
        icon={<FolderOpenOutlined />}
        title="授权目录"
        description="路径必须真实存在；读、写、上传能力分别授权。"
        extra={
          <Space>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => void load()}
            >
              刷新
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {config.roots.length === 0 ? (
            <Alert
              type="warning"
              showIcon
              message="还没有授权目录"
              description="智能体无法访问任何本机文件；添加一个目录后再保存。"
            />
          ) : (
            config.roots.map((root, index) => (
              <div
                key={`${root.path}-${index}`}
                style={{
                  border: '1px solid var(--border-color)',
                  borderRadius: 10,
                  padding: '10px 12px',
                }}
              >
                <Space
                  align="center"
                  style={{ width: '100%', justifyContent: 'space-between' }}
                >
                  <Typography.Text code>{root.path}</Typography.Text>
                  <Popconfirm
                    title="移除这个目录的授权？"
                    onConfirm={() => removeRoot(index)}
                  >
                    <Button
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      aria-label={`移除 ${root.path}`}
                    />
                  </Popconfirm>
                </Space>
                <Space size={16} style={{ marginTop: 8 }}>
                  <Checkbox
                    checked={root.read}
                    onChange={(event) =>
                      updateRoot(index, { read: event.target.checked })
                    }
                  >
                    读取
                  </Checkbox>
                  <Checkbox
                    checked={root.write}
                    onChange={(event) =>
                      updateRoot(index, { write: event.target.checked })
                    }
                  >
                    写入
                  </Checkbox>
                  <Checkbox
                    checked={root.upload}
                    onChange={(event) =>
                      updateRoot(index, { upload: event.target.checked })
                    }
                  >
                    上传
                  </Checkbox>
                </Space>
              </div>
            ))
          )}
          <Space.Compact style={{ width: '100%' }}>
            <Input
              aria-label="新增本地目录"
              placeholder="绝对路径，例如 /Users/you/Downloads"
              value={path}
              onChange={(event) => setPath(event.target.value)}
              onPressEnter={addRoot}
            />
            <Button icon={<PlusOutlined />} onClick={addRoot}>
              添加
            </Button>
          </Space.Compact>
        </Space>
      </SettingsPanel>

      <SettingsPanel
        icon={<SafetyCertificateOutlined />}
        title="路径规则"
        description="按最长前缀匹配覆盖目录能力；拒绝优先，其次询问，最后允许。"
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {config.rules.map((rule, index) => (
            <Space key={`${rule.path_prefix}-${index}`} style={{ width: '100%' }}>
              <Typography.Text code style={{ flex: 1 }}>
                {rule.path_prefix}
              </Typography.Text>
              <Tag color={rule.effect === 'deny' ? 'red' : rule.effect === 'ask' ? 'gold' : 'green'}>
                {rule.effect}
              </Tag>
              <Button
                size="small"
                danger
                icon={<DeleteOutlined />}
                aria-label={`移除规则 ${rule.path_prefix}`}
                onClick={() => removeRule(index)}
              />
            </Space>
          ))}
          <Space.Compact style={{ width: '100%' }}>
            <Input
              aria-label="规则路径前缀"
              placeholder="绝对路径前缀，例如 /Users/you/Downloads/tmp"
              value={rulePrefix}
              onChange={(event) => setRulePrefix(event.target.value)}
              onPressEnter={addRule}
            />
            <Select
              aria-label="规则效果"
              value={ruleEffect}
              style={{ width: 120 }}
              options={[
                { value: 'deny', label: '拒绝' },
                { value: 'ask', label: '询问' },
                { value: 'allow', label: '允许' },
              ]}
              onChange={(value: LocalRuleInfo['effect']) => setRuleEffect(value)}
            />
            <Button icon={<PlusOutlined />} onClick={addRule}>
              添加
            </Button>
          </Space.Compact>
        </Space>
      </SettingsPanel>

      <SettingsPanel
        icon={<SafetyCertificateOutlined />}
        title="敏感目录"
        description="这些目录即使位于授权根目录内也始终拒绝访问。"
      >
        <Space wrap>
          {config.sensitive_paths.map((item) => (
            <Tag key={item}>{item}</Tag>
          ))}
        </Space>
      </SettingsPanel>

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button
          type="primary"
          icon={<SaveOutlined />}
          loading={saving}
          onClick={() => void save()}
        >
          保存本地资源权限
        </Button>
      </div>
    </div>
  )
}
