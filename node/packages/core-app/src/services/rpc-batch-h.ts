import { lookup } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import {
  createServerTarget,
  getAccessNode,
  getCommandPolicySnapshot,
  getConnectionLink,
  getCustomTool,
  getServerTarget,
  listServerTargets,
  serverTargets,
  sqliteNow,
  type OpsDatabase,
  type ServerTargetRow,
} from '@ops-agent/core-db'
import { execSsh2, execSshCommand, type Ssh2Credentials } from '@ops-agent/core-connect'
import { decideCommandPolicy, PARSER_VERSION, type PolicyRule } from '@ops-agent/core-safety'

import { commandPolicyEventView } from './command-policy-view'
import { RpcError } from '@ops-agent/rpc'

import type { RemoteToolExecutor } from './remote-executor'
import { buildConnectSpec } from './connect-session'
import { startInteractionRecording } from './interaction-recorder'
import { createSettingsOtpService } from './settings-otp'
import { parseSshConfig, sshConfigPath } from './settings-misc'

/** 设置中心第二批 RPC：服务器/链路测试、策略试算、自定义工具、SSH 配置、OTP、交互录制。 */
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter((s) => s !== '') : [])
const bad = (m: string): RpcError => new RpcError('invalid_argument', m)
const off = (m: string): RpcError => new RpcError('unavailable', m)
const V4 = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
]
const banned = (addr: string): boolean =>
  V4.some((re) => re.test(addr)) || /^(::1|f[cd]|fe80|::ffff:)/i.test(addr)
/** 真实外发前的 SSRF 防护：解析全部 A/AAAA 并拒绝内网、回环、链路本地与元数据地址。 */
async function isPublicHost(host: string): Promise<boolean> {
  if (/^(localhost|.*\.local)$/i.test(host)) return false
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return !banned(host)
  try {
    const addrs = await lookup(host, { all: true })
    return addrs.length > 0 && addrs.every((item) => !banned(item.address))
  } catch {
    return false
  }
}

