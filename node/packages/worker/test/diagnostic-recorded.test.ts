import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applySchema,
  createRun,
  createServerTarget,
  createSession,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import type { ChatRequest, ChatResponse } from '@ops-agent/core-agent'
import { REMOTE_AGENT_TOOLS } from '@ops-agent/core-app'

vi.mock('../src/tools/diagnostics', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/tools/diagnostics')>()
  return {
    ...original,
    diagnosticConfigDigest: async () => 'recorded-test',
    diagnosticHandlers: () =>
      Object.fromEntries(
        original.DIAGNOSTIC_TOOLS.map((tool) => [
          tool.name,
          async (_tool: unknown, args: Record<string, unknown>) => {
            if (tool.name === 'network_probe') {
              const local = !args.source_host || args.source_host === 'local'
              return {
                isError: local,
                content: JSON.stringify({
                  executed: true,
                  ok: !local,
                  status: local ? 'timeout' : 'succeeded',
                  error_code: local ? 'timeout' : null,
                  complete: !local,
                  source: args.source_host ?? 'local',
                  target: args.target,
                  data: {
                    address: args.target,
                    ports: [{ port: 22, status: local ? 'timeout' : 'open' }],
                  },
                }),
              }
            }
            if (tool.name === 'cloud_read')
              return {
                content: JSON.stringify({
                  executed: true,
                  ok: true,
                  complete: true,
                  status: 'succeeded',
                  target: 'target',
                  source: 'local',
                  data: {
                    profile: 'target',
                    action: 'instance_vnics',
                    result: [{ 'public-ip': '192.0.2.1', 'lifecycle-state': 'AVAILABLE' }],
                  },
                }),
              }
            return {
              content: JSON.stringify({
                executed: true,
                ok: true,
                complete: true,
                status: 'succeeded',
                source: 'local',
                target: args.host ?? 'connection_config',
                data: { identity_marker: true },
              }),
            }
          },
        ]),
      ),
  }
})
import { buildRunRuntime } from '../src/runtime'

const handles: DatabaseHandle[] = []
afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
})
const response = (
  calls: Array<{ name: string; arguments: Record<string, unknown> }>,
  sequence: number,
): ChatResponse => ({
  content: null,
  toolCalls: calls.map((call, index) => ({ ...call, id: `${sequence}-${index}` })),
  usage: { inputTokens: 10, outputTokens: 10 },
})

describe('recorded diagnostic facts with complete final answer', () => {
  it('真实记录同类证据闭环后不继续IPv6/日志扩展，截断仅续答且不重复执行工具', async () => {
    const handle = openDatabase(':memory:')
    handles.push(handle)
    applySchema(
      handle.sqlite,
      readSchemaFile(fileURLToPath(new URL('../../../../contracts/schema.sql', import.meta.url))),
    )
    const db = handle.db
    createServerTarget(db, { alias: 'target', name: 'target', address: '192.0.2.1' })
    createServerTarget(db, { alias: 'source', name: 'source', address: '192.0.2.2' })
    const session = createSession(db, {
      title: 'recorded',
      permissionMode: 'full',
      projectAliases: ['target', 'source'],
      shareMemory: false,
    })
    const run = createRun(db, {
      sessionId: session.id,
      question: '使用OCI排查 target（192.0.2.1）SSH连不上，但是1panel没挂是什么情况',
    })
    const frames = [
      response([{ name: 'network_probe', arguments: { target: '192.0.2.1', ports: [22] } }], 1),
      response(
        [
          {
            name: 'network_probe',
            arguments: { target: '192.0.2.1', ports: [22], source_host: 'source' },
          },
          {
            name: 'cloud_read',
            arguments: {
              profile: 'target',
              action: 'instance_vnics',
              resource_id: 'ocid1.instance.oc1.test.test',
            },
          },
          { name: 'ssh_probe', arguments: { host: 'target', jump_host: 'source' } },
        ],
        2,
      ),
      response(
        [
          {
            name: 'run_shell',
            arguments: {
              host: 'target',
              jump_hosts: ['source'],
              command: "systemctl list-units --all '1panel*' --no-pager; sudo -n ufw status",
            },
          },
        ],
        3,
      ),
    ]
    const requests: ChatRequest[] = []
    const remoteCalls: string[] = []
    let answerRequests = 0
    const runtime = buildRunRuntime({
      db,
      maxToolCalls: 200,
      model: {
        chat: async (request) => {
          requests.push(structuredClone(request))
          if (frames.length) {
            expect(request.answerOnly).not.toBe(true)
            return frames.shift()!
          }
          expect(request.answerOnly).toBe(true)
          expect(request.tools).toEqual([])
          answerRequests++
          return {
            content:
              answerRequests === 1
                ? '结论：本机来源路径'
                : '异常；目标经来源可访问，具体丢包节点未知。',
            finishReason: answerRequests === 1 ? 'length' : 'stop',
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 10 },
          }
        },
      },
      exec: async () => {
        throw new Error('禁止真实连接')
      },
      remoteTools: {
        tools: REMOTE_AGENT_TOOLS,
        call: async (name) => {
          remoteCalls.push(name)
          return {
            content:
              'UNIT LOAD ACTIVE SUB DESCRIPTION\n1panel-core.service loaded active running 1Panel\n1panel-agent.service loaded active running 1Panel\nStatus: active\n22/tcp ALLOW IN Anywhere',
            isError: false,
          }
        },
      },
    })
    const result = (await runtime.execute(run.id)) as { status: string; answer: string }
    expect(result.status).toBe('succeeded')
    expect(result.answer).toBe('结论：本机来源路径异常；目标经来源可访问，具体丢包节点未知。')
    expect(remoteCalls).toEqual(['run_shell'])
    expect(answerRequests).toBe(2)
    expect(requests).toHaveLength(5)
    const events = listRunEvents(db, run.id)
    expect(events.filter((event) => event.kind === 'tool_call')).toHaveLength(5)
    expect(events.filter((event) => event.kind === 'answer_continuation')).toHaveLength(1)
    expect(events.some((event) => event.kind === 'answer_incomplete')).toBe(false)
    expect(events.some((event) => event.kind === 'answer_finalizing')).toBe(true)
  })
})
