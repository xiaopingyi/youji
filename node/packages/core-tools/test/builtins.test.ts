import { describe, expect, it } from 'vitest'

import { createBuiltinTools, DIAGNOSTIC_CHECKS } from '../src/builtins'

function harness(result: { stdout?: string; stderr?: string; code?: number } = {}) {
  const calls: Array<{ host: string; command: string }> = []
  const tools = createBuiltinTools({
    exec: async (host, command) => {
      calls.push({ host, command })
      return {
        stdout: result.stdout ?? 'ok\n',
        stderr: result.stderr ?? '',
        code: result.code ?? 0,
      }
    },
  })
  return { tools, calls }
}

describe('builtin tools', () => {
  it('checks disk usage with df -Pk', async () => {
    const { tools, calls } = harness({
      stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n',
    })
    const output = await tools.check_disk_usage!.execute({ host: 'web-1' })
    expect(calls[0]).toEqual({ host: 'web-1', command: 'df -Pk' })
    expect(output).toContain('Filesystem')
  })

  it('requires a host', async () => {
    const { tools } = harness()
    await expect(tools.check_disk_usage!.execute({})).rejects.toThrow('host 不能为空')
  })

  it('checks a service with systemctl is-active', async () => {
    const { tools, calls } = harness({ stdout: 'active\n' })
    const output = await tools.check_service_status!.execute({ host: 'web-1', service: 'nginx' })
    expect(calls[0]?.command).toBe('systemctl is-active nginx')
    expect(output).toBe('nginx: active')
  })

  it('rejects unsafe service names', async () => {
    const { tools } = harness()
    await expect(
      tools.check_service_status!.execute({ host: 'web-1', service: 'nginx; rm -rf /' }),
    ).rejects.toThrow('非法字符')
  })

  it('lists running services', async () => {
    const { tools, calls } = harness()
    await tools.list_running_services!.execute({ host: 'web-1' })
    expect(calls[0]?.command).toContain('systemctl list-units --type=service --state=running')
  })

  it('runs a whitelisted diagnostic', async () => {
    const { tools, calls } = harness({ stdout: '              total        used\n' })
    const output = await tools.run_diagnostic!.execute({ host: 'web-1', check: 'memory' })
    expect(calls[0]?.command).toBe('free -m')
    expect(output).toContain('total')
  })

  it('rejects an unknown diagnostic', async () => {
    const { tools } = harness()
    await expect(
      tools.run_diagnostic!.execute({ host: 'web-1', check: 'rm -rf /' }),
    ).rejects.toThrow('不支持的诊断项')
  })

  it('maps every advertised diagnostic to a command', async () => {
    const { tools, calls } = harness()
    for (const check of DIAGNOSTIC_CHECKS) {
      await tools.run_diagnostic!.execute({ host: 'web-1', check })
    }
    expect(calls).toHaveLength(DIAGNOSTIC_CHECKS.length)
    expect(calls.every((call) => call.host === 'web-1')).toBe(true)
  })

  it('fails on a non-zero exit code', async () => {
    const { tools } = harness({ code: 2, stderr: 'permission denied' })
    await expect(tools.check_disk_usage!.execute({ host: 'web-1' })).rejects.toThrow(
      'permission denied',
    )
  })

  it('trims output', async () => {
    const { tools } = harness({ stdout: '  active  \n\n' })
    expect(await tools.check_service_status!.execute({ host: 'h', service: 'nginx' })).toBe(
      'nginx: active',
    )
  })

  it('lists containers with the expected format', async () => {
    const { tools, calls } = harness()
    await tools.docker_ps!.execute({ host: 'web-1' })
    expect(calls[0]?.command).toContain("docker ps --no-trunc --format '{{.ID}}")
    expect(calls[0]?.command).toContain('--last 50')
  })

  it('marks read tools as read-only and write tools as approval-gated', () => {
    const { tools } = harness()
    for (const name of [
      'check_disk_usage',
      'check_service_status',
      'list_running_services',
      'run_diagnostic',
      'docker_ps',
      'docker_logs',
      'k8s_get',
      'k8s_logs',
    ]) {
      expect(tools[name]?.read_only).toBe(true)
      expect(tools[name]?.requires_approval).toBeUndefined()
    }
    expect(tools.docker_container_action).toMatchObject({
      read_only: false,
      destructive: true,
      requires_approval: true,
    })
    expect(tools.k8s_delete_pod).toMatchObject({
      read_only: false,
      destructive: true,
      requires_approval: true,
    })
  })
})
