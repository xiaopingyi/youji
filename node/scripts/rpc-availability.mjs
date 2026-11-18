#!/usr/bin/env node
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRpcServices } from '../packages/server/src/rpc-registry.ts'
import { applySchema, openDatabase, readSchemaFile } from '../packages/core-db/src/index.ts'
import manifest from '../../contracts/rpc-manifest.json' with { type: 'json' }

const dir = mkdtempSync(join(tmpdir(), 'ops-rpc-cov-'))
const handle = openDatabase(join(dir, 't.db'))
applySchema(handle.sqlite, readSchemaFile(resolve(process.cwd(), '..', 'contracts', 'schema.sql')))
const services = createRpcServices(handle.db)
const domains = new Map()
for (const entry of manifest.methods) {
  const domain = entry.rpc.split('.')[0]
  const bucket = domains.get(domain) ?? { available: 0, unavailable: 0, missing: [] }
  if (typeof services[entry.service]?.[entry.operation] === 'function') bucket.available += 1
  else {
    bucket.unavailable += 1
    bucket.missing.push(entry.rpc)
  }
  domains.set(domain, bucket)
}
let totalA = 0,
  totalU = 0
for (const [domain, b] of [...domains.entries()].sort(
  (a, b) => b[1].unavailable - a[1].unavailable,
)) {
  totalA += b.available
  totalU += b.unavailable
  console.log(`${domain}\t${b.available}\t${b.unavailable}`)
}
console.log(`TOTAL\t${totalA}\t${totalU}`)
handle.sqlite.close()
