import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'

/** 最小 SMTP 客户端：SSL / STARTTLS / 明文，AUTH LOGIN，base64 正文。 */

export type SmtpSecurity = 'ssl' | 'starttls' | 'none'

export interface SmtpConfig {
  host: string
  port: number
  user?: string | null
  password?: string | null
  from: string
  to: string[]
  security: SmtpSecurity
  timeoutMs?: number
}

export class SmtpError extends Error {}

interface Reply {
  code: number
  lines: string[]
}

function base64Lines(value: string): string {
  const encoded = Buffer.from(value, 'utf8').toString('base64')
  const lines: string[] = []
  for (let index = 0; index < encoded.length; index += 76) {
    lines.push(encoded.slice(index, index + 76))
  }
  return lines.join('\r\n')
}

function encodeHeader(value: string): string {
  // 非 ASCII 头统一用 RFC 2047 Base64，避免不同服务端丢弃中文主题。
  if (/^[\x20-\x7e]*$/.test(value)) return value
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

function message(config: SmtpConfig, subject: string, content: string): string {
  const headers = [
    `From: ${config.from}`,
    `To: ${config.to.join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    'Date: ' + new Date().toUTCString(),
  ]
  const body = base64Lines(content).replace(/^\./gm, '..')
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n.\r\n`
}

interface Conversation {
  socket: Socket | TLSSocket
  read(): Promise<Reply>
  command(line: string, expected: number[], options?: { secret?: boolean }): Promise<Reply>
  upgrade(): Promise<void>
  close(): void
}

function createConversation(
  socket: Socket | TLSSocket,
  timeoutMs: number,
  servername: string,
): Conversation {
  const state: { socket: Socket | TLSSocket } = { socket }
  let buffer = ''
  let pending: ((reply: Reply) => void) | null = null

  const parse = (): void => {
    if (!pending) return
    const lines = buffer.split('\r\n')
    if (lines.length < 2) return
    const complete: string[] = []
    for (let index = 0; index < lines.length - 1; index += 1) {
      const line = lines[index] as string
      complete.push(line)
      if (/^\d{3} /.test(line)) {
        const code = Number.parseInt(line.slice(0, 3), 10)
        buffer = lines.slice(index + 1).join('\r\n')
        const resolver = pending
        pending = null
        resolver({ code, lines: complete })
        queueMicrotask(parse)
        return
      }
    }
  }

  const read = (): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = null
        reject(new SmtpError('SMTP 响应超时'))
      }, timeoutMs)
      pending = (reply) => {
        clearTimeout(timer)
        resolve(reply)
      }
      parse()
    })

  const onData = (chunk: Buffer): void => {
    buffer += chunk.toString('utf8')
    parse()
  }
  const onError = (error: Error): void => {
    if (pending) {
      const resolver = pending
      pending = null
      // 用 599 表示传输层错误，由命令层抛出带原因的 SmtpError。
      resolver({ code: 599, lines: [error.message] })
    }
  }
  state.socket.on('data', onData)
  state.socket.on('error', onError)

  return {
    get socket() {
      return state.socket
    },
    read,
    async command(line, expected, options = {}) {
      state.socket.write(`${line}\r\n`)
      const reply = await read()
      if (!expected.includes(reply.code)) {
        const detail = reply.lines.join(' ').slice(0, 300)
        throw new SmtpError(
          `${options.secret ? 'SMTP 认证' : 'SMTP 命令'}失败（${reply.code}）：${detail}`,
        )
      }
      return reply
    },
    upgrade() {
      return new Promise((resolve, reject) => {
        const previous = state.socket
        const upgraded = tlsConnect({ socket: previous, servername })
        const timer = setTimeout(() => {
          upgraded.destroy()
          reject(new SmtpError('SMTP STARTTLS 握手超时'))
        }, timeoutMs)
        upgraded.once('secureConnect', () => {
          clearTimeout(timer)
          previous.removeListener('data', onData)
          previous.removeListener('error', onError)
          state.socket = upgraded
          buffer = ''
          upgraded.on('data', onData)
          upgraded.on('error', onError)
          resolve()
        })
        upgraded.once('error', (error) => {
          clearTimeout(timer)
          reject(error instanceof Error ? error : new SmtpError(String(error)))
        })
      })
    },
    close() {
      state.socket.removeAllListeners()
      try {
        state.socket.end()
      } catch {
        // 已断开时忽略。
      }
    },
  }
}

