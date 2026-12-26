import { useCallback, useEffect, useState } from 'react'
import {
  Button,
  Checkbox,
  Input,
  Popconfirm,
  Space,
  Spin,
  Switch,
  Tooltip,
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

import { api, type LocalRootInfo, type LocalSettingsInfo } from '../../api'
import { isRemoteConnection } from '../../api/client'
import { SettingsList, SettingsPanel, SettingsRow } from './shared'

export function LocalResourcesSection() {
  const [config, setConfig] = useState<LocalSettingsInfo | null>(null)
  const [path, setPath] = useState('')
  const [allowUpload, setAllowUpload] = useState(false)
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)

  const pickFolder = async () => {
    setPicking(true)
    try {
      const result = await api.pickLocalFolder()
      const chosen = result.paths?.[0]
      if (chosen) setPath(chosen)
    } catch (error) {
      console.error(error)
      message.error('无法打开系统目录选择器')
    } finally {
      setPicking(false)
    }
  }

  const load = useCallback(async () => {
    setConfig(await api.getLocalSettings())
  }, [])

  useEffect(() => {
    void load().catch((error) => message.error(String(error)))
  }, [load])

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
              {
                path: value,
                read: true,
                write: true,
                upload: allowUpload,
              },
            ],
          }
        : current,
    )
    setPath('')
    setAllowUpload(false)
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

  const save = async () => {
    if (!config) return
    setSaving(true)
    try {
      const next = await api.updateLocalSettings({
        ...config,
        mode: 'ask',
        rules: [],
      })
      setConfig(next)
      message.success('本地目录授权已保存')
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
      <SettingsPanel
        icon={<FolderOpenOutlined />}
        title="授权目录"
        description="列表中的目录可直接访问；访问其他目录会先发起审批，允许后仅在本次任务内有效。"
        extra={
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => void load()}
          >
            刷新
          </Button>
        }
      >
        <SettingsList>
          <SettingsRow
            icon={<SafetyCertificateOutlined />}
            title="启用本地访问"
            description="关闭后所有本机文件工具都会被拒绝。"
            control={
              <Switch
                checked={config.enabled}
                onChange={(value) =>
                  setConfig((current) =>
                    current ? { ...current, enabled: value } : current,
                  )
                }
              />
            }
          />
        </SettingsList>

        <Space
          direction="vertical"
          size={12}
          style={{ width: '100%', marginTop: 12 }}
        >
          {config.roots.map((root, index) => (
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
                    updateRoot(index, {
                      write: event.target.checked,
                      read: event.target.checked || root.read,
                    })
                  }
                >
                  写入
                </Checkbox>
                <Checkbox
                  checked={root.upload}
                  onChange={(event) =>
                    updateRoot(index, {
                      upload: event.target.checked,
                      read: event.target.checked || root.read,
                    })
                  }
                >
                  上传
                </Checkbox>
              </Space>
            </div>
          ))}

          <Space.Compact style={{ width: '100%' }}>
            <Input
              aria-label="新增本地目录"
              placeholder="绝对路径，例如 /Users/you/Downloads"
              value={path}
              onChange={(event) => setPath(event.target.value)}
              onPressEnter={addRoot}
              suffix={
                isRemoteConnection() ? undefined : (
                  <Tooltip title="选择目录">
                    <Button
                      type="text"
                      size="small"
                      className="local-path-pick"
                      icon={<FolderOpenOutlined />}
                      loading={picking}
                      aria-label="选择授权目录"
                      onClick={() => void pickFolder()}
                    />
                  </Tooltip>
                )
              }
            />
            <Button icon={<PlusOutlined />} onClick={addRoot}>
              添加
            </Button>
          </Space.Compact>
          <Checkbox
            checked={allowUpload}
            onChange={(event) => setAllowUpload(event.target.checked)}
          >
            新目录允许上传（读取与写入默认开启）
          </Checkbox>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            敏感目录（~/.ssh、Keychains 等）始终拒绝；单次读写与上传有大小上限。
          </Typography.Text>
        </Space>
      </SettingsPanel>

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button
          type="primary"
          icon={<SaveOutlined />}
          loading={saving}
          onClick={() => void save()}
        >
          保存目录授权
        </Button>
      </div>
    </div>
  )
}
