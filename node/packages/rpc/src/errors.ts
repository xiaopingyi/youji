export type RpcErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'conflict'
  | 'unauthenticated'
  | 'permission_denied'
  | 'unavailable'
  | 'internal'

export class RpcError extends Error {
  readonly code: RpcErrorCode
  readonly details?: unknown

  constructor(code: RpcErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'RpcError'
    this.code = code
    this.details = details
  }
}

export function httpStatusForRpc(code: RpcErrorCode): number {
  switch (code) {
    case 'invalid_argument':
      return 422
    case 'not_found':
      return 404
    case 'conflict':
      return 409
    case 'unauthenticated':
      return 401
    case 'permission_denied':
      return 403
    case 'unavailable':
      return 503
    default:
      return 500
  }
}
