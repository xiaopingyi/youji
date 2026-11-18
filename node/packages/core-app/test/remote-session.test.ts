import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  closeRemoteSessions,
  runInRemoteShell,
  truncateOutput,
} from '../src/services/remote-session'

const dirs: string[] = []
const RUN_ID = 'run-session-test'

function fakeSshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ops-fake-ssh-'))
  dirs.push(dir)
  const script = join(dir, 'ssh')
  // 忽略 ssh 参数，直接提供一个本地 bash 作为“远端 shell”。
  writeFileSync(script, '#!/bin/sh\nexec /bin/bash --noprofile --norc\n')
  chmodSync(script, 0o755)
  return dir
}

afterEach(() => {
  closeRemoteSessions(RUN_ID)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function useFakeSsh(): void {
  const previous = process.env.PATH ?? ''
  process.env.PATH = `${fakeSshPath()}:${previous}`
}

const target = { host: 'e2e-local', user: 'tester' }

describe('远端持久 shell', () => {
  it('命令之间保持 cwd 与环境变量', async () => {
    useFakeSsh()
    const first = await runInRemoteShell({
      runId: RUN_ID,
      host: 'e2e-local',
      target,
      command: 'export E2E_FLAG=1; cd /tmp; pwd',
      timeoutMs: 5000,
    })
    expect(first.code).toBe(0)
    expect(first.output).toContain('/tmp')

    const second = await runInRemoteShell({
      runId: RUN_ID,
      host: 'e2e-local',
      target,
      command: 'echo flag=$E2E_FLAG; pwd',
      timeoutMs: 5000,
    })
    expect(second.output).toContain('flag=1')
    expect(second.output).toContain('/tmp')
  })

  it('超时后重建会话，后续命令可继续', async () => {
    useFakeSsh()
    const timed = await runInRemoteShell({
      runId: RUN_ID,
      host: 'e2e-local',
      target,
      command: 'echo before; sleep 5',
      timeoutMs: 600,
    })
    expect(timed.timedOut).toBe(true)

    const next = await runInRemoteShell({
      runId: RUN_ID,
      host: 'e2e-local',
      target,
      command: 'echo alive',
      timeoutMs: 5000,
    })
    expect(next.code).toBe(0)
    expect(next.output).toContain('alive')
  })

  it('不同运行互不复用同一会话', async () => {
    useFakeSsh()
    await runInRemoteShell({
      runId: RUN_ID,
      host: 'e2e-local',
      target,
      command: 'export SCOPED=one',
      timeoutMs: 5000,
    })
    const other = await runInRemoteShell({
      runId: 'run-other',
      host: 'e2e-local',
      target,
      command: 'echo scoped=$SCOPED',
      timeoutMs: 5000,
    })
    expect(other.output.trim()).toBe('scoped=')
    closeRemoteSessions('run-other')
  })
})

describe('tssh 兼容通道', () => {
  it('等登录提示符后复用同一 shell', async () => {
    const dir = fakeSshPath()
    const tssh = join(dir, 'tssh')
    writeFileSync(tssh, "#!/bin/sh\necho 'ops@host:~$ '\nexec /bin/bash --noprofile --norc\n")
    chmodSync(tssh, 0o755)
    const first = await runInRemoteShell({
      runId: RUN_ID,
      host: 'tssh-host',
      spawn: { file: tssh, args: ['--tcp', 'fake'] },
      login: { mode: 'native_tssh' },
      command: 'export TSSH_FLAG=1; cd /tmp; pwd',
      timeoutMs: 5000,
    })
    expect(first.output).toContain('/tmp')
    const second = await runInRemoteShell({
      runId: RUN_ID,
      host: 'tssh-host',
      spawn: { file: tssh, args: ['--tcp', 'fake'] },
      login: { mode: 'native_tssh' },
      command: 'echo flag=$TSSH_FLAG',
      timeoutMs: 5000,
    })
    expect(second.output).toContain('flag=1')
    closeRemoteSessions(RUN_ID)
  })
})

describe('输出截断', () => {
  it('按字符上限截断并带标记', () => {
    const text = 'x'.repeat(5000)
    const result = truncateOutput(text, 1000)
    expect(result.length).toBeLessThanOrEqual(1000)
    expect(result.endsWith('\n...[输出已截断]')).toBe(true)
  })

  it('未超限时原样返回', () => {
    expect(truncateOutput('short', 1000)).toBe('short')
  })
})
