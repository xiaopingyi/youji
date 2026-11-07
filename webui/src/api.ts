export * from './api/types'
export * from './api/ops'
export * from './api/config'
import { coreApi } from './api/core'
import { configApi } from './api/config'
import { extensionApi } from './api/extensions'
import { opsApi } from './api/ops'
import { workspaceApi } from './api/workspace'

export const api = {
  ...coreApi,
  ...opsApi,
  ...workspaceApi,
  ...extensionApi,
  ...configApi,
}
