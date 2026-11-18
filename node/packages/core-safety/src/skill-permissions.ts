/** Skill manifest `permissions.commandPolicies` 解析与只读匹配（对齐 Python core/skill_permissions.py）。 */

export interface SkillCommandPolicy {
  name: string
  executables: string[]
  optionsWithValues: string[]
  denyFlags: string[]
  readOnlyCommands: string[][]
}

const MAX_POLICIES = 16
const MAX_COMMANDS = 256
const MAX_TOKENS = 16
const MAX_OPTIONS = 64
const MAX_FLAGS = 64

const EXECUTABLE_RE = /^[A-Za-z0-9._+-]{1,64}$/
const OPTION_RE = /^-[A-Za-z0-9_-]{1,64}$/
const HELP_FLAGS = new Set(['--help', '-h', '--version', '-V'])
const FORBIDDEN_EXECUTABLES = new Set([
  'apt',
  'apt-get',
  'bash',
  'chmod',
  'chown',
  'cp',
  'crontab',
  'curl',
  'dash',
  'dd',
  'docker',
  'doas',
  'dnf',
  'env',
  'eval',
  'exec',
  'iptables',
  'kubectl',
  'ksh',
  'lua',
  'mount',
  'mv',
  'nft',
  'node',
  'npm',
  'perl',
  'php',
  'podman',
  'python',
  'python3',
  'rm',
  'rsync',
  'ruby',
  'runuser',
  'scp',
  'sftp',
  'sh',
  'ssh',
  'su',
  'sudo',
  'systemctl',
  'tee',
  'truncate',
  'ufw',
  'umount',
  'wget',
  'xargs',
  'yum',
  'zsh',
])

function stringList(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .slice(0, limit)
    .map((item) => String(item).trim())
    .filter(Boolean)
}

function commandTokens(raw: unknown): string[] {
  const values = Array.isArray(raw)
    ? raw.map(String)
    : typeof raw === 'string'
      ? raw.split(/\s+/)
      : []
  const tokens = values.map((item) => item.trim().toLowerCase()).filter(Boolean)
  if (tokens.length === 0 || tokens.length > MAX_TOKENS) return []
  return tokens
}

function parsePolicy(raw: unknown): SkillCommandPolicy | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const rawExecutables =
    record.executables ?? (record.executable !== undefined ? [record.executable] : [])
  const executables = stringList(rawExecutables, 8)
    .map((item) => item.replace(/^.*\//, '').toLowerCase())
    .filter((item) => EXECUTABLE_RE.test(item))
  if (executables.length === 0) return null
  if (executables.some((item) => FORBIDDEN_EXECUTABLES.has(item))) return null
  const optionsWithValues = stringList(record.optionsWithValues, MAX_OPTIONS).filter((item) =>
    OPTION_RE.test(item),
  )
  const denyFlags = stringList(record.denyFlags, MAX_FLAGS).filter((item) => OPTION_RE.test(item))
  const readOnlyCommands: string[][] = []
  if (Array.isArray(record.readOnlyCommands)) {
    for (const item of record.readOnlyCommands.slice(0, MAX_COMMANDS)) {
      const tokens = commandTokens(item)
      if (tokens.length > 0) readOnlyCommands.push(tokens)
    }
  }
  if (readOnlyCommands.length === 0) return null
  return {
    name: String(record.name ?? executables[0]).slice(0, 80),
    executables,
    optionsWithValues,
    denyFlags,
    readOnlyCommands,
  }
}

export function parseSkillPermissions(raw: unknown): SkillCommandPolicy[] {
  if (!raw) return []
  let entries: unknown
  if (Array.isArray(raw)) entries = raw
  else if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    entries =
      record.commandPolicies ?? (record.commandPolicy !== undefined ? [record.commandPolicy] : [])
  } else return []
  if (!Array.isArray(entries)) return []
  const policies: SkillCommandPolicy[] = []
  for (const entry of entries.slice(0, MAX_POLICIES)) {
    const policy = parsePolicy(entry)
    if (policy) policies.push(policy)
  }
  return policies
}

function positionals(tokens: string[], optionsWithValues: string[]): string[] {
  const result: string[] = []
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] as string
    if (optionsWithValues.includes(token)) {
      index += 2
      continue
    }
    if (optionsWithValues.some((option) => token.startsWith(`${option}=`))) {
      index += 1
      continue
    }
    if (token.startsWith('-')) {
      index += 1
      continue
    }
    result.push(token.toLowerCase())
    index += 1
  }
  return result
}

export function policyAllows(policy: SkillCommandPolicy, argv: string[]): boolean {
  if (argv.length === 0) return false
  const executable = String(argv[0]).replace(/^.*\//, '').toLowerCase()
  if (!policy.executables.includes(executable)) return false
  const tokens = argv.slice(1).map(String)
  if (
    tokens.some((token) =>
      policy.denyFlags.some((flag) => token === flag || token.startsWith(`${flag}=`)),
    )
  ) {
    return false
  }
  if (tokens.some((token) => HELP_FLAGS.has(token))) return true
  const positional = positionals(tokens, policy.optionsWithValues)
  return policy.readOnlyCommands.some((command) =>
    command.every((token, index) => positional[index] === token),
  )
}

/** run_command 字符串是否被任一 Skill 声明为只读；带 shell 元字符时不匹配。 */
export function skillReadonlyAllowed(policies: SkillCommandPolicy[], command: string): boolean {
  if (policies.length === 0) return false
  const text = command.trim()
  if (!text || /[|&;<>$`(){}\n\r]/.test(text)) return false
  const argv = text
    .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
    ?.map((token) => token.replace(/^['"]|['"]$/g, ''))
  if (!argv || argv.length === 0) return false
  return policies.some((policy) => policyAllows(policy, argv))
}
