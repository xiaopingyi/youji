export * from './api/types'
import { coreApi } from './api/core'
import { extensionApi } from './api/extensions'
import { opsApi } from './api/ops'
import { workspaceApi } from './api/workspace'

export const api = {
  ...coreApi,
  ...opsApi,
  ...workspaceApi,
  ...extensionApi,
}
