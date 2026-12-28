import { expect, test, type Page, type Route } from '@playwright/test'

interface MockMessage {
  id: number
  role: 'user' | 'assistant'
  content: string
  attachment_ids: string[]
  attachments: unknown[]
  run_id: string | null
  usage: unknown
  feedback: unknown
  created_at: string
}

interface MockRun {
  id: string
  session_id: string
  status: string
  question: string
  question_message_id: number | null
  answer: string | null
  error: string | null
  cancel_requested: boolean
  agent_version_id: string | null
  attachment_ids: string[]
  created_at: string
  started_at: string | null
  finished_at: string | null
}

interface MockEvent {
  seq: number
  kind: string
  payload: Record<string, unknown>
}

interface MockSession {
  id: string
  title: string
  workspace_id: string | null
  model_provider_id: string | null
  model_entry_id: string | null
  project_alias: string | null
  project_aliases: string[]
  permission_mode: string
  plan_approval: boolean
  goal_mode: boolean
  goal_max_rounds: number
  share_memory: boolean
  pinned: boolean
  unread: boolean
  last_run_status: string | null
  last_run_at: string | null
  created_at: string
  updated_at: string
}

interface MockBackendState {
  sessions: MockSession[]
  messagesBySession: Record<string, MockMessage[]>
  runsBySession: Record<string, MockRun[]>
  eventsByRun: Record<string, MockEvent[]>
  snapshotDelayMs?: Record<string, number>
  nextMessageId: number
  nextRunSeq: number
  apiLog: Array<{ method: string; path: string; body?: unknown }>
  onCreateRun?: (ctx: {
    sessionId: string
    question: string
    run: MockRun
    state: MockBackendState
    pushEvent: (runId: string, kind: string, payload: Record<string, unknown>) => void
  }) => void
  onDecideApproval?: (ctx: {
    approvalId: string
    decision: 'approved' | 'rejected'
    state: MockBackendState
    pushEvent: (runId: string, kind: string, payload: Record<string, unknown>) => void
  }) => void
  onInterject?: (ctx: {
    queuedRun: MockRun
    activeRun: MockRun
    state: MockBackendState
    pushEvent: (runId: string, kind: string, payload: Record<string, unknown>) => void
  }) => void
}

const NOW = '2026-11-24T10:00:00.000Z'

function makeSession(overrides: Partial<MockSession> & { id: string; title: string }): MockSession {
  return {
    workspace_id: null,
    model_provider_id: 'prov-1',
    model_entry_id: 'model-1',
    project_alias: null,
    project_aliases: [],
    permission_mode: 'auto',
    plan_approval: false,
    goal_mode: false,
    goal_max_rounds: 3,
    share_memory: true,
    pinned: false,
    unread: false,
    last_run_status: null,
    last_run_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  }
}

function makeMessage(
  overrides: Partial<MockMessage> & { id: number; role: 'user' | 'assistant'; content: string },
): MockMessage {
  return {
    attachment_ids: [],
    attachments: [],
    run_id: null,
    usage: null,
    feedback: null,
    created_at: NOW,
    ...overrides,
  }
}

function makeRun(
  overrides: Partial<MockRun> & { id: string; session_id: string; status: string; question: string },
): MockRun {
  return {
    question_message_id: null,
    answer: null,
    error: null,
    cancel_requested: false,
    agent_version_id: null,
    attachment_ids: [],
    created_at: NOW,
    started_at: NOW,
    finished_at: null,
    ...overrides,
  }
}

function formatSse(events: MockEvent[]): string {
  return events
    .map((event) => `id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(event.payload)}\n\n`)
    .join('')
}

function json(route: Route, data: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(data),
  })
}

