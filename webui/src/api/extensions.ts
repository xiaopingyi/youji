import { request } from './client'
import type { ExtensionsResponse } from './types'

export const extensionApi = {
    getExtensions: () => request<ExtensionsResponse>('/api/extensions')
}
