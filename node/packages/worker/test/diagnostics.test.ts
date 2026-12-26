import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  applySchema,
  createServerTarget,
  openDatabase,
  readSchemaFile,
  updateServerTarget,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import {
  DIAGNOSTIC_TOOLS,
  diagnosticConfigDigest,
  diagnosticHandlers,
} from '../src/tools/diagnostics'
import type { ToolDeps } from '../src/tools/types'

const state = vi.hoisted(() => ({
  sshConfig:
    'Host saved\n HostName 192.0.2.10\n User ops\n Port 2222\n IdentityFile ~/.ssh/id_saved\n ProxyJump jump\n',
  ociConfig:
    '[DEFAULT]\nregion=us-ashburn-1\ntenancy=ocid1.tenancy.oc1..aaaa\nuser=ocid1.user.oc1..secretuser\nfingerprint=secretfingerprint\nkey_file=/secret/key.pem\nkey_content=SECRET_KEY_CONTENT\n[READ]\nregion=eu-frankfurt-1\n',
  missingSsh: false,
  missingOci: false,
  networkMode: 'refused',
  connects: 0,
  destroyed: 0,
  processMode: 'success',
  stdout: '',
  stderr: '',
  exitCode: 0,
  spawned: [] as Array<{ file: string; args: string[]; options: any }>,
  killed: [] as string[],
}))
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => '/diagnostic-test-home',
}))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: async (path: any, ...args: any[]) => {
      if (path === '/diagnostic-test-home/.ssh/config') {
        if (state.missingSsh) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return state.sshConfig
      }
      if (path === '/diagnostic-test-home/.oci/config') {
        if (state.missingOci) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        return state.ociConfig
      }
      return (actual.readFile as any)(path, ...args)
    },
  }
})
vi.mock('node:net', async (original) => {
  const actual = await original<typeof import('node:net')>()
  const { EventEmitter } = await import('node:events')
  class FakeSocket extends EventEmitter {
    connect() {
      state.connects += 1
      queueMicrotask(() => {
        if (state.networkMode === 'open') this.emit('connect')
        else if (state.networkMode !== 'timeout')
          this.emit(
            'error',
            Object.assign(new Error('secret error text'), {
              code: state.networkMode === 'dns_error' ? 'ENOTFOUND' : 'ECONNREFUSED',
            }),
          )
      })
      return this
    }
    destroy() {
      state.destroyed += 1
      this.emit('close')
      return this
    }
  }
  return { ...actual, Socket: FakeSocket }
})
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  const { EventEmitter } = await import('node:events')
  return {
    ...actual,
    spawn: (file: string, args: string[], options: any) => {
      state.spawned.push({ file, args, options })
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill(signal: string) {
          state.killed.push(signal)
          queueMicrotask(() => child.emit('close', null))
          return true
        },
      })
      queueMicrotask(() => {
        if (state.processMode === 'hang') return
        if (state.processMode === 'missing') {
          child.emit('error', new Error('SECRET_KEY_CONTENT'))
          return
        }
        child.stdout.emit(
          'data',
          state.stdout || (file === 'ssh' ? '__ops_ssh_identity__\n' : '{"data":{"id":"safe"}}'),
        )
        child.stderr.emit('data', state.stderr)
        child.emit('close', state.exitCode)
      })
      return child
    },
  }
})

