#!/usr/bin/env node
/* 桌面端 RPC ↔ HTTP 契约巡检：对 manifest 里每个 GET 路由同时走 REST 与 RPC，比较形状。
 *
 * 用法（对运行中的客户端后端，只读）：
 *   node e2e/rpc-parity-audit.mjs --base http://127.0.0.1:8787 --token-file "$HOME/Library/Application Support/YOUJI/api-token"
 * 隔离环境：
 *   base/token 由 e2e harness 注入。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = { base: 'http://127.0.0.1:8787', tokenFile: '', token: '' }
for (let i = 2; i < process.argv.length; i += 1) {
  const item = process.argv[i]
  if (item === '--base') args.base = process.argv[++i]
  else if (item === '--token-file') args.tokenFile = process.argv[++i]
  else if (item === '--token') args.token = process.argv[++i]
}
const token =
  args.token || (args.tokenFile ? fs.readFileSync(args.tokenFile, 'utf8').trim() : '')
const auth = token ? { Authorization: `Bearer ${token}` } : {}
const manifest = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'webui/src/api/rpc-routes.json'), 'utf8'),
)

const get = async (path, method = 'GET', body) => {
  const res = await fetch(args.base + path, {
    method,
    headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = { __text: text.slice(0, 120) }
  }
  return { status: res.status, json }
}
const rpc = async (method, payload = {}) => {
  const res = await fetch(`${args.base}/api/rpc`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ method, payload }),
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

const shape = (value) => {
  if (Array.isArray(value)) return { kind: 'array', item: value.length ? shape(value[0]) : null }
  if (value === null) return { kind: 'null' }
  if (typeof value === 'object') {
    return {
      kind: 'object',
      keys: Object.keys(value).sort(),
      sample: Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, 60)
        .map(([k, v]) => [k, typeOf(v)]),
    }
  }
  return { kind: typeof value }
}
const typeOf = (v) => {
  if (Array.isArray(v)) return `array<${v.length}>`
  if (v === null) return 'null'
  if (typeof v === 'object') return 'object'
  return typeof v
}
const diff = (rest, rpcShape, label, issues) => {
  if (!rest || !rpcShape) return
  if (rest.kind !== rpcShape.kind) {
    if (!(rest.kind === 'null' || rpcShape.kind === 'null')) {
      issues.push(`${label}: kind rest=${rest.kind} rpc=${rpcShape.kind}`)
    }
    return
  }
  if (rest.kind === 'array') {
    if (rest.item && rpcShape.item) diff(rest.item, rpcShape.item, `${label}[]`, issues)
    return
  }
  if (rest.kind === 'object') {
    const missing = rest.keys.filter((k) => !rpcShape.keys.includes(k))
    const extra = rpcShape.keys.filter((k) => !rest.keys.includes(k))
    if (missing.length) issues.push(`${label}: RPC 缺少 ${missing.join(',')}`)
    if (extra.length) issues.push(`${label}: RPC 多出 ${extra.join(',')}`)
    const restMap = new Map(rest.sample)
    for (const [k, t] of rpcShape.sample) {
      if (restMap.has(k) && restMap.get(k) !== t) {
        issues.push(`${label}.${k}: type rest=${restMap.get(k)} rpc=${t}`)
      }
    }
  }
}

// ---- 样本 ID ----
const pick = (list, key, fallback) => list?.[0]?.[key] ?? fallback
const workspaces = (await get('/api/workspaces')).json ?? []
const sessions = (await get('/api/sessions')).json ?? []
const providers = (await get('/api/settings/model-providers')).json ?? []
const servers = (await get('/api/settings/servers')).json ?? []
const ws = pick(workspaces, 'id')
const sid = pick(sessions, 'id')
const runs = (await get(`/api/sessions/${sid}/runs`)).json ?? []
const run = pick(runs, 'id')
const provider = pick(providers, 'id')
const providerModels = provider
  ? ((await get(`/api/settings/model-providers/${provider}/models`)).json ?? [])
  : []
const credentials = (await get('/api/settings/otp-credentials')).json ?? []
const tasks = (await get('/api/scheduled-tasks')).json ?? []
const audits = ((await get('/api/audit-logs?limit=5')).json?.items ?? [])
const library = (await get('/api/library')).json ?? []
const agents = (await get('/api/agents')).json ?? []
const documents = (await get('/api/knowledge/documents')).json ?? []
const changes = (await get('/api/ops/changes')).json ?? []
const sources = (await get('/api/ops/data-sources')).json ?? []
const endpoints = (await get('/api/ops/agent-endpoints')).json ?? []
const jobs = (await get('/api/ops/jobs')).json ?? []
const pages = ws ? ((await get(`/api/ops/projects/${ws}/wiki/pages`)).json ?? []) : []
const findings = ws ? ((await get(`/api/ops/projects/${ws}/findings`)).json ?? []) : []
const backups = (await get('/api/ops/backups')).json ?? []
const alerts = (await get('/api/ops/alert-rules')).json ?? []

const ids = {
  workspace_id: ws,
  session_id: sid,
  run_id: run,
  provider_id: provider,
  entry_id: pick(providerModels, 'id'),
  credential_id: pick(credentials, 'id'),
  target_id: pick(servers, 'id'),
  task_id: pick(tasks, 'id'),
  audit_id: pick(audits, 'id'),
  item_id: pick(library, 'id'),
  agent_id: pick(agents, 'id'),
  document_id: pick(documents, 'id'),
  change_id: pick(changes, 'id'),
  source_id: pick(sources, 'id'),
  endpoint_id: pick(endpoints, 'id'),
  job_id: (jobs.jobs ?? jobs)[0]?.id ?? pick(jobs, 'id'),
  page_id: pick(pages, 'id'),
  finding_id: pick(findings, 'id'),
  backup_id: pick(backups, 'id'),
  alert_id: pick(alerts, 'id'),
  approval_id: null,
  recording_id: null,
  eval_run_id: null,
  ref_id: null,
  checkpoint_id: null,
  plan_id: null,
  memory_id: null,
  call_id: null,
  message_id: null,
  tool_name: null,
  server_id: pick(servers, 'alias'),
  rule_id: pick(alerts, 'id'),
  policy_id: null,
  delivery_id: null,
  route_id: null,
  channel_id: null,
  exception_id: null,
  link_id: null,
  node_id: null,
  profile_id: null,
}

const skipPattern =
  /(download|export|\/events$|history|stream|raw|binary|pick-folder|browse-native|candidates\/fetch|providers\/.*\/detect|otp-credentials\/.*\/(code|uri)|wiki\/pages\/.*\/versions|wiki\/search|memory-status|^\/api\/agent\/|^\/api\/ops\/alerts\/)/

let checked = 0
let skipped = 0
const failures = []

for (const route of manifest) {
  if (route.method !== 'GET') continue
  if (skipPattern.test(route.path)) {
    skipped += 1
    continue
  }
  const keys = [...route.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1])
  const missing = keys.filter((k) => !ids[k])
  if (missing.length) {
    skipped += 1
    continue
  }
  let restPath = route.path
  const payload = {}
  for (const key of keys) {
    restPath = restPath.replace(`{${key}}`, encodeURIComponent(ids[key]))
    payload[key] = ids[key]
  }
  const workspaceScoped =
    /^\/api\/ops\/(backups|finding-exceptions)/.test(route.path) && ids.workspace_id
  if (workspaceScoped) {
    restPath += `?workspace_id=${encodeURIComponent(ids.workspace_id)}`
    payload.workspace_id = ids.workspace_id
  }
  if (/^\/api\/ops\/backups/.test(route.path) && ids.server_id) {
    restPath += `${restPath.includes('?') ? '&' : '?'}server_id=${encodeURIComponent(ids.server_id)}`
    payload.server_id = ids.server_id
  }
  let rest
  let rpcRes
  try {
    rest = await get(restPath)
    rpcRes = await rpc(route.rpc, payload)
  } catch (error) {
    failures.push({
      path: route.path,
      rpc: route.rpc,
      issues: [`请求失败：${error instanceof Error ? error.message : String(error)}`],
    })
    continue
  }
  checked += 1
  const issues = []
  if (rpcRes.json && rpcRes.json.ok === false) {
    // 两边都拒绝且状态一致，视为契约一致（参数不足等）。
    if (!(rest.status >= 400 && rest.status === rpcRes.status)) {
      issues.push(
        `RPC 失败 ${rpcRes.json.error?.code}:${rpcRes.json.error?.message}（REST ${rest.status}）`,
      )
    }
  } else if (rest.status >= 400) {
    issues.push(`REST ${rest.status}：${JSON.stringify(rest.json).slice(0, 140)}`)
  } else if (rpcRes.json?.ok) {
    diff(shape(rest.json), shape(rpcRes.json.result), route.path, issues)
  }
  if (issues.length) {
    failures.push({ path: route.path, rpc: route.rpc, issues })
  }
}

for (const failure of failures) {
  console.log(`\n### ${failure.path} | ${failure.rpc}`)
  for (const issue of failure.issues) console.log(`  - ${issue}`)
}
console.log(`\nRPC↔REST 巡检：checked=${checked} skipped=${skipped} issues=${failures.length}`)
process.exitCode = failures.length > 0 ? 1 : 0
