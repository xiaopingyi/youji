import { describe, expect, it } from 'vitest'

import { redactText } from '../src/services/redaction'

describe('redactText', () => {
  it('removes bearer and basic authorization values', () => {
    expect(redactText('Authorization: Bearer sk-live-123')).toBe('Authorization: [REDACTED]')
    expect(redactText('authorization=Basic dXNlcjpwYXNz')).toBe('authorization=[REDACTED]')
    expect(redactText('curl -H "Authorization: Bearer abc.def" https://x')).toBe(
      'curl -H "Authorization: [REDACTED]" https://x',
    )
  })

  it('removes database password flags and redis auth', () => {
    expect(redactText('mysql -uroot -pS3cret db')).toBe('mysql -uroot -p[REDACTED] db')
    expect(redactText('mysqldump -u root -pTopSecret app > dump.sql')).toContain(
      '-p[REDACTED]',
    )
    expect(redactText('mysqldump -u root -pTopSecret app > dump.sql')).not.toContain('TopSecret')
    expect(redactText('redis-cli -a hunter2 ping')).toBe('redis-cli -a [REDACTED] ping')
  })

  it('removes environment, url and long-form secrets', () => {
    expect(redactText('PGPASSWORD=secret psql -h db')).toBe('PGPASSWORD=[REDACTED] psql -h db')
    expect(redactText('https://user:pass@example.com/path')).toBe(
      'https://user:[REDACTED]@example.com/path',
    )
    expect(redactText('tool --password secret --token abc')).toBe(
      'tool --password [REDACTED] --token [REDACTED]',
    )
    expect(redactText('token=abc123 api_key=xyz')).toBe('token=[REDACTED] api_key=[REDACTED]')
  })

  it('removes private key blocks', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEexample\n-----END RSA PRIVATE KEY-----'
    expect(redactText(pem)).toBe('[PRIVATE KEY REDACTED]')
  })
})