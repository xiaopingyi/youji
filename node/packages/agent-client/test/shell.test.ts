import { afterEach, describe, expect, it } from 'vitest'

import { commandDenied, compile, PersistentShell, runCommand, truncate } from '../src/shell'

const shells: PersistentShell[] = []

afterEach(() => {
  for (const shell of shells.splice(0)) shell.close()
})

describe('被控端命令策略', () => {
  it('拒绝优先于允许', () => {
    const deny = compile(['\\brm\\s+-rf\\b'])
    const allow = compile(['^echo'])
    expect(commandDenied('rm -rf /tmp/x', allow, deny)).toContain('拒绝规则')
    expect(commandDenied('ls -la', allow, deny)).toBe('命令不在本地允许规则内')
    expect(commandDenied('echo ok', allow, deny)).toBeNull()
  })

  it('输出按字符上限截断并带标记', () => {
    const result = truncate('x'.repeat(500), 100)
    expect(result.cut).toBe(true)
    expect(result.text.endsWith('\n...[输出已截断]')).toBe(true)
    expect(result.text.length).toBeLessThanOrEqual(100)
  })
})

describe('被控端本地执行', () => {
  it('一次性命令返回 stdout/stderr 与退出码', async () => {
    const ok = await runCommand('echo hello', { timeoutSeconds: 5, maxOutputChars: 1000 })
    expect(ok.status).toBe('succeeded')
    expect(ok.stdout.trim()).toBe('hello')
    const failed = await runCommand('echo oops >&2; exit 3', {
      timeoutSeconds: 5,
      maxOutputChars: 1000,
    })
    expect(failed.status).toBe('failed')
    expect(failed.exit_code).toBe(3)
    expect(failed.stderr).toContain('oops')
  })

  it('超时杀掉进程组并标记 timeout', async () => {
    const result = await runCommand('sleep 10', { timeoutSeconds: 1, maxOutputChars: 1000 })
    expect(result.status).toBe('timeout')
    expect(result.error).toContain('超时')
  })

  it('持久 shell 跨命令保留 cwd 与环境变量', async () => {
    const shell = new PersistentShell()
    shells.push(shell)
    const first = await shell.exec('export E2E_AGENT_FLAG=1; cd /tmp; pwd', {
      timeoutSeconds: 5,
      maxOutputChars: 2000,
    })
    expect(first.stdout).toContain('/tmp')
    const second = await shell.exec('echo flag=$E2E_AGENT_FLAG; pwd', {
      timeoutSeconds: 5,
      maxOutputChars: 2000,
    })
    expect(second.stdout).toContain('flag=1')
    expect(second.stdout).toContain('/tmp')
  })
})
