/**
 * Node 版 ops-agent CLI：serve/desktop/worker/init-db/doctor/connect/record/ask。
 * 与 Python cli.py 的子命令语义对齐；桌面端仍由 Electron 主进程拉起。
 */

import {
  applySchema,
  countTables,
  createRun,
  createSession,
  createDocument,
  evalResults,
  evalRuns,
  getAgent,
  getModelProvider,
  getProviderModel,
  listAgentVersions,
  listDocuments,
  listModelProviders,
  listServerTargets,
  migrateMemoryMetadata,
  migrateMemorySearch,
  migrateCommandPolicyGroups,
  migrateModelProviderProxy,
  migrateOpsMonitoring,
  migrateProxyDefaults,
  migrateRetiredFeatures,
  migrateSessionSettings,
  migrateWikiVersionStructuredColumns,
  openDatabase,
  readSchemaFile,
  runs,
  usageRecords,
  type OpsDatabase,
} from '@ops-agent/core-db'
import {
  buildConnectSpec,
  createKnowledgeService,
  createNotificationService,
  createRemoteAgentTools,
  createRemoteToolExecutor,
  installGlobalProxyFetch,
  notifyRunFinished,
  recordInteraction,
  runCheckScan,
  seedBuiltinExperts,
} from '@ops-agent/core-app'
import {
  buildRunRuntime,
  loadMcpTools,
  closeMcpPool,
  runWorkerOnce,
  runtimeBudget,
} from '@ops-agent/worker'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { eq } from 'drizzle-orm'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bootstrapModelProvider, bootstrapSeeds } from './bootstrap'
import { loadOrCreateBootstrapToken, resetAllDevices } from './device-auth'
import { resolveStorageTarget } from './storage'
import { decryptSecret, encryptSecret } from './secret-box'

function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveStorageTarget(env).databasePath
}

function schemaPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.OPS_AGENT_SCHEMA?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), 'schema.sql')
  )
}

function openRuntimeDb(env: NodeJS.ProcessEnv = process.env) {
  const { sqlite, db } = openDatabase(databasePath(env))
  if (countTables(sqlite) === 0) applySchema(sqlite, readSchemaFile(schemaPath(env)))
  migrateSessionSettings(sqlite)
  migrateMemoryMetadata(sqlite)
  migrateCommandPolicyGroups(sqlite)
  migrateOpsMonitoring(sqlite)
  migrateModelProviderProxy(sqlite)
  migrateProxyDefaults(sqlite)
  migrateWikiVersionStructuredColumns(sqlite)
  const memoryIndexed = migrateMemorySearch(sqlite)
  if (memoryIndexed > 0) console.log(`[db] 记忆全文索引已重建：${memoryIndexed} 条`)
  migrateRetiredFeatures(sqlite)
  installGlobalProxyFetch(db, decryptSecret)
  return { sqlite, db }
}

export interface DoctorCheck {
  name: string
  ok: boolean
  detail: string
}

export interface DoctorReport {
  ready: boolean
  checks: DoctorCheck[]
}

export function doctorReport(db: OpsDatabase, env: NodeJS.ProcessEnv = process.env): DoctorReport {
  const checks: DoctorCheck[] = []
  const major = Number(process.versions.node.split('.')[0])
  checks.push({
    name: 'node',
    ok: major >= 20,
    detail: `Node ${process.versions.node}`,
  })
  try {
    const target = resolveStorageTarget(env)
    checks.push({
      name: 'storage',
      ok: true,
      detail: `${target.mode} · ${target.databasePath}`,
    })
  } catch (error) {
    checks.push({
      name: 'storage',
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    })
  }
  const providers = listModelProviders(db).filter((item) => item.enabled)
  const provider =
    providers.find((item) => item.isDefault && item.baseUrl && item.model) ?? providers[0] ?? null
  checks.push({
    name: 'model',
    ok: Boolean(provider?.baseUrl && provider?.model),
    detail: provider ? `${provider.name} · ${provider.model}` : '尚未配置启用模型',
  })
  const servers = listServerTargets(db).filter((row) => row.enabled && !row.jumpOnly)
  checks.push({
    name: 'servers',
    ok: servers.length > 0,
    detail: servers.length > 0 ? servers.map((row) => row.alias).join(', ') : '尚无启用服务器',
  })
  const tssh = findTssh(env)
  checks.push({
    name: 'tssh',
    ok: Boolean(tssh),
    detail: tssh ?? '未找到 tssh（密码/堡垒机链路需要）',
  })
  const envFile = env.OPS_AGENT_ENV_FILE?.trim()
  checks.push({
    name: 'env_file',
    ok: !envFile || existsFile(envFile),
    detail: envFile ?? '未使用 .env',
  })
  return { ready: checks.every((check) => check.ok), checks }
}