let handle: DatabaseHandle
let deps: ToolDeps
const ctx = { runId: 'diagnostic-run', approvalId: null, mcp: null }
const tenancy = 'ocid1.tenancy.oc1..aaaa'
const compartment = 'ocid1.compartment.oc1..aaaa'
const instance = 'ocid1.instance.oc1.iad.aaaa'
function handlers() {
  return diagnosticHandlers(deps)
}
async function call(
  name: string,
  args: Record<string, unknown>,
  group = handlers(),
  runId: string | null = ctx.runId,
) {
  const execution = await group[name]!(
    DIAGNOSTIC_TOOLS.find((tool) => tool.name === name)!,
    args,
    { ...ctx, runId },
  )
  const value = JSON.parse(execution.content)
  expect(value).toEqual(
    expect.objectContaining({
      executed: expect.any(Boolean),
      ok: expect.any(Boolean),
      status: expect.any(String),
      observed_at: expect.any(String),
      source: expect.any(String),
      target: expect.any(String),
      elapsed_ms: expect.any(Number),
      complete: expect.any(Boolean),
      summary: expect.any(String),
    }),
  )
  expect(value).toHaveProperty('error_code')
  expect(value).toHaveProperty('data')
  expect(execution.isError).toBe(!value.ok)
  return value
}
function server(alias = 'target', extra: Record<string, unknown> = {}) {
  return createServerTarget(handle.db, {
    alias,
    name: alias,
    address: '192.0.2.10',
    sshUser: 'ops',
    authMethod: 'agent',
    otpMode: 'none',
    ...extra,
  })
}

beforeEach(() => {
  handle = openDatabase(':memory:')
  applySchema(
    handle.sqlite,
    readSchemaFile(resolve(process.cwd(), '..', 'contracts', 'schema.sql')),
  )
  deps = { db: handle.db } as ToolDeps
  state.connects = 0
  state.destroyed = 0
  state.networkMode = 'refused'
  state.processMode = 'success'
  state.stdout = ''
  state.stderr = ''
  state.exitCode = 0
  state.spawned = []
  state.killed = []
  state.missingSsh = false
  state.missingOci = false
})
afterEach(() => {
  handle.sqlite.close()
  vi.useRealTimers()
})

