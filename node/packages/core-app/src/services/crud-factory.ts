import { RpcError } from '@ops-agent/rpc'

export interface CrudRepository<T> {
  list?: (input: any) => T[] | Promise<T[]>
  get?: (id: string) => T | null | Promise<T | null>
  create?: (input: any) => T | Promise<T>
  update?: (id: string, patch: any) => T | null | Promise<T | null>
  remove?: (id: string) => boolean | Promise<boolean>
}

export interface CrudErrors {
  notFound?: string
  invalid?: string
  conflict?: string
}

export interface CrudSpec<T> {
  repository: CrudRepository<T>
  view?: (row: T) => unknown
  /** 把原始 payload 映射为 repository 输入；默认原样透传。 */
  input?: (payload: any) => any
  /** 返回非空表示校验失败（抛 422）。 */
  validate?: (payload: any) => string | null
  errors?: CrudErrors
  /** get/update/remove 从 payload 取 id 的字段名。 */
  idKey?: string
  /** list 是否支持 limit/offset。 */
  pagination?: boolean
  /** 仅标注：写操作由调用方保证事务。 */
  transactional?: boolean
}

function errors(spec: CrudSpec<any>) {
  return {
    notFound: spec.errors?.notFound ?? '资源不存在',
    invalid: spec.errors?.invalid ?? '参数非法',
    conflict: spec.errors?.conflict ?? '状态冲突',
  }
}

function ensureValid(spec: CrudSpec<any>, payload: any) {
  if (!spec.validate) return
  const message = spec.validate(payload)
  if (message) throw new RpcError('invalid_argument', message)
}

function ensureFound<T>(row: T | null, message: string): T {
  if (row === null) throw new RpcError('not_found', message)
  return row
}

function mapView<T>(spec: CrudSpec<T>, row: T): unknown {
  return spec.view ? spec.view(row) : row
}

function payloadOf(payload: any): any {
  return payload ?? {}
}

function idFrom(spec: CrudSpec<any>, payload: any): string {
  const key = spec.idKey ?? 'id'
  const value = payloadOf(payload)[key]
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new RpcError('invalid_argument', `${key} 不能为空`)
  }
  return String(value)
}

export interface ReadService {
  list?: (payload: any) => Promise<unknown[]>
  get?: (payload: any) => Promise<unknown>
}

export function createReadService<T>(spec: CrudSpec<T>): ReadService {
  const service: ReadService = {}
  if (spec.repository.list) {
    service.list = async (payload) => {
      const input = spec.input ? spec.input(payloadOf(payload)) : payloadOf(payload)
      let rows = await spec.repository.list!(input)
      if (spec.pagination) {
        const limit = Math.max(1, Math.min(Number(input?.limit ?? 100) || 100, 500))
        const offset = Math.max(0, Number(input?.offset ?? 0) || 0)
        rows = rows.slice(offset, offset + limit)
      }
      return rows.map((row) => mapView(spec, row))
    }
  }
  if (spec.repository.get) {
    service.get = async (payload) => {
      const row = await spec.repository.get!(idFrom(spec, payload))
      return mapView(spec, ensureFound(row, errors(spec).notFound))
    }
  }
  return service
}

export interface CrudService extends ReadService {
  create?: (payload: any) => Promise<unknown>
  update?: (payload: any) => Promise<unknown>
  delete?: (payload: any) => Promise<unknown>
}

export function createCrudService<T>(spec: CrudSpec<T>): CrudService {
  const service: CrudService = { ...createReadService(spec) }
  if (spec.repository.create) {
    service.create = async (payload) => {
      ensureValid(spec, payload)
      const input = spec.input ? spec.input(payloadOf(payload)) : payloadOf(payload)
      return mapView(spec, await spec.repository.create!(input))
    }
  }
  if (spec.repository.update) {
    service.update = async (payload) => {
      const id = idFrom(spec, payload)
      ensureValid(spec, payload)
      const input = spec.input ? spec.input(payloadOf(payload)) : payloadOf(payload)
      const row = await spec.repository.update!(id, input)
      return mapView(spec, ensureFound(row, errors(spec).notFound))
    }
  }
  if (spec.repository.remove) {
    service.delete = async (payload) => {
      const id = idFrom(spec, payload)
      const removed = await spec.repository.remove!(id)
      if (!removed) throw new RpcError('not_found', errors(spec).notFound)
      return { id, deleted: true }
    }
  }
  return service
}
