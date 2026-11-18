import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import manifest from '../../../../contracts/rpc-manifest.json'
import { BRIDGED_BODY_SCHEMAS } from '../src/routes/bridged-body-schemas'
import {
  BRIDGED_WRITE_ROUTES_WITHOUT_BODY,
  GENERATED_BRIDGED_BODY_SCHEMAS,
} from '../src/routes/bridged-body-schemas.generated'

interface ManifestEntry {
  rpc: string
  http: { method: string; path: string }
}

const normalize = (path: string): string =>
  path
    .replace(/\{[^}]+\}/g, ':x')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':x')
    .replace(/\/$/, '') || '/'

function bridgedWriteRpcs(): string[] {
  const routesDir = join(process.cwd(), 'packages', 'server', 'src', 'routes')
  const handwritten = new Set<string>()
  for (const file of readdirSync(routesDir).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(join(routesDir, file), 'utf8')
    for (const match of source.matchAll(/app\.(post|put|patch|delete)\(['"]([^'"]+)['"]/g)) {
      handwritten.add(`${(match[1] ?? '').toUpperCase()} ${normalize(match[2] ?? '')}`)
    }
  }
  return (manifest as { methods: ManifestEntry[] }).methods
    .filter((entry) => {
      const method = entry.http.method.toUpperCase()
      return (
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
        !handwritten.has(`${method} ${normalize(entry.http.path)}`)
      )
    })
    .map((entry) => entry.rpc)
}

describe('bridged body schemas', () => {
  it('覆盖每条桥接写路由：有请求体的逐字段校验，无请求体的单独登记', () => {
    const bridged = bridgedWriteRpcs()
    expect(bridged.length).toBe(69)
    expect(Object.keys(GENERATED_BRIDGED_BODY_SCHEMAS).length).toBe(41)
    expect(BRIDGED_WRITE_ROUTES_WITHOUT_BODY.length).toBe(28)
    const covered = new Set([
      ...Object.keys(GENERATED_BRIDGED_BODY_SCHEMAS),
      ...BRIDGED_WRITE_ROUTES_WITHOUT_BODY,
    ])
    expect(bridged.filter((rpc) => !covered.has(rpc))).toEqual([])
  })

  it('必填字段缺失或类型错误返回校验失败', () => {
    const schema = BRIDGED_BODY_SCHEMAS['ops.projects.resources.create']
    expect(schema).toBeDefined()
    expect(schema?.safeParse({ server_id: 'srv-1' }).success).toBe(true)
    expect(schema?.safeParse({}).success).toBe(false)
    expect(schema?.safeParse({ server_id: 42 }).success).toBe(false)

    const endpoint = BRIDGED_BODY_SCHEMAS['ops.agent-endpoints.create']
    expect(
      endpoint?.safeParse({ workspace_id: 'w1', name: 'a', server_alias: 'srv' }).success,
    ).toBe(true)
    expect(endpoint?.safeParse({ workspace_id: 'w1' }).success).toBe(false)
  })

  it('可选字段允许省略，额外字段保持透传', () => {
    const schema = BRIDGED_BODY_SCHEMAS['ops.projects.resources.create']
    const parsed = schema?.safeParse({
      server_id: 'srv-1',
      environment: 'prod',
      role: 'primary',
      extra: true,
    })
    expect(parsed?.success).toBe(true)
    expect(parsed?.success ? parsed.data : {}).toMatchObject({ extra: true })
  })
})