describe('diagnostic transport evidence', () => {
  it('validates host syntax, port counts/ranges and timeout bounds before connecting', async () => {
    for (const args of [
      { target: 'host;touch /tmp/x', ports: [22] },
      { target: '-option', ports: [22] },
      { target: 'user@host', ports: [22] },
      { target: '999.1.1.1', ports: [22] },
      { target: 'host\n', ports: [22] },
      { target: 'host', ports: [0] },
      { target: 'host', ports: [65536] },
      { target: 'host', ports: ['22'] },
      { target: 'host', ports: [22, 22] },
      { target: 'host', ports: [1, 2, 3, 4, 5] },
      { target: 'host', ports: [] },
      { target: 'host', ports: [22], timeout_seconds: 11 },
      { target: 'host', ports: [22], script: 'anything' },
    ])
      expect((await call('network_probe', args)).status).toBe('invalid_arguments')
    expect(state.connects).toBe(0)
    expect(state.spawned).toHaveLength(0)
  })

  it('caches repeated and concurrent refused evidence only for the same run and identity', async () => {
    const group = handlers()
    const args = { target: '192.0.2.1', ports: [22] }
    const [first, second] = await Promise.all([
      call('network_probe', args, group),
      call('network_probe', args, group),
    ])
    expect(first).toMatchObject({
      executed: true,
      ok: false,
      status: 'refused',
      error_code: 'refused',
      complete: true,
    })
    expect(second).toEqual(first)
    expect(state.connects).toBe(1)
    expect(state.destroyed).toBe(1)
    await call('network_probe', { ...args, ports: [23] }, group)
    await call('network_probe', args, group, 'other-run')
    expect(state.connects).toBe(3)
  })

  it('expires cached evidence after 30 seconds and bypasses cache without a run', async () => {
    vi.useFakeTimers()
    const group = handlers()
    const args = { target: '192.0.2.1', ports: [22] }
    await call('network_probe', args, group)
    await vi.advanceTimersByTimeAsync(30_001)
    await call('network_probe', args, group)
    await call('network_probe', args, group, null)
    await call('network_probe', args, group, null)
    expect(state.connects).toBe(4)
  })

  it('distinguishes open, DNS failure and timeout and always destroys sockets', async () => {
    state.networkMode = 'open'
    expect((await call('network_probe', { target: '192.0.2.1', ports: [22] })).status).toBe(
      'succeeded',
    )
    state.networkMode = 'dns_error'
    expect((await call('network_probe', { target: 'missing.example', ports: [22] })).status).toBe(
      'dns_error',
    )
    vi.useFakeTimers()
    state.networkMode = 'timeout'
    const promise = call('network_probe', { target: '192.0.2.1', ports: [22], timeout_seconds: 1 })
    await vi.advanceTimersByTimeAsync(1001)
    expect(await promise).toMatchObject({ status: 'timeout', ok: false, complete: false })
    expect(state.destroyed).toBe(3)
  })

  it('rejects unconfigured remote source and uses only a fixed quoted command for configured source', async () => {
    const remote = vi.fn().mockResolvedValue({
      content: '__ops_network__{"port":22,"status":"refused","exit_code":1}\n',
    })
    deps.remoteTools = { tools: [], call: remote }
    expect(
      (await call('network_probe', { target: '192.0.2.1', ports: [22], source_host: 'unknown' }))
        .status,
    ).toBe('missing_config')
    expect(remote).not.toHaveBeenCalled()
    server('source')
    const group = handlers()
    const args = { target: '192.0.2.1', ports: [22], source_host: 'source' }
    expect((await call('network_probe', args, group)).status).toBe('refused')
    await call('network_probe', args, group)
    expect(remote).toHaveBeenCalledTimes(1)
    expect(remote.mock.calls[0]![0]).toBe('run_command')
    expect(remote.mock.calls[0]![1]).toMatchObject({ host: 'source', timeout_seconds: 6 })
    const command = remote.mock.calls[0]![1].command
    expect(command).toContain('timeout 5s bash --noprofile --norc')
    expect(command).toContain('/dev/tcp/192.0.2.1/22')
    expect(command).not.toContain('touch ')
    expect(state.connects).toBe(0)
  })

  it('bounds a stalled remote transport and caches its timeout without retry', async () => {
    vi.useFakeTimers()
    server('source')
    const remote = vi.fn().mockImplementation(() => new Promise(() => {}))
    deps.remoteTools = { tools: [], call: remote }
    const group = handlers()
    const args = { target: '192.0.2.1', ports: [22], source_host: 'source', timeout_seconds: 1 }
    const pending = call('network_probe', args, group)
    await vi.advanceTimersByTimeAsync(2001)
    expect(await pending).toMatchObject({
      source: 'source',
      target: '192.0.2.1',
      executed: true,
      status: 'timeout',
      complete: false,
    })
    await call('network_probe', args, group)
    expect(remote).toHaveBeenCalledTimes(1)
  })

  it('does not infer success from missing or inconsistent remote markers', async () => {
    server('source')
    const remote = vi.fn().mockResolvedValue({ content: 'no useful output' })
    deps.remoteTools = { tools: [], call: remote }
    const args = { target: '192.0.2.1', ports: [22], source_host: 'source' }
    expect((await call('network_probe', args)).status).toBe('no_data')
    remote.mockResolvedValue({
      content: '__ops_network__{"port":22,"status":"open","exit_code":1}',
    })
    expect((await call('network_probe', args)).status).toBe('invalid_output')
    remote.mockResolvedValue({ content: 'command timed out' })
    expect((await call('network_probe', args)).status).toBe('timeout')
    remote.mockResolvedValue({
      content: JSON.stringify({
        stdout: '__ops_network__{"port":22,"status":"open","exit_code":0}',
        exit_code: 0,
      }),
    })
    expect((await call('network_probe', args)).status).toBe('succeeded')
    remote.mockResolvedValue({
      content: JSON.stringify({
        stdout: '__ops_network__{"port":22,"status":"open","exit_code":0}',
        exit_code: 0,
        timed_out: true,
      }),
    })
    expect((await call('network_probe', args)).status).toBe('timeout')
  })
})

