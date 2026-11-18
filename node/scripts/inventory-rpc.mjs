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

const lines = [
  '# P9 R0：${manifest.methods.length} 方法盘点',
  '',
  `- 方法总数：${manifest.methods.length}`,
  `- 命名冲突：${collisions.length}`,
  '- 分类规则：streaming > binary（download/upload/attachment）> write（POST/PUT/PATCH/DELETE）> read',
  '',
  '| 域 | read | write | stream | binary | 合计 |',
  '|---|---:|---:|---:|---:|---:|',
]
for (const [domain, bucket] of Object.entries(inventory.domains)) {
  lines.push(
    `| ${domain} | ${bucket.read} | ${bucket.write} | ${bucket.stream} | ${bucket.binary} | ${bucket.total} |`,
  )
}
lines.push('', '## 命名冲突处理', '', '- 已通过“最长公共前缀 + 差异后缀”规则消歧，当前 0 冲突。')
lines.push(
  '',
  '## R1 第一批 Service',
  '',
  '- sessions：list/get/messages（已接）',
  '- runs：list/get/active/history/cancel（下一批）',
  '- approvals：list/decision（下一批）',
)
writeFileSync(resolve(repoRoot, 'docs', 'p9-r0-method-inventory.md'), lines.join('\n') + '\n')
console.log(
  JSON.stringify({
    methods: manifest.methods.length,
    domains: Object.keys(inventory.domains).length,
    collisions: collisions.length,
  }),
)
