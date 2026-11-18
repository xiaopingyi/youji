import {
  createException,
  deleteException,
  listExceptions,
  resolveFinding,
  type ExceptionInput,
  type ExceptionRow,
  type FindingRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

/**
 * 巡检 Findings 写 Service（RPC Goal R1）。
 *
 * 编排三类写：exceptions（例外白名单）、findings.resolve（闭环）、workflow（动作分发）。
 * workflow 目前只认 action=resolve，其余动作显式抛 unsupported，避免静默吞掉未知动作。
 */
export interface FindingsWorkflowInput {
  action: string
}

export interface OpsFindingsService {
  exceptions: {
    create(input: ExceptionInput): ExceptionRow
    remove(exceptionId: string): { id: string; deleted: true }
    list(): ExceptionRow[]
  }
  findings: {
    resolve(findingId: string): FindingRow
  }
  workflow: {
    create(findingId: string, input: FindingsWorkflowInput): FindingRow
  }
}

export class UnsupportedFindingActionError extends Error {
  readonly code = 'unsupported'
  readonly statusCode = 400
  constructor(action: string) {
    super(`不支持的 finding 动作: ${action}`)
    this.name = 'UnsupportedFindingActionError'
  }
}

function notFound(message: string): Error {
  const error = new Error(message)
  ;(error as { statusCode?: number }).statusCode = 404
  return error
}

function requireText(value: string | null | undefined, message: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    const error = new Error(message)
    ;(error as { statusCode?: number }).statusCode = 422
    throw error
  }
  return text
}

export function createOpsFindingsService(db: OpsDatabase): OpsFindingsService {
  function resolveById(findingId: string): FindingRow {
    const row = resolveFinding(db, findingId)
    if (!row) throw notFound('findings 不存在')
    return row
  }

  return {
    exceptions: {
      create(input) {
        return createException(db, {
          ...input,
          reason: requireText(input.reason, '例外原因不能为空'),
          createdBy: requireText(input.createdBy, '创建人不能为空'),
        })
      },
      remove(exceptionId) {
        if (!deleteException(db, exceptionId)) throw notFound('例外不存在')
        return { id: exceptionId, deleted: true }
      },
      list() {
        return listExceptions(db)
      },
    },
    findings: {
      resolve(findingId) {
        return resolveById(findingId)
      },
    },
    workflow: {
      create(findingId, input) {
        if (input?.action !== 'resolve') {
          throw new UnsupportedFindingActionError(String(input?.action))
        }
        return resolveById(findingId)
      },
    },
  }
}
