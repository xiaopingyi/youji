import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

import { childProcessEnv } from './child-env'
import type { McpTransport } from './mcp'

/**
 * MCP stdio 传输：按行分隔 JSON-RPC，与 Python McpStdioClient 的协议一致。
 * stderr 只做缓冲，便于上层把启动失败原因带回给用户。
 */

export interface StdioTransportOptions {
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface StdioTransport extends McpTransport {
  stderr(): string
  exited(): boolean
}

export function createStdioTransport(options: StdioTransportOptions): StdioTransport {
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: childProcessEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(`启动 MCP 服务失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const handlers: Array<(message: unknown) => void> = []
  const MAX_STDOUT_BUFFER = 16 * 1024 * 1024
  let buffer = ''
  let stderrBuffer = ''
  let closed = false

  child.stdin.on('error', (error) => {
    stderrBuffer = `${stderrBuffer}\nstdin: ${error.message}`.slice(-4000)
  })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    if (buffer.length > MAX_STDOUT_BUFFER) {
      stderrBuffer = `${stderrBuffer}\nstdout buffer exceeded ${MAX_STDOUT_BUFFER} bytes`.slice(-4000)
      buffer = ''
      return
    }
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) emit(line)
      index = buffer.indexOf('\n')
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrBuffer = `${stderrBuffer}${chunk}`.slice(-4000)
  })
  child.on('error', (error) => {
    stderrBuffer = `${stderrBuffer}\n${error.message}`.slice(-4000)
  })

  function emit(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    for (const handler of handlers) handler(message)
  }

  return {
    send(message) {
      if (closed || child.exitCode !== null || child.signalCode !== null) {
        throw new Error('MCP 传输已关闭')
      }
      child.stdin.write(`${JSON.stringify(message)}\n`)
    },
    onMessage(handler) {
      handlers.push(handler)
    },
    close() {
      if (closed) return
      closed = true
      try {
        child.stdin.end()
      } catch {
        // 进程可能已退出
      }
      child.kill('SIGTERM')
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // 进程已退出
          }
        }
      }, 1500)
      killTimer.unref?.()
    },
    stderr: () => stderrBuffer.trim(),
    exited: () => child.exitCode !== null || child.signalCode !== null,
  }
}
