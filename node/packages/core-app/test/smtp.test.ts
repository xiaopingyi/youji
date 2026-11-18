import { createServer, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import { SmtpError, normalizeSmtpConfig, sendMail } from '../src/services/smtp'

interface FakeSmtp {
  server: Server
  port: number
  messages: string[]
  authFailures: boolean
  close(): Promise<void>
}

const servers: FakeSmtp[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

function startFakeSmtp(options: { authFailures?: boolean } = {}): Promise<FakeSmtp> {
  return new Promise((resolve, reject) => {
    const messages: string[] = []
    let dataMode = false
    let data = ''
    const server = createServer((socket: Socket) => {
      socket.write('220 fake.smtp ESMTP\r\n')
      let buffer = ''
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        if (dataMode) {
          data += buffer
          buffer = ''
          if (data.includes('\r\n.\r\n')) {
            messages.push(data.slice(0, data.indexOf('\r\n.\r\n')))
            dataMode = false
            data = ''
            socket.write('250 2.0.0 queued\r\n')
          }
          return
        }
        const lines = buffer.split('\r\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line.startsWith('EHLO')) {
            socket.write('250-fake.smtp\r\n250-AUTH LOGIN PLAIN\r\n250 SIZE 10485760\r\n')
          } else if (line === 'AUTH LOGIN') {
            socket.write('334 VXNlcm5hbWU6\r\n')
          } else if (line.startsWith('MAIL FROM')) {
            socket.write('250 2.1.0 OK\r\n')
          } else if (line.startsWith('RCPT TO')) {
            socket.write('250 2.1.5 OK\r\n')
          } else if (line === 'DATA') {
            dataMode = true
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
          } else if (line === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n')
            socket.end()
          } else if (/^[A-Za-z0-9+/=]+$/.test(line) && line.length > 0) {
            // 用户名后回密码挑战；密码后回认证结果。
            if (line === Buffer.from('ops@example.com').toString('base64')) {
              socket.write('334 UGFzc3dvcmQ6\r\n')
            } else {
              socket.write(
                options.authFailures ? '535 5.7.8 Authentication failed\r\n' : '235 2.7.0 OK\r\n',
              )
            }
          } else if (line === '') {
            // 忽略空行。
          } else {
            socket.write('500 5.5.1 Unknown\r\n')
          }
        }
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('无法获取测试端口'))
        return
      }
      const fake: FakeSmtp = {
        server,
        port: address.port,
        messages,
        authFailures: Boolean(options.authFailures),
        close: () =>
          new Promise((done) => {
            server.close(() => done())
          }),
      }
      servers.push(fake)
      resolve(fake)
    })
  })
}

function decodeBody(message: string): string {
  const body = message.slice(message.indexOf('\r\n\r\n') + 4).trim()
  return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
}

describe('normalizeSmtpConfig', () => {
  it('applies defaults and normalizes recipients', () => {
    const config = normalizeSmtpConfig({
      smtp_host: 'smtp.example.com',
      smtp_user: 'ops@example.com',
      mail_to: 'a@example.com; b@example.com',
    })
    expect(config).toMatchObject({
      host: 'smtp.example.com',
      port: 465,
      security: 'ssl',
      from: 'ops@example.com',
      to: ['a@example.com', 'b@example.com'],
    })
  })

  it('rejects invalid host, port, security, sender and recipients', () => {
    expect(() => normalizeSmtpConfig({})).toThrow('SMTP 主机不能为空')
    expect(() => normalizeSmtpConfig({ smtp_host: 'h', smtp_port: 0, mail_from: 'a@b.c' })).toThrow(
      'SMTP 端口',
    )
    expect(() =>
      normalizeSmtpConfig({ smtp_host: 'h', security: 'tls', mail_from: 'a@b.c' }),
    ).toThrow('SMTP 加密方式')
    expect(() => normalizeSmtpConfig({ smtp_host: 'h', mail_from: 'nope' })).toThrow(
      '发件人邮箱格式',
    )
    expect(() =>
      normalizeSmtpConfig({ smtp_host: 'h', mail_from: 'a@b.c', mail_to: ['bad'] }),
    ).toThrow('收件人邮箱格式')
  })
})

describe('sendMail', () => {
  it('performs EHLO, AUTH LOGIN, multiple recipients and DATA', async () => {
    const fake = await startFakeSmtp()
    await sendMail(
      normalizeSmtpConfig({
        smtp_host: '127.0.0.1',
        smtp_port: fake.port,
        security: 'none',
        smtp_user: 'ops@example.com',
        smtp_password: 'secret',
        mail_from: 'ops@example.com',
        mail_to: ['a@example.com', 'b@example.com'],
      }),
      '测试主题',
      '第一行\n第二行',
    )

    expect(fake.messages).toHaveLength(1)
    const message = fake.messages[0] as string
    expect(message).toContain('From: ops@example.com')
    expect(message).toContain('To: a@example.com, b@example.com')
    expect(message).toContain('=?UTF-8?B?')
    expect(decodeBody(message)).toBe('第一行\n第二行')
  })

  it('surfaces authentication failures without pretending success', async () => {
    const fake = await startFakeSmtp({ authFailures: true })
    await expect(
      sendMail(
        normalizeSmtpConfig({
          smtp_host: '127.0.0.1',
          smtp_port: fake.port,
          security: 'none',
          smtp_user: 'ops@example.com',
          smtp_password: 'wrong',
          mail_from: 'ops@example.com',
          mail_to: ['a@example.com'],
        }),
        '主题',
        '正文',
      ),
    ).rejects.toBeInstanceOf(SmtpError)
    expect(fake.messages).toHaveLength(0)
  })

  it('reports connection failures as SmtpError', async () => {
    const fake = await startFakeSmtp()
    const port = fake.port
    await fake.close()
    servers.length = 0
    await expect(
      sendMail(
        normalizeSmtpConfig({
          smtp_host: '127.0.0.1',
          smtp_port: port,
          security: 'none',
          mail_from: 'a@example.com',
          mail_to: ['b@example.com'],
        }),
        '主题',
        '正文',
      ),
    ).rejects.toBeInstanceOf(SmtpError)
  })
})
