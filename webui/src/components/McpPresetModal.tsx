import { useEffect, useState } from 'react'
import { AutoComplete, Button, Form, Input, Modal, Typography, message } from 'antd'
import {
} from '@ant-design/icons'

import { api, type McpPresetInfo, type McpServerInfo } from '../api'
import { errorText } from './settings/errors'
import { presetIcon } from './mcpPresetIcons'

export { presetIcon } from './mcpPresetIcons'

export function McpPresetModal({
  preset,
  onClose,
  onInstalled,
}: {
  preset: McpPresetInfo | null
  onClose: () => void
  onInstalled: (server: McpServerInfo) => void
}) {
  const [saving, setSaving] = useState(false)
  const [name, setName] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const selected = preset

  useEffect(() => {
    if (!preset) {
      setName('')
      setValues({})
      return
    }
    setName(preset.name)
    setValues(
      Object.fromEntries(
        preset.fields.map((field) => [field.key, field.suggestions?.[0] ?? '']),
      ),
    )
  }, [preset])

  const missing = selected?.fields.filter((field) => !values[field.key]?.trim()) ?? []

  const install = async () => {
    if (!selected) return
    if (missing.length > 0) {
      message.warning(`请填写${missing.map((field) => field.label).join('、')}`)
      return
    }
    setSaving(true)
    try {
      const server = await api.installMcpPreset(selected.id, {
        name: name.trim() || undefined,
        values,
      })
      message.success(`已安装 ${server.name}，正在发现工具…`)
      onInstalled(server)
    } catch (error) {
      message.error(`安装失败：${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      className="settings-modal"
      title={
        selected ? (
          <span className="mcp-install-title">
            <span className="settings-resource-icon">{presetIcon(selected.id)}</span>
            安装 {selected.title}
          </span>
        ) : null
      }
      open={Boolean(selected)}
      onCancel={onClose}
      width={640}
      destroyOnClose
      footer={[
        <Button key="cancel" onClick={onClose}>
          取消
        </Button>,
        <Button key="ok" type="primary" loading={saving} onClick={() => void install()}>
          安装并发现工具
        </Button>,
      ]}
    >
      {selected && (
        <Form layout="vertical" className="settings-form mcp-preset-form">
          {selected.notes && (
            <Typography.Text
              type="secondary"
              style={{ display: 'block', marginBottom: 12 }}
            >
              {selected.notes}
            </Typography.Text>
          )}
          <div className="settings-form-grid">
            <Form.Item label="名称" required>
              <Input value={name} onChange={(event) => setName(event.target.value)} />
            </Form.Item>
            {selected.fields.map((field) => {
              const value = values[field.key] ?? ''
              const setValue = (next: string) =>
                setValues((previous) => ({ ...previous, [field.key]: next }))
              return (
                <Form.Item
                  key={field.key}
                  label={field.label}
                  required
                  extra={field.help}
                >
                  {field.secret ? (
                    <Input.Password
                      value={value}
                      placeholder={field.placeholder}
                      autoComplete="new-password"
                      onChange={(event) => setValue(event.target.value)}
                    />
                  ) : field.suggestions && field.suggestions.length > 0 ? (
                    <AutoComplete
                      value={value}
                      placeholder={field.placeholder}
                      options={field.suggestions.map((item) => ({ value: item }))}
                      onChange={setValue}
                    />
                  ) : (
                    <Input
                      value={value}
                      placeholder={field.placeholder}
                      onChange={(event) => setValue(event.target.value)}
                    />
                  )}
                </Form.Item>
              )
            })}
          </div>
          <div className="mcp-preset-command settings-mono">
            {selected.command}{' '}
            {selected.args
              .map((arg) => {
                const key = /^\{(\w+)\}$/.exec(arg)?.[1]
                return key ? values[key] || arg : arg
              })
              .join(' ')}
          </div>
        </Form>
      )}
    </Modal>
  )
}