async function installMockBackend(page: Page, state: MockBackendState) {
  const waiters = new Map<string, Array<() => void>>()

  const notifyRun = (runId: string) => {
    const pending = waiters.get(runId)
    if (!pending?.length) return
    waiters.delete(runId)
    for (const wake of pending) wake()
  }

  const pushEvent = (runId: string, kind: string, payload: Record<string, unknown>) => {
    const list = state.eventsByRun[runId] ?? (state.eventsByRun[runId] = [])
    const nextSeq = (list[list.length - 1]?.seq ?? 0) + 1
    list.push({ seq: nextSeq, kind, payload })
    notifyRun(runId)
  }

  const waitForEvents = (runId: string, timeoutMs: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const list = waiters.get(runId)
        if (list) {
          const filtered = list.filter((item) => item !== done)
          if (filtered.length > 0) waiters.set(runId, filtered)
          else waiters.delete(runId)
        }
        resolve()
      }, timeoutMs)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      const list = waiters.get(runId) ?? []
      list.push(done)
      waiters.set(runId, list)
    })

  page.on('pageerror', (err) => {
    console.error('[E2E pageerror]', err)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      console.error('[E2E console.error]', msg.text())
    }
  })

  // 禁用保活缓存以免跨用例串扰
  await page.addInitScript(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    const method = req.method()

    let body: Record<string, unknown> | undefined
    const rawBody = req.postData()
    if (rawBody) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>
      } catch {
        body = undefined
      }
    }
    state.apiLog.push({ method, path, body })

    // 1. Bootstrap & global metadata
    if (path === '/api/settings/status') {
      return json(route, {
        needs_setup: false,
        default_model: 'deepseek-v4.1-flash-1017',
        default_provider: 'aihub',
        providers_count: 1,
        servers_count: 1,
      })
    }
    if (path === '/api/models') {
      return json(route, [
        {
          id: 'model-1',
          provider_id: 'prov-1',
          provider_name: 'MockLLM',
          model: 'deepseek-v4.1-flash-1017',
          display_name: 'DeepSeek Flash',
          is_default: true,
          enabled: true,
        },
      ])
    }
    if (path === '/api/agents') {
      return json(route, [
        {
          id: 'default',
          name: '默认运维专家',
          description: '通用远程运维助手',
          is_default: true,
        },
      ])
    }
    if (path === '/api/workspaces') {
      return json(route, [])
    }
    if (path === '/api/server-targets' || path === '/api/servers') {
      return json(route, [])
    }
    if (path === '/api/external-tools/config') {
      return json(route, { tools: [], defaults: {} })
    }
    if (path === '/api/runs/active' || path === '/api/needs-me' || path === '/api/extensions') {
      return json(route, path === '/api/extensions' ? { plugins: [], skills: [] } : [])
    }
    if (path === '/api/usage/alerts') {
      return json(route, { alerts: [], exceeded: false })
    }
    if (path === '/api/device/capability') {
      return json(route, { canWrite: true, role: 'admin', deviceName: 'e2e' })
    }

    // 2. Sessions list
    if (path === '/api/sessions' && method === 'GET') {
      return json(route, state.sessions)
    }

    // 3. Session snapshot
    const snapshotMatch = path.match(/^\/api\/sessions\/([^/]+)\/snapshot$/)
    if (snapshotMatch && method === 'GET') {
      const sessionId = decodeURIComponent(snapshotMatch[1])
      const delay = state.snapshotDelayMs?.[sessionId] ?? 0
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      const runs = state.runsBySession[sessionId] ?? []
      const runEvents: Record<string, MockEvent[]> = {}
      for (const run of runs) {
        runEvents[run.id] = state.eventsByRun[run.id] ?? []
      }
      return json(route, {
        messages: state.messagesBySession[sessionId] ?? [],
        runs,
        run_events: runEvents,
      })
    }

    // 4. Session messages
    const messagesMatch = path.match(/^\/api\/sessions\/([^/]+)\/messages$/)
    if (messagesMatch && method === 'GET') {
      const sessionId = decodeURIComponent(messagesMatch[1])
      return json(route, state.messagesBySession[sessionId] ?? [])
    }

    // 5. Session runs list / create run
    const runsMatch = path.match(/^\/api\/sessions\/([^/]+)\/runs$/)
    if (runsMatch && method === 'GET') {
      const sessionId = decodeURIComponent(runsMatch[1])
      return json(route, state.runsBySession[sessionId] ?? [])
    }
    if (runsMatch && method === 'POST') {
      const sessionId = decodeURIComponent(runsMatch[1])
      const question = String(body?.question ?? '')
      const msgId = state.nextMessageId++
      const runId = `run-created-${state.nextRunSeq++}`
      const now = new Date().toISOString()

      const existingRuns = state.runsBySession[sessionId] ?? (state.runsBySession[sessionId] = [])
      const hasActive = existingRuns.some((r) =>
        ['running', 'waiting_approval', 'waiting_client'].includes(r.status),
      )

      const userMsg = makeMessage({
        id: msgId,
        role: 'user',
        content: question,
        created_at: now,
      })
      const messages = state.messagesBySession[sessionId] ?? (state.messagesBySession[sessionId] = [])
      messages.push(userMsg)

      const newRun = makeRun({
        id: runId,
        session_id: sessionId,
        status: hasActive ? 'queued' : 'running',
        question,
        question_message_id: msgId,
        created_at: now,
        started_at: hasActive ? null : now,
      })
      existingRuns.unshift(newRun)
      if (!state.eventsByRun[runId]) {
        state.eventsByRun[runId] = hasActive
          ? []
          : [{ seq: 1, kind: 'status', payload: { status: 'running' } }]
      }

      const session = state.sessions.find((s) => s.id === sessionId)
      if (session) {
        session.last_run_status = newRun.status
        session.last_run_at = now
        session.updated_at = now
      }

      state.onCreateRun?.({ sessionId, question, run: newRun, state, pushEvent })
      return json(route, newRun)
    }

    // 6. Session context & compact
    const contextMatch = path.match(/^\/api\/sessions\/([^/]+)\/context$/)
    if (contextMatch && method === 'GET') {
      return json(route, {
        tokens: 18000,
        limit: 128000,
        percent: 14,
        messages_count: (state.messagesBySession[contextMatch[1]] ?? []).length,
      })
    }
    const compactMatch = path.match(/^\/api\/sessions\/([^/]+)\/context\/compact$/)
    if (compactMatch && method === 'POST') {
      return json(route, {
        before_tokens: 112000,
        after_tokens: 24000,
        summary: '已压缩历史上下文',
        context: {
          tokens: 24000,
          limit: 128000,
          percent: 19,
          messages_count: (state.messagesBySession[compactMatch[1]] ?? []).length,
        },
      })
    }

    // 7. Session read / leases / attachments / task-state / checkpoints
    const readMatch = path.match(/^\/api\/sessions\/([^/]+)\/read$/)
    if (readMatch && method === 'POST') {
      const session = state.sessions.find((s) => s.id === decodeURIComponent(readMatch[1]))
      if (session) session.unread = false
      return json(route, session ?? { id: readMatch[1], unread: false })
    }
    if (/^\/api\/sessions\/[^/]+\/lease$/.test(path)) {
      return json(route, { holder: null, mine: true, canWrite: true })
    }
    if (/^\/api\/sessions\/[^/]+\/(leases|attachments|file-checkpoints)$/.test(path)) {
      return json(route, [])
    }
    if (/^\/api\/sessions\/[^/]+\/task-state$/.test(path)) {
      return json(route, { summary: null, items: [], updated_at: null })
    }

    // 8. Run SSE events stream
    const runEventsStreamMatch = path.match(/^\/api\/runs\/([^/]+)\/events$/)
    if (runEventsStreamMatch && method === 'GET') {
      const runId = decodeURIComponent(runEventsStreamMatch[1])
      const after = Number(url.searchParams.get('after') ?? '0') || 0
      let pending = (state.eventsByRun[runId] ?? []).filter((e) => e.seq > after)
      if (pending.length === 0) {
        // 等待后续动态事件（如审批决策、继续执行流）
        await waitForEvents(runId, 250)
        pending = (state.eventsByRun[runId] ?? []).filter((e) => e.seq > after)
      }
      const sseBody = pending.length > 0 ? formatSse(pending) : ': keepalive\n\n'
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        },
        body: sseBody,
      })
    }

    // 9. Run events history & run detail
    const runHistoryMatch = path.match(/^\/api\/runs\/([^/]+)\/events\/history$/)
    if (runHistoryMatch && method === 'GET') {
      const runId = decodeURIComponent(runHistoryMatch[1])
      return json(route, state.eventsByRun[runId] ?? [])
    }
    const runDetailMatch = path.match(/^\/api\/runs\/([^/]+)$/)
    if (runDetailMatch && method === 'GET') {
      const runId = decodeURIComponent(runDetailMatch[1])
      for (const runs of Object.values(state.runsBySession)) {
        const found = runs.find((r) => r.id === runId)
        if (found) return json(route, found)
      }
      return json(route, { detail: 'not found' }, 404)
    }

    // 10. Stop session
    const stopMatch = path.match(/^\/api\/sessions\/([^/]+)\/stop$/)
    if (stopMatch && method === 'POST') {
      const sessionId = decodeURIComponent(stopMatch[1])
      const runs = state.runsBySession[sessionId] ?? []
      const stopped: string[] = []
      for (const run of runs) {
        if (['running', 'queued', 'waiting_approval', 'waiting_client'].includes(run.status)) {
          run.status = 'cancelled'
          run.finished_at = new Date().toISOString()
          stopped.push(run.id)
          pushEvent(run.id, 'status', { status: 'cancelled' })
        }
      }
      const session = state.sessions.find((s) => s.id === sessionId)
      if (session) session.last_run_status = 'cancelled'
      return json(route, { stopped_run_ids: stopped, running: false })
    }

    // 11. Interject queued run
    const interjectMatch = path.match(/^\/api\/runs\/([^/]+)\/interject$/)
    if (interjectMatch && method === 'POST') {
      const queuedId = decodeURIComponent(interjectMatch[1])
      for (const [sessionId, runs] of Object.entries(state.runsBySession)) {
        const queued = runs.find((r) => r.id === queuedId)
        const active = runs.find(
          (r) => r.id !== queuedId && ['running', 'waiting_approval', 'waiting_client'].includes(r.status),
        )
        if (queued && active) {
          queued.status = 'interjected'
          state.onInterject?.({ queuedRun: queued, activeRun: active, state, pushEvent })
          const session = state.sessions.find((s) => s.id === sessionId)
          if (session) session.last_run_status = active.status
          return json(route, { run: queued, active_run: active })
        }
      }
      return json(route, { detail: '没有运行中的任务' }, 409)
    }

    // 11. Approval decision
    const approvalMatch = path.match(/^\/api\/approvals\/([^/]+)\/decision$/)
    if (approvalMatch && method === 'POST') {
      const approvalId = decodeURIComponent(approvalMatch[1])
      const decision = (body?.decision === 'approved' ? 'approved' : 'rejected') as
        | 'approved'
        | 'rejected'
      state.onDecideApproval?.({ approvalId, decision, state, pushEvent })
      return json(route, {
        outcome: decision,
        approval: { id: approvalId, status: decision },
        lease: null,
      })
    }

    // 12. Client tool result submission
    const clientToolResultMatch = path.match(
      /^\/api\/runs\/([^/]+)\/client-tools\/([^/]+)\/result$/,
    )
    if (clientToolResultMatch && method === 'POST') {
      const runId = decodeURIComponent(clientToolResultMatch[1])
      const callId = decodeURIComponent(clientToolResultMatch[2])
      const content = String(body?.content ?? '')
      for (const runs of Object.values(state.runsBySession)) {
        const run = runs.find((r) => r.id === runId)
        if (!run) continue
        pushEvent(runId, 'client_tool_result', { call_id: callId, ok: true, content })
        run.status = 'running'
        pushEvent(runId, 'status', { status: 'running' })
        setTimeout(() => {
          const finalText = '已收到你的回答'
          state.messagesBySession[run.session_id]?.push(
            makeMessage({
              id: state.nextMessageId++,
              role: 'assistant',
              run_id: runId,
              content: finalText,
            }),
          )
          run.status = 'succeeded'
          run.answer = finalText
          run.finished_at = new Date().toISOString()
          pushEvent(runId, 'assistant_delta', { content: finalText })
          pushEvent(runId, 'status', { status: 'succeeded' })
        }, 50)
        return json(route, {
          id: 'call',
          run_id: runId,
          call_id: callId,
          tool_name: 'AskUserQuestion',
          arguments: {},
          status: 'completed',
          is_error: false,
          result_content: content,
          created_at: NOW,
          updated_at: NOW,
          consumed_at: null,
        })
      }
      return json(route, { detail: 'not found' }, 404)
    }

    // Fallback for any other non-critical GET endpoint
    if (method === 'GET') {
      return json(route, [])
    }
    return json(route, { ok: true })
  })

  return { pushEvent }
}

