#!/usr/bin/env node
/** 常驻被控端 CLI：首次用 --enrollment-token 注册，之后从 state-dir 复用会话。 */

import { existsSync } from 'node:fs'

import {
  AgentClient,
  DEFAULT_CLAIM_WAIT_SECONDS,
  DEFAULT_HEARTBEAT_SECONDS,
  statePath,
} from './client'

function argValue(args: string[], name: string): string | null {
  const index = args.indexOf(name)
  return index >= 0 ? String(args[index + 1] ?? '') : null
}

function multiArg(args: string[], name: string): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1]) values.push(args[index + 1] as string)
  }
  return values
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const stateDir =
    argValue(args, '--state-dir') ?? process.env.OPS_AGENT_STATE_DIR ?? '~/.ops-agent/agent'
  const server = argValue(args, '--server') ?? process.env.OPS_AGENT_SERVER_URL ?? ''
  const enrollment =
    argValue(args, '--enrollment-token') ?? process.env.OPS_AGENT_ENROLLMENT_TOKEN ?? null
  const allow = multiArg(args, '--allow')
  const deny = multiArg(args, '--deny')
  const hostname = argValue(args, '--hostname') ?? undefined
  const heartbeatSeconds = Number(
    argValue(args, '--heartbeat-seconds') ?? DEFAULT_HEARTBEAT_SECONDS,
  )
  const claimWaitSeconds = Number(
    argValue(args, '--claim-wait-seconds') ?? DEFAULT_CLAIM_WAIT_SECONDS,
  )

  const hasState = existsSync(statePath(stateDir))
  let client: AgentClient
  if (hasState) {
    client = AgentClient.fromState(stateDir, {
      ...(server ? { server } : {}),
      ...(enrollment ? { enrollmentToken: enrollment } : {}),
      allow,
      deny,
      ...(hostname ? { hostname } : {}),
    })
  } else {
    if (!server) throw new Error('首次注册需要 --server')
    client = new AgentClient({
      server,
      token: '',
      stateDir,
      allow,
      deny,
      ...(enrollment ? { enrollmentToken: enrollment } : {}),
      ...(hostname ? { hostname } : {}),
    })
  }
  // 服务重启时 state 已存在，不再重复消耗一次性注册令牌。
  if (enrollment && !hasState) await client.enroll(enrollment)
  if (args.includes('--once')) {
    const worked = await client.runOnce(claimWaitSeconds)
    console.log(worked ? '已执行一个任务' : '暂无任务')
    return
  }
  const shutdown = () => {
    client.closeSessions()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  await client.runForever({ heartbeatSeconds, claimWaitSeconds })
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
