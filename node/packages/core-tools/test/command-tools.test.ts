import { describe, expect, it } from 'vitest'

import type { PolicySnapshot } from '@ops-agent/core-safety'

import { createCommandTools } from '../src/command-tools'

function harness(
  options: {
    stdout?: string
    stderr?: string
    code?: number
    snapshot?: PolicySnapshot | null
    permissionMode?: string
  } = {},
) {
  const calls: Array<{
    host: string
    command: string
    options?: { jumpHosts?: string[]; timeoutMs?: number }
  }> = []
  const tools = createCommandTools({
    exec: async (host, command, execOptions) => {
      calls.push({
        host,
        command,
        ...(execOptions && Object.keys(execOptions).length > 0
          ? { options: execOptions }
          : {}),
      })
      return {
        stdout: options.stdout ?? 'ok\n',
        stderr: options.stderr ?? '',
        code: options.code ?? 0,
      }
    },
    snapshot: options.snapshot ?? null,
    permissionMode: options.permissionMode,
  })
  return { tools, calls }
}

const ASK_RESTART: PolicySnapshot = {
  rules: [
    {
      id: 'ask-restart',
      name: '重启需确认',
      effect: 'ask',
      matcher: { executables: ['systemctl'], subcommands: ['restart'] },
      reason: '生产机重启需要人工确认',
    },
  ],
}

const DENY_RESTART: PolicySnapshot = {
  rules: [
    {
      id: 'deny-restart',
      name: '禁止重启',
      effect: 'deny',
      matcher: { executables: ['systemctl'], subcommands: ['restart'] },
      reason: '该主机禁止重启服务',
    },
  ],
}