test.describe('YOUJI WebUI 核心交互 E2E 回归测试', () => {
  test('1. 预算耗尽后点击「继续」立即展示新轮次、执行中状态并完成后续输出', async ({ page }) => {
    const state: MockBackendState = {
      sessions: [
        makeSession({
          id: 's-budget',
          title: '容器视觉能力排查',
          last_run_status: 'budget_exceeded',
        }),
      ],
      messagesBySession: {
        's-budget': [
          makeMessage({ id: 1, role: 'user', content: '帮我修复容器视觉链路并验证' }),
          makeMessage({
            id: 2,
            role: 'assistant',
            run_id: 'run-budget-1',
            content: '已完成前 37 步检查，准备修改 patch 并重建容器。',
          }),
        ],
      },
      runsBySession: {
        's-budget': [
          makeRun({
            id: 'run-budget-1',
            session_id: 's-budget',
            status: 'budget_exceeded',
            question: '帮我修复容器视觉链路并验证',
            question_message_id: 1,
            finished_at: NOW,
          }),
        ],
      },
      eventsByRun: {
        'run-budget-1': [
          {
            seq: 1,
            kind: 'tool_call',
            payload: { id: 'tc-1', tool: 'ssh_exec', arguments: { command: 'docker ps' } },
          },
          {
            seq: 2,
            kind: 'tool_result',
            payload: { id: 'tc-1', tool: 'ssh_exec', ok: true, output: 'Up 2 hours' },
          },
          {
            seq: 3,
            kind: 'budget_exceeded',
            payload: { reasons: ['执行时长预算已用尽（929.7s/900s）'] },
          },
          { seq: 4, kind: 'status', payload: { status: 'budget_exceeded' } },
        ],
      },
      nextMessageId: 10,
      nextRunSeq: 1,
      apiLog: [],
      onCreateRun: ({ sessionId, run, state: s, pushEvent }) => {
        // 模拟短暂运行后输出最终结果
        setTimeout(() => {
          pushEvent(run.id, 'tool_call', {
            id: 'tc-cont-1',
            tool: 'ssh_exec',
            arguments: { command: 'docker compose up -d --build' },
          })
          pushEvent(run.id, 'tool_result', {
            id: 'tc-cont-1',
            tool: 'ssh_exec',
            ok: true,
            output: 'Container rebuilt and healthy',
          })
          const finalText = '已完成剩余配置修改并验证容器健康运行。'
          const replyMsg = makeMessage({
            id: s.nextMessageId++,
            role: 'assistant',
            run_id: run.id,
            content: finalText,
          })
          s.messagesBySession[sessionId].push(replyMsg)
          run.status = 'succeeded'
          run.answer = finalText
          run.finished_at = new Date().toISOString()
          pushEvent(run.id, 'assistant_delta', { content: finalText })
          pushEvent(run.id, 'status', { status: 'succeeded' })
        }, 350)
      },
    }

    await installMockBackend(page, state)
    await page.goto('/')

    await expect(page.getByText('本次运行达到预算上限')).toBeVisible()
    await expect(page.getByText('执行时长预算已用尽（929.7s/900s）')).toBeVisible()

    const continueBtn = page.getByRole('button', { name: '继续', exact: true })
    await expect(continueBtn).toBeVisible()
    await continueBtn.click()

    // 点击后必须立刻出现 toast 与新的一轮用户消息（回归此前的“点击无任何反馈” bug）
    await expect(page.getByText('正在继续运行')).toBeVisible()
    await expect(
      page.getByText('请基于上一轮已有结果继续完成任务，不要重复已经完成的检查。'),
    ).toBeVisible()

    // 校验未误触发压缩，且已正确调用 createRun
    expect(state.apiLog.some((e) => e.path === '/api/sessions/s-budget/context/compact')).toBe(false)
    expect(
      state.apiLog.some(
        (e) => e.method === 'POST' && e.path === '/api/sessions/s-budget/runs',
      ),
    ).toBe(true)

    // SSE 完成后最终结论正确渲染
    await expect(page.getByText('已完成剩余配置修改并验证容器健康运行。')).toBeVisible()
  })

  test('2. 高上下文预算上限时点击「压缩后继续」先压缩上下文再发起新运行', async ({ page }) => {
    const state: MockBackendState = {
      sessions: [
        makeSession({
          id: 's-compact',
          title: '高上下文长任务',
          last_run_status: 'budget_exceeded',
        }),
      ],
      messagesBySession: {
        's-compact': [
          makeMessage({ id: 1, role: 'user', content: '分析全量慢查询日志' }),
          makeMessage({
            id: 2,
            role: 'assistant',
            run_id: 'run-c1',
            content: '已分析前 80% 日志，上下文接近上限。',
          }),
        ],
      },
      runsBySession: {
        's-compact': [
          makeRun({
            id: 'run-c1',
            session_id: 's-compact',
            status: 'budget_exceeded',
            question: '分析全量慢查询日志',
            question_message_id: 1,
            finished_at: NOW,
          }),
        ],
      },
      eventsByRun: {
        'run-c1': [
          {
            seq: 1,
            kind: 'tool_call',
            payload: { id: 'tc-c1', tool: 'inspect_logs', arguments: { path: '/var/log/mysql/slow.log' } },
          },
          {
            seq: 2,
            kind: 'tool_result',
            payload: { id: 'tc-c1', tool: 'inspect_logs', ok: true, executed: true, output: 'slow queries' },
          },
          {
            seq: 3,
            kind: 'context_usage',
            payload: {
              percent: 92,
              tokens: 118000,
              limit: 128000,
              run_tokens: 124500,
              run_input_tokens: 120000,
              run_cached_input_tokens: 91200,
              run_output_tokens: 4500,
              run_cost_usd: 0.032,
              run_cache_saved_usd: 0.068,
            },
          },
          {
            seq: 4,
            kind: 'budget_exceeded',
            payload: { reasons: ['上下文 Token 预算已用尽（118000/128000）'] },
          },
          { seq: 5, kind: 'status', payload: { status: 'budget_exceeded' } },
        ],
      },
      nextMessageId: 10,
      nextRunSeq: 1,
      apiLog: [],
      onCreateRun: ({ sessionId, run, state: s, pushEvent }) => {
        setTimeout(() => {
          const finalText = '上下文压缩后已完成剩余 20% 慢查询日志分析。'
          s.messagesBySession[sessionId].push(
            makeMessage({
              id: s.nextMessageId++,
              role: 'assistant',
              run_id: run.id,
              content: finalText,
            }),
          )
          run.status = 'succeeded'
          run.answer = finalText
          run.finished_at = new Date().toISOString()
          pushEvent(run.id, 'assistant_delta', { content: finalText })
          pushEvent(run.id, 'status', { status: 'succeeded' })
        }, 200)
      },
    }

    await installMockBackend(page, state)
    await page.goto('/')

    const compactBtn = page.getByRole('button', { name: '压缩后继续' })
    await expect(compactBtn).toBeVisible()
    // 校验单行运行汇总展示 Prompt Cache 命中率与预估费用
    await expect(page.getByText(/缓存 76% · 约 \$0\.032/)).toBeVisible()
    await compactBtn.click()

    await expect(page.getByText('上下文已压缩，正在继续运行')).toBeVisible()
    await expect(page.getByText('上下文压缩后已完成剩余 20% 慢查询日志分析。')).toBeVisible()

    // 验证调用顺序：先 compact，再 createRun
    const compactIdx = state.apiLog.findIndex(
      (e) => e.method === 'POST' && e.path === '/api/sessions/s-compact/context/compact',
    )
    const createRunIdx = state.apiLog.findIndex(
      (e) => e.method === 'POST' && e.path === '/api/sessions/s-compact/runs',
    )
    expect(compactIdx).toBeGreaterThanOrEqual(0)
    expect(createRunIdx).toBeGreaterThan(compactIdx)
  })

  test('3. 审批被拒绝后保持运行态、不标记任务失败，并渲染模型降级方案', async ({ page }) => {
    const state: MockBackendState = {
      sessions: [
        makeSession({
          id: 's-approval',
          title: '线上 Nginx 配置变更',
          last_run_status: 'waiting_approval',
        }),
      ],
      messagesBySession: {
        's-approval': [
          makeMessage({ id: 1, role: 'user', content: '调整 prod-web-01 的 nginx worker_connections' }),
        ],
      },
      runsBySession: {
        's-approval': [
          makeRun({
            id: 'run-appr-1',
            session_id: 's-approval',
            status: 'waiting_approval',
            question: '调整 prod-web-01 的 nginx worker_connections',
            question_message_id: 1,
          }),
        ],
      },
      eventsByRun: {
        'run-appr-1': [
          { seq: 1, kind: 'status', payload: { status: 'waiting_approval' } },
          {
            seq: 2,
            kind: 'tool_call',
            payload: {
              id: 'call-write-1',
              tool: 'remote_file_write',
              arguments: { host: 'prod-web-01', path: '/etc/nginx/nginx.conf' },
            },
          },
          {
            seq: 3,
            kind: 'approval_required',
            payload: {
              approval_id: 'appr-nginx-1',
              tool: 'remote_file_patch',
              tool_name: 'remote_file_patch',
              dangerous: true,
              risk_level: 'high',
              summary: '修改线上 /etc/nginx/nginx.conf',
              arguments: {
                host: 'prod-web-01',
                path: '/etc/nginx/nginx.conf',
                old_text: 'worker_connections 1024;',
                new_text: 'worker_connections 4096;',
              },
              policy: { decision: 'ask', target_host: 'prod-web-01' },
            },
          },
        ],
      },
      nextMessageId: 10,
      nextRunSeq: 1,
      apiLog: [],
      onDecideApproval: ({ approvalId, decision, state: s, pushEvent }) => {
        const run = s.runsBySession['s-approval'][0]
        // 关键行为：拒绝后进入 running（不是 failed！），把拒绝结果喂回模型继续输出降级建议
        run.status = 'running'
        pushEvent(run.id, 'approval_decided', { approval_id: approvalId, decision })
        pushEvent(run.id, 'status', { status: 'running' })
        pushEvent(run.id, 'tool_result', {
          id: 'call-write-1',
          tool: 'remote_file_write',
          ok: false,
          error: '用户已拒绝写入 /etc/nginx/nginx.conf，请勿重复申请，改为给出手动变更建议。',
        })
        setTimeout(() => {
          const recoveryText =
            '已收到你的拒绝，未修改线上 nginx.conf。以下提供手动修改与 nginx -t 校验命令供你自行执行。'
          s.messagesBySession['s-approval'].push(
            makeMessage({
              id: s.nextMessageId++,
              role: 'assistant',
              run_id: run.id,
              content: recoveryText,
            }),
          )
          run.status = 'succeeded'
          run.answer = recoveryText
          run.finished_at = new Date().toISOString()
          pushEvent(run.id, 'assistant_delta', { content: recoveryText })
          pushEvent(run.id, 'status', { status: 'succeeded' })
        }, 200)
      },
    }

    await installMockBackend(page, state)
    await page.goto('/')

    const rejectBtn = page.locator('.inline-approval').getByRole('button', { name: '拒绝', exact: true })
    await expect(rejectBtn).toBeVisible()
    // 校验文件修改审批卡默认展开可读 Diff 视图，且危险提示只出现一次（无重复渲染）
    await expect(page.locator('.approval-diff-line.is-del')).toContainText('worker_connections 1024;')
    await expect(page.locator('.approval-diff-line.is-add')).toContainText('worker_connections 4096;')
    await expect(page.locator('.inline-approval').getByText(/该命令可能不可逆/)).toHaveCount(1)
    await rejectBtn.click()

    // 校验决策接口发送了 rejected
    const decisionCall = state.apiLog.find(
      (e) => e.method === 'POST' && e.path === '/api/approvals/appr-nginx-1/decision',
    )
    expect(decisionCall).toBeTruthy()
    expect((decisionCall?.body as Record<string, unknown>)?.decision).toBe('rejected')

    // 待审批按钮应消失，不应出现失败态，最终渲染模型降级方案
    await expect(rejectBtn).toHaveCount(0)
    await expect(
      page.getByText(
        '已收到你的拒绝，未修改线上 nginx.conf。以下提供手动修改与 nginx -t 校验命令供你自行执行。',
      ),
    ).toBeVisible()
    await expect(page.getByText('任务失败')).toHaveCount(0)
  })

  test('4. 运行中通过 Ctrl+Enter 直接插话，触发 interject 并归入当前轮次继续执行', async ({
    page,
  }) => {
    const state: MockBackendState = {
      sessions: [
        makeSession({
          id: 's-steer',
          title: '实时排障插话测试',
          last_run_status: 'running',
        }),
      ],
      messagesBySession: {
        's-steer': [makeMessage({ id: 1, role: 'user', content: '先排查 nginx 502 问题' })],
      },
      runsBySession: {
        's-steer': [
          makeRun({
            id: 'run-live-1',
            session_id: 's-steer',
            status: 'running',
            question: '先排查 nginx 502 问题',
            question_message_id: 1,
          }),
        ],
      },
      eventsByRun: {
        'run-live-1': [
          { seq: 1, kind: 'status', payload: { status: 'running' } },
          {
            seq: 2,
            kind: 'tool_call',
            payload: {
              id: 'tc-live-1',
              tool: 'ssh_exec',
              arguments: { command: 'tail -n 50 /var/log/nginx/error.log' },
            },
          },
        ],
      },
      nextMessageId: 10,
      nextRunSeq: 1,
      apiLog: [],
      onInterject: ({ queuedRun, activeRun, state: s, pushEvent }) => {
        pushEvent(activeRun.id, 'user_injected', {
          run_id: queuedRun.id,
          content: queuedRun.question,
        })
        setTimeout(() => {
          const finalText = '已按你的插话转向排查 Redis：当前连接数 142，内存使用 48%。'
          s.messagesBySession['s-steer'].push(
            makeMessage({
              id: s.nextMessageId++,
              role: 'assistant',
              run_id: activeRun.id,
              content: finalText,
            }),
          )
          activeRun.status = 'succeeded'
          activeRun.answer = finalText
          activeRun.finished_at = new Date().toISOString()
          pushEvent(activeRun.id, 'tool_result', {
            id: 'tc-live-1',
            tool: 'ssh_exec',
            ok: true,
            output: 'ok',
          })
          pushEvent(activeRun.id, 'assistant_delta', { content: finalText })
          pushEvent(activeRun.id, 'status', { status: 'succeeded' })
        }, 250)
      },
    }

    await installMockBackend(page, state)
    await page.goto('/')

    const composer = page.locator('#composer-input')
    await expect(composer).toBeVisible()
    await expect(composer).toHaveAttribute('placeholder', /直接插话/)

    const steerPrompt = '先别查 nginx 了，改查 redis 内存和连接数'
    await composer.click()
    await composer.fill(steerPrompt)
    await composer.press('Control+Enter')

    // 应展示插话成功提示，并实际调用 /interject 接口
    await expect(page.getByText('已插话，将在下一次工具调用后送达')).toBeVisible()
    await expect
      .poll(() =>
        state.apiLog.some((e) => e.method === 'POST' && /^\/api\/runs\/[^/]+\/interject$/.test(e.path)),
      )
      .toBe(true)

    // 插话内容与最终转向结果都正确展示在对话区
    await expect(page.getByText(steerPrompt)).toBeVisible()
    await expect(
      page.getByText('已按你的插话转向排查 Redis：当前连接数 142，内存使用 48%。'),
    ).toBeVisible()
  })

  test('5. 快速连续切换会话时，慢响应会话 A 不会覆盖后选中的会话 B', async ({ page }) => {
    const state: MockBackendState = {
      sessions: [
        makeSession({ id: 's-init', title: '初始会话', last_run_status: 'succeeded' }),
        makeSession({ id: 's-slow', title: '慢响应会话 A', last_run_status: 'succeeded' }),
        makeSession({ id: 's-fast', title: '快响应会话 B', last_run_status: 'succeeded' }),
      ],
      messagesBySession: {
        's-init': [
          makeMessage({ id: 1, role: 'user', content: '初始会话提问' }),
          makeMessage({ id: 2, role: 'assistant', run_id: 'r-init', content: '初始会话回复内容' }),
        ],
        's-slow': [
          makeMessage({ id: 3, role: 'user', content: '查询会话 A' }),
          makeMessage({
            id: 4,
            role: 'assistant',
            run_id: 'r-slow',
            content: '会话 A 的延迟消息_绝不能覆盖 B',
          }),
        ],
        's-fast': [
          makeMessage({ id: 5, role: 'user', content: '查询会话 B' }),
          makeMessage({
            id: 6,
            role: 'assistant',
            run_id: 'r-fast',
            content: '会话 B 的专属排障结论',
          }),
        ],
      },
      runsBySession: {
        's-init': [
          makeRun({
            id: 'r-init',
            session_id: 's-init',
            status: 'succeeded',
            question: '初始会话提问',
            question_message_id: 1,
            finished_at: NOW,
          }),
        ],
        's-slow': [
          makeRun({
            id: 'r-slow',
            session_id: 's-slow',
            status: 'succeeded',
            question: '查询会话 A',
            question_message_id: 3,
            finished_at: NOW,
          }),
        ],
        's-fast': [
          makeRun({
            id: 'r-fast',
            session_id: 's-fast',
            status: 'succeeded',
            question: '查询会话 B',
            question_message_id: 5,
            finished_at: NOW,
          }),
        ],
      },
      eventsByRun: {
        'r-init': [{ seq: 1, kind: 'status', payload: { status: 'succeeded' } }],
        'r-slow': [{ seq: 1, kind: 'status', payload: { status: 'succeeded' } }],
        'r-fast': [{ seq: 1, kind: 'status', payload: { status: 'succeeded' } }],
      },
      snapshotDelayMs: {
        's-slow': 450,
        's-fast': 10,
      },
      nextMessageId: 20,
      nextRunSeq: 1,
      apiLog: [],
    }

    await installMockBackend(page, state)
    await page.goto('/')

    await expect(page.getByText('初始会话回复内容')).toBeVisible()

    // 先点慢会话 A，不等它返回，立刻点快会话 B
    await page.getByText('慢响应会话 A').click()
    await page.getByText('快响应会话 B').click()

    // 会话 B 很快渲染出来
    await expect(page.getByText('会话 B 的专属排障结论')).toBeVisible()

    // 等超过会话 A 的 450ms 延迟，确认晚到的会话 A 快照被 requestId 丢弃，不会覆盖会话 B
    await page.waitForTimeout(700)
    await expect(page.getByText('会话 B 的专属排障结论')).toBeVisible()
    await expect(page.getByText('会话 A 的延迟消息_绝不能覆盖 B')).toBeHidden()
  })

  test('6. 运行中输入草稿时停止按钮仍常驻，支持显式点击「插话」与 Ctrl+. 全局急停', async ({
    page,
  }) => {
    const state: MockBackendState = {
      sessions: [
        makeSession({
          id: 's-ux-stop',
          title: '急停与显式插话体验验证',
          last_run_status: 'running',
        }),
      ],
      messagesBySession: {
        's-ux-stop': [makeMessage({ id: 1, role: 'user', content: '全量巡检生产集群' })],
      },
      runsBySession: {
        's-ux-stop': [
          makeRun({
            id: 'run-ux-live',
            session_id: 's-ux-stop',
            status: 'running',
            question: '全量巡检生产集群',
            question_message_id: 1,
          }),
        ],
      },
      eventsByRun: {
        'run-ux-live': [
          { seq: 1, kind: 'status', payload: { status: 'running' } },
          {
            seq: 2,
            kind: 'tool_call',
            payload: { id: 'tc-ux-1', tool: 'run_command', arguments: { command: 'top -bn1' } },
          },
        ],
      },
      nextMessageId: 10,
      nextRunSeq: 1,
      apiLog: [],
    }

    await installMockBackend(page, state)
    await page.goto('/')

    const composer = page.locator('#composer-input')
    const stopBtn = page.getByRole('button', { name: '停止当前任务' })
    await expect(composer).toBeVisible()
    await expect(stopBtn).toBeVisible()

    // 输入半句草稿时，停止按钮绝不能消失，且应显式出现「插话」按钮
    await composer.fill('先停一下，重点看磁盘 IO')
    await expect(stopBtn).toBeVisible()
    const interjectBtn = page.getByRole('button', { name: '直接插话' })
    await expect(interjectBtn).toBeVisible()

    // 鼠标直接点击「插话」按钮即可插话，无需背快捷键
    await interjectBtn.click()
    await expect(page.getByText('已插话，将在下一次工具调用后送达')).toBeVisible()
    await expect
      .poll(() =>
        state.apiLog.some((e) => e.method === 'POST' && /^\/api\/runs\/[^/]+\/interject$/.test(e.path)),
      )
      .toBe(true)

    // 再输入草稿并按 Ctrl+. 全局急停，应直接触发 /stop
    await composer.fill('草稿还在也能急停')
    await page.keyboard.press('Control+.')
    await expect
      .poll(() =>
        state.apiLog.some((e) => e.method === 'POST' && e.path === '/api/sessions/s-ux-stop/stop'),
      )
      .toBe(true)
    await expect(page.getByText('已停止本次回复')).toBeVisible()
  })

  test('7. AskUserQuestion 字符串/损坏 JSON 参数渲染可交互选项并回传答案', async ({
    page,
  }) => {
    const malformed =
      '[{"header": "堡垒机菜单", "question": "堡垒机交互的真实步骤是哪一套？", "options": [{"label": "0 → 0 → 0 → 1 → 是", "description": "按你刚才描述的，连续三次选 0、再选 1、确认"], "options_note": "", "label2": null}, {"label": "0 → 输IP → 0 → 1 → 回车", "description": "用已存在的「残联设备网关」流程（第2步直接输入设备IP）"}]}, {"header": "认证方式", "question": "用的是什么认证？", "options": [{"label": "密码", "description": "需要重新保存密码"}, {"label": "密钥/免密", "description": "直接放行"}]}]'
    const state: MockBackendState = {
      sessions: [
        makeSession({
          id: 's-ask',
          title: '需要你拍板',
          last_run_status: 'waiting_client_tool',
        }),
      ],
      messagesBySession: {
        's-ask': [makeMessage({ id: 1, role: 'user', content: '需要你拍板' })],
      },
      runsBySession: {
        's-ask': [
          makeRun({
            id: 'run-ask-1',
            session_id: 's-ask',
            status: 'waiting_client_tool',
            question: '需要你拍板',
            question_message_id: 1,
          }),
        ],
      },
      eventsByRun: {
        'run-ask-1': [
          { seq: 1, kind: 'status', payload: { status: 'running' } },
          {
            seq: 2,
            kind: 'tool_call',
            payload: {
              id: 'call-ask-1',
              name: 'AskUserQuestion',
              arguments: { questions: malformed },
            },
          },
          {
            seq: 3,
            kind: 'client_tool_required',
            payload: {
              call_id: 'call-ask-1',
              tool: 'AskUserQuestion',
              name: 'AskUserQuestion',
              arguments: { questions: malformed },
            },
          },
          { seq: 4, kind: 'status', payload: { status: 'waiting_client_tool' } },
        ],
      },
      nextMessageId: 10,
      nextRunSeq: 1,
      apiLog: [],
    }

    await installMockBackend(page, state)
    await page.goto('/')

    const card = page.locator('.ask-user-question').first()
    await expect(card).toBeVisible()
    await expect(card.getByText('堡垒机交互的真实步骤是哪一套？')).toBeVisible()
    await expect(card.locator('.ask-user-option')).toHaveCount(2)
    await expect(card.getByText('0 → 0 → 0 → 1 → 是')).toBeVisible()
    await expect(card.getByText('按你刚才描述的，连续三次选 0、再选 1、确认')).toBeVisible()

    await card.locator('.ask-user-option').first().click()
    await expect(card.getByText('用的是什么认证？')).toBeVisible()
    await card.locator('.ask-user-option').first().click()
    await card.getByRole('button', { name: '提交' }).click()

    await expect(card).toBeHidden()
    await expect
      .poll(() =>
        state.apiLog.some(
          (e) =>
            e.method === 'POST' &&
            e.path === '/api/runs/run-ask-1/client-tools/call-ask-1/result',
        ),
      )
      .toBe(true)
    const submitted = state.apiLog.find(
      (e) =>
        e.method === 'POST' &&
        e.path === '/api/runs/run-ask-1/client-tools/call-ask-1/result',
    )
    expect(String((submitted?.body as { content?: string })?.content)).toContain(
      '0 → 0 → 0 → 1 → 是',
    )
    await expect(page.getByText('已收到你的回答')).toBeVisible()
  })

  test('8. AskUserQuestion 解析失败时降级为纯文本问题并支持自由输入', async ({
    page,
  }) => {
    const state: MockBackendState = {
      sessions: [
        makeSession({
          id: 's-ask-free',
          title: '自由回答',
          last_run_status: 'waiting_client_tool',
        }),
      ],
      messagesBySession: {
        's-ask-free': [makeMessage({ id: 1, role: 'user', content: '再问一次' })],
      },
      runsBySession: {
        's-ask-free': [
          makeRun({
            id: 'run-ask-free',
            session_id: 's-ask-free',
            status: 'waiting_client_tool',
            question: '再问一次',
            question_message_id: 1,
          }),
        ],
      },
      eventsByRun: {
        'run-ask-free': [
          { seq: 1, kind: 'status', payload: { status: 'running' } },
          {
            seq: 2,
            kind: 'client_tool_required',
            payload: {
              call_id: 'call-ask-free',
              tool: 'AskUserQuestion',
              name: 'AskUserQuestion',
              arguments: { questions: '请告诉我你想用哪个端口？' },
            },
          },
          { seq: 3, kind: 'status', payload: { status: 'waiting_client_tool' } },
        ],
      },
      nextMessageId: 10,
      nextRunSeq: 1,
      apiLog: [],
    }

    await installMockBackend(page, state)
    await page.goto('/')

    const card = page.locator('.ask-user-question').first()
    await expect(card).toBeVisible()
    await expect(card.getByText('自由回答')).toBeVisible()
    await expect(card.getByText('请告诉我你想用哪个端口？')).toBeVisible()
    const input = card.locator('input.ask-user-question-custom').first()
    await expect(input).toHaveAttribute('placeholder', '输入你的回答')
    await input.fill('8080')
    await card.getByRole('button', { name: '提交' }).click()

    await expect(card).toBeHidden()
    await expect
      .poll(() =>
        state.apiLog.some(
          (e) =>
            e.method === 'POST' &&
            e.path === '/api/runs/run-ask-free/client-tools/call-ask-free/result',
        ),
      )
      .toBe(true)
    const submitted = state.apiLog.find(
      (e) =>
        e.method === 'POST' &&
        e.path === '/api/runs/run-ask-free/client-tools/call-ask-free/result',
    )
    expect(String((submitted?.body as { content?: string })?.content)).toContain('8080')
    await expect(page.getByText('已收到你的回答')).toBeVisible()
  })
})
