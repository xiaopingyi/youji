import { EventEmitter } from 'node:events'

import type { ClientChannel } from 'ssh2'
import { describe, expect, it } from 'vitest'

import {
  buildSsh2PoolKey,
  execSsh2,
  Ssh2ConnectionPool,
  type SessionLike,
  type Ssh2ExecCallback,
} from '../src'

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter()
  closed = false

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('close')
  }
}

class FakeSession implements SessionLike {
  readonly id: number
  ended = false
  destroyed = false
  execCount = 0
  private closeListeners: Array<() => void> = []
  private readonly handler: (
    command: string,
    cb: Ssh2ExecCallback,
    session: FakeSession,
  ) => void

  constructor(
    id: number,
    handler: (command: string, cb: Ssh2ExecCallback, session: FakeSession) => void,
  ) {
    this.id = id
    this.handler = handler
  }

  exec(command: string, arg1?: unknown, arg2?: unknown): void {
    const callback = (arg2 ?? arg1) as Ssh2ExecCallback
    this.execCount += 1
    this.handler(command, callback, this)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    this.emitDisconnect()
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.ended = true
    this.emitDisconnect()
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener)
  }

  emitDisconnect(): void {
    const listeners = this.closeListeners.splice(0)
    for (const listener of listeners) listener()
  }
}

function makeOkChannel(output: string, delayMs = 0): FakeChannel {
  const ch = new FakeChannel()
  setTimeout(() => {
    if (ch.closed) return
    ch.emit('data', Buffer.from(output, 'utf8'))
    ch.emit('exit', 0)
    ch.close()
  }, delayMs)
  return ch
}

