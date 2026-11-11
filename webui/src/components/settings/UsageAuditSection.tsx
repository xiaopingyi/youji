import { useState } from 'react'
import { Tabs } from 'antd'

import { AuditLogPanel } from '../AuditLogPanel'
import { MonitorSection } from './MonitorSection'
import type { SettingsController } from './useSettingsController'

type View = 'overview' | 'records'

/** 用量与审计同属只读记录面，合成一个分区，避免设置导航里堆两个低频入口。 */
export function UsageAuditSection({ c }: { c: SettingsController }) {
  const [view, setView] = useState<View>('overview')
  return (
    <Tabs
      className="usage-audit-tabs"
      activeKey={view}
      onChange={(key) => setView(key as View)}
      items={[
        {
          key: 'overview',
          label: '用量概览',
          children: <MonitorSection c={c} />,
        },
        {
          key: 'records',
          label: '审计记录',
          children: <AuditLogPanel active />,
        },
      ]}
    />
  )
}
