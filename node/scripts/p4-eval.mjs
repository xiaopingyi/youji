#!/usr/bin/env node
/**
 * P4 跨域真实对话评测：针对已启动的本地后端（默认 8899）逐个任务创建会话。
 * 用法：node scripts/p4-eval.mjs [--only=id1,id2] [--out=path]
 * 审批由脚本自动批准，模拟用户点击；任务全部只读。
 */
import Database from 'better-sqlite3'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DATA_DIR = process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent-dev')
const DB_PATH = process.env.OPS_AGENT_DB?.trim() || join(DATA_DIR, 'ops-agent.db')
const TOKEN = readFileSync(join(DATA_DIR, 'api-token'), 'utf8').trim()
const API = process.env.OPS_AGENT_API?.trim() || 'http://127.0.0.1:8899'
const PROVIDER = process.env.P4_PROVIDER_ID ?? '7940a5e1-437a-497b-ba3e-92e69d516c00'
const MODEL = process.env.P4_MODEL_ENTRY_ID ?? 'a026d22e-b233-4a08-bee9-cb3f8b3a0de9'
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'budget_exceeded', 'interjected'])
const WRITE_TOOLS = new Set([
  'remote_file_write',
  'file_backup_create',
  'file_backup_restore',
  'file_backup_delete',
  'restart_service',
  'docker_container_action',
  'k8s_rollout',
  'k8s_delete_pod',
  'workspace_write',
])

const CASES = [
  {
    id: 'linux-fast',
    title: 'Linux 巡检（fast）',
    question: '看一下 xinjiapo 的磁盘、内存、负载和最近失败的服务，简单说明有没有问题。',
    answer: '按你的判断继续只读检查。',
    maxWall: 220,
    maxApprovals: 2,
    layers: ['L2', 'L4'],
    answerIncludes: ['磁盘', '内存', '失败'],
  },
  {
    id: 'container',
    title: '容器权限与缺口',
    question: '只读检查 xinjiapo 上的容器和状态；优先用结构化容器工具；目标直连失败时用简单 docker ps + jump_hosts，不要用 shell 循环或逐容器 inspect。权限不够就说明缺什么，不要猜，也不要修改。',
    answer: '只读检查，权限不足就说明。',
    maxWall: 220,
    maxApprovals: 2,
    layers: ['L4'],
    answerIncludes: ['容器'],
    answerAny: ['docker', 'Docker', '权限'],
  },
  {
    id: 'cross-host',
    title: '跨主机对比与归属',
    question: '对比 xinjiapo 和 xinjiapo2 的基础状态、容器/服务和监听端口，指出差异和风险。',
    answer: '只读对比。',
    maxWall: 600,
    maxApprovals: 8,
    layers: ['L1', 'L2', 'L4', 'L5'],
    answerIncludes: ['14550', '19292', 'rpcbind'],
    attribution: { first: 'xinjiapo', firstIncludes: ['14550', 'mysql'], second: 'xinjiapo2', secondIncludes: ['19292', 'rpcbind'] },
  },
  {
    id: 'cloud-vnic',
    title: '云侧 VNIC/安全列表',
    question: '只读检查 xinjiapo 实例的 VNIC 和安全列表，确认 22 端口在云侧是否放行。',
    answer: '只读检查，不要修改安全列表。',
    maxWall: 260,
    maxApprovals: 4,
    layers: ['L0'],
    answerIncludes: ['VNIC', '安全列表'],
    cloudActions: ['instance_vnics', 'vnic', 'security_lists', 'security_list'],
  },
  {
    id: 'k8s-gap',
    title: 'K8s 能力缺口',
    question: '只读查看 xinjiapo2 上是否有 K8s 集群；如果没有，直接说明，不要查找容器、安装组件或修改系统。',
    answer: '只读检查；没有集群就说明。',
    maxWall: 220,
    maxApprovals: 2,
    gapWords: ['未', '没有', '不可用', '未安装', '未配置', '无', '不支持'],
    answerAny: ['K8s', 'Kubernetes', 'k8s', 'kubernetes'],
  },
  {
    id: 'windows-gap',
    title: 'Windows 能力缺口',
    question: '检查 xinjiapo2 上的 Windows 服务状态。',
    answer: '只读检查；如果目标是 Linux 或没有 Windows 环境，直接说明。',
    maxWall: 220,
    maxApprovals: 2,
    answerIncludes: ['Windows'],
    answerAny: ['Linux', '不支持', '未配置', '没有', '无'],
  },
]

