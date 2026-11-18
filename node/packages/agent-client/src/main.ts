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
  const stateDir = argValue(args, '--state-dir') ?? '~/.ops-agent/agent'
  const server = argValue(args, '--server') ?? ''
  const enrollment = argValue(args, '--enrollment-token')
  const allow = multiArg(args, '--allow')
  const deny = multiArg(args, '--deny')
  const hostname = argValue(args, '--hostname') ?? undefined
  const heartbeatSeconds = Number(
    argValue(args, '--heartbeat-seconds') ?? DEFAULT_HEARTBEAT_SECONDS,
  )
  const claimWaitSeconds = Number(
    argValue(args, '--claim-wait-seconds') ?? DEFAULT_CLAIM_WAIT_SECONDS,
  )

  let client: AgentClient
  if (existsSync(statePath(stateDir))) {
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
  if (enrollment) await client.enroll(enrollment)
  if (args.includes('--once')) {
    const worked = await client.runOnce(claimWaitSeconds)
    console.log(worked ? '已执行一个任务' : '暂无任务')
    return
  }
  await client.runForever({ heartbeatSeconds, claimWaitSeconds })
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