export function createRpcBatchHServices(
  db: OpsDatabase,
  deps: { encrypt(s: string): string; decrypt(s: string): string; dataDir?: string },
  executor?: RemoteToolExecutor,
): Record<string, Record<string, (payload: any) => unknown>> {
  const requireServer = (id: string): ServerTargetRow => {
    if (!id) throw bad('target_id 不能为空')
    const row = getServerTarget(db, id)
    if (!row) throw new RpcError('not_found', '服务器不存在')
    return row
  }
  // 仅直连 + 可解凭据才真跑；tssh/跳板/OTP 链路显式 unavailable。
  const credentialsFor = (row: ServerTargetRow): Ssh2Credentials => {
    // 库里的兼容模式取值是 native / tssh / native_tssh（历史值 standard 视为 native）。
    const compatMode = row.compatMode || 'native'
    if (compatMode !== 'native' && compatMode !== 'standard')
      throw off('tssh 兼容模式需要本机 tssh 与 PTY 会话，尚未接入')
    if (row.jumpTargetId) throw off('跳板链路（ProxyJump 编排）尚未接入')
    if (!row.address) throw off('服务器未配置地址，无法发起 SSH 连接')
    if (row.otpMode && row.otpMode !== 'none') throw off('动态口令交互登录尚未接入')
    const credentials: Ssh2Credentials = {}
    if (row.passwordCiphertext) {
      try {
        credentials.password = deps.decrypt(row.passwordCiphertext)
      } catch {
        throw off('无法解密已保存的密码：密钥可能已轮换，请在服务器编辑里重新输入密码')
      }
    }
    if (row.identityFile) {
      try {
        credentials.privateKey = readFileSync(row.identityFile)
      } catch {
        throw off(`无法读取私钥文件：${row.identityFile}`)
      }
    }
    if (!credentials.password && !credentials.privateKey)
      throw off('缺少可用凭据（无密码密文且无私钥）')
    return credentials
  }
  const probe = async (row: ServerTargetRow) => {
    const at = Date.now()
    let stdout = ''
    let stderr = ''
    let code: number | null = -1
    let timedOut = false
    if (executor) {
      try {
        const r = await executor.exec(row.id, 'echo __ops_agent_ok__', 15_000)
        stdout = r.stdout
        stderr = r.stderr
        code = r.code
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        stderr = /Unsupported state|authentication|authenticate data|bad decrypt|密文格式非法/i.test(message)
          ? '无法解密已保存的密码：密钥可能已轮换，请在服务器编辑里重新输入密码'
          : message
      }
    } else {
      const r = await execSsh2({
        target: { host: row.address as string, user: row.sshUser, port: row.sshPort },
        credentials: credentialsFor(row),
        command: 'echo __ops_agent_ok__',
        timeoutMs: 15_000,
      })
      stdout = r.stdout
      stderr = r.stderr
      code = r.code
      timedOut = r.timedOut
    }
    const ok = code === 0 && stdout.includes('__ops_agent_ok__')
    const error = ok
      ? null
      : (timedOut ? 'SSH 连接超时' : stderr.trim() || `SSH 退出码 ${code}`).slice(0, 1200)
    db.update(serverTargets)
      .set({ lastTestedAt: sqliteNow(), lastTestOk: ok, lastTestError: error })
      .where(eq(serverTargets.id, row.id))
      .run()
    return {
      ok,
      error,
      output: `${stdout}${stderr}`.trim().slice(0, 2000),
      latency_ms: Date.now() - at,
    }
  }
  const probeAll = async () => {
    const results: Array<{ id: string; alias: string; ok: boolean; error: string | null }> = []
    for (const row of listServerTargets(db).filter((item) => item.enabled && !item.jumpOnly)) {
      try {
        const r = await probe(row)
        results.push({ id: row.id, alias: row.alias, ok: r.ok, error: r.error })
      } catch (e) {
        results.push({
          id: row.id,
          alias: row.alias,
          ok: false,
          error: e instanceof Error ? e.message : '连接测试失败',
        })
      }
    }
    const failed = results.filter((item) => !item.ok).length
    return { results, ok: results.length - failed, failed }
  }

  return {
    'settings.servers': {
      test: (p) => probe(requireServer(text(p?.target_id))),
      connect: (p) => {
        const targetId = text(p?.target_id)
        requireServer(targetId)
        return buildConnectSpec(
          db,
          { decrypt: deps.decrypt },
          {
            targetId,
            linkId: text(p?.link_id) || null,
            launch: p?.launch !== false,
          },
        )
      },
    },
    'settings.servers.test-all': { create: () => probeAll() },
    'settings.servers.recordings': {
      create: (p) => {
        const targetId = requireServer(text(p?.target_id)).id
        try {
          return startInteractionRecording(
            db,
            { targetId, launch: p?.launch !== false },
            { dataDir: deps.dataDir },
          )
        } catch (error) {
          if (error instanceof RpcError) throw error
          throw off(error instanceof Error ? error.message : '开始录制失败')
        }
      },
    },
    'settings.connections': {
      test: async (p) => {
        const id = text(p?.link_id)
        if (!id) throw bad('link_id 不能为空')
        const link = getConnectionLink(db, id)
        if (!link) throw new RpcError('not_found', '连接链路不存在')
        if (!link.enabled) throw new RpcError('conflict', '连接链路已停用')
        const target = getServerTarget(db, link.targetId)
        if (!target) throw new RpcError('not_found', '链路目标服务器不存在')
        const nodeIds = strs(link.nodeIds)
        if (nodeIds.length === 0) return { ...(await probe(target)), connection: link }

        const hops: string[] = []
        for (const nodeId of nodeIds) {
          const node = getAccessNode(db, nodeId)
          if (!node || !node.enabled) throw new RpcError('conflict', '连接链路引用的接入节点不可用')
          if (node.kind === 'bastion') {
            throw off('堡垒机链路的连通性测试需要交互式会话，暂未接入')
          }
          if (node.passwordCiphertext || node.otpCredentialId) {
            throw off('带密码或动态口令的跳板链路测试需要交互式会话，暂未接入')
          }
          if (!node.address)
            throw new RpcError('invalid_argument', `接入节点 ${node.name} 缺少地址`)
          const port = node.sshPort && node.sshPort !== 22 ? `:${node.sshPort}` : ''
          hops.push(`${node.sshUser ? `${node.sshUser}@` : ''}${node.address}${port}`)
        }
        if (!target.address) throw new RpcError('invalid_argument', '链路目标服务器缺少地址')
        const at = Date.now()
        const result = await execSshCommand({
          target: {
            host: target.address,
            user: target.sshUser,
            port: target.sshPort,
            identityFile: target.identityFile,
            proxyJump: hops.join(','),
          },
          command: 'echo __ops_agent_ok__',
          timeoutMs: 15_000,
        })
        const ok = result.code === 0 && result.stdout.includes('__ops_agent_ok__')
        const error = ok
          ? null
          : (result.code === null
              ? 'SSH 链路超时'
              : result.stderr.trim() || `SSH 退出码 ${result.code}`
            ).slice(0, 1200)
        return {
          ok,
          error,
          output: `${result.stdout}${result.stderr}`.trim().slice(0, 2000),
          latency_ms: Date.now() - at,
          connection: link,
        }
      },
    },
    'settings.command-policy': {
      test: (p) => {
        const args: Record<string, unknown> = {
          ...((p?.arguments as Record<string, unknown> | undefined) ?? {}),
        }
        if (p?.command) args.command ??= p.command
        if (p?.service) args.service ??= p.service
        if (p?.host) args.host ??= p.host
        const command = text(args.command)
        if (!command) throw bad('command 不能为空')
        const tool = text(p?.tool) || 'run_command'
        const host = text(args.host) || null
        const permissionMode = text(p?.mode) || 'auto'
        const snapshot = getCommandPolicySnapshot(db)
        const rules = snapshot.rules as unknown as PolicyRule[]
        const run = (enforcement: string) =>
          decideCommandPolicy({
            command,
            tool,
            host,
            permissionMode,
            snapshot: { ...snapshot, enforcement, rules },
          })
        const event = (enforcement: string) =>
          commandPolicyEventView(run(enforcement), {
            tool,
            host,
            enforcement,
            revision: snapshot.revision,
          })
        return {
          decision: event(snapshot.enforcement),
          enforced: event('enforce'),
          policy_revision: snapshot.revision,
          parser_version: PARSER_VERSION,
          executed: false,
        }
      },
    },
    'settings.custom-tools': {
      test: async (p) => {
        const tool = getCustomTool(db, text(p?.tool_id) || text(p?.id))
        if (!tool) throw new RpcError('not_found', '自定义工具不存在')
        if (!tool.readOnly || tool.method !== 'GET')
          return { ok: false, error: '测试仅支持只读 GET 工具；写操作请通过智能体审批后执行' }
        let url: URL
        try {
          url = new URL(tool.url)
        } catch {
          throw bad('工具 URL 不合法')
        }
        const host = url.hostname.toLowerCase()
        const allowed = strs(tool.allowedHosts).map((item) => item.toLowerCase())
        if (
          allowed.length > 0 &&
          !allowed.some(
            (item) => item === host || (item.startsWith('*.') && host.endsWith(item.slice(1))),
          )
        )
          throw new RpcError('conflict', `目标主机 ${host} 不在 allowed_hosts 内`)
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
          throw bad('工具 URL 仅支持 http/https')
        if (!(await isPublicHost(host)))
          throw new RpcError('conflict', `拒绝访问内网或元数据地址：${host}`)
        const at = Date.now()
        try {
          const res = await fetch(url, {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(Math.max(1, tool.timeoutSeconds ?? 15) * 1000),
          })
          return {
            ok: res.ok,
            status: res.status,
            output: (await res.text()).slice(0, 4000),
            latency_ms: Date.now() - at,
            error: res.ok ? null : `HTTP ${res.status}`,
          }
        } catch (e) {
          return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) }
        }
      },
    },
    'settings.ssh-config': {
      import: (p) => {
        const aliases = [...new Set(strs(p?.aliases))]
        if (aliases.length === 0) throw bad('请选择要导入的 SSH 主机')
        if (aliases.length > 100) throw bad('一次最多导入 100 台主机')
        let hosts: ReturnType<typeof parseSshConfig>
        try {
          hosts = parseSshConfig(readFileSync(sshConfigPath(), 'utf8'))
        } catch {
          throw bad(`无法读取 SSH 配置：${sshConfigPath()}`)
        }
        const byAlias = new Map(hosts.map((host) => [host.alias, host]))
        const existing = new Set(listServerTargets(db).map((row) => row.alias))
        const group = text(p?.group_name).slice(0, 100) || null
        const created: string[] = []
        const skips: Array<{ alias: string; reason: string }> = []
        for (const alias of aliases) {
          const host = byAlias.get(alias)
          if (!host) skips.push({ alias, reason: 'SSH 配置中未找到该别名' })
          else if (existing.has(alias)) skips.push({ alias, reason: '该别名已接入' })
          else {
            createServerTarget(db, {
              alias,
              name: alias,
              groupName: group,
              configAlias: alias,
              description: `SSH 配置导入 · ${host.hostname ?? alias}:${host.port}`,
              address: host.hostname,
              sshUser: host.user,
              sshPort: host.port,
              identityFile: host.identityFile,
              authMethod: host.identityFile ? 'key' : 'agent',
            })
            existing.add(alias)
            created.push(alias)
          }
        }
        return { imported: created.length, skipped: skips.length, created, skipped_hosts: skips }
      },
    },
    'settings.otp-credentials': {
      import: (p) => {
        const uris = strs(p?.uris ?? p?.entries)
        if (uris.length === 0) throw bad('uris 不能为空')
        try {
          return createSettingsOtpService(db, deps).importUris(uris)
        } catch (e) {
          throw bad(e instanceof Error ? e.message : '动态口令导入失败')
        }
      },
    },
    'settings.interaction-recordings': {
      get: (p) => {
        const safe = (text(p?.recording_id) || text(p?.id)).replace(/[^A-Za-z0-9._-]/g, '')
        if (!safe) throw bad('recording_id 不能为空或含非法字符')
        const base = process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
        let raw: string
        try {
          raw = readFileSync(join(base, 'interaction-recordings', `${safe}.json`), 'utf8')
        } catch {
          throw new RpcError('not_found', '录制不存在或尚未开始')
        }
        try {
          const payload = JSON.parse(raw) as Record<string, unknown>
          if (payload.status === 'recording')
            payload.stale = Date.now() - Date.parse(String(payload.updated_at)) > 180_000
          return payload
        } catch {
          throw bad('录制文件无法读取')
        }
      },
    },
    'settings.local.pick-folder': {
      create: () => {
        throw off('需要桌面宿主对话框')
      },
    },
  }
}
