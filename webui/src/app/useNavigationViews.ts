/* 整页视图（运维/工坊/自动化/知识）、设置页、工作区弹窗与上下文抽屉的互斥导航状态。 */

import { useCallback, useEffect, useState } from 'react'

import type { KnowledgeSection } from '../components/KnowledgePage'
import type { OpsSection } from '../components/OpsPage'
import type { SectionKey } from '../components/SettingsPage'

export function useNavigationViews() {
  const [knowledgeOpen, setKnowledgeOpenState] = useState(false)
  const [knowledgeTab, setKnowledgeTab] = useState<KnowledgeSection>('memory')
  const [knowledgeQuery, setKnowledgeQuery] = useState('')

  const [workshopOpen, setWorkshopOpen] = useState(false)
  const [workshopTab, setWorkshopTab] = useState<
    'experts' | 'skills' | 'mcp' | 'custom'
  >('experts')

  const [automationOpen, setAutomationOpen] = useState(false)

  const [opsOpen, setOpsOpen] = useState(false)
  /* 运维页当前分组：侧栏「服务器」与页内二级导航共用同一份状态 */
  const [opsSection, setOpsSection] = useState<OpsSection>('monitoring')

  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceEditingId, setWorkspaceEditingId] = useState<string | null>(null)

  const [contextOpen, setContextOpen] = useState(false)

  const [settingsOpen, setSettingsOpen] = useState(
    () => typeof window !== 'undefined' && window.location.hash === '#settings',
  )
  const [settingsFirstRun, setSettingsFirstRun] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SectionKey>('model')

  const openWorkspaceModal = useCallback((workspaceId: string | null = null) => {
    setWorkspaceEditingId(workspaceId)
    setWorkspaceOpen(true)
  }, [])

  const openOps = useCallback((section: OpsSection) => {
    setOpsSection(section)
    setOpsOpen(true)
    /* 运维 / 自动化 / 专家·技能·MCP / 知识四个整页视图互斥 */
    setWorkshopOpen(false)
    setAutomationOpen(false)
    setKnowledgeOpenState(false)
  }, [])

  /* 对外暴露的 setter 在「打开」时顺手清掉其它整页视图，调用方无需感知互斥 */
  const setWorkshopOpenExclusive = useCallback((next: boolean) => {
    setWorkshopOpen(next)
    if (next) {
      setOpsOpen(false)
      setAutomationOpen(false)
      setKnowledgeOpenState(false)
    }
  }, [])

  const setAutomationOpenExclusive = useCallback((next: boolean) => {
    setAutomationOpen(next)
    if (next) {
      setOpsOpen(false)
      setWorkshopOpen(false)
      setKnowledgeOpenState(false)
    }
  }, [])

  const setKnowledgeOpen = useCallback((next: boolean) => {
    setKnowledgeOpenState(next)
    if (next) {
      setOpsOpen(false)
      setAutomationOpen(false)
      setWorkshopOpen(false)
    }
  }, [])

  const closeAllWorkspacePages = useCallback(() => {
    setOpsOpen(false)
    setWorkshopOpen(false)
    setAutomationOpen(false)
    setKnowledgeOpenState(false)
    setContextOpen(false)
  }, [])

  const openSettings = useCallback((firstRun = false, section: SectionKey = 'model') => {
    setSettingsFirstRun(firstRun)
    setSettingsSection(section)
    setSettingsOpen(true)
  }, [])

  useEffect(() => {
    try {
      if (settingsOpen) {
        if (window.location.hash !== '#settings') {
          window.history.replaceState(null, '', '#settings')
        }
      } else if (window.location.hash === '#settings') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      }
    } catch {
      // file:// 下部分环境不允许改历史记录，不影响设置页本身
    }
  }, [settingsOpen])

  return {
    knowledgeOpen,
    setKnowledgeOpen,
    setKnowledgeOpenState,
    knowledgeTab,
    setKnowledgeTab,
    knowledgeQuery,
    setKnowledgeQuery,
    workshopOpen,
    setWorkshopOpen: setWorkshopOpenExclusive,
    setWorkshopOpenRaw: setWorkshopOpen,
    workshopTab,
    setWorkshopTab,
    automationOpen,
    setAutomationOpen: setAutomationOpenExclusive,
    setAutomationOpenRaw: setAutomationOpen,
    opsOpen,
    setOpsOpen,
    opsSection,
    setOpsSection,
    openOps,
    workspaceOpen,
    setWorkspaceOpen,
    workspaceEditingId,
    setWorkspaceEditingId,
    openWorkspaceModal,
    contextOpen,
    setContextOpen,
    settingsOpen,
    setSettingsOpen,
    settingsFirstRun,
    setSettingsFirstRun,
    settingsSection,
    setSettingsSection,
    openSettings,
    closeAllWorkspacePages,
  }
}
