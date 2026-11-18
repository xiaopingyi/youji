import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, randomBytes } from 'node:crypto'

import {
  getAccessNode,
  getConnectionLink,
  getServerTarget,
  listOtpCredentials,
  type AccessNodeRow,
  type OpsDatabase,
  type ServerTargetRow,
} from '@ops-agent/core-db'
import { totp } from '@ops-agent/core-connect'
import { RpcError } from '@ops-agent/rpc'

import { shellQuote } from './remote-files'

/**
 * 交互式连接出口：把服务器/链路编译成本机终端启动脚本。
 * 与 Python connect_session.py 对齐：普通链路走 ssh，tssh/密码/OTP 走 tssh 配置。
 */

const TSSH_SECRET_KEY = Buffer.from('THE_UNSAFE_KEY_FOR_ENCODING_ONLY', 'utf8')
const TSSH_CANDIDATES = ['/opt/homebrew/bin/tssh', '/usr/local/bin/tssh', '/usr/bin/tssh']

export interface ConnectSessionDeps {
  decrypt(ciphertext: string): string
  dataDir?: string
  /** 测试注入：覆盖 tssh 查找结果，null 表示未找到。 */
  tsshPath?: string | null
}

export interface ConnectSessionSpec {
  target_id: string
  target_alias: string
  display_target: string
  mode: 'system_ssh' | 'agent_hosted'
  agent_managed: boolean
  command: string
  inner_command: string
  script: string
  launched: boolean
  capabilities: {
    default_terminal: boolean
    securecrt_native: boolean
    securecrt_reason: string
    sftp: boolean
  }
}

function dataDir(deps: ConnectSessionDeps): string {
  return deps.dataDir ?? process.env.OPS_AGENT_DATA_DIR?.trim() ?? join(homedir(), '.ops-agent')
}

function connectionDir(deps: ConnectSessionDeps): string {
  const directory = join(dataDir(deps), 'connections')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directory
}

function canExecute(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findTssh(deps: { tsshPath?: string | null }): string | null {
  if (deps.tsshPath !== undefined) return deps.tsshPath
  const configured = process.env.OPS_AGENT_TSSH?.trim()
  if (configured && canExecute(configured)) return configured
  for (const candidate of TSSH_CANDIDATES) {
    if (existsSync(candidate) && canExecute(candidate)) return candidate
  }
  for (const directory of (process.env.PATH ?? '').split(':')) {
    const candidate = join(directory, 'tssh')
    if (existsSync(candidate) && canExecute(candidate)) return candidate
  }
  return null
}

function encodeSecret(value: string): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', TSSH_SECRET_KEY, nonce)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('hex')
}

export interface ConnectHop {
  alias: string
  address: string | null
  sshUser: string | null
  sshPort: number | null
  identityFile: string | null
  authMethod: string
  passwordCiphertext: string | null
}

function hopFromNode(row: AccessNodeRow): ConnectHop {
  return {
    alias: row.name,
    address: row.address,
    sshUser: row.sshUser,
    sshPort: row.sshPort,
    identityFile: row.identityFile,
    authMethod: row.authMethod || 'agent',
    passwordCiphertext: row.passwordCiphertext,
  }
}

function hopFromTarget(row: ServerTargetRow): ConnectHop {
  return {
    alias: row.alias,
    address: row.address,
    sshUser: row.sshUser,
    sshPort: row.sshPort,
    identityFile: row.identityFile,
    authMethod: row.authMethod || 'agent',
    passwordCiphertext: row.passwordCiphertext,
  }
}

function jumpChain(db: OpsDatabase, row: ServerTargetRow): ServerTargetRow[] {
  const chain: ServerTargetRow[] = []
  const seen = new Set<string>([row.id])
  let current = row
  while (current.jumpTargetId) {
    if (seen.has(current.jumpTargetId)) throw new RpcError('conflict', '跳板链路存在循环引用')
    seen.add(current.jumpTargetId)
    const jump = getServerTarget(db, current.jumpTargetId)
    if (!jump) throw new RpcError('not_found', '跳板服务器不存在')
    chain.unshift(jump)
    current = jump
  }
  return chain
}

function otpForCredential(
  db: OpsDatabase,
  deps: ConnectSessionDeps,
  credentialId: string | null,
): string | null {
  if (!credentialId) return null
  const credential = listOtpCredentials(db).find((item) => item.id === credentialId)
  if (!credential) throw new RpcError('invalid_argument', '未找到对应的 OTP 凭据')
  return totp(deps.decrypt(credential.secretCiphertext), {
    digits: credential.digits,
    period: credential.period,
    algorithm: (credential.algorithm as 'SHA1' | 'SHA256' | 'SHA512') ?? 'SHA1',
  })
}

