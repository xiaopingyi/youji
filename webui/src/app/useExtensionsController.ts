import { useCallback, useEffect, useMemo, useState } from 'react'

import { api } from '../api'
import { isRemoteConnection } from '../api/client'
import { isSettingsSectionAvailable } from '../extensions/registry'

export function useExtensionsController() {
  const [enabledIds, setEnabledIds] = useState<Set<string> | null>(null)

  useEffect(() => {
    let alive = true
    api
      .getExtensions()
      .then((payload) => {
        if (alive) {
          setEnabledIds(new Set(payload.extensions.map((item) => item.id)))
        }
      })
      .catch(() => {
        // 旧后端没有该接口时保持全部可见，避免设置页空白。
        if (alive) setEnabledIds(null)
      })
    return () => {
      alive = false
    }
  }, [])

  const sectionEnabled = useCallback(
    (section: string) =>
      isSettingsSectionAvailable(section, enabledIds, isRemoteConnection()),
    [enabledIds],
  )

  return useMemo(
    () => ({ enabledIds, sectionEnabled }),
    [enabledIds, sectionEnabled],
  )
}
