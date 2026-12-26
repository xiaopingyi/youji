import { describe, expect, it } from 'vitest'

import { isTreeSitterReady, parseCommand } from '../src/parser'

describe('shell parser', () => {
  it('uses real web-tree-sitter Bash AST parser', () => {
    expect(isTreeSitterReady()).toBe(true)
    const parsed = parseCommand('df -h /')
    expect(parsed.parser_version).toBe('ts-bash-1')
  })

  it('parses a simple command', () => {
    const parsed = parseCommand('df -h /')
    expect(parsed.status).toBe('parsed')
    expect(parsed.nodes[0]?.executable).toBe('df')
    expect(parsed.nodes[0]?.paths).toEqual(['/'])
    expect(parsed.nodes[0]?.flags.has('-h')).toBe(true)
  })

  it('recognises known subcommands', () => {
    expect(parseCommand('systemctl status nginx').nodes[0]?.subcommand_state).toBe('known')
    expect(parseCommand('docker ps -a').nodes[0]?.subcommand).toBe('ps')
    expect(parseCommand('kubectl get pods').nodes[0]?.subcommand_state).toBe('known')
  })

  it('marks unknown subcommands as unresolved', () => {
    const parsed = parseCommand('docker frobnicate')
    expect(parsed.status).toBe('parsed')
    expect(parsed.nodes[0]?.subcommand_state).toBe('unresolved')
  })

  it('keeps quoted arguments together', () => {
    const parsed = parseCommand('cat "a b.log"')
    expect(parsed.nodes[0]?.argv).toEqual(['cat', 'a b.log'])
  })

  it('keeps single-quoted arguments together', () => {
    const parsed = parseCommand("grep 'error log' /var/log/app.log")
    expect(parsed.nodes[0]?.argv).toEqual(['grep', 'error log', '/var/log/app.log'])
  })

  it('strips sudo and env prefixes', () => {
    expect(parseCommand('sudo -n df -h').nodes[0]?.executable).toBe('df')
    expect(parseCommand('env A=B ls -la').nodes[0]?.executable).toBe('ls')
    expect(parseCommand('command df -h').nodes[0]?.executable).toBe('df')
  })

  it('rejects dynamic variable expansion', () => {
    expect(parseCommand('cat $HOME/x').status).toBe('unresolved')
    expect(parseCommand('cat "$HOME/x"').status).toBe('unresolved')
  })

  it('rejects command substitution', () => {
    expect(parseCommand('echo $(date)').status).toBe('unresolved')
    expect(parseCommand('cat `hostname`').status).toBe('unresolved')
  })

  it('rejects pipelines and chaining', () => {
    expect(parseCommand('ls | grep x').status).toBe('unresolved')
    expect(parseCommand('a && b').status).toBe('unresolved')
    expect(parseCommand('a || b').status).toBe('unresolved')
    expect(parseCommand('a; b').status).toBe('unresolved')
    expect(parseCommand('a &').status).toBe('unresolved')
  })

  it('rejects redirections and grouping', () => {
    expect(parseCommand('echo ok > out.txt').status).toBe('unresolved')
    expect(parseCommand('cat < in.txt').status).toBe('unresolved')
    expect(parseCommand('(ls)').status).toBe('unresolved')
  })

  it('does not pretend a catastrophic command is safe', () => {
    const parsed = parseCommand('rm -rf /')
    expect(parsed.status).toBe('parsed')
    expect(parsed.nodes[0]?.executable).toBe('rm')
  })

  it('rejects empty and unclosed commands', () => {
    expect(parseCommand('').status).toBe('invalid')
    expect(parseCommand('   ').status).toBe('invalid')
    expect(parseCommand('echo "unclosed').status).toBe('invalid')
    expect(parseCommand("echo 'unclosed").status).toBe('invalid')
  })

  it('marks glob and home paths as unresolved paths', () => {
    const parsed = parseCommand('ls ~/*.log')
    expect(parsed.status).toBe('parsed')
    expect(parsed.nodes[0]?.path_unresolved).toBe(true)
  })

  it('builds a stable fingerprint', () => {
    const first = parseCommand('df -h /')
    const second = parseCommand('df -h /')
    expect(first.fingerprint).toBe(second.fingerprint)
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(parseCommand('df -h /var').fingerprint).not.toBe(first.fingerprint)
  })

  it('normalises argv spacing', () => {
    expect(parseCommand('  df   -h   /  ').normalized).toBe('df -h /')
  })

  it('handles unknown executables conservatively', () => {
    const parsed = parseCommand('mytool --mode fast')
    expect(parsed.status).toBe('parsed')
    expect(parsed.nodes[0]?.subcommand_state).toBe('none')
  })

  it('strips env/sudo options with values and flags brace expansion & dangerous env overrides', () => {
    const envChdir = parseCommand('env -C / rm -rf /var/app')
    expect(envChdir.status).toBe('parsed')
    expect(envChdir.nodes[0]?.executable).toBe('rm')

    const envUnset = parseCommand('env -u FOO rm -rf /var/app')
    expect(envUnset.status).toBe('parsed')
    expect(envUnset.nodes[0]?.executable).toBe('rm')

    const sudoUser = parseCommand('sudo -u root rm -rf /var/app')
    expect(sudoUser.status).toBe('parsed')
    expect(sudoUser.nodes[0]?.executable).toBe('rm')

    expect(parseCommand('cat /etc/{shadow,passwd}').status).toBe('unresolved')
    expect(parseCommand('LD_PRELOAD=/tmp/evil.so ls').status).toBe('unresolved')
    expect(parseCommand('PATH=/tmp/evil ls').status).toBe('unresolved')
  })
})