function otpCode(db: OpsDatabase, deps: ConnectSessionDeps, row: ServerTargetRow): string | null {
  if (!row.otpMode || row.otpMode === 'none') return null
  return otpForCredential(db, deps, row.otpCredentialId)
}

export interface ExpectStage {
  pattern: string
  send: string
}

function paced(value: string): string {
  return value.split('').concat('\r').join('\\|')
}

function expectLines(stages: ExpectStage[]): string[] {
  if (stages.length === 0) return []
  const lines = [
    `    #!! ExpectCount ${stages.length}`,
    '    #!! ExpectTimeout 90',
    '    #!! ExpectSleepMS 350',
  ]
  stages.forEach((stage, index) => {
    lines.push(`    #!! ExpectPattern${index + 1} ${stage.pattern}`)
    lines.push(`    #!! ExpectSendText${index + 1} ${stage.send}`)
  })
  return lines
}

function hostBlock(
  alias: string,
  row: ConnectHop,
  deps: ConnectSessionDeps,
  options: { proxyAlias?: string; knownHosts: string },
): string[] {
  if (!row.address || !row.sshUser) {
    throw new RpcError('invalid_argument', `兼容通道节点 ${row.alias} 缺少地址或 SSH 用户`)
  }
  const lines = [
    `Host ${alias}`,
    `    HostName ${row.address}`,
    `    Port ${row.sshPort ?? 22}`,
    `    User ${row.sshUser}`,
    `    UserKnownHostsFile ${options.knownHosts.includes(' ') ? `"${options.knownHosts}"` : options.knownHosts}`,
    '    StrictHostKeyChecking accept-new',
    '    ConnectTimeout 15',
    '    ServerAliveInterval 30',
    '    RequestTTY force',
  ]
  if (options.proxyAlias) lines.push(`    ProxyJump ${options.proxyAlias}`)
  const authMethod = row.authMethod || 'agent'
  if (authMethod === 'password') {
    if (!row.passwordCiphertext)
      throw new RpcError('invalid_argument', `兼容通道节点 ${row.alias} 缺少密码`)
    const encoded = encodeSecret(deps.decrypt(row.passwordCiphertext))
    lines.push(`    #!! encPassword ${encoded}`, `    #!! encQuestionAnswer1 ${encoded}`)
  } else if (authMethod === 'key') {
    if (!row.identityFile)
      throw new RpcError('invalid_argument', `兼容通道节点 ${row.alias} 缺少私钥路径`)
    lines.push(
      `    IdentityFile ${row.identityFile}`,
      '    IdentitiesOnly yes',
      '    PreferredAuthentications publickey',
      '    BatchMode yes',
    )
  } else {
    lines.push('    PreferredAuthentications publickey', '    BatchMode yes')
  }
  return lines
}

/** 生成 tssh 配置：跳板链 + 加密密码 + 菜单/OTP Expect。 */
export function buildTsshConfig(
  db: OpsDatabase,
  deps: ConnectSessionDeps,
  row: ServerTargetRow,
  explicitHops?: ConnectHop[],
  override?: { targetHop?: ConnectHop; expectStages?: ExpectStage[] },
): { content: string; alias: string } {
  const chain = explicitHops ?? jumpChain(db, row).map(hopFromTarget)
  const knownHosts = join(homedir(), '.ssh', 'known_hosts')
  const token = randomBytes(4).toString('hex')
  const jumpAliases = chain.map((_item, index) => `ops-jump-${index}-${token}`)
  const targetAlias = `ops-target-${token}`
  const blocks: string[][] = []
  let previous: string | undefined
  for (const [index, jump] of chain.entries()) {
    const alias = jumpAliases[index] as string
    blocks.push(
      hostBlock(alias, jump, deps, { ...(previous ? { proxyAlias: previous } : {}), knownHosts }),
    )
    previous = alias
  }
  const targetLines = hostBlock(targetAlias, override?.targetHop ?? hopFromTarget(row), deps, {
    ...(previous ? { proxyAlias: previous } : {}),
    knownHosts,
  })
  if (override?.expectStages) {
    targetLines.push(...expectLines(override.expectStages))
    blocks.push(targetLines)
    return {
      content: `${blocks.map((block) => block.join('\n')).join('\n\n')}\n`,
      alias: targetAlias,
    }
  }
  const menuChoice = (row.compatMenuChoice ?? '').trim()
  const menuPattern = (row.compatMenuPattern ?? 'OTP').trim()
  const otpPattern = (row.compatOtpPattern ?? 'OTP').trim()
  const code = otpCode(db, deps, row)
  const pacedMenu = [menuChoice, '', '', '', '\\r'].join('\\|')
  let expect: string[] = []
  if (code && menuChoice) {
    expect = [
      '    #!! ExpectCount 1',
      '    #!! ExpectTimeout 90',
      '    #!! ExpectSleepMS 350',
      `    #!! ExpectPattern1 ${menuPattern}`,
      `    #!! ExpectSendText1 ${pacedMenu}\\|${paced(code)}`,
    ]
  } else if (code && otpPattern) {
    expect = [
      '    #!! ExpectCount 1',
      '    #!! ExpectTimeout 90',
      '    #!! ExpectSleepMS 350',
      `    #!! ExpectPattern1 ${otpPattern}`,
      `    #!! ExpectSendText1 ${paced(code)}`,
    ]
  } else if (menuChoice) {
    expect = [
      '    #!! ExpectCount 1',
      '    #!! ExpectTimeout 90',
      '    #!! ExpectSleepMS 350',
      `    #!! ExpectPattern1 ${menuPattern}`,
      `    #!! ExpectSendText1 ${pacedMenu}`,
    ]
  }
  targetLines.push(...expect)
  blocks.push(targetLines)
  return {
    content: `${blocks.map((block) => block.join('\n')).join('\n\n')}\n`,
    alias: targetAlias,
  }
}