describe('fixed SSH identity probe', () => {
  it('preserves saved target and jump user/port/key with readonly SSH options', async () => {
    const jump = server('jump', {
      sshUser: 'jumper',
      sshPort: 2201,
      authMethod: 'key',
      identityFile: '/keys/jump key',
    })
    server('target', {
      sshPort: 2222,
      authMethod: 'key',
      identityFile: '/keys/target',
      jumpTargetId: jump.id,
    })
    expect((await call('ssh_probe', { host: 'target' })).status).toBe('succeeded')
    const spawned = state.spawned[0]!
    expect(spawned.file).toBe('ssh')
    expect(spawned.args).toContain('/keys/target')
    expect(spawned.args).toContain('2222')
    const proxy = spawned.args.find((arg) => arg.startsWith('ProxyCommand='))!
    expect(proxy).toContain("'/keys/jump key'")
    expect(proxy).toContain('2201')
    expect(proxy).toContain('jumper@192.0.2.10')
    expect(spawned.args).toContain('StrictHostKeyChecking=yes')
    expect(spawned.args).toContain('UpdateHostKeys=no')
    expect(spawned.args.at(-1)).toBe("printf '__ops_ssh_identity__\\n'")
  })

  it('supports system config aliases and explicitly rejects password, OTP and interactive jumps', async () => {
    const target = server('target', { configAlias: 'saved' })
    server('jump')
    expect((await call('ssh_probe', { host: 'target' })).status).toBe('succeeded')
    expect(state.spawned[0]!.args).toContain('ops@saved')
    expect(
      state.spawned[0]!.args.slice(
        state.spawned[0]!.args.indexOf('-p'),
        state.spawned[0]!.args.indexOf('-p') + 2,
      ),
    ).toEqual(['-p', '22'])
    state.spawned = []
    updateServerTarget(handle.db, target.id, {
      authMethod: 'password',
      passwordCiphertext: 'SECRET',
    })
    expect((await call('ssh_probe', { host: 'target' })).status).toBe('unsupported')
    updateServerTarget(handle.db, target.id, {
      authMethod: 'agent',
      passwordCiphertext: null,
      otpCredentialId: 'otp',
      otpMode: 'interactive',
    })
    expect((await call('ssh_probe', { host: 'target' })).status).toBe('unsupported')
    updateServerTarget(handle.db, target.id, { otpCredentialId: null, otpMode: 'none' })
    server('password-jump', { authMethod: 'password' })
    expect((await call('ssh_probe', { host: 'target', jump_host: 'password-jump' })).status).toBe(
      'unsupported',
    )
    expect((await call('ssh_probe', { host: 'target', jump_host: 'unknown' })).status).toBe(
      'missing_config',
    )
    expect(state.spawned).toHaveLength(0)
  })

  it('requires an actual marker, checks exit code and caches failed SSH evidence', async () => {
    server()
    state.stdout = 'nothing useful'
    expect((await call('ssh_probe', { host: 'target' })).status).toBe('no_data')
    state.stderr = 'Permission denied SECRET_KEY_CONTENT'
    state.exitCode = 255
    const group = handlers()
    const first = await call('ssh_probe', { host: 'target' }, group)
    await call('ssh_probe', { host: 'target' }, group)
    expect(first.status).toBe('auth_error')
    expect(JSON.stringify(first)).not.toContain('SECRET_KEY_CONTENT')
    expect(state.spawned).toHaveLength(2)
  })

  it('returns timeout as error, terminates the subprocess and does not retry', async () => {
    vi.useFakeTimers()
    server()
    state.processMode = 'hang'
    const group = handlers()
    const promise = call('ssh_probe', { host: 'target', timeout_seconds: 3 }, group)
    await vi.advanceTimersByTimeAsync(3001)
    expect(await promise).toMatchObject({ status: 'timeout', complete: false, ok: false })
    await call('ssh_probe', { host: 'target', timeout_seconds: 3 }, group)
    expect(state.spawned).toHaveLength(1)
    expect(state.killed).toContain('SIGTERM')
  })
})

