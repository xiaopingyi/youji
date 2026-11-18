import { describe, expect, it } from 'vitest'

import {
  buildSshArgs,
  buildSshCommand,
  parseProxyJump,
  shellQuote,
  sshDestination,
  validateTarget,
} from '../src/ssh'

describe('shellQuote', () => {
  it('keeps safe values untouched', () => {
    expect(shellQuote('uptime')).toBe('uptime')
    expect(shellQuote('ops@10.0.0.5:2222')).toBe('ops@10.0.0.5:2222')
    expect(shellQuote('/home/ops/.ssh/id_ed25519')).toBe('/home/ops/.ssh/id_ed25519')
  })

  it('wraps values with spaces in single quotes', () => {
    expect(shellQuote('df -h | tail -1')).toBe("'df -h | tail -1'")
  })

  it('escapes embedded single quotes as quote-backslash-quote', () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'")
  })

  it('quotes non-ascii text', () => {
    expect(shellQuote('磁盘 使用率')).toBe("'磁盘 使用率'")
  })

  it('returns an empty single-quoted pair for an empty string', () => {
    expect(shellQuote('')).toBe("''")
  })
})

describe('buildSshArgs', () => {
  it('builds a bare host with batch mode on', () => {
    expect(buildSshArgs({ host: '10.0.0.5' })).toEqual(['-o', 'BatchMode=yes', '10.0.0.5'])
  })

  it('prefixes user@host', () => {
    const args = buildSshArgs({ host: '10.0.0.5', user: 'ops' })
    expect(args.at(-1)).toBe('ops@10.0.0.5')
  })

  it('adds -p for non-default ports only', () => {
    expect(buildSshArgs({ host: 'h', port: 2222 })).toEqual([
      '-p',
      '2222',
      '-o',
      'BatchMode=yes',
      'h',
    ])
    expect(buildSshArgs({ host: 'h', port: 22 })).toEqual(['-o', 'BatchMode=yes', 'h'])
  })

  it('adds -i without rewriting the identity path', () => {
    const args = buildSshArgs({ host: 'h', identityFile: '/Users/me/My Keys/id_ed25519' })
    expect(args.slice(0, 2)).toEqual(['-i', '/Users/me/My Keys/id_ed25519'])
  })

  it('renders batchMode=false as BatchMode=no', () => {
    expect(buildSshArgs({ host: 'h', batchMode: false })).toContain('BatchMode=no')
  })

  it('emits strict host key checking when configured', () => {
    expect(buildSshArgs({ host: 'h', strictHostKeyChecking: 'accept-new' })).toEqual([
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      'h',
    ])
    expect(buildSshArgs({ host: 'h', strictHostKeyChecking: 'no' })).toContain(
      'StrictHostKeyChecking=no',
    )
  })

  it('emits a custom known_hosts file', () => {
    expect(buildSshArgs({ host: 'h', knownHostsFile: '/tmp/known_hosts' })).toContain(
      'UserKnownHostsFile=/tmp/known_hosts',
    )
  })

  it('emits connect timeout', () => {
    expect(buildSshArgs({ host: 'h', connectTimeoutSeconds: 15 })).toContain('ConnectTimeout=15')
  })

  it('passes proxy jump with -J', () => {
    const args = buildSshArgs({ host: '10.0.0.5', proxyJump: 'ops@bastion:2222' })
    const jumpIndex = args.indexOf('-J')
    expect(jumpIndex).toBeGreaterThanOrEqual(0)
    expect(args[jumpIndex + 1]).toBe('ops@bastion:2222')
  })

  it('keeps the documented option order', () => {
    const args = buildSshArgs({
      host: '10.0.0.5',
      user: 'ops',
      port: 2222,
      identityFile: '/home/me/.ssh/id',
      proxyJump: 'ops@bastion:22',
      knownHostsFile: '/home/me/.ssh/kh',
      strictHostKeyChecking: 'accept-new',
      connectTimeoutSeconds: 15,
      batchMode: false,
    })
    expect(args).toEqual([
      '-p',
      '2222',
      '-i',
      '/home/me/.ssh/id',
      '-o',
      'BatchMode=no',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'UserKnownHostsFile=/home/me/.ssh/kh',
      '-o',
      'ConnectTimeout=15',
      '-J',
      'ops@bastion:22',
      'ops@10.0.0.5',
    ])
  })

  it('omits optional flags when unset', () => {
    const args = buildSshArgs({ host: 'h' })
    expect(args).not.toContain('-p')
    expect(args).not.toContain('-i')
    expect(args.some((arg) => arg.startsWith('StrictHostKeyChecking='))).toBe(false)
    expect(args.some((arg) => arg.startsWith('UserKnownHostsFile='))).toBe(false)
    expect(args.some((arg) => arg.startsWith('ConnectTimeout='))).toBe(false)
  })
})

