export type MemoryErrorCode = 'validation' | 'forbidden' | 'not_found' | 'conflict' | 'quota' | 'suppressed'

export class MemoryCoreError extends Error {
  readonly code: MemoryErrorCode
  readonly details: Record<string, unknown> | undefined

  constructor(code: MemoryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'MemoryCoreError'
    this.code = code
    this.details = details
  }
}

export function validation(message: string): never {
  throw new MemoryCoreError('validation', message)
}

export function forbidden(message: string): never {
  throw new MemoryCoreError('forbidden', message)
}

export function notFound(message: string): never {
  throw new MemoryCoreError('not_found', message)
}