function existsFile(path: string): boolean {
  return existsSync(path)
}

function findTssh(env: NodeJS.ProcessEnv): string | null {
  const configured = env.OPS_AGENT_TSSH?.trim()
  if (configured && existsSync(configured)) return configured
  for (const candidate of ['/opt/homebrew/bin/tssh', '/usr/local/bin/tssh', '/usr/bin/tssh']) {
    if (existsSync(candidate)) return candidate
  }
  for (const directory of (env.PATH ?? '').split(':')) {
    if (!directory) continue
    const candidate = join(directory, 'tssh')
    if (existsSync(candidate)) return candidate
  }
  return null
}

async function runInitDb(env: NodeJS.ProcessEnv): Promise<void> {
  const { sqlite, db } = openRuntimeDb(env)
  try {
    seedBuiltinExperts(db)
    bootstrapSeeds(db, { env })
    const created = bootstrapModelProvider(db, { encrypt: encryptSecret }, { env })
    console.log(
      created.created
        ? `数据库表结构已就绪；已创建默认模型 provider（${created.model}）`
        : '数据库表结构已就绪',
    )
  } finally {
    sqlite.close()
  }
}

async function runConnect(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const targetId = argValue(args, '--target-id')
  const linkId = argValue(args, '--link-id')
  if (!targetId) throw new Error('用法：ops-agent connect --target-id <id> [--link-id <id>]')
  const { sqlite, db } = openRuntimeDb(env)
  try {
    const spec = buildConnectSpec(
      db,
      { decrypt: decryptSecret },
      {
        targetId,
        linkId,
        launch: !args.includes('--no-launch'),
      },
    )
    console.log(spec.command)
    if (!spec.launched) console.log('已生成连接脚本（未自动打开终端）')
    return 0
  } finally {
    sqlite.close()
  }
}

async function runRecord(args: string[]): Promise<number> {
  const targetId = argValue(args, '--target-id')
  const recordingId = argValue(args, '--recording-id')
  if (!targetId || !recordingId) {
    throw new Error('用法：ops-agent record --target-id <id> --recording-id <id>')
  }
  const { sqlite, db } = openRuntimeDb()
  try {
    const result = await recordInteraction(db, { targetId, recordingId })
    if (result.warning) console.log(`提示：${result.warning}`)
    console.log(`录制完成，共 ${result.steps.length} 步；请回到 YOUJI 查看并保存交互流程草稿。`)
    return result.status === 'failed' ? 1 : 0
  } finally {
    sqlite.close()
  }
}

async function runDeviceReset(env: NodeJS.ProcessEnv): Promise<number> {
  const { sqlite, db } = openRuntimeDb(env)
  try {
    const result = resetAllDevices(db)
    const token = loadOrCreateBootstrapToken()
    console.log(`已重置设备授权（原 active 设备 ${result.devices} 台）。`)
    console.log('新的初始化令牌：')
    console.log(`  ${token}`)
    console.log('用它绑定第一台设备；绑定后该令牌立即作废。')
    return 0
  } finally {
    sqlite.close()
  }
}

async function runAsk(question: string, env: NodeJS.ProcessEnv): Promise<number> {
  if (!question.trim()) throw new Error('用法：ops-agent ask <问题>')
  const { sqlite, db } = openRuntimeDb(env)
  const remoteExecutor = createRemoteToolExecutor({
    db,
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })
  try {
    const budget = runtimeBudget(db)
    const runtime = buildRunRuntime({
      db,
      encrypt: encryptSecret,
      decrypt: decryptSecret,
      systemPrompt: env.OPS_AGENT_SYSTEM_PROMPT,
      maxSteps: budget.maxSteps,
      maxTotalTokens: budget.maxTotalTokens,
      remoteTools: createRemoteAgentTools(remoteExecutor),
      mcpTools: () => loadMcpTools(db, { decrypt: decryptSecret }),
      scanWorkspace: (input) => runCheckScan(db, remoteExecutor, input),
    })
    const session = createSession(db, { title: 'CLI 提问', permissionMode: 'auto' })
    const run = createRun(db, { sessionId: session.id, question })
    await runtime.execute(run.id)
    const finished = db
      .select()
      .from(runs)
      .all()
      .find((row) => row.id === run.id)
    if (!finished || finished.status !== 'succeeded') {
      console.error(`运行失败：${finished?.error ?? finished?.status ?? 'unknown'}`)
      return 1
    }
    console.log(finished.answer ?? '')
    return 0
  } finally {
    closeMcpPool(db)
    await remoteExecutor.close().catch(() => undefined)
    sqlite.close()
  }
}

