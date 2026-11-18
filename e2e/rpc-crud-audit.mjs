import fs from 'node:fs'
/* 桌面端 RPC 写接口巡检：按 UI 的 snake_case 入参创建/更新/删除，全部应成功。
 * 用法：node e2e/rpc-crud-audit.mjs --base http://127.0.0.1:8787 --token-file "$HOME/Library/Application Support/YOUJI/api-token"
 */
const args = { base: 'http://127.0.0.1:8787', tokenFile: `${process.env.HOME}/Library/Application Support/YOUJI/api-token`, token: '' }
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--base') args.base = process.argv[++i]
  else if (process.argv[i] === '--token-file') args.tokenFile = process.argv[++i]
  else if (process.argv[i] === '--token') args.token = process.argv[++i]
}
const BASE = args.base
const token = args.token || fs.readFileSync(args.tokenFile, 'utf8').trim()
const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }
let failures = 0
const call = async (method, payload = {}) => {
  const res = await fetch(`${BASE}/api/rpc`, { method: 'POST', headers: auth, body: JSON.stringify({ method, payload }) })
  const json = await res.json().catch(() => null)
  if (!json?.ok) {
    failures += 1
    console.log(`FAIL ${method} [${res.status}] ${JSON.stringify(json?.error ?? json).slice(0, 220)}`)
  } else console.log(`OK   ${method}`)
  return json?.result
}
const list = async (method, payload = {}) => {
  const res = await fetch(`${BASE}/api/rpc`, { method: 'POST', headers: auth, body: JSON.stringify({ method, payload }) })
  const json = await res.json().catch(() => null)
  return json?.result
}

const ws = (await list('workspaces.list'))[0]?.id

// 1) 资源库（技能/提示词）
const lib = await call('library.create', { kind: 'prompt', name: '__probe_prompt__', draft_content: '测试' })
if (lib?.id) {
  await call('library.update', { item_id: lib.id, description: 'x' })
  await call('library.publish', { item_id: lib.id, content: 'v1' })
  await call('library.delete', { item_id: lib.id })
}

// 2) 巡检规则
const rule = await call('ops.check-rules.create', {
  name: '__probe_rule__', workspace_id: ws, category: 'security_baseline', severity: 'warning', check_type: 'ssh_option',
})
if (rule?.id) {
  await call('ops.check-rules.update', { rule_id: rule.id, severity: 'info' })
  await call('ops.check-rules.delete', { rule_id: rule.id })
}

// 3) 告警规则
const alertRule = await call('ops.alert-rules.create', {
  name: '__probe_alert__', workspace_id: ws, metric: 'cpu', operator: 'gt', threshold: 90, severity: 'warning',
})
if (alertRule?.id) {
  await call('ops.alert-rules.update', { rule_id: alertRule.id, threshold: 95 })
  await call('ops.alert-rules.delete', { rule_id: alertRule.id })
}

// 4) 备份规则
const backupRule = await call('ops.backup-rules.create', {
  name_pattern: '__probe_backup__', workspace_id: ws, server_id: 'nas', path_glob: '/tmp/*',
})
if (backupRule?.id) {
  await call('ops.backup-rules.update', { rule_id: backupRule.id, enabled: false })
  await call('ops.backup-rules.delete', { rule_id: backupRule.id })
}

// 5) 自动处置策略
const remediation = await call('ops.auto-remediation.create', {
  name: '__probe_remediation__', workspace_id: ws, tool_name: 'run_shell', server_id: 'nas',
  arguments: { command: 'true' }, dry_run: true,
})
if (remediation?.id) {
  await call('ops.auto-remediation.update', { policy_id: remediation.id, enabled: false })
  await call('ops.auto-remediation.delete', { policy_id: remediation.id })
}

// 6) 变更单
const change = await call('ops.changes.create', {
  workspace_id: ws, title: '__probe_change__', description: '测试', servers: ['nas'],
})
if (change?.id) {
  await call('ops.changes.delete', { change_id: change.id })
}

// 7) Agent 端点
const endpoint = await call('ops.agent-endpoints.create', { workspace_id: ws, name: '__probe_endpoint__' })
if (endpoint?.id) {
  await call('ops.agent-endpoints.update', { endpoint_id: endpoint.id, name: '__probe_endpoint2__' })
  await call('ops.agent-endpoints.delete', { endpoint_id: endpoint.id })
}

// 8) 交互流程
const profile = await call('settings.interaction-profiles.create', { name: '__probe_profile__', steps: [] })
if (profile?.id) {
  await call('settings.interaction-profiles.update', { profile_id: profile.id, name: '__probe_profile2__' })
  await call('settings.interaction-profiles.delete', { profile_id: profile.id })
}

// 9) 连接链路
const serversForLink = await list('settings.servers.list')
const linkTarget = serversForLink.find((x) => x.alias === 'nas') ?? serversForLink[0]
const link = await call('settings.connections.create', {
  name: '__probe_link__',
  target_id: linkTarget?.id,
  node_ids: [],
})
if (link?.id) {
  await call('settings.connections.update', { link_id: link.id, name: '__probe_link2__' })
  await call('settings.connections.delete', { link_id: link.id })
}

// 10) 接入节点
const node = await call('settings.access-nodes.create', { name: '__probe_node__', kind: 'bastion', address: '127.0.0.1', ssh_port: 22 })
if (node?.id) {
  await call('settings.access-nodes.update', { node_id: node.id, name: '__probe_node2__' })
  await call('settings.access-nodes.delete', { node_id: node.id })
}

// 11) 通知渠道 + 路由
const channel = await call('notifications.channels.create', {
  name: '__probe_channel__', kind: 'webhook', config: { url: 'https://example.invalid/hook' }, events: ['alert'],
})
if (channel?.id) {
  await call('notifications.channels.delete', { channel_id: channel.id })
}

// 12) 数据源（带 workspace）
const ds = await call('ops.data-sources.create', {
  name: '__probe_sqlite__', workspace_id: ws, kind: 'sqlite',
  endpoint: `${process.env.HOME}/Library/Application Support/YOUJI/ops-agent.db`, read_only: true,
})
if (ds?.id) {
  await call('ops.data-sources.test', { source_id: ds.id })
  await call('ops.data-sources.delete', { source_id: ds.id })
}

// 13) 服务器连通性测试（直连，可选：RUN_SSH=1 时才跑，避免巡检依赖网络）
const servers3 = await list('settings.servers.list')
const nas = servers3.find((s) => s.alias === 'nas')
if (nas && process.env.RUN_SSH === '1') {
  const res = await fetch(`${BASE}/api/rpc`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ method: 'settings.servers.test', payload: { target_id: nas.id } }),
  })
  const json = await res.json().catch(() => null)
  console.log(`server.test(nas) [${res.status}] ok=${json?.ok} ${json?.ok ? JSON.stringify(json.result).slice(0, 160) : JSON.stringify(json?.error).slice(0, 160)}`)
}

console.log(`\nCRUD 巡检：failures=${failures}`)
process.exitCode = failures > 0 ? 1 : 0
