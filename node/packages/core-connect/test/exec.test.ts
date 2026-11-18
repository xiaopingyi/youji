import { EventEmitter } from 'node:events'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_TIMEOUT_MS,
  execSshCommand,
  type ExecChildProcess,
  type SpawnImpl,
} from '../src/exec'
import { buildSshCommand } from '../src/ssh'

interface SpawnCall {
  file: string
  args: string[]
  options: { stdio: ['ignore', 'pipe', 'pipe'] }
}

class FakeChild extends EventEmitter implements ExecChildProcess {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly kills: (NodeJS.Signals | undefined)[] = []
  onKill: ((signal: NodeJS.Signals | undefined) => void) | undefined

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal)
    this.onKill?.(signal)
    return true
  }
}

function recordingSpawn(child: FakeChild): { calls: SpawnCall[]; spawnImpl: SpawnImpl } {
  const calls: SpawnCall[] = []
  const spawnImpl: SpawnImpl = (file, args, options) => {
    calls.push({ file, args, options })
    return child
  }
  return { calls, spawnImpl }
}

describe('execSshCommand', () => {
  it('returns stdout and a zero exit code on success', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({
      target: { host: '10.0.0.5', user: 'ops' },
      command: 'uptime',
      spawnImpl,
    })
    child.stdout.emit('data', Buffer.from(' 10:00 up 3 days\n'))
    child.emit('close', 0)

    await expect(pending).resolves.toEqual({
      stdout: ' 10:00 up 3 days\n',
      stderr: '',
      code: 0,
      timedOut: false,
      truncated: false,
      display: 'ssh -o BatchMode=yes ops@10.0.0.5 uptime',
    })
  })

  it('passes file, raw args and piped stdio to spawn', async () => {
    const child = new FakeChild()
    const { calls, spawnImpl } = recordingSpawn(child)
    const target = {
      host: '10.0.0.9',
      user: 'ops',
      port: 2222,
      identityFile: '/Users/me/My Keys/id_ed25519',
      proxyJump: 'ops@bastion:22',
      tty: true,
    }
    const remote = 'systemctl status nginx | tail -5'

    const pending = execSshCommand({ target, command: remote, spawnImpl })
    child.emit('close', 0)
    await pending

    const call = calls[0]!
    expect(call.file).toBe('ssh')
    expect(call.args).toEqual(buildSshCommand(target, remote).args)
    expect(call.args.at(-1)).toBe(remote)
    expect(call.options).toEqual({ stdio: ['ignore', 'pipe', 'pipe'] })
  })

  it('captures stderr separately', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({ target: { host: 'h' }, command: 'ls /missing', spawnImpl })
    child.stdout.emit('data', Buffer.from('partial\n'))
    child.stderr.emit('data', Buffer.from('ls: /missing: No such file\n'))
    child.emit('close', 2)

    const result = await pending
    expect(result.stdout).toBe('partial\n')
    expect(result.stderr).toBe('ls: /missing: No such file\n')
    expect(result.code).toBe(2)
    expect(result.timedOut).toBe(false)
  })

  it('reports non-zero exit codes without timing out', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({ target: { host: 'h' }, command: 'false', spawnImpl })
    child.emit('close', 127)
    const result = await pending

    expect(result.code).toBe(127)
    expect(result.timedOut).toBe(false)
    expect(child.kills).toEqual([])
  })

  it('sends SIGTERM and reports timedOut when the deadline passes', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)
    child.onKill = (signal) => {
      if (signal === 'SIGTERM') {
        child.stdout.emit('data', Buffer.from('before kill'))
        child.emit('close', null)
      }
    }

    const result = await execSshCommand({
      target: { host: 'h' },
      command: 'sleep 60',
      spawnImpl,
      timeoutMs: 20,
      killGraceMs: 10,
    })

    expect(child.kills).toEqual(['SIGTERM'])
    expect(result.timedOut).toBe(true)
    expect(result.code).toBe(null)
    expect(result.stdout).toBe('before kill')
  })

  it('escalates to SIGKILL when SIGTERM does not stop the process', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)
    child.onKill = (signal) => {
      if (signal === 'SIGKILL') {
        child.emit('close', null)
      }
    }

    const result = await execSshCommand({
      target: { host: 'h' },
      command: 'sleep 60',
      spawnImpl,
      timeoutMs: 10,
      killGraceMs: 10,
    })

    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL'])
    expect(result.timedOut).toBe(true)
    expect(result.code).toBe(null)
  })

  it('truncates oversized stdout at the byte limit', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({
      target: { host: 'h' },
      command: 'cat big.log',
      spawnImpl,
      maxOutputBytes: 8,
    })
    child.stdout.emit('data', Buffer.from('abcdefghijklm'))
    child.emit('close', 0)

    const result = await pending
    expect(result.stdout).toBe('abcdefgh')
    expect(result.truncated).toBe(true)
    expect(result.code).toBe(0)
  })

  it('does not split a multi-byte character when truncating', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({
      target: { host: 'h' },
      command: 'echo 你好世界',
      spawnImpl,
      maxOutputBytes: 7,
    })
    child.stdout.emit('data', Buffer.from('你好世界', 'utf8'))
    child.emit('close', 0)

    const result = await pending
    expect(result.stdout).toBe('你好')
    expect(result.stdout).not.toContain('\uFFFD')
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(7)
    expect(result.truncated).toBe(true)
  })

  it('truncates stderr independently and still reports exit code', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({
      target: { host: 'h' },
      command: 'noisy',
      spawnImpl,
      maxOutputBytes: 4,
    })
    child.stderr.emit('data', Buffer.from('0123456789'))
    child.emit('close', 1)

    const result = await pending
    expect(result.stderr).toBe('0123')
    expect(result.truncated).toBe(true)
    expect(result.code).toBe(1)
  })

  it('returns empty strings when the command produces no output', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({ target: { host: 'h' }, command: 'true', spawnImpl })
    child.emit('close', 0)
    const result = await pending

    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
    expect(result.truncated).toBe(false)
  })

  it('maps spawn errors to code -1 with the message in stderr', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)

    const pending = execSshCommand({ target: { host: 'h' }, command: 'uptime', spawnImpl })
    child.stdout.emit('data', Buffer.from('partial'))
    child.emit('error', new Error('spawn ssh ENOENT'))
    const result = await pending

    expect(result.code).toBe(-1)
    expect(result.stderr).toContain('spawn ssh ENOENT')
    expect(result.stdout).toBe('partial')
    expect(result.timedOut).toBe(false)
  })

  it('maps a synchronous spawn throw to code -1', async () => {
    const spawnImpl: SpawnImpl = () => {
      throw new Error('EACCES: permission denied')
    }

    const result = await execSshCommand({ target: { host: 'h' }, command: 'uptime', spawnImpl })

    expect(result.code).toBe(-1)
    expect(result.stderr).toContain('EACCES')
    expect(result.truncated).toBe(false)
  })

  it('uses the documented default limits', async () => {
    const child = new FakeChild()
    const { spawnImpl } = recordingSpawn(child)
    const pending = execSshCommand({ target: { host: 'h' }, command: 'true', spawnImpl })
    child.emit('close', 0)
    const result = await pending

    expect(DEFAULT_TIMEOUT_MS).toBe(25_000)
    expect(DEFAULT_MAX_OUTPUT_BYTES).toBe(12_000)
    expect(result.display).toBe('ssh -o BatchMode=yes h true')
  })
})
