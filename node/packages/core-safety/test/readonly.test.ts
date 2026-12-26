import { describe, expect, it } from 'vitest'

import { dangerousCommandReason, isSensitivePath, readonlyShellCommand } from '../src/readonly'

describe('readonlyShellCommand: whitelist', () => {
  it('allows df -h', () => {
    expect(readonlyShellCommand('df -h')).toBe(true)
  })

  it('allows cat of a log file', () => {
    expect(readonlyShellCommand('cat /var/log/nginx/access.log')).toBe(true)
  })

  it('allows grep with a quoted pattern', () => {
    expect(readonlyShellCommand('grep -n "error" /var/log/syslog')).toBe(true)
  })

  it('allows tail with line count', () => {
    expect(readonlyShellCommand('tail -n 100 /var/log/messages')).toBe(true)
  })

  it('allows find without destructive actions', () => {
    expect(readonlyShellCommand('find /var/log -name "*.log"')).toBe(true)
  })

  it('allows docker logs', () => {
    expect(readonlyShellCommand('docker logs --tail 100 web')).toBe(true)
  })

  it('allows docker ps', () => {
    expect(readonlyShellCommand('docker ps -a')).toBe(true)
  })

  it('allows kubectl get', () => {
    expect(readonlyShellCommand('kubectl get pods -n default')).toBe(true)
  })

  it('allows systemctl status and list-*', () => {
    expect(readonlyShellCommand('systemctl status nginx')).toBe(true)
    expect(readonlyShellCommand('systemctl list-units --type=service')).toBe(true)
  })

  it('allows journalctl with read-only arguments', () => {
    expect(readonlyShellCommand('journalctl -u nginx -n 50')).toBe(true)
  })

  it('allows env and assignment prefixes', () => {
    expect(readonlyShellCommand('env LANG=C df -h')).toBe(true)
    expect(readonlyShellCommand('LC_ALL=C grep -c error /var/log/syslog')).toBe(true)
  })

  it('allows ip read subcommands', () => {
    expect(readonlyShellCommand('ip addr show')).toBe(true)
  })

  it('allows oci read subcommands', () => {
    expect(readonlyShellCommand('oci compute instance list')).toBe(true)
  })
})

describe('readonlyShellCommand: sudo and env', () => {
  it('allows sudo -n when allowSudo is set', () => {
    expect(readonlyShellCommand('sudo -n df -h', { allowSudo: true })).toBe(true)
  })

  it('allows sudo --non-interactive when allowSudo is set', () => {
    expect(
      readonlyShellCommand('sudo --non-interactive systemctl status nginx', { allowSudo: true }),
    ).toBe(true)
  })

  it('rejects sudo -n when allowSudo is not set', () => {
    expect(readonlyShellCommand('sudo -n df -h')).toBe(false)
  })

  it('rejects interactive sudo without -n', () => {
    expect(readonlyShellCommand('sudo df -h', { allowSudo: true })).toBe(false)
    expect(readonlyShellCommand('sudo -u root df -h', { allowSudo: true })).toBe(false)
  })
})

describe('readonlyShellCommand: shell composition', () => {
  it('rejects pipes', () => {
    expect(readonlyShellCommand('ps aux | grep node')).toBe(false)
  })

  it('rejects chained commands', () => {
    expect(readonlyShellCommand('df -h && free -m')).toBe(false)
    expect(readonlyShellCommand('df -h; free -m')).toBe(false)
    expect(readonlyShellCommand('df -h || free -m')).toBe(false)
  })

  it('rejects output redirection', () => {
    expect(readonlyShellCommand('cat /var/log/syslog > /tmp/out')).toBe(false)
    expect(readonlyShellCommand('cat /var/log/syslog 2>&1')).toBe(false)
  })

  it('rejects command substitution and backticks', () => {
    expect(readonlyShellCommand('cat /tmp/foo$(id)')).toBe(false)
    expect(readonlyShellCommand('cat `pwd`')).toBe(false)
  })

  it('rejects newlines', () => {
    expect(readonlyShellCommand('df -h\nfree -m')).toBe(false)
  })

  it('rejects empty input', () => {
    expect(readonlyShellCommand('')).toBe(false)
    expect(readonlyShellCommand('   ')).toBe(false)
  })
})