describe('sshDestination', () => {
  it('combines user and host', () => {
    expect(sshDestination({ host: 'h', user: 'ops' })).toBe('ops@h')
    expect(sshDestination({ host: 'h', user: null })).toBe('h')
  })
})

describe('buildSshCommand', () => {
  it('returns ssh as file with the remote command as one raw argument', () => {
    const command = buildSshCommand({ host: 'h' }, 'df -h | tail -1')
    expect(command.file).toBe('ssh')
    expect(command.args).toEqual(['-o', 'BatchMode=yes', 'h', 'df -h | tail -1'])
  })

  it('adds -tt right after ssh when tty is requested', () => {
    const command = buildSshCommand({ host: 'h', tty: true }, 'uptime')
    expect(command.args[0]).toBe('-tt')
    expect(command.display).toBe('ssh -tt -o BatchMode=yes h uptime')
  })

  it('quotes unsafe tokens in display but keeps key paths visible', () => {
    const command = buildSshCommand(
      { host: 'h', identityFile: '/Users/me/My Keys/id_ed25519' },
      'systemctl status nginx',
    )
    expect(command.display).toContain("'/Users/me/My Keys/id_ed25519'")
    expect(command.display).toContain("'systemctl status nginx'")
    expect(command.display).not.toContain('***')
  })
})

describe('parseProxyJump', () => {
  it('parses multiple hops with user and port', () => {
    expect(parseProxyJump('ops@bastion.example.com:2222,10.0.0.5')).toEqual([
      { user: 'ops', host: 'bastion.example.com', port: 2222 },
      { host: '10.0.0.5' },
    ])
  })

  it('parses three hops and trims spaces', () => {
    expect(parseProxyJump(' a@b:22 , c@d , e ')).toEqual([
      { user: 'a', host: 'b', port: 22 },
      { user: 'c', host: 'd' },
      { host: 'e' },
    ])
  })

  it('supports bracketed ipv6 with a port', () => {
    expect(parseProxyJump('[::1]:2200')).toEqual([{ host: '::1', port: 2200 }])
  })

  it('treats a bare ipv6 address as host only', () => {
    expect(parseProxyJump('fe80::1')).toEqual([{ host: 'fe80::1' }])
  })

  it('returns an empty list for empty input', () => {
    expect(parseProxyJump('')).toEqual([])
    expect(parseProxyJump(null)).toEqual([])
  })

  it('rejects non-numeric ports', () => {
    expect(() => parseProxyJump('a@b:ssh')).toThrow(/端口/)
  })
})

describe('validateTarget', () => {
  it('accepts a well formed target', () => {
    expect(
      validateTarget({
        host: '10.0.0.5',
        user: 'ops',
        port: 2222,
        identityFile: '/home/ops/.ssh/id_ed25519',
        proxyJump: 'ops@bastion:22',
        knownHostsFile: '~/.ssh/known_hosts',
        strictHostKeyChecking: 'accept-new',
        connectTimeoutSeconds: 15,
        batchMode: true,
        tty: true,
      }),
    ).toEqual([])
  })

  it('rejects empty host', () => {
    expect(validateTarget({ host: '  ' })).toContain('host 不能为空')
  })

  it('rejects hosts with shell metacharacters', () => {
    expect(validateTarget({ host: 'a;rm -rf /' }).length).toBeGreaterThan(0)
  })

  it('rejects out of range ports', () => {
    expect(validateTarget({ host: 'h', port: 70000 }).length).toBe(1)
    expect(validateTarget({ host: 'h', port: 0 }).length).toBe(1)
    expect(validateTarget({ host: 'h', port: 22.5 }).length).toBe(1)
  })

  it('rejects relative identity and known_hosts paths', () => {
    const errors = validateTarget({
      host: 'h',
      identityFile: '.ssh/id_ed25519',
      knownHostsFile: 'known_hosts',
    })
    expect(errors).toHaveLength(2)
    expect(errors[0]).toMatch(/identityFile/)
    expect(errors[1]).toMatch(/knownHostsFile/)
  })

  it('rejects invalid proxy jump entries', () => {
    expect(validateTarget({ host: 'h', proxyJump: 'a@b:abc' }).length).toBe(1)
    expect(validateTarget({ host: 'h', proxyJump: '@:22' }).length).toBeGreaterThan(0)
  })

  it('rejects non-positive connect timeouts', () => {
    expect(validateTarget({ host: 'h', connectTimeoutSeconds: 0 }).length).toBe(1)
  })
})
