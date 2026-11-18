import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createLibraryItem,
  deleteLibraryItem,
  getLibraryItem,
  latestLibraryVersion,
  listLibraryItems,
  listLibraryVersions,
  publishLibraryItem,
  updateLibraryItem,
} from '@ops-agent/core-db'

import { libraryItemView } from '@ops-agent/core-app'

import { HttpError } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

export function registerLibraryRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/library', async (request: any) => {
    const kind = typeof request.query?.kind === 'string' ? request.query.kind : undefined
    return listLibraryItems(db, kind ? { kind } : {}).map((row) => libraryItemView(db, row))
  })

  app.post('/api/library', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const item = createLibraryItem(db, {
      kind: required(body, 'kind'),
      name: required(body, 'name'),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.draft_content !== undefined
        ? { draftContent: body.draft_content as string | null }
        : {}),
      ...(body.catalog_key !== undefined ? { catalogKey: body.catalog_key as string | null } : {}),
      ...(body.permissions !== undefined
        ? { permissions: body.permissions as Record<string, unknown> }
        : {}),
    })
    reply.code(201)
    return item
  })

  app.put('/api/library/:itemId', async (request: any) => {
    const body = bodyOf(request)
    const item = updateLibraryItem(db, String(request.params.itemId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.draft_content !== undefined
        ? { draftContent: body.draft_content as string | null }
        : {}),
      ...(body.catalog_key !== undefined ? { catalogKey: body.catalog_key as string | null } : {}),
      ...(body.permissions !== undefined
        ? { permissions: body.permissions as Record<string, unknown> }
        : {}),
    })
    if (!item) throw new HttpError(404, '资源不存在')
    return item
  })

  app.delete('/api/library/:itemId', async (request: any) => {
    const id = String(request.params.itemId)
    if (!deleteLibraryItem(db, id)) throw new HttpError(404, '资源不存在')
    return { id, deleted: true }
  })

  app.get('/api/library/:itemId/versions', async (request: any) => {
    const id = String(request.params.itemId)
    if (!getLibraryItem(db, id)) throw new HttpError(404, '资源不存在')
    return listLibraryVersions(db, id)
  })

  app.post('/api/library/:itemId/publish', async (request: any, reply: any) => {
    const id = String(request.params.itemId)
    const body = bodyOf(request)
    const version = publishLibraryItem(
      db,
      id,
      body.content !== undefined ? String(body.content) : undefined,
    )
    if (!version) throw new HttpError(404, '资源不存在')
    reply.code(201)
    return version
  })

  app.get('/api/library/:itemId/latest', async (request: any) => {
    const id = String(request.params.itemId)
    if (!getLibraryItem(db, id)) throw new HttpError(404, '资源不存在')
    const version = latestLibraryVersion(db, id)
    if (!version) throw new HttpError(404, '资源还没有已发布版本')
    return version
  })
}