export function normalizeSmtpConfig(config: Record<string, unknown>): SmtpConfig {
  const host = String(config.smtp_host ?? '').trim()
  if (!host) throw new SmtpError('SMTP 主机不能为空')
  const port = Number(config.smtp_port ?? 465)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SmtpError('SMTP 端口必须在 1-65535 之间')
  }
  const security = String(config.security ?? 'ssl')
    .trim()
    .toLowerCase() as SmtpSecurity
  if (!['ssl', 'starttls', 'none'].includes(security)) {
    throw new SmtpError('SMTP 加密方式只能是 ssl、starttls 或 none')
  }
  const from = String(config.mail_from ?? config.smtp_user ?? '').trim()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) throw new SmtpError('发件人邮箱格式不正确')
  const rawTo = config.mail_to
  const recipients = (Array.isArray(rawTo) ? rawTo : String(rawTo ?? '').split(/[;,]/))
    .map((item) => String(item ?? '').trim())
    .filter((item) => item !== '')
  if (recipients.length === 0) throw new SmtpError('收件人不能为空')
  for (const recipient of recipients) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      throw new SmtpError(`收件人邮箱格式不正确：${recipient}`)
    }
  }
  return {
    host,
    port,
    user: String(config.smtp_user ?? '').trim() || null,
    password: String(config.smtp_password ?? ''),
    from,
    to: recipients,
    security,
  }
}

async function connectSocket(
  host: string,
  port: number,
  security: SmtpSecurity,
  timeoutMs: number,
): Promise<Socket | TLSSocket> {
  if (security === 'ssl') {
    return new Promise((resolve, reject) => {
      const socket = tlsConnect({ host, port, servername: host })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new SmtpError('SMTP TLS 连接超时'))
      }, timeoutMs)
      socket.once('secureConnect', () => {
        clearTimeout(timer)
        resolve(socket)
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  }
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new SmtpError('SMTP 连接超时'))
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/** 发送纯文本邮件；任何 SMTP 失败都抛 SmtpError，不返回假成功。 */
export async function sendMail(
  config: SmtpConfig,
  subject: string,
  content: string,
): Promise<void> {
  const timeoutMs = config.timeoutMs ?? 15_000
  let socket: Socket | TLSSocket | null = null
  let conversation: Conversation | null = null
  try {
    socket = await connectSocket(config.host, config.port, config.security, timeoutMs)
    conversation = createConversation(socket, timeoutMs, config.host)
    conversation.socket.setTimeout(timeoutMs, () => {
      conversation?.socket.destroy()
    })
    await conversation.read()
    await conversation.command('EHLO youji.local', [250])
    if (config.security === 'starttls') {
      await conversation.command('STARTTLS', [220])
      await conversation.upgrade()
      await conversation.command('EHLO youji.local', [250])
    }
    if (config.user) {
      await conversation.command('AUTH LOGIN', [334])
      await conversation.command(Buffer.from(config.user).toString('base64'), [334], {
        secret: true,
      })
      await conversation.command(Buffer.from(config.password ?? '').toString('base64'), [235], {
        secret: true,
      })
    }
    await conversation.command(`MAIL FROM:<${config.from}>`, [250])
    for (const recipient of config.to) {
      await conversation.command(`RCPT TO:<${recipient}>`, [250, 251])
    }
    await conversation.command('DATA', [354])
    conversation.socket.write(message(config, subject, content))
    const sent = await conversation.read()
    if (sent.code !== 250) {
      throw new SmtpError(`SMTP 发送失败（${sent.code}）：${sent.lines.join(' ').slice(0, 300)}`)
    }
    await conversation.command('QUIT', [221]).catch(() => undefined)
  } catch (error) {
    if (error instanceof SmtpError) throw error
    throw new SmtpError(`邮件发送失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    conversation?.close()
    if (socket && !socket.destroyed) socket.destroy()
  }
}
