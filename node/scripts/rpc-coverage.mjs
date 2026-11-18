#!/usr/bin/env node
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import manifest from '../../contracts/rpc-manifest.json' with { type: 'json' }
import { createRpcServices } from '../packages/server/src/rpc-registry.ts'
import { applySchema, openDatabase, readSchemaFile } from '../packages/core-db/src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'ops-rpc-cov-'))
const handle = openDatabase(join(dir, 't.db'))
applySchema(handle.sqlite, readSchemaFile(resolve(process.cwd(), '..', 'contracts', 'schema.sql')))
const services = createRpcServices(handle.db)
const STREAMS = new Set(['runs.events'])

const ACTIONS = new Set([
  'execute',
  'rollback',
  'cancel',
  'stop',
  'test',
  'detect',
  'fetch',
  'import',
  'export',
  'discover',
  'duplicate',
  'install',
  'rotate',
  'reset',
  'ack',
  'resolve',
  'confirm',
  'forget',
  'publish',
  'submit',
  'retry',
  'scan',
  'sample',
  'escalate',
  'query',
  'run',
  'connect',
  'pick-folder',
  'compact',
  'rebuild',
  'edit',
  'branch',
  'interject',
  'move',
  'claim',
  'enroll',
  'heartbeat',
  'refresh',
  'read',
  'pin',
  'notify',
  'set-default',
  'workflow',
  'exception',
  'sync',
  'export-backup',
  'import-backup',
])

function classify(entry) {
  if (entry.streaming) return 'stream'
  if (/download|upload|attachment/i.test(entry.http.path)) return 'binary'
  const tail = entry.rpc.split('.').at(-1)
  if (ACTIONS.has(tail)) return 'manual'
  if (entry.http.method === 'GET') return 'auto'
  if (
    entry.http.method === 'POST' ||
    entry.http.method === 'PUT' ||
    entry.http.method === 'PATCH' ||
    entry.http.method === 'DELETE'
  ) {
    return 'auto'
  }
  return 'manual'
}

const items = manifest.methods.map((entry) => {
  const kind = classify(entry)
  const available =
    typeof services[entry.service]?.[entry.operation] === 'function' ||
    (entry.streaming && STREAMS.has(entry.rpc))
  return { rpc: entry.rpc, kind, available, http: entry.http }
})

const summary = { auto: 0, manual: 0, stream: 0, binary: 0 }
const available = { auto: 0, manual: 0, stream: 0, binary: 0 }
for (const item of items) {
  summary[item.kind] += 1
  if (item.available) available[item.kind] += 1
}
writeFileSync(
  resolve(process.cwd(), '..', 'contracts', 'rpc-coverage.json'),
  JSON.stringify(
    {
      generated_at: new Date().toISOString(),
      total: items.length,
      summary,
      available,
      methods: items,
    },
    null,
    2,
  ) + '\n',
)
console.log(JSON.stringify({ summary, available, total: items.length }))
handle.sqlite.close()
