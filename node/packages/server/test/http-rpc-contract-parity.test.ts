import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  applySchema,
  createAccessNode,
  createConnectionLink,
  createInteractionProfile,
  createServerTarget,
  createWorkspace,
  openDatabase,
  otpCredentials,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { closeMemoryRuntime, configureMemoryRuntime } from '@ops-agent/core-app'

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

/**
 * 设置域的 HTTP/RPC 契约对齐测试。
 *
 * 历史上设置页多次白屏，根因都是同一条：HTTP 路由返回视图对象，RPC 通道返回
 * 仓储原始行或另一种形状（connection-groups 字符串数组、memories 裸数组、
 * read_roots 为 null 等）。这里对 manifest 里所有设置域 GET 路由同时走两条
 * 通道，对比结构，并对关键数组字段做显式断言。
 */

interface ManifestMethod {
  rpc: string
  service: string
  operation: string
  streaming?: boolean
  http: { method: string; path: string }
}

const contractsDir = resolve(process.cwd(), '..', 'contracts')
const manifest = JSON.parse(
  readFileSync(join(contractsDir, 'rpc-manifest.json'), 'utf8'),
) as { methods: ManifestMethod[] }

const auth = { authorization: 'Bearer test-token' }

let dir = ''
let handle: DatabaseHandle
let db: OpsDatabase
let app: ReturnType<typeof buildApp>
let services: ReturnType<typeof createRpcServices>
let workspaceId = ''
let otpId = ''
let serverAlias = ''
let nodeName = ''
let linkName = ''

/** 只比较结构和类型：忽略具体值、时间戳与数组顺序。 */
function shape(value: unknown): unknown {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    return value.length > 0 ? ['array', shape(value[0])] : ['array']
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = shape((value as Record<string, unknown>)[key])
    }
    return out
  }
  return typeof value
}

function resolveRequest(
  path: string,
): { url: string; payload: Record<string, unknown> } | null {
  // 依赖真实密钥解密，形状对比没有意义
  if (/\{credential_id\}\/(code|uri)$/.test(path)) return null

  const params: Record<string, { key: string; value?: string }> = {
    '{workspace_id}': { key: 'workspace_id', value: workspaceId },
    '{credential_id}': { key: 'credential_id', value: otpId },
    // 未预置 provider / recording：跳过带这些参数的路由
    '{provider_id}': { key: 'provider_id' },
    '{recording_id}': { key: 'recording_id' },
  }

  let url = path
  const payload: Record<string, unknown> = {}
  for (const [token, meta] of Object.entries(params)) {
    if (!url.includes(token)) continue
    if (!meta.value) return null
    url = url.split(token).join(meta.value)
    payload[meta.key] = meta.value
  }
  if (url.includes('{')) return null
  return { url, payload }
}

async function httpGet(path: string): Promise<unknown> {
  const response = await app.inject({ method: 'GET', url: path, headers: auth })
  expect(
    response.statusCode,
    `GET ${path} -> ${response.statusCode} ${response.body.slice(0, 200)}`,
  ).toBe(200)
  return response.json()
}

async function tryHttpGet(
  path: string,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
  const response = await app.inject({ method: 'GET', url: path, headers: auth })
  if (response.statusCode === 200) return { ok: true, body: response.json() }
  return { ok: false, status: response.statusCode }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ops-agent-contract-'))
  handle = openDatabase(join(dir, 'contract.db'))
  applySchema(handle.sqlite, readSchemaFile(join(contractsDir, 'schema.sql')))
  db = handle.db
  configureMemoryRuntime({ databasePath: join(dir, 'contract.db'), mirrorRoot: null })

  workspaceId = createWorkspace(db, { name: '契约测试工作区', folders: [] }).id

  otpId = randomUUID()
  db.insert(otpCredentials)
    .values({
      id: otpId,
      name: '契约测试口令',
      issuer: 'contract',
      account: 'contract',
      groupName: '契约组',
      secretCiphertext: 'not-a-real-secret',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      enabled: true,
    })
    .run()

  const profile = createInteractionProfile(db, {
    name: '契约流程',
    steps: '',
    timeoutSeconds: 12,
    enabled: true,
  })

  const server = createServerTarget(db, {
    alias: 'contract-target',
    name: '契约目标',
    groupName: '契约组',
    otpCredentialId: otpId,
    interactionProfileId: profile.id,
    // 刻意不传 readRoots / restartableServices：数据库里是 null，
    // 视图层必须归一化成数组
  })
  serverAlias = server.alias

  const node = createAccessNode(db, {
    name: '契约跳板',
    kind: 'bastion',
    groupName: '契约组',
  })
  nodeName = node.name

  const link = createConnectionLink(db, {
    name: '契约链路',
    groupName: '契约组',
    targetId: server.id,
    nodeIds: [node.id],
  })
  linkName = link.name

  app = buildApp({ db, apiToken: 'test-token' })
  services = createRpcServices(db)
})