describe('command tools', () => {
  it('executes an allowed command with the given host', async () => {
    const { tools, calls } = harness({ stdout: 'Filesystem\n' })
    const output = await tools.run_command.execute({ host: 'web-1', command: 'df -h' })
    expect(output).toBe('Filesystem\n')
    expect(calls).toEqual([{ host: 'web-1', command: 'df -h' }])
  })

  it('passes ad-hoc jump hosts and timeout to exec', async () => {
    const { tools, calls } = harness({ stdout: 'Status: active\n' })
    const output = await tools.run_command.execute({
      host: 'web-1',
      command: 'ufw status',
      jump_hosts: ['jump-1', 'jump-2'],
      timeout_seconds: 12,
      purpose: '核对目标防火墙',
    })
    expect(output).toBe('Status: active\n')
    expect(calls).toEqual([
      {
        host: 'web-1',
        command: 'ufw status',
        options: { jumpHosts: ['jump-1', 'jump-2'], timeoutMs: 12000 },
      },
    ])
  })

  it('rejects unsupported dialect and invalid jump lists', async () => {
    const { tools, calls } = harness()
    await expect(
      tools.run_command.execute({
        host: 'web-1',
        command: 'Get-Service',
        dialect: 'powershell',
      }),
    ).rejects.toThrow('PowerShell')
    await expect(
      tools.run_command.execute({
        host: 'web-1',
        command: 'uptime',
        jump_hosts: ['a', 'b', 'c', 'd', 'e'],
      }),
    ).rejects.toThrow('最多 4')
    await expect(
      tools.run_command.execute({
        host: 'web-1',
        command: 'uptime',
        jump_hosts: ['a', 'a'],
      }),
    ).rejects.toThrow('不能重复')
    expect(calls).toHaveLength(0)
  })

  it('denies commands matched by a deny rule before executing', async () => {
    const { tools, calls } = harness({ snapshot: DENY_RESTART })
    await expect(
      tools.run_command.execute({ host: 'web-1', command: 'systemctl restart nginx' }),
    ).rejects.toThrow('权限拒绝：命中规则「禁止重启」：该主机禁止重启服务')
    expect(calls).toHaveLength(0)
  })

  it('raises an approval error for ask rules', async () => {
    const { tools, calls } = harness({ snapshot: ASK_RESTART })
    await expect(
      tools.run_command.execute({ host: 'web-1', command: 'systemctl restart nginx' }),
    ).rejects.toThrow('需要审批：user_rule_ask')
    expect(calls).toHaveLength(0)
  })

  it('raises an approval error for system sensitive paths', async () => {
    const { tools, calls } = harness()
    await expect(
      tools.run_command.execute({ host: 'web-1', command: 'cat /etc/shadow' }),
    ).rejects.toThrow('需要审批：system_sensitive_read')
    expect(calls).toHaveLength(0)
  })

  it('denies catastrophic commands', async () => {
    const { tools, calls } = harness()
    await expect(tools.run_command.execute({ host: 'web-1', command: 'rm -rf /' })).rejects.toThrow(
      '权限拒绝：递归/强制删除关键路径或通配符',
    )
    expect(calls).toHaveLength(0)
  })

  it('fails when the command exits non-zero', async () => {
    const { tools } = harness({ code: 2, stderr: 'permission denied\n' })
    await expect(tools.run_command.execute({ host: 'web-1', command: 'df -h' })).rejects.toThrow(
      '命令失败（2）：permission denied',
    )
  })

  it('passes the host through to exec unchanged', async () => {
    const { tools, calls } = harness()
    await tools.run_command.execute({ host: 'db-2', command: 'uptime' })
    expect(calls[0]?.host).toBe('db-2')
    expect(calls[0]?.command).toBe('uptime')
  })

  it('leaves output truncation to exec', async () => {
    const long = `${'x'.repeat(20000)}\n`
    const { tools } = harness({ stdout: long })
    expect(await tools.run_command.execute({ host: 'web-1', command: 'df -h' })).toBe(long)
  })

  it('rejects an empty host', async () => {
    const { tools, calls } = harness()
    await expect(tools.run_command.execute({ command: 'df -h' })).rejects.toThrow('host 不能为空')
    expect(calls).toHaveLength(0)
  })

  it('runs arbitrary shell only in full mode', async () => {
    const { tools, calls } = harness({ permissionMode: 'full' })
    await tools.run_shell.execute({ host: 'web-1', command: 'ls -la /var/log' })
    expect(calls).toEqual([{ host: 'web-1', command: 'ls -la /var/log' }])
  })

  it('rejects run_shell outside full mode', async () => {
    for (const permissionMode of ['auto', 'always_ask']) {
      const { tools, calls } = harness({ permissionMode })
      await expect(
        tools.run_shell.execute({ host: 'web-1', command: 'ls -la /var/log' }),
      ).rejects.toThrow(`当前权限模式（${permissionMode}）不允许运行任意 Shell`)
      expect(calls).toHaveLength(0)
    }
  })

  it('treats an unknown permission mode conservatively', async () => {
    const { tools, calls } = harness({ permissionMode: 'root' })
    await expect(tools.run_shell.execute({ host: 'web-1', command: 'uptime' })).rejects.toThrow(
      '不允许运行任意 Shell',
    )
    expect(calls).toHaveLength(0)
  })

  it('still applies the command policy to run_shell in full mode', async () => {
    const denied = harness({ permissionMode: 'full' })
    await expect(
      denied.tools.run_shell.execute({ host: 'web-1', command: 'rm -rf /' }),
    ).rejects.toThrow('权限拒绝：递归/强制删除关键路径或通配符')
    expect(denied.calls).toHaveLength(0)

    const asked = harness({ permissionMode: 'full', snapshot: ASK_RESTART })
    await expect(
      asked.tools.run_shell.execute({ host: 'web-1', command: 'systemctl restart nginx' }),
    ).rejects.toThrow('需要审批：user_rule_ask')
    expect(asked.calls).toHaveLength(0)
  })

  it('marks run_command as a policy-driven approval tool', () => {
    const { tools } = harness()
    expect(tools.run_command).toMatchObject({
      name: 'run_command',
      read_only: false,
      destructive: false,
      requires_approval: true,
      policy_driven: true,
      required_mode: null,
    })
  })

  it('marks run_shell as destructive and full-mode only', () => {
    const { tools } = harness()
    expect(tools.run_shell).toMatchObject({
      name: 'run_shell',
      read_only: false,
      destructive: true,
      requires_approval: true,
      policy_driven: true,
      required_mode: 'full',
    })
  })
})
