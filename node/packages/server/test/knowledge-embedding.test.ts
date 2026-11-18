import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  upsertAppSettings,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: ReturnType<typeof createServer>[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-kb-embedding-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  }
})

/** 极简 embedding 服务：包含“磁盘”的文本映射到 [1,0]，其余映射到 [0,1]。 */
async function embeddingServer(): Promise<string> {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      let inputs: string[] = []
      try {
        const parsed = JSON.parse(body) as { input?: unknown }
        inputs = Array.isArray(parsed.input)
          ? parsed.input.map(String)
          : [String(parsed.input ?? '')]
      } catch {
        inputs = []
      }
      response.setHeader('content-type', 'application/json')
      response.end(
        JSON.stringify({
          data: inputs.map((text, index) => ({
            index,
            embedding: text.includes('磁盘') || text.includes('内容') ? [1, 0] : [0, 1],
          })),
        }),
      )
    })
  })
  servers.push(server)
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}/v1`
}

describe('knowledge embedding', () => {
  it('启用 embedding 后按向量召回无关键词重叠的文档', async () => {
    const { db } = createDatabase()
    const baseUrl = await embeddingServer()
    upsertAppSettings(db, {
      embeddingEnabled: true,
      embeddingBaseUrl: baseUrl,
      embeddingModel: 'embedding-test',
    })
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/knowledge/documents',
      payload: { title: '存储说明', content: '完全无关的内容' },
    })
    expect(created.statusCode).toBe(201)
    const documentId = created.json().id as string

    const searched = await app.inject({
      method: 'POST',
      url: '/api/knowledge/search',
      payload: { query: '磁盘', top_k: 5 },
    })
    expect(searched.statusCode).toBe(200)
    const hits = searched.json() as Array<{ document_id: string; score: number }>
    expect(hits[0]?.document_id).toBe(documentId)
    expect(hits[0]?.score).toBeGreaterThan(0)

    await app.close()
  })

  it('未启用 embedding 时保持关键词检索（无命中即为空）', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({
      method: 'POST',
      url: '/api/knowledge/documents',
      payload: { title: '存储说明', content: '完全无关的内容' },
    })
    const searched = await app.inject({
      method: 'POST',
      url: '/api/knowledge/search',
      payload: { query: '磁盘', top_k: 5 },
    })
    expect(searched.json()).toEqual([])
    await app.close()
  })
})