describe('Ssh2ConnectionPool', () => {
  it('池键按目标、凭据与跳板链隔离，且不泄露明文密码', () => {
    const base = buildSsh2PoolKey({
      target: { host: '10.0.0.1', port: 22, user: 'ops' },
      credentials: { password: 'super-secret-password' },
    })
    const diffUser = buildSsh2PoolKey({
      target: { host: '10.0.0.1', port: 22, user: 'root' },
      credentials: { password: 'super-secret-password' },
    })
    const diffCred = buildSsh2PoolKey({
      target: { host: '10.0.0.1', port: 22, user: 'ops' },
      credentials: { password: 'another-password' },
    })
    const withJump = buildSsh2PoolKey({
      target: { host: '10.0.0.1', port: 22, user: 'ops' },
      credentials: { password: 'super-secret-password' },
      jumpHops: [
        {
          target: { host: 'bastion.example.com', port: 2222, user: 'jump' },
          credentials: { password: 'jump-secret' },
        },
      ],
    })

    expect(base).not.toContain('super-secret-password')
    expect(base).not.toBe(diffUser)
    expect(base).not.toBe(diffCred)
    expect(base).not.toBe(withJump)
  })

  it('串行多次 execSsh2 复用同一底层连接，仅握手一次', async () => {
    const pool = new Ssh2ConnectionPool({ idleTtlMs: 5_000 })
    let connects = 0
    const connect = async (): Promise<SessionLike> => {
      connects += 1
      return new FakeSession(connects, (command, cb) => {
        cb(undefined, makeOkChannel(`out:${command}`) as unknown as ClientChannel)
      })
    }

    for (let i = 1; i <= 5; i += 1) {
      const res = await execSsh2({
        target: { host: '10.0.0.2', user: 'root' },
        credentials: { password: 'pw' },
        command: `cmd-${i}`,
        connect,
        pool,
      })
      expect(res.code).toBe(0)
      expect(res.stdout).toBe(`out:cmd-${i}`)
    }

    expect(connects).toBe(1)
    expect(pool.stats().hits).toBe(4)
    expect(pool.stats().misses).toBe(1)
    expect(pool.stats().totalConnections).toBe(1)
    expect(pool.stats().idleConnections).toBe(1)

    pool.closeAll(true)
    expect(pool.stats().totalConnections).toBe(0)
  })

  it('并发首连通过 singleflight 合并为单次握手，并在多条通道间复用', async () => {
    const pool = new Ssh2ConnectionPool({ idleTtlMs: 5_000, maxChannelsPerConnection: 8 })
    let connects = 0
    const connect = async (): Promise<SessionLike> => {
      connects += 1
      await new Promise((r) => setTimeout(r, 30))
      return new FakeSession(connects, (command, cb) => {
        cb(undefined, makeOkChannel(`ok:${command}`, 15) as unknown as ClientChannel)
      })
    }

    const results = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        execSsh2({
          target: { host: '10.0.0.3', user: 'ops' },
          credentials: { password: 'pw' },
          command: `p-${n}`,
          connect,
          pool,
        }),
      ),
    )

    expect(results.every((r) => r.code === 0)).toBe(true)
    expect(connects).toBe(1)
    expect(pool.stats().totalConnections).toBe(1)
    pool.closeAll(true)
  })

  it('单连接并发通道达到上限时自动溢出新建第二条连接，不死锁', async () => {
    const pool = new Ssh2ConnectionPool({ idleTtlMs: 5_000, maxChannelsPerConnection: 2 })
    let connects = 0
    const connect = async (): Promise<SessionLike> => {
      connects += 1
      return new FakeSession(connects, (command, cb) => {
        cb(undefined, makeOkChannel(`ok:${command}`, 40) as unknown as ClientChannel)
      })
    }

    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        execSsh2({
          target: { host: '10.0.0.4', user: 'ops' },
          credentials: { password: 'pw' },
          command: `burst-${n}`,
          connect,
          pool,
        }),
      ),
    )

    expect(results.every((r) => r.code === 0)).toBe(true)
    expect(connects).toBe(2)
    expect(pool.stats().totalConnections).toBe(2)
    pool.closeAll(true)
  })

  it('复用池中陈旧连接在打开 exec channel 前报错时，静默重建并重试一次', async () => {
    const pool = new Ssh2ConnectionPool({ idleTtlMs: 5_000 })
    let connects = 0
    const sessions: FakeSession[] = []
    const connect = async (): Promise<SessionLike> => {
      connects += 1
      const id = connects
      const s = new FakeSession(id, (command, cb, self) => {
        // 第 1 条连接在第 2 次 exec 时模拟 NAT 静默断开（尚未开出 channel）
        if (self.id === 1 && self.execCount >= 2) {
          cb(new Error('Channel open failure: socket closed'), undefined as unknown as ClientChannel)
          return
        }
        cb(undefined, makeOkChannel(`s${self.id}:${command}`) as unknown as ClientChannel)
      })
      sessions.push(s)
      return s
    }

    const first = await execSsh2({
      target: { host: '10.0.0.5', user: 'ops' },
      credentials: { password: 'pw' },
      command: 'first',
      connect,
      pool,
    })
    expect(first.code).toBe(0)
    expect(first.stdout).toBe('s1:first')

    const second = await execSsh2({
      target: { host: '10.0.0.5', user: 'ops' },
      credentials: { password: 'pw' },
      command: 'second',
      connect,
      pool,
    })
    expect(second.code).toBe(0)
    expect(second.stdout).toBe('s2:second')
    expect(connects).toBe(2)
    expect(sessions[0]?.ended).toBe(true)

    pool.closeAll(true)
  })

  it('对端主动断开或命令超时时立即驱逐损坏连接，后续命令重新建连', async () => {
    const pool = new Ssh2ConnectionPool({ idleTtlMs: 5_000 })
    let connects = 0
    const sessions: FakeSession[] = []
    const connect = async (): Promise<SessionLike> => {
      connects += 1
      const id = connects
      const s = new FakeSession(id, (command, cb) => {
        if (command === 'hang') {
          // 永不 close，触发超时
          cb(undefined, new FakeChannel() as unknown as ClientChannel)
          return
        }
        cb(undefined, makeOkChannel(`s${id}:${command}`) as unknown as ClientChannel)
      })
      sessions.push(s)
      return s
    }

    // 1. 正常建连后对端主动断开
    await execSsh2({
      target: { host: '10.0.0.6', user: 'ops' },
      credentials: { password: 'pw' },
      command: 'ping',
      connect,
      pool,
    })
    expect(pool.stats().totalConnections).toBe(1)
    sessions[0]?.emitDisconnect()
    expect(pool.stats().totalConnections).toBe(0)

    // 2. 再次执行新建第 2 条连接，并触发超时驱逐
    const timed = await execSsh2({
      target: { host: '10.0.0.6', user: 'ops' },
      credentials: { password: 'pw' },
      command: 'hang',
      timeoutMs: 60,
      connect,
      pool,
    })
    expect(timed.timedOut).toBe(true)
    expect(pool.stats().totalConnections).toBe(0)

    // 3. 下一条命令使用全新第 3 条连接正常完成
    const recovered = await execSsh2({
      target: { host: '10.0.0.6', user: 'ops' },
      credentials: { password: 'pw' },
      command: 'after-timeout',
      connect,
      pool,
    })
    expect(recovered.code).toBe(0)
    expect(recovered.stdout).toBe('s3:after-timeout')
    expect(connects).toBe(3)
    pool.closeAll(true)
  })

  it('空闲超时自动回收，且超出 maxConnections 时按 LRU 淘汰最老空闲连接', async () => {
    let fakeNow = 1_000
    const pool = new Ssh2ConnectionPool({
      idleTtlMs: 120,
      maxConnections: 2,
      now: () => fakeNow,
    })
    const sessions: FakeSession[] = []
    const makeConnect = () => async (): Promise<SessionLike> => {
      const s = new FakeSession(sessions.length + 1, (cmd, cb) => {
        cb(undefined, makeOkChannel(cmd) as unknown as ClientChannel)
      })
      sessions.push(s)
      return s
    }

    for (const host of ['10.0.1.1', '10.0.1.2', '10.0.1.3']) {
      fakeNow += 10
      await execSsh2({
        target: { host, user: 'ops' },
        credentials: { password: 'pw' },
        command: host,
        connect: makeConnect(),
        pool,
      })
    }

    // 第 1 个空闲连接被 LRU 淘汰
    expect(sessions[0]?.ended).toBe(true)
    expect(pool.stats().totalConnections).toBe(2)

    // 等待超过 120ms 空闲 TTL 后自动清空
    await new Promise((r) => setTimeout(r, 180))
    expect(pool.stats().totalConnections).toBe(0)
    expect(sessions[1]?.ended).toBe(true)
    expect(sessions[2]?.ended).toBe(true)
  })
})
