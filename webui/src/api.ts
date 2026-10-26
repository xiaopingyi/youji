export * from './api/types'
export * from './api/ops'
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