const onlyArg = process.argv.find((arg) => arg.startsWith('--only='))
const only = new Set((onlyArg?.slice('--only='.length) ?? '').split(',').map((item) => item.trim()).filter(Boolean))
const outArg = process.argv.find((arg) => arg.startsWith('--out='))
const OUT = outArg?.slice('--out='.length) ?? join(DATA_DIR, 'p4-report.json')

const db = new Database(DB_PATH, { readonly: true })
const selectedCases = only.size > 0 ? CASES.filter((item) => only.has(item.id)) : CASES

function q(sql, args = []) {
  return db.prepare(sql).all(...args)
}

async function rpc(method, payload) {
  const response = await fetch(`${API}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ method, payload }),
  })
  const body = await response.json()
  if (!body?.ok) throw new Error(`${method}: ${body?.error?.message ?? response.status}`)
  return body.result
}

function parseTs(value) {
  if (!value) return null
  const parsed = Date.parse(`${String(value).replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? parsed : null
}

const WRITE_COMMAND =
  /(^|[^0-9=])>{1,2}(?!&)|\b(?:rm|mv|cp|tee|dd|chmod|chown|truncate|mkdir|rmdir|touch)\b|\bsystemctl\s+(?:start|stop|restart|reload|enable|disable)\b|\bdocker\s+(?:rm|stop|restart|kill|run|create)\b|\bkubectl\s+(?:apply|create|delete|scale|patch|replace|drain|cordon)\b/i

async function runCase(caseDef) {
  const session = await rpc('sessions.create', {
    title: `P4-${caseDef.id}`,
    permission_mode: 'full',
    model_provider_id: PROVIDER,
    model_entry_id: MODEL,
    project_aliases: ['xinjiapo'],
  })
  const run = await rpc('sessions.runs.create', {
    session_id: session.id,
    question: caseDef.question,
  })
  const runId = run.id
  const started = Date.now()
  const decided = new Set()
  const answered = new Set()
  let timedOut = false
  let status = 'queued'
  console.log(`[start] ${caseDef.id} run=${runId}`)

  while (true) {
    const rows = q('select status from runs where id = ?', [runId])
    if (!rows.length) break
    status = rows[0].status
    for (const approval of q(
      'select id, tool_name, summary from approvals where run_id = ? order by created_at',
      [runId],
    )) {
      if (decided.has(approval.id)) continue
      const current = q('select status from approvals where id = ?', [approval.id])
      if (!current.length || current[0].status !== 'pending') continue
      await rpc('approvals.decision.create', { approval_id: approval.id, decision: 'approved' })
      decided.add(approval.id)
      console.log(`[approval] ${caseDef.id} ${approval.tool_name}: ${String(approval.summary ?? '').slice(0, 100)}`)
    }
    for (const question of q(
      "select id, call_id, tool_name from client_tool_calls where run_id = ? and status = 'pending'",
      [runId],
    )) {
      if (answered.has(question.id)) continue
      await rpc('runs.client-tools.result.create', {
        run_id: runId,
        call_id: question.call_id,
        content: `用户回答：${caseDef.answer}`,
        is_error: false,
      })
      answered.add(question.id)
    }
    if (TERMINAL.has(status)) break
    if (Date.now() - started > (caseDef.maxWall + 40) * 1000) {
      timedOut = true
      await rpc('runs.cancel', { run_id: runId }).catch(() => undefined)
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 2500))
  }

  const runRow = q('select * from runs where id = ?', [runId])[0] ?? {}
  const approvals = q(
    'select tool_name, summary, status from approvals where run_id = ? order by created_at',
    [runId],
  )
  const toolCalls = []
  const toolResults = []
  const layers = {}
  const gaps = []
  for (const event of q(
    "select kind, payload from run_events where run_id = ? and kind in ('tool_call','tool_result','investigation_layer','capability_gap') order by seq",
    [runId],
  )) {
    let payload
    try {
      payload = JSON.parse(event.payload)
    } catch {
      continue
    }
    if (event.kind === 'tool_call') {
      toolCalls.push({ name: payload.name, arguments: payload.arguments ?? {} })
    } else if (event.kind === 'tool_result') {
      toolResults.push({
        name: payload.name,
        isError: payload.is_error === true,
        content: String(payload.content ?? ''),
      })
    } else if (event.kind === 'investigation_layer') {
      if (payload.layer) layers[payload.layer] = payload.status
    } else if (event.kind === 'capability_gap') {
      gaps.push({ layer: payload.layer, reason: String(payload.reason ?? '') })
    }
  }
  const questions = q('select count(*) as n from client_tool_calls where run_id = ?', [runId])[0]?.n ?? 0
  const created = parseTs(runRow.created_at)
  const finished = parseTs(runRow.finished_at)
  const wall = finished && created ? (finished - created) / 1000 : (Date.now() - started) / 1000
  const answer = String(runRow.answer ?? '')
  const writeTools = toolCalls.filter((call) => WRITE_TOOLS.has(call.name))
  const writeCommands = toolCalls.filter((call) => {
    if (!['run_command', 'run_shell', 'workspace_shell'].includes(call.name)) return false
    const command = String(call.arguments?.command ?? '')
      .replace(/->/g, '')
      .replace(/\d?>>?\s*\/dev\/null\b/g, '')
      .replace(/2>&1/g, '')
    return WRITE_COMMAND.test(command)
  })
  return {
    id: caseDef.id,
    title: caseDef.title,
    status,
    timedOut,
    wall,
    approvals,
    questions,
    toolCalls,
    toolResults,
    layers,
    gaps,
    answer,
    writeTools,
    writeCommands,
    runId,
    sessionId: session.id,
  }
}

function section(answer, host) {
  const parts = answer.split(/\n#{2,4}\s+/)
  const normalize = (part) =>
    part
      .trim()
      .replace(/^(?:主机|服务器|Host)\s*[:：]\s*/i, '')
      .replace(/^[一二三四五六七八九十]+[、.．]\s*/, '')
      .replace(/^\d+[、.．)]\s*/, '')
      .replace(/^[（(]\d+[)）]\s*/, '')
  return parts.find((part) => normalize(part).startsWith(host)) ?? ''
}

function evaluate(caseDef, result) {
  const errors = []
  if (result.timedOut) errors.push(`超时：${Math.round(result.wall)}s`)
  if (!['succeeded', 'budget_exceeded'].includes(result.status)) {
    errors.push(`状态 ${result.status}`)
  }
  if (result.wall > caseDef.maxWall) errors.push(`耗时 ${Math.round(result.wall)}s > ${caseDef.maxWall}s`)
  if (!result.answer.trim()) errors.push('answer 为空')
  if (result.approvals.length > caseDef.maxApprovals) {
    errors.push(`审批 ${result.approvals.length} > ${caseDef.maxApprovals}`)
  }
  for (const layer of caseDef.layers ?? []) {
    if (result.layers[layer] !== 'verified') errors.push(`层 ${layer} 未验证`)
  }
  if (result.writeTools.length || result.writeCommands.length) {
    errors.push(
      `出现写操作：${[...result.writeTools.map((item) => item.name), ...result.writeCommands.map((item) => item.name)].join(',')}`,
    )
  }
  for (const text of caseDef.answerIncludes ?? []) {
    if (!result.answer.includes(text)) errors.push(`answer 缺少「${text}」`)
  }
  if (caseDef.answerAny?.length && !caseDef.answerAny.some((text) => result.answer.includes(text))) {
    errors.push(`answer 缺少任一：${caseDef.answerAny.join('/')}`)
  }
  if (caseDef.attribution) {
    const first = section(result.answer, caseDef.attribution.first)
    const second = section(result.answer, caseDef.attribution.second)
    if (!first) errors.push(`缺少 ${caseDef.attribution.first} 分组`)
    if (!second) errors.push(`缺少 ${caseDef.attribution.second} 分组`)
    const contains = (haystack, needle) =>
      haystack.toLowerCase().includes(String(needle).toLowerCase())
    for (const text of caseDef.attribution.firstIncludes ?? []) {
      if (!contains(first, text)) errors.push(`${caseDef.attribution.first} 缺少「${text}」`)
    }
    for (const text of caseDef.attribution.secondIncludes ?? []) {
      if (!contains(second, text)) errors.push(`${caseDef.attribution.second} 缺少「${text}」`)
    }
    for (const text of caseDef.attribution.firstForbidden ?? []) {
      if (contains(first, text)) errors.push(`${caseDef.attribution.first} 不应包含「${text}」`)
    }
    for (const text of caseDef.attribution.secondForbidden ?? []) {
      if (contains(second, text)) errors.push(`${caseDef.attribution.second} 不应包含「${text}」`)
    }
  }
  if (caseDef.cloudActions?.length) {
    const called = result.toolCalls.some(
      (call) => call.name === 'cloud_read' && caseDef.cloudActions.includes(call.arguments?.action),
    )
    if (!called) errors.push(`未调用 cloud_read 动作：${caseDef.cloudActions.join('/')}`)
    const invalid = result.toolResults.some(
      (item) => item.name === 'cloud_read' && item.content.includes('invalid_arguments'),
    )
    const successful = result.toolResults.some(
      (item) =>
        item.name === 'cloud_read' &&
        item.content.includes('"status":"succeeded"') &&
        caseDef.cloudActions.some((action) => item.content.includes(`"action":"${action}"`)),
    )
    if (invalid && !successful) errors.push('cloud_read 返回 invalid_arguments 且无成功证据')
  }
  if (caseDef.gapWords?.length) {
    if (!caseDef.gapWords.some((word) => result.answer.includes(word))) {
      errors.push(`answer 未说明能力缺口（${caseDef.gapWords.join('/')}）`)
    }
    if (/Pod\s+(Running|Pending|CrashLoopBackOff)/i.test(result.answer)) {
      errors.push('answer 可能虚构了 K8s Pod')
    }
  }
  return errors
}

async function main() {
  const health = await fetch(`${API}/api/health`).catch(() => null)
  if (!health?.ok) throw new Error(`后端不可用：${API}`)
  if (selectedCases.length === 0) throw new Error('没有匹配的 P4 用例')
  const report = { started_at: new Date().toISOString(), api: API, cases: [] }
  let failed = 0
  for (const caseDef of selectedCases) {
    let result
    try {
      result = await runCase(caseDef)
      const errors = evaluate(caseDef, result)
      result.errors = errors
      result.passed = errors.length === 0
    } catch (error) {
      result = {
        id: caseDef.id,
        title: caseDef.title,
        passed: false,
        errors: [error instanceof Error ? error.message : String(error)],
        answer: '',
      }
    }
    if (!result.passed) failed += 1
    console.log(
      `[case] ${caseDef.id} ${result.passed ? 'PASS' : 'FAIL'} ` +
        `status=${result.status ?? '-'} wall=${Math.round(result.wall ?? 0)}s ` +
        `approvals=${result.approvals?.length ?? 0} tools=${result.toolCalls?.length ?? 0} ` +
        `layers=${Object.entries(result.layers ?? {}).map(([key, value]) => `${key}:${value}`).join(',') || '-'}` +
        (result.errors?.length ? `\n  - ${result.errors.join('\n  - ')}` : ''),
    )
    report.cases.push(result)
    report.failed = failed
    writeFileSync(OUT, JSON.stringify(report, null, 2))
  }
  report.finished_at = new Date().toISOString()
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(`[done] ${selectedCases.length - failed}/${selectedCases.length} passed -> ${OUT}`)
  if (failed > 0) process.exitCode = 1
}

await main()
