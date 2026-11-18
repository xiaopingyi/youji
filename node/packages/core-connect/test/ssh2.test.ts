import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Client, ClientChannel, ConnectConfig } from 'ssh2'

import {
  DEFAULT_SSH2_KEEPALIVE_INTERVAL_MS,
  DEFAULT_SSH2_MAX_OUTPUT_BYTES,
  DEFAULT_SSH2_PORT,
  DEFAULT_SSH2_READY_TIMEOUT_MS,
  DEFAULT_SSH2_TIMEOUT_MS,
  DEFAULT_SSH2_TRY_KEYBOARD,
  DEFAULT_SSH2_USER,
  buildSsh2Config,
  createSsh2JumpConnect,
  createSsh2SessionFactory,
  execSsh2,
  type ExecSsh2Options,
  type ExecSsh2Result,
  type SessionLike,
} from '../src/ssh2'

type ExecCallback = (error: Error | undefined, channel: ClientChannel) => void

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter()
  closeCalls = 0
  destroyCalls = 0
  #closed = false

  close(): void {
    this.closeCalls += 1
    if (this.#closed) {
      return
    }
    this.#closed = true
    this.emit('close')
  }

  destroy(): void {
    this.destroyCalls += 1
    this.close()
  }
}

class FakeSession implements SessionLike {
  readonly channel = new FakeChannel()
  readonly commands: string[] = []
  readonly execOptions: unknown[] = []
  execCalls = 0
  endCalls = 0
  destroyCalls = 0
  execError: Error | undefined
  onExec: ((command: string) => void) | undefined

  exec(command: string, arg1?: unknown, arg2?: unknown): unknown {
    this.execCalls += 1
    this.commands.push(command)
    const callback = (arg2 ?? arg1) as ExecCallback
    this.execOptions.push(arg2 ? arg1 : undefined)
    this.onExec?.(command)
    if (this.execError) {
      callback(this.execError, undefined as unknown as ClientChannel)
      return undefined
    }
    callback(undefined, this.channel as unknown as ClientChannel)
    return undefined
  }

  end(): void {
    this.endCalls += 1
  }

  destroy(): void {
    this.destroyCalls += 1
  }
}

class FakeSshClient extends EventEmitter {
  readonly channels: FakeChannel[] = []
  readonly commands: string[] = []
  readonly forwarded: Array<{ host: string; port: number }> = []
  connectCalls = 0
  execCalls = 0
  endCalls = 0
  destroyCalls = 0
  autoReady = false
  configSeen: ConnectConfig | undefined

  connect(config: ConnectConfig): this {
    this.connectCalls += 1
    this.configSeen = config
    if (this.autoReady) queueMicrotask(() => this.emit('ready'))
    return this
  }

  forwardOut(
    _srcIP: string,
    _srcPort: number,
    dstIP: string,
    dstPort: number,
    callback: (error: Error | undefined, channel: ClientChannel) => void,
  ): this {
    this.forwarded.push({ host: dstIP, port: dstPort })
    callback(undefined, new FakeChannel() as unknown as ClientChannel)
    return this
  }

  exec(command: string, arg1?: unknown, arg2?: unknown): this {
    this.execCalls += 1
    this.commands.push(command)
    const callback = (arg2 ?? arg1) as ExecCallback
    const channel = new FakeChannel()
    this.channels.push(channel)
    callback(undefined, channel as unknown as ClientChannel)
    return this
  }

  end(): this {
    this.endCalls += 1
    return this
  }

  destroy(): this {
    this.destroyCalls += 1
    return this
  }
}

const baseTarget = { host: '10.0.0.5', user: 'ops' } as const
const baseCredentials = { password: 'secret' } as const

