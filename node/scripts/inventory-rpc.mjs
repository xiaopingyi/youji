#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const manifest = JSON.parse(
  readFileSync(resolve(repoRoot, 'contracts', 'rpc-manifest.json'), 'utf8'),
)
const collisions = JSON.parse(
  readFileSync(resolve(repoRoot, 'contracts', 'rpc-collisions.json'), 'utf8'),
)

const binaryHints = ['download', 'upload', 'attachment']
function classify(entry) {
  if (entry.streaming) return 'stream'
  if (binaryHints.some((hint) => entry.http.path.includes(hint))) return 'binary'
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(entry.http.method)) return 'write'
  return 'read'
}

const domains = new Map()
for (const entry of manifest.methods) {
  const domain = entry.rpc.split('.')[0]
  const bucket = domains.get(domain) ?? { read: 0, write: 0, stream: 0, binary: 0, methods: [] }
  const kind = classify(entry)
  bucket[kind] += 1
  bucket.methods.push({ rpc: entry.rpc, kind, http: entry.http })
  domains.set(domain, bucket)
}

const inventory = {
  generated_at: new Date().toISOString(),
  methods: manifest.methods.length,
  collisions: collisions.length,
  domains: Object.fromEntries(
    [...domains.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([domain, bucket]) => [
        domain,
        {
          read: bucket.read,
          write: bucket.write,
          stream: bucket.stream,
          binary: bucket.binary,
          total: bucket.methods.length,
          methods: bucket.methods,
        },
      ]),
  ),
}
writeFileSync(
  resolve(repoRoot, 'contracts', 'rpc-inventory.json'),
  JSON.stringify(inventory, null, 2) + '\n',
)

console.log(
  JSON.stringify({
    methods: manifest.methods.length,
    domains: Object.keys(inventory.domains).length,
    collisions: collisions.length,
  }),
)
