import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 包依赖边界：通用内核（core-agent、memory-core 等）不能依赖运维领域包，
 * 领域能力只能在 worker/core-app/server 里组装后注入。
 */
const ALLOWED: Record<string, string[] | '*'> = {
  contracts: [],
  rpc: [],
  'agent-client': [],
  'core-db': [],
  'core-safety': [],
  'core-policy': [],
  'core-context': [],
  'core-knowledge': [],
  'core-connect': [],
  'memory-core': [],
  'memory-ops-adapter': ['memory-core'],
  'core-tools': ['core-safety'],
  'core-agent': ['core-db'],
  'core-app': [
    'core-agent',
    'core-connect',
    'core-context',
    'core-db',
    'core-knowledge',
    'core-safety',
    'core-tools',
    'memory-core',
    'memory-ops-adapter',
    'rpc',
  ],
  worker: [
    'core-agent',
    'core-app',
    'core-connect',
    'core-db',
    'core-policy',
    'core-safety',
    'core-tools',
    'memory-core',
    'memory-ops-adapter',
  ],
  server: '*',
}

const packagesDir = resolve(process.cwd(), 'packages')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|mts)$/.test(name) ? [path] : []
  })
}

function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  return [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
}

describe('package boundaries', () => {
  const packages = readdirSync(packagesDir).filter((name) =>
    statSync(join(packagesDir, name, 'src'), { throwIfNoEntry: false })?.isDirectory(),
  )

  it('每个包都登记了依赖规则', () => {
    expect(packages.filter((name) => !(name in ALLOWED))).toEqual([])
  })

  it('只依赖允许的内部包，且不越过包边界直接引用其他包的源码', () => {
    const violations: string[] = []
    for (const name of packages) {
      const allowed = ALLOWED[name]
      const srcDir = join(packagesDir, name, 'src')
      for (const file of sourceFiles(srcDir)) {
        for (const spec of importsOf(file)) {
          const where = relative(packagesDir, file)
          const internal = /^@ops-agent\/([a-z-]+)/.exec(spec)?.[1]
          if (internal && internal !== name && allowed !== '*' && !allowed?.includes(internal)) {
            violations.push(`${where} → @ops-agent/${internal}`)
          }
          if (spec.startsWith('.')) {
            const target = relative(packagesDir, resolve(file, '..', spec))
            const [targetPackage, area] = target.split(/[\\/]/)
            if (targetPackage !== name && area === 'src') {
              violations.push(`${where} → ${spec}（请改用 @ops-agent/${targetPackage}）`)
            }
          }
        }
      }
    }
    expect(violations).toEqual([])
  })
})