function runExec(
  session: FakeSession,
  overrides: Partial<ExecSsh2Options> = {},
): Promise<ExecSsh2Result> {
  return execSsh2({
    target: baseTarget,
    credentials: baseCredentials,
    command: 'uptime',
    connect: () => Promise.resolve(session),
    ...overrides,
  })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('buildSsh2Config', () => {
  it('maps host, port, username and password', () => {
    const config = buildSsh2Config(
      { host: '10.0.0.5', user: 'ops', port: 2222 },
      { password: 'secret' },
    )

    expect(config).toMatchObject({
      host: '10.0.0.5',
      port: 2222,
      username: 'ops',
      password: 'secret',
      readyTimeout: DEFAULT_SSH2_READY_TIMEOUT_MS,
      keepaliveInterval: DEFAULT_SSH2_KEEPALIVE_INTERVAL_MS,
      tryKeyboard: DEFAULT_SSH2_TRY_KEYBOARD,
    })
    expect(config.privateKey).toBeUndefined()
    expect(config.passphrase).toBeUndefined()
  })

  it('defaults port to 22 and username to root', () => {
    const config = buildSsh2Config({ host: 'example.internal' }, {})

    expect(config.port).toBe(DEFAULT_SSH2_PORT)
    expect(config.username).toBe(DEFAULT_SSH2_USER)
    expect(config.password).toBeUndefined()
  })

  it('maps private key, passphrase and connectTimeoutSeconds', () => {
    const config = buildSsh2Config(
      { host: '10.0.0.7', user: 'deploy', connectTimeoutSeconds: 5 },
      { privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----', passphrase: 'pp' },
    )

    expect(config.privateKey).toBe('-----BEGIN OPENSSH PRIVATE KEY-----')
    expect(config.passphrase).toBe('pp')
    expect(config.password).toBeUndefined()
    expect(config.readyTimeout).toBe(5_000)
  })

  it('honors explicit build options', () => {
    const config = buildSsh2Config(
      { host: '10.0.0.8', user: 'ops' },
      {},
      { readyTimeoutMs: 3_000, keepaliveIntervalMs: 0, tryKeyboard: true },
    )

    expect(config.readyTimeout).toBe(3_000)
    expect(config.keepaliveInterval).toBe(0)
    expect(config.tryKeyboard).toBe(true)
  })

  it('rejects an empty host', () => {
    expect(() => buildSsh2Config({ host: '  ' }, {})).toThrow(/host/)
  })
})

describe('execSsh2', () => {
  it('runs the command and returns stdout with exit code 0', async () => {
    const session = new FakeSession()
    const pending = runExec(session, { command: 'uptime' })
    await flushMicrotasks()

    expect(session.commands).toEqual(['uptime'])
    session.channel.emit('data', Buffer.from(' 10:00 up 3 days\n'))
    session.channel.emit('exit', 0)
    session.channel.emit('close')

    await expect(pending).resolves.toEqual({
      stdout: ' 10:00 up 3 days\n',
      stderr: '',
      code: 0,
      timedOut: false,
      truncated: false,
    })
  })

  it('propagates a non-zero exit code', async () => {
    const session = new FakeSession()
    const pending = runExec(session)
    await flushMicrotasks()

    session.channel.emit('data', Buffer.from('boom\n'))
    session.channel.emit('exit', 7)
    session.channel.emit('close')

    const result = await pending
    expect(result.code).toBe(7)
    expect(result.stdout).toBe('boom\n')
    expect(result.timedOut).toBe(false)
  })

  it('collects stderr', async () => {
    const session = new FakeSession()
    const pending = runExec(session)
    await flushMicrotasks()

    session.channel.emit('data', Buffer.from('ok\n'))
    session.channel.stderr.emit('data', Buffer.from('permission denied\n'))
    session.channel.emit('exit', 1)
    session.channel.emit('close')

    const result = await pending
    expect(result.stderr).toBe('permission denied\n')
    expect(result.code).toBe(1)
  })

  it('destroys the session and reports timeout when the deadline passes', async () => {
    vi.useFakeTimers()
    const session = new FakeSession()
    const pending = runExec(session, { timeoutMs: 50 })
    await flushMicrotasks()

    expect(session.execCalls).toBe(1)
    vi.advanceTimersByTime(50)
    const result = await pending

    expect(result.code).toBeNull()
    expect(result.timedOut).toBe(true)
    expect(session.destroyCalls).toBe(1)
    expect(session.endCalls).toBe(0)
  })

  it('truncates stdout at maxOutputBytes', async () => {
    const session = new FakeSession()
    const pending = runExec(session, { maxOutputBytes: 8 })
    await flushMicrotasks()

    session.channel.emit('data', Buffer.from('0123456789'))
    session.channel.emit('exit', 0)
    session.channel.emit('close')

    const result = await pending
    expect(result.stdout).toBe('01234567')
    expect(result.truncated).toBe(true)
  })

  it('truncates stderr and keeps stdout intact', async () => {
    const session = new FakeSession()
    const pending = runExec(session, { maxOutputBytes: 4 })
    await flushMicrotasks()

    session.channel.emit('data', Buffer.from('ok'))
    session.channel.stderr.emit('data', Buffer.from('abcdefgh'))
    session.channel.emit('exit', 0)
    session.channel.emit('close')

    const result = await pending
    expect(result.stdout).toBe('ok')
    expect(result.stderr).toBe('abcd')
    expect(result.truncated).toBe(true)
  })

  it('returns code -1 when the connection fails', async () => {
    const session = new FakeSession()
    const result = await execSsh2({
      target: baseTarget,
      credentials: baseCredentials,
      command: 'uptime',
      connect: () => Promise.reject(new Error('ECONNREFUSED')),
    })

    expect(result.code).toBe(-1)
    expect(result.stderr).toBe('ECONNREFUSED')
    expect(result.timedOut).toBe(false)
    expect(session.execCalls).toBe(0)
  })

  it('returns code -1 when exec fails', async () => {
    const session = new FakeSession()
    session.execError = new Error('channel open failure')
    const result = await runExec(session)

    expect(result.code).toBe(-1)
    expect(result.stderr).toContain('channel open failure')
    expect(result.stdout).toBe('')
  })

  it('ends the session once after a successful run', async () => {
    const session = new FakeSession()
    const pending = runExec(session)
    await flushMicrotasks()

    session.channel.emit('exit', 0)
    session.channel.emit('close')
    await pending

    expect(session.endCalls).toBe(1)
    expect(session.destroyCalls).toBe(0)
  })

  it('returns code -1 for an invalid target without connecting', async () => {
    let connected = false
    const result = await execSsh2({
      target: { host: ' ' },
      credentials: {},
      command: 'uptime',
      connect: () => {
        connected = true
        return Promise.resolve(new FakeSession())
      },
    })

    expect(connected).toBe(false)
    expect(result.code).toBe(-1)
    expect(result.stderr).toContain('host')
  })

  it('exposes the documented timeout and output defaults', () => {
    expect(DEFAULT_SSH2_TIMEOUT_MS).toBe(25_000)
    expect(DEFAULT_SSH2_MAX_OUTPUT_BYTES).toBe(12_000)
  })
})

describe('createSsh2JumpConnect', () => {
  it('connects through multiple hops and closes every client', async () => {
    const first = new FakeSshClient()
    const second = new FakeSshClient()
    const target = new FakeSshClient()
    first.autoReady = true
    second.autoReady = true
    target.autoReady = true
    const clients = [first, second, target]
    const connect = createSsh2JumpConnect(
      [
        { target: { host: '10.0.0.1', user: 'jump1' }, credentials: { password: 'a' } },
        { target: { host: '10.0.0.2', user: 'jump2' }, credentials: { password: 'b' } },
      ],
      () => clients.shift() as unknown as Client,
    )

    const session = await connect({
      host: '10.0.0.9',
      port: 2222,
      username: 'ops',
    } as ConnectConfig)

    expect(first.forwarded).toEqual([{ host: '10.0.0.2', port: DEFAULT_SSH2_PORT }])
    expect(second.forwarded).toEqual([{ host: '10.0.0.9', port: 2222 }])
    expect(second.configSeen?.sock).toBeTruthy()
    expect(target.configSeen?.sock).toBeTruthy()

    session.end()
    expect(target.endCalls).toBe(1)
    expect(second.endCalls).toBe(1)
    expect(first.endCalls).toBe(1)
  })

  it('closes established hops when the next hop fails', async () => {
    const first = new FakeSshClient()
    first.autoReady = true
    const failing = new FakeSshClient()
    const clients = [first, failing]
    const connect = createSsh2JumpConnect(
      [
        { target: { host: '10.0.0.1' }, credentials: { password: 'a' } },
        { target: { host: '10.0.0.2' }, credentials: { password: 'b' } },
      ],
      () => clients.shift() as unknown as Client,
    )

    const pending = connect({ host: '10.0.0.9', username: 'ops' } as ConnectConfig)
    await new Promise((done) => setTimeout(done, 0))
    failing.emit('error', new Error('auth failed'))

    await expect(pending).rejects.toThrow('auth failed')
    expect(first.endCalls).toBe(1)
  })
})

describe('createSsh2SessionFactory', () => {
  const config = buildSsh2Config({ host: '10.0.0.5', user: 'ops' }, { password: 'secret' })

  it('resolves a session after ready and delegates exec/end', async () => {
    const fake = new FakeSshClient()
    const pending = createSsh2SessionFactory(config, () => fake as unknown as Client)

    expect(fake.connectCalls).toBe(1)
    expect(fake.configSeen).toMatchObject({ host: '10.0.0.5', username: 'ops' })
    fake.emit('ready')
    const session = await pending

    const channel = await new Promise<ClientChannel>((resolve, reject) => {
      session.exec('systemctl status nginx', (error, created) => {
        if (error) {
          reject(error)
          return
        }
        resolve(created)
      })
    })

    expect(fake.commands).toEqual(['systemctl status nginx'])
    expect(fake.channels).toHaveLength(1)
    expect(channel).toBe(fake.channels[0])

    session.end()
    expect(fake.endCalls).toBe(1)
  })

  it('rejects when the connection errors and destroys the client', async () => {
    const fake = new FakeSshClient()
    const pending = createSsh2SessionFactory(config, () => fake as unknown as Client)

    fake.emit('error', new Error('All configured authentication methods failed'))

    await expect(pending).rejects.toThrow('All configured authentication methods failed')
    expect(fake.destroyCalls).toBe(1)
  })

  it('answers keyboard-interactive prompts for OTP and enables tryKeyboard', async () => {
    const fake = new FakeSshClient()
    const pending = createSsh2SessionFactory(
      config,
      () => fake as unknown as Client,
      (prompts) => prompts.map(() => '123456'),
    )
    fake.emit('ready')
    await pending

    const responses = await new Promise<string[]>((resolve) => {
      fake.emit(
        'keyboard-interactive',
        '',
        '',
        '',
        [{ prompt: 'Verification code: ', echo: false }],
        resolve,
      )
    })

    expect(fake.configSeen?.tryKeyboard).toBe(true)
    expect(responses).toEqual(['123456'])
  })

  it('rejects when client.connect throws synchronously', async () => {
    const fake = new FakeSshClient()
    fake.connect = () => {
      throw new Error('socket init failed')
    }

    await expect(createSsh2SessionFactory(config, () => fake as unknown as Client)).rejects.toThrow(
      'socket init failed',
    )
  })
})
