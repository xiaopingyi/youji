import { registerUiExtension } from './registry'

registerUiExtension({
  id: 'workspace',
  displayName: '本地工作区包',
  settingsSections: [],
  toolLabels: {
    workspace_list: '浏览工作区',
    workspace_read: '读取文件',
    workspace_search: '搜索文件',
    workspace_write: '写入文件',
    workspace_shell: '本地命令',
  },
})
