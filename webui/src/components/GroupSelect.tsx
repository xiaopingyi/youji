import { useState } from 'react'
import { Button, Select, Typography } from 'antd'

const { Text } = Typography

export function GroupSelect({
  value,
  onChange,
  groups,
  placeholder = '选择或输入分组',
}: {
  value?: string
  onChange?: (value: string) => void
  groups: string[]
  placeholder?: string
}) {
  const [search, setSearch] = useState('')
  const trimmed = search.trim()
  const canCreate =
    Boolean(trimmed) &&
    !groups.some((group) => group.toLowerCase() === trimmed.toLowerCase())

  const createGroup = () => {
    if (!trimmed) return
    onChange?.(trimmed)
    setSearch('')
  }

  return (
    <Select
      showSearch
      allowClear
      value={value || undefined}
      placeholder={placeholder}
      optionFilterProp="label"
      options={groups.map((group) => ({ value: group, label: group }))}
      onChange={(next) => onChange?.(next ?? '')}
      onSearch={setSearch}
      onOpenChange={(open) => {
        if (!open) setSearch('')
      }}
      popupRender={(menu) => (
        <>
          {menu}
          {canCreate && (
            <div
              style={{
                padding: 8,
                borderTop: '1px solid var(--border-subtle)',
              }}
            >
              <Button
                type="text"
                size="small"
                block
                style={{ textAlign: 'left' }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={createGroup}
              >
                新建分组「{trimmed}」
              </Button>
            </div>
          )}
          {!canCreate && groups.length === 0 && (
            <div style={{ padding: '8px 12px' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                输入新分组后点击创建
              </Text>
            </div>
          )}
        </>
      )}
      onInputKeyDown={(event) => {
        if (event.key === 'Enter' && canCreate) {
          event.preventDefault()
          createGroup()
        }
      }}
    />
  )
}