function sshArgs(row: ServerTargetRow, chain: ConnectHop[]): string[] {
  const args = ['ssh']
  if (row.identityFile) args.push('-i', row.identityFile, '-o', 'IdentitiesOnly=yes')
  if (row.sshPort && row.sshPort !== 22) args.push('-p', String(row.sshPort))
  if (chain.length > 0) {
    const hops = chain.map((hop) => {
      if (!hop.address) throw new RpcError('invalid_argument', `跳板服务器 ${hop.alias} 缺少地址`)
      const port = hop.sshPort && hop.sshPort !== 22 ? `:${hop.sshPort}` : ''
      return `${hop.sshUser ? `${hop.sshUser}@` : ''}${hop.address}${port}`
    })
    args.push('-J', hops.join(','))
  }
  args.push(
    row.sshUser && row.address ? `${row.sshUser}@${row.address}` : (row.address ?? row.alias),
  )
  return args
}

function scriptContent(deps: ConnectSessionDeps, command: string[]): string {
  const lines = ['#!/bin/zsh', 'set -e']
  for (const key of ['OPS_AGENT_ENV_FILE', 'OPS_AGENT_DATA_DIR', 'OPS_AGENT_STORAGE']) {
    const value = process.env[key]?.trim()
    if (value) lines.push(`export ${key}=${shellQuote(value)}`)
  }
  lines.push(`exec ${command.map((part) => shellQuote(part)).join(' ')}`)
  return `${lines.join('\n')}\n`
}

function writePrivate(path: string, content: string, mode: number): void {
  writeFileSync(path, content, { mode })
  chmodSync(path, mode)
}

