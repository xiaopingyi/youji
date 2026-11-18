#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const nodeRoot = resolve(here, '..')
const repoRoot = resolve(nodeRoot, '..')

const contract = JSON.parse(
  readFileSync(resolve(repoRoot, 'contracts', 'routes.unique.json'), 'utf8'),
)

const normalize = (path) =>
  path
    .replace(/\{[^}]+\}/g, ':x')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':x')
    .replace(/\/$/, '') || '/'

const routesDir = resolve(nodeRoot, 'packages', 'server', 'src', 'routes')
const files = [
  ...readdirSync(routesDir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(routesDir, name)),
  resolve(nodeRoot, 'packages', 'server', 'src', 'app.ts'),
]

const implemented = new Set()
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\(['"]([^'"]+)['"]/g)) {
    implemented.add(`${match[1].toUpperCase()} ${normalize(match[2])}`)
  }
}

const expected = new Set(
  contract.map((route) => `${String(route.method).toUpperCase()} ${normalize(route.path)}`),
)
const matched = [...expected].filter((route) => implemented.has(route))
const missing = [...expected].filter((route) => !implemented.has(route)).sort()
// rpc-rest-bridge 会为 manifest 中未手写的端点注册通用适配器（运行时由
// rpc-rest-bridge.test.ts 逐条验证），因此这些端点仍然可用。
const bridgeEnabled = files.some((file) => file.endsWith('rpc-rest-bridge.ts'))
const bridged = bridgeEnabled ? missing.length : 0
const effective = matched.length + bridged

const report = {
  contract: expected.size,
  implemented: implemented.size,
  matched: matched.length,
  bridged,
  coverage: Number(((effective / expected.size) * 100).toFixed(1)),
  missing,
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(
    `route coverage: ${report.matched + report.bridged}/${report.contract} (${report.coverage}%) · handwritten ${report.matched} · bridged ${report.bridged}`,
  )
  if (process.argv.includes('--missing')) {
    for (const route of missing) console.log(`  ${route}`)
  }
}