describe('OCI readonly API and connection metadata', () => {
  it('rejects missing OCIDs, wrong resource kinds, injection and unapproved arguments before CLI', async () => {
    for (const args of [
      { profile: 'READ', action: 'instance' },
      { profile: 'READ', action: 'vnic', resource_id: instance },
      { profile: 'READ', action: 'metrics', resource_id: instance, metric: 'CPU' },
      {
        profile: 'READ',
        action: 'metrics',
        compartment_id: compartment,
        resource_id: instance,
        metric: 'disk',
      },
      { profile: 'READ', action: 'instance', resource_id: `${instance};rm -rf /` },
      { profile: '--profile', action: 'instances' },
      { profile: 'READ', action: 'delete' },
      { profile: 'READ', action: 'instances', query: 'anything' },
      { profile: 'READ', action: 'instances', timeout_seconds: 16 },
    ])
      expect((await call('cloud_read', args)).status).toBe('invalid_arguments')
    const saved = state.ociConfig
    state.ociConfig = '[READ]\nregion=eu-frankfurt-1\n'
    try {
      expect((await call('cloud_read', { profile: 'READ', action: 'instances' })).status).toBe(
        'invalid_arguments',
      )
    } finally {
      state.ociConfig = saved
    }
    expect(state.spawned).toHaveLength(0)
  })

  it('uses safe DEFAULT tenancy inheritance and fixed argv without profile/script execution', async () => {
    await call('cloud_read', { profile: 'READ', action: 'instances' })
    const cli = state.spawned[0]!
    expect(cli.file).toBe('oci')
    expect(cli.args.slice(0, 7)).toEqual([
      'compute',
      'instance',
      'list',
      '--compartment-id',
      tenancy,
      '--limit',
      '100',
    ])
    expect(cli.args).toContain('--max-retries')
    expect(cli.args).toContain('/dev/null')
    expect(cli.args).not.toContain('--query')
    expect(cli.options).not.toHaveProperty('shell')
    expect(JSON.stringify(cli)).not.toContain('SECRET_KEY_CONTENT')
  })

  it('fixes every resource API and metric query and bounds output', async () => {
    for (const [action, resource_id, api] of [
      ['instance', instance, ['compute', 'instance', 'get', '--instance-id']],
      ['vnic', 'ocid1.vnic.oc1.iad.aaaa', ['network', 'vnic', 'get', '--vnic-id']],
      [
        'nsg_rules',
        'ocid1.networksecuritygroup.oc1.iad.aaaa',
        ['network', 'nsg', 'rules', 'list', '--nsg-id'],
      ],
      [
        'security_list',
        'ocid1.securitylist.oc1.iad.aaaa',
        ['network', 'security-list', 'get', '--security-list-id'],
      ],
    ] as const) {
      expect((await call('cloud_read', { profile: 'READ', action, resource_id })).status).toBe(
        'succeeded',
      )
      expect(state.spawned.at(-1)!.args.slice(0, api.length)).toEqual([...api])
    }
    await call('cloud_read', {
      profile: 'READ',
      action: 'metrics',
      compartment_id: compartment,
      resource_id: instance,
      metric: 'memory',
    })
    expect(state.spawned.at(-1)!.args).toContain(
      `MemoryUtilization[1m]{resourceId = "${instance}"}.mean()`,
    )
    state.stdout = 'a'.repeat(128_001)
    expect(
      (await call('cloud_read', { profile: 'READ', action: 'instance', resource_id: instance }))
        .status,
    ).toBe('output_limit')
    expect(state.killed).toContain('SIGKILL')
  })

  it('caches no_data and failures, removes credentials and invalidates changed profile identity', async () => {
    const group = handlers()
    const args = { profile: 'READ', action: 'instances' }
    state.stdout = '{"data":[]}'
    expect((await call('cloud_read', args, group)).status).toBe('no_data')
    await call('cloud_read', args, group)
    expect(state.spawned).toHaveLength(1)
    const saved = state.ociConfig
    state.ociConfig += '\nkey_file=/changed/key.pem\n'
    state.stdout =
      '{"data":{"id":"safe","metadata":{"user_data":"SECRET"},"password":"SECRET","key_content":"SECRET"}}'
    try {
      const output = await call('cloud_read', args, group)
      expect(output.status).toBe('succeeded')
      expect(JSON.stringify(output)).not.toContain('SECRET')
      expect(state.spawned).toHaveLength(2)
    } finally {
      state.ociConfig = saved
    }
  })

  it('returns CLI timeout and process startup failure as errors without leaking stderr', async () => {
    vi.useFakeTimers()
    state.processMode = 'hang'
    const group = handlers()
    const args = { profile: 'READ', action: 'instances', timeout_seconds: 1 }
    const promise = call('cloud_read', args, group)
    await vi.advanceTimersByTimeAsync(1001)
    expect(await promise).toMatchObject({ status: 'timeout', ok: false, complete: false })
    await call('cloud_read', args, group)
    expect(state.spawned).toHaveLength(1)
    expect(state.killed).toContain('SIGKILL')
    state.processMode = 'missing'
    expect(await call('cloud_read', args)).toMatchObject({
      status: 'transport_error',
      executed: false,
    })
  })

  it('exports only SSH references, profile/region/tenancy metadata and opaque config digests', async () => {
    server('target', { configAlias: 'saved', passwordCiphertext: 'SECRET_PASSWORD' })
    const output = await call('read_connection_config', {})
    expect(output.status).toBe('succeeded')
    expect(output.data.ssh.hosts[0]).toEqual({
      host: 'saved',
      address: '192.0.2.10',
      user: 'ops',
      port: 2222,
      key: '~/.ssh/id_saved',
      proxyjump: 'jump',
    })
    expect(output.data.oci.profiles.find((item: any) => item.profile === 'READ')).toMatchObject({
      region: 'eu-frankfurt-1',
      tenancy,
    })
    expect(output.data.config_digest).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(output)).not.toMatch(
      /SECRET|secretuser|secretfingerprint|\/secret\/key|key_content|passwordCiphertext/,
    )
    expect(state.spawned).toHaveLength(0)
    expect((await call('read_connection_config', { path: '/etc/passwd' })).status).toBe(
      'invalid_arguments',
    )
  })

  it('does not report missing configs, malformed JSON or empty metric series as success', async () => {
    state.missingSsh = true
    expect(await call('read_connection_config', {})).toMatchObject({
      status: 'missing_config',
      ok: false,
      complete: false,
    })
    state.missingSsh = false
    state.missingOci = true
    expect(
      (
        await call('cloud_read', {
          profile: 'READ',
          action: 'instances',
          compartment_id: compartment,
        })
      ).status,
    ).toBe('missing_config')
    expect(state.spawned).toHaveLength(0)
    state.missingOci = false
    state.stdout = 'not JSON'
    expect((await call('cloud_read', { profile: 'READ', action: 'instances' })).status).toBe(
      'invalid_output',
    )
    state.stdout = '{"data":[{"aggregated-datapoints":[]}]}'
    expect(
      (
        await call('cloud_read', {
          profile: 'READ',
          action: 'metrics',
          compartment_id: compartment,
          resource_id: instance,
          metric: 'CPU',
        })
      ).status,
    ).toBe('no_data')
    state.stdout = '{"data":[{"id":"safe"}],"opc-next-page":"opaque"}'
    expect(await call('cloud_read', { profile: 'READ', action: 'instances' })).toMatchObject({
      status: 'partial',
      complete: false,
    })
  })

  it('rejects SSH config jumps outside configured targets', async () => {
    server('target', { configAlias: 'saved' })
    expect((await call('ssh_probe', { host: 'target' })).status).toBe('missing_config')
    expect(state.spawned).toHaveLength(0)
    const saved = state.sshConfig
    state.sshConfig += '\nInclude /some/other/config\n'
    try {
      expect((await call('ssh_probe', { host: 'target' })).status).toBe('unsupported')
    } finally {
      state.sshConfig = saved
    }
  })

  it('locks configured identity via helper digest and refuses stale approvals', async () => {
    server()
    const signature = await diagnosticConfigDigest(deps)
    const group = handlers()
    const tool = { ...DIAGNOSTIC_TOOLS[0]!, config_digest: signature }
    const saved = state.ociConfig
    state.ociConfig += '\n# identity version changed\n'
    try {
      const response = await group.network_probe!(tool, { target: '192.0.2.1', ports: [22] }, ctx)
      expect(JSON.parse(response.content).status).toBe('config_changed')
      expect(state.connects).toBe(0)
    } finally {
      state.ociConfig = saved
    }
  })
})
