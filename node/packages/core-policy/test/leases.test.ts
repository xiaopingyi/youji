import { describe, expect, it } from 'vitest'

import {
  buildLeaseScope,
  LEASE_DEFAULT_MINUTES,
  LEASE_MAX_MINUTES,
  leaseMatches,
} from '../src/leases'

const restart = { name: 'restart_service', source: 'builtin' }
const shell = { name: 'run_shell', source: 'builtin' }
const runCommand = { name: 'run_command', source: 'builtin' }
const workspaceShell = { name: 'workspace_shell', source: 'builtin' }
const remoteWrite = { name: 'remote_file_write', source: 'builtin' }
const mcp = { name: 'mcp__fake__read', source: 'mcp', config_digest: 'digest-a' }
const custom = { name: 'custom__weather', source: 'custom_http', config_digest: 'digest-b' }

describe('lease scope construction', () => {
  it('refuses always_ask, client tools and non-leasable tools', () => {
    expect(
      buildLeaseScope(restart, { host: 'h', service: 'nginx' }, { permissionMode: 'always_ask' }),
    ).toBeNull()
    expect(
      buildLeaseScope({ name: 'client__echo', executor: 'client' }, {}, { permissionMode: 'auto' }),
    ).toBeNull()
    expect(
      buildLeaseScope({ name: 'docker_ps' }, { host: 'h' }, { permissionMode: 'auto' }),
    ).toBeNull()
  })

  it('scopes restart_service by service and host', () => {
    const scope = buildLeaseScope(
      restart,
      { host: 'web-1', service: 'nginx' },
      { permissionMode: 'auto' },
    )
    expect(scope).toMatchObject({
      tool: 'restart_service',
      source: 'builtin',
      host: 'web-1',
      resource: 'nginx',
      kind: 'service',
      digest: '',
    })
    expect(scope?.label).toContain('nginx')
  })

  it('requires a service name', () => {
    expect(buildLeaseScope(restart, { host: 'web-1' }, { permissionMode: 'auto' })).toBeNull()
  })

  it('scopes exact shell commands by digest', () => {
    const first = buildLeaseScope(
      shell,
      { host: 'web-1', command: 'ls -la' },
      { permissionMode: 'full' },
    )
    const second = buildLeaseScope(
      shell,
      { host: 'web-1', command: 'ls -la' },
      { permissionMode: 'full' },
    )
    expect(first?.kind).toBe('exact_command')
    expect(first?.resource).toMatch(/^[0-9a-f]{64}$/)
    expect(leaseMatches(first!, second!)).toBe(true)
  })

  it('does not match different commands', () => {
    const first = buildLeaseScope(
      shell,
      { host: 'web-1', command: 'ls -la' },
      { permissionMode: 'full' },
    )
    const second = buildLeaseScope(
      shell,
      { host: 'web-1', command: 'ps aux' },
      { permissionMode: 'full' },
    )
    expect(leaseMatches(first!, second!)).toBe(false)
  })

  it('refuses shell commands that change state or read secrets', () => {
    for (const command of [
      'docker rm -f app',
      'rm -rf /tmp/x',
      'cat .env',
      'cat /root/.ssh/id_rsa',
      'ls > out.txt',
      'echo ok >> /var/log/app.log',
      'systemctl restart nginx',
      'sed -i s/a/b/ file',
      'crontab -e',
    ]) {
      expect(buildLeaseScope(shell, { command }, { permissionMode: 'full' })).toBeNull()
    }
  })

  it('allows a read-only command with /dev/null redirect', () => {
    expect(
      buildLeaseScope(
        shell,
        { command: 'tail -n 20 /var/log/app.log 2> /dev/null' },
        { permissionMode: 'full' },
      ),
    ).not.toBeNull()
  })

  it('requires a command for shell tools', () => {
    expect(buildLeaseScope(shell, {}, { permissionMode: 'full' })).toBeNull()
    expect(buildLeaseScope(workspaceShell, {}, { permissionMode: 'full' })).toBeNull()
  })

  it('never leases run_command', () => {
    expect(
      buildLeaseScope(runCommand, { host: 'web-1', command: 'df -h' }, { permissionMode: 'auto' }),
    ).toBeNull()
  })

  it('scopes file writes by directory', () => {
    const scope = buildLeaseScope(
      remoteWrite,
      { host: 'web-1', path: '/opt/app/config.yml' },
      { permissionMode: 'auto' },
    )
    expect(scope).toMatchObject({ kind: 'dir', resource: '/opt/app', host: 'web-1' })
  })

  it('requires absolute file paths', () => {
    expect(
      buildLeaseScope(
        remoteWrite,
        { host: 'web-1', path: 'config.yml' },
        { permissionMode: 'auto' },
      ),
    ).toBeNull()
  })

  it('scopes MCP and custom tools with a config digest', () => {
    expect(buildLeaseScope(mcp, {}, { permissionMode: 'auto' })).toMatchObject({
      kind: 'mcp_tool',
      digest: 'digest-a',
    })
    expect(buildLeaseScope(custom, {}, { permissionMode: 'auto' })).toMatchObject({
      kind: 'http_tool',
      digest: 'digest-b',
    })
  })

  it('refuses third-party tools without a digest', () => {
    expect(
      buildLeaseScope({ name: 'mcp__x', source: 'mcp' }, {}, { permissionMode: 'auto' }),
    ).toBeNull()
    expect(
      buildLeaseScope({ name: 'custom__x', source: 'custom_http' }, {}, { permissionMode: 'auto' }),
    ).toBeNull()
  })

  it('falls back to a tool-wide scope for ordinary tools', () => {
    expect(
      buildLeaseScope(
        { name: 'check_disk_usage', source: 'builtin' },
        { host: 'web-1' },
        {
          permissionMode: 'auto',
        },
      ),
    ).toMatchObject({ kind: 'tool', host: 'web-1', resource: null })
  })
})

describe('lease matching', () => {
  it('compares all six scope keys', () => {
    const base = {
      tool: 'restart_service',
      source: 'builtin',
      host: 'web-1',
      resource: 'nginx',
      kind: 'service',
      digest: '',
    }
    expect(leaseMatches(base, { ...base })).toBe(true)
    expect(leaseMatches(base, { ...base, host: 'web-2' })).toBe(false)
    expect(leaseMatches(base, { ...base, resource: 'redis' })).toBe(false)
    expect(leaseMatches(base, { ...base, digest: 'x' })).toBe(false)
    expect(leaseMatches(base, { ...base, source: 'mcp' })).toBe(false)
  })

  it('treats null and empty resource as equal', () => {
    const left = {
      tool: 'x',
      source: 'builtin',
      host: null,
      resource: null,
      kind: 'tool',
      digest: '',
    }
    expect(leaseMatches(left, { ...left, host: '', resource: '' })).toBe(true)
  })

  it('keeps the Python lease window constants', () => {
    expect(LEASE_DEFAULT_MINUTES).toBe(30)
    expect(LEASE_MAX_MINUTES).toBe(60)
  })
})
