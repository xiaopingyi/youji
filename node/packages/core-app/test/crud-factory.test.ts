import { describe, expect, it } from 'vitest'
import { createCrudService, createReadService } from '../src/services/crud-factory'

function repository() {
  const rows = new Map<string, { id: string; name: string }>()
  return {
    rows,
    list: () => [...rows.values()],
    get: (id: string) => rows.get(id) ?? null,
    create: (input: any) => {
      const row = { id: String(input.id), name: String(input.name) }
      rows.set(row.id, row)
      return row
    },
    update: (id: string, patch: any) => {
      const row = rows.get(id)
      if (!row) return null
      const next = { ...row, ...patch, id }
      rows.set(id, next)
      return next
    },
    remove: (id: string) => rows.delete(id),
  }
}

describe('crud factory', () => {
  it('exposes list/get with mapped views', async () => {
    const repo = repository()
    repo.rows.set('a', { id: 'a', name: 'A' })
    const service = createReadService({ repository: repo, view: (row) => ({ ...row, extra: 1 }) })
    expect(await service.list!({})).toEqual([{ id: 'a', name: 'A', extra: 1 }])
    expect(await service.get!({ id: 'a' })).toMatchObject({ id: 'a', extra: 1 })
  })

  it('throws not_found for missing rows', async () => {
    const service = createReadService({ repository: repository() })
    await expect(service.get!({ id: 'missing' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('validates create payload', async () => {
    const service = createCrudService({
      repository: repository(),
      validate: (payload) => (payload.name ? null : 'name 不能为空'),
    })
    await expect(service.create!({})).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('creates, updates and deletes', async () => {
    const service = createCrudService({ repository: repository() })
    expect(await service.create!({ id: 'a', name: 'A' })).toMatchObject({ id: 'a' })
    expect(await service.update!({ id: 'a', name: 'B' })).toMatchObject({ name: 'B' })
    expect(await service.delete!({ id: 'a' })).toEqual({ id: 'a', deleted: true })
    await expect(service.delete!({ id: 'a' })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('applies pagination when requested', async () => {
    const repo = repository()
    for (let index = 0; index < 5; index += 1) {
      repo.rows.set(String(index), { id: String(index), name: String(index) })
    }
    const service = createReadService({ repository: repo, pagination: true })
    expect(await service.list!({ limit: 2, offset: 1 })).toHaveLength(2)
  })
})
