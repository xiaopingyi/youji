import { createServer, type Server } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createDataSource,
  createWorkspace,
  listQueryExecutions,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  RedisError,
  executeRedis,
  redisRows,
  validateRedisCommand,
} from '../src/services/data-source-redis'
import { createRpcBatchFServices } from '../src/services/rpc-batch-f'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()))
  }
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-redis-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const workspace = createWorkspace(db, { name: '项目', folders: [] })
  return { db, workspace }
}

function parseCommand(buffer: Buffer): { parts: string[]; rest: Buffer } | null {
  if (buffer.length === 0 || buffer[0] !== 0x2a) return null
  const lineEnd = buffer.indexOf('\r\n')
  if (lineEnd < 0) return null
  const count = Number(buffer.subarray(1, lineEnd).toString())
  let offset = lineEnd + 2
  const parts: string[] = []
  for (let index = 0; index < count; index += 1) {
    const headerEnd = buffer.indexOf('\r\n', offset)
    if (headerEnd < 0) return null
    const length = Number(buffer.subarray(offset + 1, headerEnd).toString())
    const start = headerEnd + 2
    if (buffer.length < start + length + 2) return null
    parts.push(buffer.subarray(start, start + length).toString())
    offset = start + length + 2
  }
  return { parts, rest: buffer.subarray(offset) }
}

async function fakeRedis(options: { password?: string } = {}): Promise<{
  port: number
  commands: string[][]
}> {
  const commands: string[][] = []
  const server = createServer((socket) => {
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
      while (true) {
        const parsed = parseCommand(buffer)
        if (!parsed) break
        buffer = parsed.rest
        commands.push(parsed.parts)
        const name = (parsed.parts[0] ?? '').toUpperCase()
        if (name === 'AUTH') {
          socket.write(
            options.password && parsed.parts[parsed.parts.length - 1] === options.password
              ? '+OK\r\n'
              : '-ERR invalid password\r\n',
          )
        } else if (name === 'SELECT') {
          socket.write('+OK\r\n')
        } else if (name === 'PING') {
          socket.write('+PONG\r\n')
        } else if (name === 'INFO') {
          const body = '# Server\r\nredis_version:7.2.0\r\nconnected_clients:2\r\n'
          socket.write(`$${Buffer.byteLength(body)}\r\n${body}\r\n`)
        } else if (name === 'SCAN') {
          socket.write('*2\r\n$1\r\n0\r\n*2\r\n$1\r\na\r\n$1\r\nb\r\n')
        } else if (name === 'GET') {
          socket.write('$5\r\nvalue\r\n')
        } else {
          socket.write('-ERR unknown command\r\n')
        }
      }
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法获取端口')
  return { port: address.port, commands }
}

describe('validateRedisCommand', () => {
  it('accepts read-only commands and subcommands', () => {
    expect(validateRedisCommand('GET foo')).toEqual(['GET', 'foo'])
    expect(validateRedisCommand('memory usage foo')).toEqual(['memory', 'usage', 'foo'])
    expect(validateRedisCommand('SCAN 0 MATCH x*')).toEqual(['SCAN', '0', 'MATCH', 'x*'])
  })

  it('rejects writes, unknown subcommands, multiple commands and long args', () => {
    expect(() => validateRedisCommand('SET a b')).toThrow('不在只读白名单')
    expect(() => validateRedisCommand('MEMORY PURGE')).toThrow('只允许')
    expect(() => validateRedisCommand('GET a; GET b')).toThrow('一次只能执行一条')
    expect(() => validateRedisCommand('GET a\nGET b')).toThrow('一次只能执行一条')
    expect(() => validateRedisCommand('GET ' + 'x'.repeat(501))).toThrow('参数过长')
    expect(() => validateRedisCommand('')).toThrow('不能为空')
  })
})

describe('redisRows', () => {
  it('shapes INFO, SCAN, arrays and scalars', () => {
    expect(redisRows('INFO', 'redis_version:7.2.0\r\nconnected_clients:2\r\n')).toEqual({
      columns: ['field', 'value'],
      rows: [
        ['redis_version', '7.2.0'],
        ['connected_clients', '2'],
      ],
    })
    expect(redisRows('SCAN', ['0', ['a', 'b']])).toEqual({
      columns: ['cursor', 'key'],
      rows: [
        ['0', 'a'],
        ['0', 'b'],
      ],
    })
    expect(redisRows('MGET', ['x', 'y'])).toEqual({
      columns: ['index', 'value'],
      rows: [
        [0, 'x'],
        [1, 'y'],
      ],
    })
    expect(redisRows('GET', 'value')).toEqual({ columns: ['value'], rows: [['value']] })
  })
})

describe('executeRedis', () => {
  it('authenticates, selects a database and reads replies', async () => {
    const fake = await fakeRedis({ password: 'secret' })
    const result = await executeRedis({
      host: '127.0.0.1',
      port: fake.port,
      username: 'default',
      password: 'secret',
      database: 2,
      parts: ['INFO'],
    })
    expect(result.columns).toEqual(['field', 'value'])
    expect(result.rows).toContainEqual(['redis_version', '7.2.0'])
    expect(fake.commands[0]).toEqual(['AUTH', 'default', 'secret'])
    expect(fake.commands[1]).toEqual(['SELECT', '2'])
    expect(fake.commands[2]).toEqual(['INFO'])
  })

  it('parses SCAN and arrays', async () => {
    const fake = await fakeRedis()
    const result = await executeRedis({
      host: '127.0.0.1',
      port: fake.port,
      parts: ['SCAN', '0'],
    })
    expect(result.rows).toEqual([
      ['0', 'a'],
      ['0', 'b'],
    ])
  })

  it('surfaces server errors and auth failures', async () => {
    const fake = await fakeRedis({ password: 'secret' })
    await expect(
      executeRedis({ host: '127.0.0.1', port: fake.port, parts: ['GET', 'x'] }),
    ).resolves.toMatchObject({ row_count: 1 })
    await expect(
      executeRedis({
        host: '127.0.0.1',
        port: fake.port,
        password: 'wrong',
        parts: ['PING'],
      }),
    ).rejects.toBeInstanceOf(RedisError)
  })
})

describe('data source RPC for redis', () => {
  it('tests connectivity and executes whitelisted queries', async () => {
    const { db, workspace } = setup()
    const fake = await fakeRedis()
    const source = createDataSource(db, {
      workspaceId: workspace.id,
      name: '缓存',
      kind: 'redis',
      endpoint: '127.0.0.1',
      port: fake.port,
      database: null,
      username: null,
      passwordCiphertext: null,
    })
    const services = createRpcBatchFServices(db, undefined, {
      decrypt: () => 'secret',
    })

    const test = (await services['ops.data-sources']!.test!({ source_id: source.id })) as any
    expect(test).toMatchObject({ ok: true, kind: 'redis', row_count: 1 })

    const query = (await services['ops.data-sources.query']!.create!({
      source_id: source.id,
      statement: 'SCAN 0',
    })) as any
    expect(query.row_count).toBe(2)
    expect(listQueryExecutions(db, source.id)).toHaveLength(1)

    await expect(
      services['ops.data-sources.query']!.create!({
        source_id: source.id,
        statement: 'SET a b',
      }),
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })
})
