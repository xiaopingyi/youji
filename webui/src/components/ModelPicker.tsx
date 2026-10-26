import { useEffect, useMemo, useState } from 'react'
import { Button, Input, Popover, Tag } from 'antd'
import {
  CheckOutlined,
  DownOutlined,
  SearchOutlined,
  SettingOutlined,
} from '@ant-design/icons'

import type { AvailableModelInfo } from '../api'

interface ModelGroup {
  providerId: string
  providerName: string
  providerIsDefault: boolean
  models: AvailableModelInfo[]
}

export function ModelPicker({
  models,
  value,
  onChange,
  onManage,
  disabled = false,
}: {
  models: AvailableModelInfo[]
  value: string
  onChange: (entryId: string | null) => void
  onManage: () => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const current = models.find((model) => model.id === value)
  const label = value
    ? current?.display_name || current?.model || '失效模型'
    : '自动（默认模型）'

  useEffect(() => {
    if (!open) setQuery('')
  }, [open])

  const groups = useMemo<ModelGroup[]>(() => {
    const needle = query.trim().toLowerCase()
    const byProvider = new Map<string, ModelGroup>()
    for (const model of models) {
      const haystack = `${model.display_name} ${model.model} ${model.provider_name}`.toLowerCase()
      if (needle && !haystack.includes(needle)) continue
      let group = byProvider.get(model.provider_id)
      if (!group) {
        group = {
          providerId: model.provider_id,
          providerName: model.provider_name,
          providerIsDefault: model.provider_is_default,
          models: [],
        }
        byProvider.set(model.provider_id, group)
      }
      group.models.push(model)
    }
    return [...byProvider.values()]
  }, [models, query])

  const choose = (entryId: string | null) => {
    onChange(entryId)
    setOpen(false)
  }

  const content = (
    <div className="model-picker">
      <div className="model-picker-search">
        <Input
          allowClear
          autoFocus
          variant="borderless"
          prefix={<SearchOutlined />}
          placeholder="搜索模型"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="model-picker-list">
        {!query.trim() && (
          <button
            type="button"
            className={`model-picker-row ${value ? '' : 'is-selected'}`}
            onClick={() => choose(null)}
          >
            <span className="model-picker-name">自动（默认模型）</span>
            {!value && <CheckOutlined />}
          </button>
        )}
        {value && !current && (
          <button
            type="button"
            className="model-picker-row is-selected"
            onClick={() => choose(null)}
          >
            <span className="model-picker-name">失效模型，点击改为自动</span>
            <CheckOutlined />
          </button>
        )}
        {groups.map((group) => (
          <div className="model-picker-group" key={group.providerId}>
            <div className="model-picker-group-title">
              <span>{group.providerName}</span>
              {group.providerIsDefault && <Tag color="blue">默认连接</Tag>}
            </div>
            {group.models.map((model) => {
              const selected = model.id === value
              return (
                <button
                  type="button"
                  key={model.id}
                  className={`model-picker-row ${selected ? 'is-selected' : ''}`}
                  title={model.model}
                  onClick={() => choose(model.id)}
                >
                  <span className="model-picker-name">
                    {model.display_name || model.model}
                  </span>
                  {model.is_default && <Tag color="blue">默认</Tag>}
                  {selected && <CheckOutlined />}
                </button>
              )
            })}
          </div>
        ))}
        {groups.length === 0 && (
          <div className="model-picker-empty">
            {models.length ? '没有匹配的模型' : '还没有可用模型'}
          </div>
        )}
      </div>
      <div className="model-picker-footer">
        <Button
          type="text"
          icon={<SettingOutlined />}
          onClick={() => {
            setOpen(false)
            onManage()
          }}
        >
          模型管理
        </Button>
      </div>
    </div>
  )

  return (
    <Popover
      content={content}
      trigger="click"
      open={open}
      onOpenChange={setOpen}
      placement="topLeft"
      arrow={false}
      overlayClassName="model-picker-overlay"
    >
      <button
        type="button"
        className="model-picker-trigger"
        disabled={disabled}
        title={`当前模型：${label}`}
      >
        <span>{label}</span>
        <DownOutlined />
      </button>
    </Popover>
  )
}