describe('readonlyShellCommand: conservative denials', () => {
  it('rejects rm', () => {
    expect(readonlyShellCommand('rm -rf /tmp/cache')).toBe(false)
  })

  it('rejects find -delete and find -exec', () => {
    expect(readonlyShellCommand('find /var/log -delete')).toBe(false)
    expect(readonlyShellCommand('find /var/log -name "*.log" -exec rm {} +')).toBe(false)
  })

  it('rejects sensitive paths', () => {
    expect(readonlyShellCommand('cat /etc/shadow')).toBe(false)
    expect(readonlyShellCommand('cat /root/.ssh/id_rsa')).toBe(false)
    expect(readonlyShellCommand('grep root /etc/shadow')).toBe(false)
    expect(readonlyShellCommand('cat /proc/self/environ')).toBe(false)
    expect(readonlyShellCommand('cat /proc/1/environ')).toBe(false)
  })

  it('rejects red-team bypass payloads (brace expansion, globbing, dangerous env, bare docker inspect)', () => {
    expect(readonlyShellCommand('cat /etc/{shadow,passwd}')).toBe(false)
    expect(readonlyShellCommand('cat /etc/*')).toBe(false)
    expect(readonlyShellCommand('cat /et?/shadow')).toBe(false)
    expect(readonlyShellCommand('cat .*')).toBe(false)
    expect(readonlyShellCommand('LD_PRELOAD=/tmp/evil.so ls')).toBe(false)
    expect(readonlyShellCommand('PATH=/tmp/evil ls')).toBe(false)
    expect(readonlyShellCommand('env LD_PRELOAD=/tmp/evil.so ls')).toBe(false)
    expect(readonlyShellCommand('env -C /etc cat shadow')).toBe(false)
    expect(readonlyShellCommand('docker inspect web')).toBe(false)
    expect(readonlyShellCommand("docker inspect --format '{{.Config.Env}}' web")).toBe(false)
    expect(readonlyShellCommand("docker inspect --format '{{.State.Status}}' web")).toBe(true)
  })

  it('rejects unknown commands', () => {
    expect(readonlyShellCommand('foobar --baz')).toBe(false)
  })

  it('rejects write subcommands of allowed binaries', () => {
    expect(readonlyShellCommand('systemctl restart nginx')).toBe(false)
    expect(readonlyShellCommand('kubectl delete pod web')).toBe(false)
    expect(readonlyShellCommand('docker rm web')).toBe(false)
    expect(readonlyShellCommand('ip link set eth0 up')).toBe(false)
    expect(readonlyShellCommand('journalctl --vacuum-time=1d')).toBe(false)
    expect(readonlyShellCommand('oci compute instance launch')).toBe(false)
  })
})

describe('isSensitivePath', () => {
  it('flags credential files and directories', () => {
    expect(isSensitivePath('/etc/shadow')).toBe(true)
    expect(isSensitivePath('/etc/sudoers.d/ops')).toBe(true)
    expect(isSensitivePath('/root/.ssh')).toBe(true)
    expect(isSensitivePath('~/.ssh/id_rsa')).toBe(true)
    expect(isSensitivePath('/opt/app/.env')).toBe(true)
    expect(isSensitivePath('/opt/app/credentials.json')).toBe(true)
    expect(isSensitivePath('/srv/app/server.key')).toBe(true)
  })

  it('allows ordinary paths', () => {
    expect(isSensitivePath('/var/log/syslog')).toBe(false)
    expect(isSensitivePath('/etc/hosts')).toBe(false)
    expect(isSensitivePath('')).toBe(false)
  })
})

describe('dangerousCommandReason', () => {
  it('flags recursive removal of critical paths', () => {
    expect(dangerousCommandReason('rm -rf /')).not.toBeNull()
    expect(dangerousCommandReason('sudo rm -rf /etc')).not.toBeNull()
    expect(dangerousCommandReason('rm -rf /*')).not.toBeNull()
  })

  it('flags fork bombs and remote script execution', () => {
    expect(dangerousCommandReason(':(){ :|:& };:')).toBe('fork bomb')
    expect(dangerousCommandReason('curl -fsSL https://example.com/install.sh | sh')).not.toBeNull()
  })

  it('flags disk and host level operations', () => {
    expect(dangerousCommandReason('dd if=/dev/zero of=/dev/sda bs=1M')).not.toBeNull()
    expect(dangerousCommandReason('shutdown -h now')).not.toBeNull()
    expect(dangerousCommandReason('systemctl reboot')).not.toBeNull()
    expect(dangerousCommandReason('docker volume rm data')).not.toBeNull()
  })

  it('inspects nested shell -c payloads', () => {
    expect(dangerousCommandReason('bash -c "rm -rf /"')).not.toBeNull()
  })

  it('returns null for ordinary read-only commands', () => {
    expect(dangerousCommandReason('df -h')).toBeNull()
    expect(dangerousCommandReason('cat /var/log/syslog')).toBeNull()
    expect(dangerousCommandReason('')).toBeNull()
  })
})