export function buildConnectSpec(
  db: OpsDatabase,
  deps: ConnectSessionDeps,
  input: { targetId: string; linkId?: string | null; launch?: boolean },
): ConnectSessionSpec {
  let target = getServerTarget(db, input.targetId)
  if (!target) throw new RpcError('not_found', '服务器不存在')
  let linkHops: ConnectHop[] = []
  let bastionOverride: { targetHop: ConnectHop; expectStages: ExpectStage[] } | undefined
  if (input.linkId) {
    const link = getConnectionLink(db, input.linkId)
    if (!link) throw new RpcError('not_found', '连接链路不存在')
    if (!link.enabled) throw new RpcError('conflict', '连接链路已停用')
    const linked = getServerTarget(db, link.targetId)
    if (!linked) throw new RpcError('not_found', '链路目标服务器不存在')
    target = linked
    const nodeIds = Array.isArray(link.nodeIds) ? (link.nodeIds as string[]) : []
    if (nodeIds.length > 0) {
      const nodes = nodeIds.map((nodeId) => {
        const node = getAccessNode(db, nodeId)
        if (!node || !node.enabled) {
          throw new RpcError('conflict', '连接链路引用的接入节点不可用')
        }
        return node
      })
      const bastions = nodes.filter((node) => node.kind === 'bastion')
      if (bastions.length > 1) throw new RpcError('conflict', '连接链路只能包含一个堡垒机')
      if (bastions.length === 1 && bastions[0] !== nodes[nodes.length - 1]) {
        throw new RpcError('conflict', '连接链路的堡垒机必须是最后一级')
      }
      const bastion = bastions[0]
      const jumpNodes = bastion ? nodes.slice(0, -1) : nodes
      if (!bastion && jumpNodes.some((node) => node.otpCredentialId)) {
        throw new RpcError('unavailable', '跳板节点的动态口令需要交互编排，暂未接入')
      }
      linkHops = jumpNodes.map(hopFromNode)
      if (bastion) {
        const flow = (bastion.flow ?? {}) as Record<string, unknown>
        const mfaPattern = String(flow.mfa_pattern ?? '').trim()
        const mfaChoice = String(flow.mfa_choice ?? '').trim()
        const otp = otpForCredential(db, deps, bastion.otpCredentialId)
        const stages: ExpectStage[] = []
        if (mfaPattern || mfaChoice || otp) {
          const parts: string[] = []
          if (mfaChoice) parts.push(paced(mfaChoice))
          if (otp) parts.push(paced(otp))
          stages.push({
            pattern: mfaPattern || 'OTP',
            send: parts.join('\\|') || paced(''),
          })
        }
        if (link.resourceValue) {
          stages.push({
            pattern: String(link.resourcePattern ?? '').trim() || '退出',
            send: paced(String(link.resourceValue)),
          })
        }
        if (link.accountPrompt && linked.sshUser) {
          stages.push({ pattern: String(link.accountPrompt), send: paced(linked.sshUser) })
        }
        if (link.passwordPrompt && linked.passwordCiphertext) {
          stages.push({
            pattern: String(link.passwordPrompt),
            send: paced(deps.decrypt(linked.passwordCiphertext)),
          })
        }
        bastionOverride = { targetHop: hopFromNode(bastion), expectStages: stages }
      }
    }
  }

  const chain = linkHops.length > 0 ? linkHops : jumpChain(db, target).map(hopFromTarget)
  const agentManaged =
    Boolean(bastionOverride) ||
    ['tssh', 'native_tssh'].includes(target.compatMode || '') ||
    Boolean(target.passwordCiphertext) ||
    (Boolean(target.otpCredentialId) && target.otpMode !== 'none') ||
    chain.some((hop) => hop.passwordCiphertext)

  let command: string[]
  let mode: ConnectSessionSpec['mode']
  if (agentManaged) {
    const tssh = findTssh(deps)
    if (!tssh) {
      throw new RpcError(
        'unavailable',
        '该服务器需要 tssh（密码/动态口令/兼容模式）；未找到 tssh，请先安装或配置 OPS_AGENT_TSSH',
      )
    }
    const config = buildTsshConfig(
      db,
      deps,
      target,
      linkHops.length > 0 ? linkHops : undefined,
      bastionOverride,
    )
    const path = join(
      connectionDir(deps),
      `ssh-${target.id.slice(0, 8)}-${randomBytes(4).toString('hex')}.conf`,
    )
    writePrivate(path, config.content, 0o600)
    command = [tssh, '-F', path, config.alias]
    mode = 'agent_hosted'
  } else {
    command = sshArgs(target, chain)
    mode = 'system_ssh'
  }

  const directory = connectionDir(deps)
  const scriptPath = join(directory, `connect-${target.id.slice(0, 8)}.command`)
  const script = scriptContent(deps, command)
  writePrivate(scriptPath, script, 0o700)

  let launched = false
  if (input.launch) {
    if (process.platform !== 'darwin') {
      throw new RpcError('unavailable', '自动打开终端目前仅支持 macOS；可使用返回的连接脚本')
    }
    spawn('open', ['-a', 'Terminal', scriptPath], { detached: true, stdio: 'ignore' }).unref()
    launched = true
  }

  return {
    target_id: target.id,
    target_alias: target.alias,
    display_target: target.alias,
    mode,
    agent_managed: mode === 'agent_hosted',
    command: `bash ${shellQuote(scriptPath)}`,
    inner_command: command.map((part) => shellQuote(part)).join(' '),
    script,
    launched,
    capabilities: {
      default_terminal: true,
      securecrt_native: false,
      securecrt_reason:
        mode === 'agent_hosted'
          ? '复杂链路需要 Agent 托管；请使用连接脚本或默认终端'
          : 'SecureCRT 原生会话导出尚未启用；可先使用连接脚本',
      sftp: mode === 'system_ssh' && chain.length === 0,
    },
  }
}