async function runWorkerOnceMode(env: NodeJS.ProcessEnv): Promise<number> {
  const { sqlite, db } = openRuntimeDb(env)
  const remoteExecutor = createRemoteToolExecutor({
    db,
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })
  const notifications = createNotificationService(db, { decrypt: decryptSecret })
  try {
    const queued = db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.status, 'queued'))
      .limit(1)
      .all()
    if (queued.length === 0) {
      console.log('没有待执行的运行')
      return 0
    }
    bootstrapModelProvider(db, { encrypt: encryptSecret })
    const budget = runtimeBudget(db)
    let runtime: ReturnType<typeof buildRunRuntime>
    try {
      runtime = buildRunRuntime({
        db,
        encrypt: encryptSecret,
        decrypt: decryptSecret,
        systemPrompt: env.OPS_AGENT_SYSTEM_PROMPT,
        maxSteps: budget.maxSteps,
        maxTotalTokens: budget.maxTotalTokens,
        remoteTools: createRemoteAgentTools(remoteExecutor),
        mcpTools: (options) => loadMcpTools(db, { decrypt: decryptSecret, ...options }),
        scanWorkspace: (input) => runCheckScan(db, remoteExecutor, input),
      })
    } catch (error) {
      console.error(`无法启动 Worker：${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
    let failure: unknown = null
    const run = await runWorkerOnce({
      db,
      execute: runtime.execute,
      onError: (error) => {
        failure = error
      },
      onRunFinished: (runId) => notifyRunFinished(db, notifications, runId).catch(() => undefined),
    })
    if (!run) {
      console.log('没有待执行的运行')
      return 0
    }
    const finished = db.select().from(runs).where(eq(runs.id, run.id)).get()
    if (failure || finished?.status === 'failed') {
      const message = failure
        ? failure instanceof Error
          ? failure.message
          : String(failure)
        : (finished?.error ?? '运行失败')
      console.error(`运行 ${run.id} 失败：${message}`)
      return 1
    }
    console.log(`已执行运行 ${run.id}`)
    return 0
  } finally {
    closeMcpPool(db)
    await remoteExecutor.close().catch(() => undefined)
    sqlite.close()
  }
}

function knowledgeDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.OPS_AGENT_KNOWLEDGE_DIR?.trim()
  if (configured) return configured
  const bundled = join(dirname(fileURLToPath(import.meta.url)), 'knowledge')
  if (existsSync(bundled)) return bundled
  return resolve(process.cwd(), 'node', 'assets', 'knowledge')
}

async function runSeedKnowledge(env: NodeJS.ProcessEnv): Promise<number> {
  const { sqlite, db } = openRuntimeDb(env)
  try {
    const existing = new Set(listDocuments(db, { includeGlobal: true }).map((row) => row.title))
    const directory = join(knowledgeDir(env), 'sample_docs')
    let added = 0
    for (const name of readdirSync(directory).sort()) {
      if (!name.endsWith('.md')) continue
      const title = name.replace(/\.md$/, '')
      if (existing.has(title)) {
        console.log(`跳过已存在：${title}`)
        continue
      }
      createDocument(db, {
        title,
        content: readFileSync(join(directory, name), 'utf8'),
      })
      console.log(`已导入：${title}`)
      added += 1
    }
    console.log(`完成，新增 ${added} 篇文档`)
    return 0
  } finally {
    sqlite.close()
  }
}

async function runEvalRetrieval(env: NodeJS.ProcessEnv): Promise<number> {
  const { sqlite, db } = openRuntimeDb(env)
  try {
    const knowledge = createKnowledgeService(db)
    const casesPath = join(knowledgeDir(env), 'eval_cases.jsonl')
    const cases = readFileSync(casesPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { question: string; expected_title: string })
    let hits = 0
    for (const item of cases) {
      const results = await knowledge.search({ query: item.question, topK: 3 })
      const titles = results.map((hit) => hit.title)
      const hit = titles.includes(item.expected_title)
      if (hit) hits += 1
      console.log(
        `${hit ? '命中' : '未命中'} ${item.question} -> ${titles.join(', ') || '(无结果)'}`,
      )
    }
    const rate = cases.length === 0 ? 0 : hits / cases.length
    console.log(`hit_rate=${rate.toFixed(3)} (${hits}/${cases.length})`)
    return rate > 0 ? 0 : 1
  } finally {
    sqlite.close()
  }
}

async function runEvalAgents(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const agentAId = argValue(args, '--a')
  const agentBId = argValue(args, '--b')
  if (!agentAId || !agentBId)
    throw new Error('用法：ops-agent eval-agents --a <id> --b <id> [--cases file]')
  const casesPath = argValue(args, '--cases') ?? join(knowledgeDir(env), 'evaluation_cases.jsonl')
  const cases = readFileSync(casesPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as { name?: string; question: string; expected_keywords?: string[] },
    )
  const { sqlite, db } = openRuntimeDb(env)
  const remoteExecutor = createRemoteToolExecutor({
    db,
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })
  try {
    const resolve = (id: string) => {
      const agent = getAgent(db, id)
      if (!agent) throw new Error(`智能体 ${id} 不存在`)
      if (!agent.publishedVersionId) throw new Error(`智能体《${agent.name}》尚未发布`)
      const version = listAgentVersions(db, agent.id).find(
        (row) => row.id === agent.publishedVersionId,
      )
      if (!version) throw new Error(`智能体《${agent.name}》的发布版本不存在`)
      return { agent, version }
    }
    const a = resolve(agentAId)
    const b = resolve(agentBId)
    const budget = runtimeBudget(db)
    const runtime = buildRunRuntime({
      db,
      encrypt: encryptSecret,
      decrypt: decryptSecret,
      systemPrompt: env.OPS_AGENT_SYSTEM_PROMPT,
      maxSteps: budget.maxSteps,
      maxTotalTokens: budget.maxTotalTokens,
      remoteTools: createRemoteAgentTools(remoteExecutor),
      mcpTools: () => loadMcpTools(db, { decrypt: decryptSecret }),
      scanWorkspace: (input) => runCheckScan(db, remoteExecutor, input),
    })
    const evalRunId = `eval-${Date.now().toString(36)}`
    db.insert(evalRuns)
      .values({
        id: evalRunId,
        name: `A/B 评测：${a.agent.name} vs ${b.agent.name}`,
        variantA: `${a.agent.name} v${a.version.version}`,
        variantB: `${b.agent.name} v${b.version.version}`,
        summary: {},
      })
      .run()
    const stats = { A: { hits: 0, latency: 0, tokens: 0 }, B: { hits: 0, latency: 0, tokens: 0 } }
    for (const item of cases) {
      for (const [label, entry] of [
        ['A', a],
        ['B', b],
      ] as const) {
        const session = createSession(db, { title: `评测 ${label}`, permissionMode: 'auto' })
        const run = createRun(db, {
          sessionId: session.id,
          question: item.question,
          agentVersionId: entry.version.id,
        })
        const startedAt = Date.now()
        let error: string | null = null
        try {
          await runtime.execute(run.id)
        } catch (caught) {
          error = caught instanceof Error ? caught.message : String(caught)
        }
        const latency = Date.now() - startedAt
        const finished = db
          .select()
          .from(runs)
          .all()
          .find((row) => row.id === run.id)
        const answer = finished?.answer ?? ''
        if (!error && finished?.status !== 'succeeded') {
          error = finished?.error ?? `运行${finished?.status ?? 'unknown'}`
        }
        const tokens = (
          db.select().from(usageRecords).all() as Array<{
            runId?: string | null
            totalTokens?: number
          }>
        )
          .filter((row) => row.runId === run.id)
          .reduce((sum, row) => sum + Number(row.totalTokens ?? 0), 0)
        const keywords = (item.expected_keywords ?? []).map((keyword) =>
          String(keyword).toLowerCase(),
        )
        const hit =
          Boolean(answer) && keywords.every((keyword) => answer.toLowerCase().includes(keyword))
        db.insert(evalResults)
          .values({
            evalRunId,
            caseName: item.name ?? item.question,
            variant: label,
            answer,
            hit,
            latencyMs: latency,
            totalTokens: tokens,
            error,
          })
          .run()
        const bucket = stats[label]
        if (hit) bucket.hits += 1
        bucket.latency += latency
        bucket.tokens += tokens
        console.log(
          `[${label}] ${item.name ?? item.question}：${hit ? '命中' : '未命中'}${error ? `（错误：${error}）` : ''}`,
        )
      }
    }
    const count = cases.length
    const summary = Object.fromEntries(
      (['A', 'B'] as const).map((label) => [
        label,
        {
          hits: stats[label].hits,
          cases: count,
          hit_rate: count ? Math.round((stats[label].hits / count) * 10000) / 10000 : 0,
          avg_latency_ms: count ? Math.round((stats[label].latency / count) * 10) / 10 : 0,
          total_tokens: stats[label].tokens,
        },
      ]),
    )
    db.update(evalRuns)
      .set({ summary, finishedAt: new Date().toISOString() })
      .where(eq(evalRuns.id, evalRunId))
      .run()
    console.log(JSON.stringify(summary, null, 2))
    return 0
  } finally {
    closeMcpPool(db)
    await remoteExecutor.close().catch(() => undefined)
    sqlite.close()
  }
}

function argValue(args: string[], name: string): string | null {
  const index = args.indexOf(name)
  return index >= 0 ? String(args[index + 1] ?? '').trim() : null
}

async function runServe(
  args: string[],
  env: NodeJS.ProcessEnv,
  mode: 'serve' | 'desktop' | 'worker',
): Promise<void> {
  const port = argValue(args, '--port')
  if (port) env.OPS_AGENT_PORT = port
  if (mode === 'worker') env.OPS_AGENT_API = '0'
  if (mode === 'serve') env.OPS_AGENT_WORKER = '0'
  // 动态导入让 env 在主进程初始化前生效。
  await import('./main')
  // main() 是异步启动后返回；CLI 不能在这里退出，交给服务/Worker 常驻。
  await new Promise(() => {})
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...args] = argv
  const env = process.env
  if (!command || command === '--help' || command === '-h') {
    console.log(
      '用法：ops-agent <doctor|init-db|serve|desktop|worker|connect|record|ask|seed-knowledge|eval-retrieval|eval-agents|device> [options]',
    )
    console.log('  worker --once  执行至多一个待运行任务后退出')
    console.log('  device reset   清空所有设备与接入请求，重新生成 bootstrap 令牌')
    return 0
  }
  if (command === 'doctor') {
    const { sqlite, db } = openRuntimeDb(env)
    try {
      const report = doctorReport(db, env)
      if (args.includes('--json')) console.log(JSON.stringify(report, null, 2))
      else {
        for (const check of report.checks) {
          console.log(`${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`)
        }
        console.log(report.ready ? '环境就绪' : '环境未就绪')
      }
      return report.ready ? 0 : 1
    } finally {
      sqlite.close()
    }
  }
  if (command === 'init-db') {
    await runInitDb(env)
    return 0
  }
  if (command === 'serve') {
    await runServe(args, env, 'serve')
    return 0
  }
  if (command === 'desktop') {
    await runServe(args, env, 'desktop')
    return 0
  }
  if (command === 'worker') {
    if (args.includes('--once')) return runWorkerOnceMode(env)
    await runServe(args, env, 'worker')
    return 0
  }
  if (command === 'seed-knowledge') return runSeedKnowledge(env)
  if (command === 'eval-retrieval') return runEvalRetrieval(env)
  if (command === 'eval-agents') return runEvalAgents(args, env)
  if (command === 'connect') return runConnect(args, env)
  if (command === 'record') return runRecord(args)
  if (command === 'ask') return runAsk(args.join(' '), env)
  if (command === 'device') {
    if (args[0] !== 'reset') {
      console.error('用法：ops-agent device reset')
      return 2
    }
    return runDeviceReset(env)
  }
  console.error(`未知命令：${command}`)
  return 2
}

const entry = process.argv[1] ?? ''
if (/ops-agent\.mjs$|cli\.(ts|js)$/.test(entry)) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    },
  )
}