afterAll(async () => {
  closeMemoryRuntime()
  await app.close()
  handle.sqlite.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('HTTP/RPC contract parity', () => {
  it('HTTP and RPC return the same shape for every parameter-free GET route', async () => {
    // 全量：所有无路径参数、非流式的 GET 路由（含设置域之外的列表）
    const methods = manifest.methods.filter(
      (method) =>
        method.http.method === 'GET' &&
        !method.streaming &&
        !method.http.path.includes('{') &&
        // agent 侧使用独立的 agent 令牌，不走 API bearer
        !method.http.path.startsWith('/api/agent/'),
    )
    expect(methods.length).toBeGreaterThan(40)

    const skipped: string[] = []
    let checked = 0
    for (const method of methods) {
      // 导出类接口返回 CSV/文本，不做 JSON 结构对比
      if (method.http.path.endsWith('/export')) {
        skipped.push(method.rpc)
        continue
      }
      const request = resolveRequest(method.http.path)
      if (!request) {
        skipped.push(method.rpc)
        continue
      }
      const http = await tryHttpGet(request.url)
      if (!http.ok) {
        // 需要额外查询参数（如 workspace_id/session_id）的接口不参与通扫；
        // 4xx 说明是入参约束，5xx 视为真实故障。
        expect(
          http.status,
          `${method.rpc} 返回 ${http.status}`,
        ).toBeLessThan(500)
        skipped.push(method.rpc)
        continue
      }
      const impl = services[method.service]?.[method.operation]
      expect(typeof impl, `缺少 RPC 实现：${method.rpc}`).toBe('function')
      const rpcBody = await impl!(request.payload, {})
      expect(shape(rpcBody), `HTTP/RPC 形状不一致：${method.rpc}`).toEqual(
        shape(http.body),
      )
      checked += 1
    }

    // 导出类接口返回文本，另有少量接口需要额外查询参数，均记录在 skipped 中
    expect(skipped.length + checked).toBe(methods.length)
    expect(checked).toBeGreaterThan(40)
    console.log(`contract sweep: checked=${checked} skipped=${skipped.length}`)
  })

  it('settings list views keep arrays as arrays and groups as aggregates', async () => {
    const servers = (await httpGet('/api/settings/servers')) as Array<
      Record<string, unknown>
    >
    expect(servers.length).toBeGreaterThan(0)
    for (const server of servers) {
      expect(Array.isArray(server.read_roots), 'read_roots 必须是数组').toBe(true)
      expect(
        Array.isArray(server.restartable_services),
        'restartable_services 必须是数组',
      ).toBe(true)
    }
    const seeded = servers.find((server) => server.alias === serverAlias)
    expect(seeded?.read_roots).toEqual([])
    expect(seeded?.restartable_services).toEqual([])

    const nodes = (await httpGet('/api/settings/access-nodes')) as Array<
      Record<string, unknown>
    >
    for (const node of nodes) {
      expect(Array.isArray(node.used_by_links), 'used_by_links 必须是数组').toBe(
        true,
      )
    }
    const seededNode = nodes.find((node) => node.name === nodeName)
    expect(seededNode?.used_by_links).toContain(linkName)

    const links = (await httpGet('/api/settings/connections')) as Array<
      Record<string, unknown>
    >
    for (const link of links) {
      expect(Array.isArray(link.node_ids), 'node_ids 必须是数组').toBe(true)
    }

    const otp = (await httpGet('/api/settings/otp-credentials')) as Array<
      Record<string, unknown>
    >
    for (const item of otp) {
      expect(Array.isArray(item.linked_servers), 'linked_servers 必须是数组').toBe(
        true,
      )
    }
    const seededOtp = otp.find((item) => item.id === otpId)
    expect(seededOtp?.linked_servers).toContain(serverAlias)

    const groups = (await httpGet('/api/settings/connection-groups')) as Array<
      Record<string, unknown>
    >
    const seededGroup = groups.find((group) => group.name === '契约组')
    expect(seededGroup).toMatchObject({
      name: '契约组',
      servers: 1,
      nodes: 1,
      links: 1,
      otp: 1,
      total: 4,
    })
    for (const group of groups) {
      expect(typeof group.name).toBe('string')
      expect(typeof group.total).toBe('number')
    }

    const memories = (await httpGet(
      `/api/workspaces/${workspaceId}/memories`,
    )) as Record<string, unknown>
    expect(memories.workspace_id).toBe(workspaceId)
    expect(Array.isArray(memories.items), 'items 必须是数组').toBe(true)
    expect(typeof memories.status_counts).toBe('object')
  })
})