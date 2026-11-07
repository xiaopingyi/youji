import { Select, type SelectProps } from 'antd'
import { CloudServerOutlined, DownOutlined } from '@ant-design/icons'

interface Props {
  value: string[]
  options: SelectProps['options']
  disabled?: boolean
  onChange: (value: string[]) => void
}

function collectLabels(options: SelectProps['options']): Map<string, string> {
  const labels = new Map<string, string>()
  const walk = (list: SelectProps['options']) => {
    for (const option of list ?? []) {
      if ('options' in option && option.options?.length) {
        walk(option.options)
        continue
      }
      if (option.value === undefined || option.value === null) continue
      const value = String(option.value)
      labels.set(value, String(option.label ?? value))
    }
  }
  walk(options)
  return labels
}

/* 独立成文件，让 rc-select 只在真正渲染时加载，不阻塞首屏 */
export function ServerPicker({ value, options, disabled, onChange }: Props) {
  const labels = collectLabels(options)
  const selected = value.map((item) => labels.get(item) ?? item)
  const extra = Math.max(0, selected.length - 1)
  const display = selected[0] ?? '全部环境'
  const title = selected.length ? selected.join('、') : '全部环境'

  /* 「全部环境」是空值选项：选中它表示清空，而不是混进一个空 alias */
  const handleChange = (next: string[]) => {
    if (!next.includes('')) {
      onChange(next)
      return
    }
    if (value.length > 0) onChange([])
  }

  return (
    <span
      className={`composer-control composer-server${selected.length ? '' : ' is-all'}`}
      title={title}
    >
      <CloudServerOutlined
        className="composer-server-icon"
        aria-hidden="true"
      />
      <span className="composer-server-picker">
        <span className="composer-server-value" aria-hidden="true">
          {display}
        </span>
        {extra > 0 && (
          <span className="composer-server-count" aria-hidden="true">
            +{extra}
          </span>
        )}
        <DownOutlined className="composer-server-caret" aria-hidden="true" />
        <Select
          className="composer-server-native"
          variant="borderless"
          size="small"
          mode="multiple"
          aria-label="环境"
          placeholder="全部环境"
          listHeight={360}
          popupMatchSelectWidth={240}
          popupClassName="composer-server-popup"
          value={value}
          onChange={handleChange}
          disabled={disabled}
          options={options}
        />
      </span>
    </span>
  )
}
