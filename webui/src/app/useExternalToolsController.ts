/* 外部工具（终端/SFTP/编辑器）配置加载与启动动作。 */

import { useCallback, useState } from 'react'
import { message } from 'antd'

import {
  api,
  type ExternalToolsConfig,
  type ServerTargetInfo,
  type WorkspaceInfo,
} from '../api'
import { apiErrorMessage } from './shared'

export function useExternalToolsController() {
  const [externalTools, setExternalTools] = useState<ExternalToolsConfig | null>(null)
  const [launchingExternal, setLaunchingExternal] = useState(false)

  const refreshExternalTools = useCallback(async () => {
    try {
      setExternalTools(await api.getExternalToolsConfig())
    } catch (error) {
      console.error(error)
      setExternalTools(null)
    }
  }, [])

  const launchExternalForTarget = useCallback(
    async (
      action: 'open_workspace' | 'ssh' | 'sftp',
      activeWorkspace: WorkspaceInfo | null,
      activeEnvironment: ServerTargetInfo | null,
      folderIndex = 0,
    ) => {
      if (action === 'open_workspace' && !activeWorkspace) {
        message.warning('当前会话未绑定工作区')
        return
      }
      if (action !== 'open_workspace' && !activeEnvironment) {
        message.warning('当前会话未选择环境')
        return
      }
      setLaunchingExternal(true)
      try {
        if (action === 'ssh') {
          const spec = await api.connectServerTarget(activeEnvironment!.id, {
            launch: true,
          })
          message.success(
            spec.agent_managed
              ? `已启动 Agent 托管连接：${spec.display_target}`
              : `已在默认终端打开 ${spec.display_target}`,
          )
          return
        }
        const result = await api.launchExternalTool(
          action === 'open_workspace'
            ? {
                action,
                workspace_id: activeWorkspace!.id,
                folder_index: folderIndex,
              }
            : {
                action,
                server_target_id: activeEnvironment!.id,
              },
        )
        const tool = externalTools?.tools.find((item) => item.id === result.tool_id)
        message.success(`已用 ${tool?.name || result.tool_id} 打开 ${result.display_target}`)
      } catch (error) {
        message.error(`打开失败：${apiErrorMessage(error)}`)
      } finally {
        setLaunchingExternal(false)
      }
    },
    [externalTools?.tools],
  )

  const defaultTerminal = externalTools?.tools.find(
    (tool) => tool.id === externalTools.defaults.terminal,
  )
  const defaultSftp = externalTools?.tools.find(
    (tool) => tool.id === externalTools.defaults.sftp,
  )
  const defaultEditor = externalTools?.tools.find(
    (tool) => tool.id === externalTools.defaults.editor,
  )

  return {
    externalTools,
    setExternalTools,
    launchingExternal,
    setLaunchingExternal,
    refreshExternalTools,
    launchExternalForTarget,
    defaultTerminal,
    defaultSftp,
    defaultEditor,
  }
}
