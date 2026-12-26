import { createHash } from 'node:crypto'
import type { ToolExecution } from '@ops-agent/core-agent'
import {
  appendRunEvent,
  getRun,
  getSession,
  listServerTargets,
  loadExtensionPayload,
  saveExtensionPayload,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { diagnosticHostAllowed, diagnosticHostIdentityDigest } from './diagnostic-scope'
import { findHostTarget, selectedHostScopes, sshConfigAddress } from './host-scope'

const REMOTE_CHECKS = new Set([
  'check_service_status',
  'run_diagnostic',
  'check_disk_usage',
  'list_running_services',
  'run_command',
  'run_shell',
])
const DIAGNOSTIC_CHECKS = new Set([
  'network_probe',
  'ssh_probe',
  'cloud_read',
  'read_connection_config',
])
const NAMESPACE = 'ops.diagnostic_context'
const hash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
function payload(content: string): Record<string, unknown> {
  try {
    return record(JSON.parse(content))
  } catch {
    return {}
  }
}
function output(result: ToolExecution): string {
  const data = payload(result.content)
  if (!Object.keys(data).length) return result.content.trim() === 'null' ? '' : result.content
  return [data.stdout, data.stderr, data.output, data.content]
    .filter((item) => typeof item === 'string')
    .join('\n')
}
function missingCommands(text: string): string[] {
  const commands: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^工具执行出错：/, '')
      .replace(/^命令失败[（(]-?\d+[）)]\s*[：:]\s*/, '')
    const missing =
      /^(?:(?:\/?[\w/.-]*(?:bash|sh|zsh)|sudo):\s*(?:line \d+:\s*|\d+:\s*)?)?([\w/.-]+):\s*command not found\s*$/i.exec(
        line.trim(),
      ) ??
      /^(?:timeout|sudo):\s*failed to run command\s+[‘'"`]([^‘’'"`]+)[’'"`]:\s*No such file or directory\s*$/i.exec(
        line.trim(),
      ) ??
      /^sudo:\s*([\w/.-]+):\s*command not found\s*$/i.exec(line.trim())
    if (missing) commands.push(missing[1]!.split('/').at(-1)!)
  }
  return commands
}
function requiresExecution(question: string): boolean {
  return /(?:^|[，。；;\n])\s*(?:请|帮我|替我|直接|然后|随后|顺便|并)?\s*(?:修复|重启|修改|删除|安装|部署|迁移)|(?:帮我|替我|请|然后|随后|顺便|并)\s*(?:修复|重启|修改|删除|安装|部署|迁移)|\b(?:repair|fix|restart|reboot|install|deploy)\b/i.test(
    question,
  )
}
function succeeded(result: ToolExecution, data: Record<string, unknown>): boolean {
  return (
    result.executed !== false &&
    data.executed !== false &&
    data.complete !== false &&
    !result.isError &&
    data.ok !== false &&
    ![
      'partial',
      'no_data',
      'invalid_output',
      'timeout',
      'refused',
      'unsupported',
      'missing_config',
      'auth_error',
      'transport_error',
      'dns_error',
      'failed',
      'error',
      'invalid_arguments',
      'host_key_error',
      'output_limit',
      'config_changed',
      'connection_timeout',
      'connection_failed',
    ].includes(String(data.status)) &&
    ![data.code, data.exit_code].some((code) => typeof code === 'number' && code !== 0) &&
    result.content.trim() !== 'null'
  )
}

// Only bounded, read-only queries participate; changing counters must remain executable.
function checks(name: string, args: Record<string, unknown>): string[] {
  if (!REMOTE_CHECKS.has(name) && !DIAGNOSTIC_CHECKS.has(name)) return []
  const command = String(args.command ?? '').trim()
  if (!command) {
    const stable = Object.fromEntries(
      Object.entries(args)
        .sort(([left], [right]) => left.localeCompare(right))
        .filter(
          ([key]) =>
            ![
              'host',
              'target',
              'source_host',
              'jump_host',
              'jump_hosts',
              'timeout_seconds',
              'max_output_chars',
            ].includes(key),
        ),
    )
    if (Array.isArray(stable.ports)) stable.ports = [...stable.ports].sort()
    return [`${name}:${JSON.stringify(stable)}`]
  }
  if (
    /\b(before|after|counter|counters)\b|计数|前后|\bwc\s|iptables\b[^;\n]*\s-[a-z]*v|--verbose|\b(?:sleep|watch)\s/i.test(
      command,
    )
  )
    return []
  if (/[`]|\$\(|>(?!&[12]|\s*\/dev\/null)/.test(command)) return []
  const segments = command.split(/\s*(?:;|&&|\|\||\n|\|)\s*/).filter(Boolean)
  const result: string[] = []
  for (let segment of segments) {
    segment = segment
      .replace(/\s*2>&1/g, '')
      .replace(/\s*>\s*\/dev\/null/g, '')
      .trim()
    for (let i = 0; i < 3; i++)
      segment = segment.replace(/^(?:sudo\s+(?:-n\s+)?|timeout\s+[\d.]+[smh]?\s+)/, '')
    if (/^journalctl\b/.test(segment))
      segment = segment.replace(/\s+(?:-n\s*\d+|--lines(?:=|\s+)\d+)\b/g, '')
    if (/^(?:echo|printf|head|tail)\b/.test(segment)) continue
    if (
      !/^(?:ufw\s+(?:status|show)|(?:ip6?tables)\s+(?:-[a-zA-Z]*[LS]|--list)|nft\s+list|firewall-cmd\s+--(?:list|state|get)|fail2ban-client\s+status|systemctl\s+(?:status|show|is-active|list-)|journalctl\b|ss\b|netstat\b|ps\b|pgrep\b|tcpdump\b|nc\b|ping\b|traceroute\b|mtr\b|df\b|free\b|uptime\b|uname\b|grep\b|rg\b|cat\b)/.test(
        segment,
      )
    )
      return []
    result.push(segment.replace(/\s+/g, ' ').replace(/\s+--no-pager\b/g, ''))
  }
  return [...new Set(result)]
}

interface Facts {
  target_key: string
  local_tcp22_negative?: boolean
  alternative_tcp22_open?: string[]
  ssh_succeeded?: boolean
  firewall?: boolean
  panel?: boolean
  cloud?: boolean
  cloud_resource_ids?: string[]
}
interface Context extends Record<string, unknown> {
  checks?: Record<string, number>
  failed_checks?: Record<string, string>
  unsupported?: Record<string, string[]>
  connection_failures?: Record<string, { until: number; error: string }>
  scope_targets?: Record<string, string>
  target_facts?: Facts
  no_new_evidence?: number
}

export function createDiagnosticRuntime(db: OpsDatabase) {
  const load = (runId: string): Context =>
    loadExtensionPayload(db, 'runs', runId, NAMESPACE) as Context
  const hostKey = (host: string): string => {
    if (!host || host.toLowerCase() === 'local') return 'local'
    const targets = listServerTargets(db)
    const resolved = findHostTarget(targets, host, { addressForAlias: sshConfigAddress })
    const target = targets.find((item) => item.id === resolved?.id)
    return target
      ? `${target.id}:${diagnosticHostIdentityDigest(target, targets)}:${sshConfigAddress(target.configAlias || target.alias) ?? target.address ?? ''}`
      : host.toLowerCase()
  }
  const scopeKey = (args: Record<string, unknown>): string =>
    hash([
      hostKey(String(args.host ?? args.target ?? args.profile ?? '')),
      hostKey(String(args.source_host ?? 'local')),
      (Array.isArray(args.jump_hosts)
        ? args.jump_hosts
        : args.jump_host
          ? [args.jump_host]
          : []
      ).map((host) => hostKey(String(host))),
    ])
  const primary = (runId: string) => {
    const run = getRun(db, runId)
    if (!run) return null
    const targets = listServerTargets(db)
    const selected = selectedHostScopes(getSession(db, run.sessionId)?.projectAliases)
    const first = selected[0] ? findHostTarget(targets, selected[0]) : null
    const question = run.question.trim().split(/\n\s*\n/)[0] ?? run.question
    const words = question
      .toLowerCase()
      .split(/[^a-z0-9_.:-]+/)
      .filter(Boolean)
    for (const word of words) {
      const found = findHostTarget(targets, word, { addressForAlias: sshConfigAddress })
      if (found) return targets.find((item) => item.id === found.id) ?? null
    }
    // Chinese questions commonly place an alias directly next to SSH/连接.
    return (
      targets
        .sort((a, b) => b.alias.length - a.alias.length)
        .find((target) =>
          [
            target.alias,
            target.address,
            target.configAlias,
            sshConfigAddress(target.configAlias || target.alias),
          ].some((value) => value && question.toLowerCase().includes(value.toLowerCase())),
        ) ?? (first ? (targets.find((item) => item.id === first.id) ?? null) : null)
    )
  }
  const multipleTargets = (runId: string): boolean => {
    const question = (getRun(db, runId)?.question ?? '').trim().split(/\n\s*\n/)[0] ?? ''
    if (
      !/比较|对比|分别|各自|和|与|及|、|compare|comparison|\band\b|\bversus\b|\bvs\b/i.test(
        question,
      )
    )
      return false
    const mentioned = listServerTargets(db).filter((target) =>
      [
        target.id,
        target.alias,
        target.address,
        target.configAlias,
        sshConfigAddress(target.configAlias || target.alias),
      ].some((value) => {
        if (!value) return false
        const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return new RegExp(`(?:^|[^a-z0-9_.:-])${escaped}(?=$|[^a-z0-9_.:-])`, 'i').test(question)
      }),
    )
    return new Set(mentioned.map((target) => target.id)).size > 1
  }
  const allowedSource = (runId: string, host: string): boolean => {
    const run = getRun(db, runId)
    if (!run) return false
    const targets = listServerTargets(db)
    const resolved = findHostTarget(targets, host)
    if (!resolved || !targets.find((item) => item.id === resolved.id)?.enabled) return false
    const selected = selectedHostScopes(getSession(db, run.sessionId)?.projectAliases)
    return (
      selected.some((value) => hostKey(value) === hostKey(host)) ||
      diagnosticHostAllowed(db, runId, host)
    )
  }
  const connectionQuestion = (question: string): boolean =>
    !requiresExecution(question) &&
    !/抓包|tcpdump|conntrack|计数实验|(?:验证|确认|确定).*SYN/i.test(question) &&
    /ssh|sshd|22\s*(?:端口|port)/i.test(question) &&
    /连不上|连接不了|无法连通|无法连接|不能连接|连接失败|连接超时|超时|不可达|无法登录|登不上|(?:cannot|can't|unable to|failed to)\s+(?:connect|login|log in)|connection\s+(?:timeout|timed out|refused|fail)|ssh\s+(?:timeout|timed out|refused)|unreachable/i.test(
      question,
    ) &&
    !/安全基线|安全审计|加固|security\s+(?:baseline|audit)|windows|k8s|kubernetes|多主机|多台|两台|几台|多服务器|多个(?:主机|服务器)|multi.host|对比.*(?:主机|服务器)|(?:主机|服务器).*对比|(?:compare|comparison).*\b(?:hosts|servers)\b/i.test(
      question,
    )

  const runtime = {
    normalizeResult(
      name: string,
      args: Record<string, unknown>,
      result: ToolExecution,
    ): ToolExecution {
      if (!REMOTE_CHECKS.has(name) && name !== 'workspace_shell') return result
      if (result.executed === false) return result
      const text = output(result)
      const data = payload(result.content)
      const invoked = String(args.command ?? '')
        .split(/[;|\n]/)
        .map((segment) => {
          let command = segment.trim()
          for (let i = 0; i < 3; i++)
            command = command.replace(/^(?:sudo\s+(?:-n\s+)?|timeout\s+[\d.]+[smh]?\s+)/, '')
          return command.split(/\s+/)[0]?.split('/').at(-1)
        })
      if (missingCommands(text).some((command) => invoked.includes(command)))
        return { ...result, isError: true, errorCode: 'capability_unsupported' }
      const permission =
        /^(?:sudo:\s*(?:a password is required|.*not allowed.*|.*not in the sudoers.*)|(?:[\w/.-]+:\s*)?(?:Permission denied|Operation not permitted)|[\w/.-]+(?:\s+v[\w(). -]+)?:.*(?:Permission denied|Operation not permitted)(?:\s*\((?:you must be root|are you root\??)\))?)\s*$/im.test(
          text,
        )
      const outerFailure =
        /^(?:工具执行出错：)?命令失败[（(](?!-1[）)])-?\d+[）)]/m.test(text) ||
        [data.code, data.exit_code].some((code) => typeof code === 'number' && code > 0)
      if (permission || outerFailure)
        return { ...result, isError: true, errorCode: 'command_failed' }
      return result
    },
    before(
      runId: string | null,
      name: string,
      args: Record<string, unknown>,
    ): ToolExecution | null {
      if (
        !runId ||
        !getRun(db, runId) ||
        (!REMOTE_CHECKS.has(name) && !DIAGNOSTIC_CHECKS.has(name))
      )
        return null
      const context = load(runId)
      const key = scopeKey(args)
      const failure = REMOTE_CHECKS.has(name) ? context.connection_failures?.[key] : undefined
      const semantic = checks(name, args)
      let code = ''
      let previousError = ''
      if (failure && Date.now() < failure.until) {
        code = 'connection_short_circuit'
        previousError = failure.error
      } else if (semantic.length && !requiresExecution(getRun(db, runId)!.question)) {
        const unsupported = context.unsupported?.[key] ?? []
        const failed = context.failed_checks ?? {}
        const counts = context.checks ?? {}
        if (
          semantic.every(
            (check) => unsupported.includes(check.split(/[ :]/)[0]!) || failed[`${key}:${check}`],
          )
        ) {
          code = 'capability_short_circuit'
        } else if (
          semantic.every(
            (check) =>
              (counts[`${key}:${check}`] ?? 0) >= 2 ||
              unsupported.includes(check.split(/[ :]/)[0]!),
          )
        ) {
          code = 'semantic_repeat_short_circuit'
        }
      }
      if (!code) return null
      return {
        isError: true,
        executed: false,
        errorCode: code,
        content: JSON.stringify({
          executed: false,
          ok: false,
          error_code: code,
          complete: false,
          target: String(args.host ?? args.target ?? ''),
          summary:
            code === 'connection_short_circuit'
              ? '同一来源、目标和身份的连接刚失败，本次检查未执行。请切换云控制面或已授权来源，不要连续重试连接。'
              : '同一来源、目标和身份的检查已重复或能力已失败，本次未执行；仅使用已有证据，不扩大检查范围。',
          ...(previousError ? { previous_error: previousError } : {}),
        }),
      }
    },
    after(
      runId: string | null,
      name: string,
      args: Record<string, unknown>,
      raw: ToolExecution,
    ): void {
      if (
        !runId ||
        !getRun(db, runId) ||
        (!REMOTE_CHECKS.has(name) && !DIAGNOSTIC_CHECKS.has(name))
      )
        return
      const result = runtime.normalizeResult(name, args, raw)
      const data = payload(result.content)
      const context = load(runId)
      const key = scopeKey(args)
      const host = String(args.host ?? data.target ?? args.target ?? '')
      const code = String(result.errorCode ?? data.error_code ?? data.status ?? '')
      const executed = result.executed !== false && data.executed !== false
      if (
        executed &&
        result.isError &&
        (/^(?:connection_(?:timeout|failed|error)|authentication_failed|auth_error|transport_error|dns_error)$/.test(
          code,
        ) ||
          /^命令失败（-1）|^ssh:.*(?:连接超时|connect.*timed out)/im.test(result.content)) &&
        host
      ) {
        context.connection_failures = {
          ...context.connection_failures,
          [key]: { until: Date.now() + 30_000, error: code || 'transport_failure' },
        }
      }
      const semantic = checks(name, args)
      const missing =
        result.errorCode === 'capability_unsupported' ? missingCommands(output(result)) : []
      const unsupported = [
        ...missing,
        ...(DIAGNOSTIC_CHECKS.has(name) && /^(?:unsupported|missing_config)$/.test(code)
          ? [name]
          : []),
      ]
      if (unsupported.length)
        context.unsupported = {
          ...context.unsupported,
          [key]: [...new Set([...(context.unsupported?.[key] ?? []), ...unsupported])],
        }
      if (semantic.length) {
        if (executed) {
          context.checks = { ...context.checks }
          for (const check of semantic)
            context.checks[`${key}:${check}`] = (context.checks[`${key}:${check}`] ?? 0) + 1
        }
        if (
          result.isError &&
          !missing.length &&
          semantic.length === 1 &&
          (code === 'command_failed' ||
            /^(?:unsupported|missing_config|capability_unsupported)$/.test(code))
        ) {
          context.failed_checks = { ...context.failed_checks }
          for (const check of semantic) context.failed_checks[`${key}:${check}`] = code
        }
      }
      const target = primary(runId)
      if (target) {
        const targetKey = hostKey(target.id)
        context.scope_targets = {
          ...context.scope_targets,
          [key]: hostKey(String(args.host ?? args.target ?? args.profile ?? '')),
        }
        const facts: Facts =
          context.target_facts?.target_key === targetKey
            ? { ...context.target_facts }
            : { target_key: targetKey }
        const priorFacts = hash(facts)
        const matches =
          hostKey(String(args.host ?? args.target ?? '')) === targetKey &&
          (!data.target || hostKey(String(data.target)) === targetKey)
        const details = record(data.data)
        if (matches && executed && name === 'network_probe' && data.executed === true) {
          const ports = Array.isArray(details.ports)
            ? details.ports
            : Array.isArray(data.ports)
              ? data.ports
              : []
          const port22 = ports.map(record).find((port) => port.port === 22)
          const source = String(args.source_host ?? 'local')
          const correctSource = !data.source || hostKey(String(data.source)) === hostKey(source)
          const correctAddress = !details.address || hostKey(String(details.address)) === targetKey
          const probes22 = Array.isArray(args.ports) && args.ports.includes(22)
          if (correctSource && correctAddress && (port22 || probes22)) {
            if (source === 'local') {
              facts.local_tcp22_negative =
                data.status !== 'partial' && ['timeout', 'refused'].includes(String(port22?.status))
            } else {
              const sourceKey = hostKey(source)
              facts.alternative_tcp22_open = (facts.alternative_tcp22_open ?? []).filter(
                (item) => item !== sourceKey,
              )
              if (
                sourceKey !== targetKey &&
                allowedSource(runId, source) &&
                data.complete !== false &&
                data.status !== 'partial' &&
                port22?.status === 'open'
              )
                facts.alternative_tcp22_open.push(sourceKey)
            }
          }
        }
        if (
          matches &&
          executed &&
          name === 'ssh_probe' &&
          data.executed === true &&
          data.source === 'local'
        ) {
          facts.ssh_succeeded = succeeded(result, data) && data.status === 'succeeded'
        }
        if (matches && succeeded(result, data)) {
          const text = output(result).trim()
          if (['run_command', 'run_shell'].includes(name) && text && text !== '(无输出)') {
            facts.ssh_succeeded = true
            const command = String(args.command ?? '')
            if (
              /(?:ufw\s+(?:status|show)|ip6?tables\s+[^;\n]*(?:-[a-zA-Z]*[LS]|--list)|nft\s+list|firewall-cmd\s+--(?:list|state)|fail2ban-client\s+status)/i.test(
                command,
              ) &&
              /Status:\s*(?:active|inactive)|\bChain\s|\btable\s+(?:ip|inet|ip6)|policy\s+(?:ACCEPT|DROP)|target\s+prot|(?:^|\n)-[PA]\s|Status for the jail|(?:^|\n)(?:public|trusted|running)\b/i.test(
                text,
              ) &&
              !/\b(?:ufw\s+(?:enable|disable|reset|delete|allow|deny)|ip6?tables\s+-[AFIDXZ]|nft\s+(?:add|delete|flush)|firewall-cmd\s+--(?:add|remove|reload))\b/i.test(
                command,
              )
            )
              facts.firewall = true
            if (
              /(?:systemctl\s+(?:status|show|is-active|list-units|list-unit-files)\b|(?:ps|pgrep|ss|netstat)\b)/i.test(
                command,
              ) &&
              /1panel/i.test(text) &&
              !/LoadState=not-found|Loaded:\s*not-found|Unit\s+1panel[^\n]*could not be found/i.test(
                text,
              ) &&
              /Loaded:|Active:|MainPID=|ActiveState=|LISTEN|\/\S*1panel|\b\d+\s+.*1panel|1panel(?:-(?:core|agent))?\.service\s+.*(?:loaded|active|running|enabled|disabled|failed|inactive)/i.test(
                text,
              )
            )
              facts.panel = true
          }
        }
        if (
          name === 'cloud_read' &&
          executed &&
          succeeded(result, data) &&
          data.executed === true &&
          data.status === 'succeeded' &&
          data.data
        ) {
          const values: string[] = []
          const fields: string[] = []
          const collect = (value: unknown, depth = 0): void => {
            if (depth > 15) return
            if (typeof value === 'string') values.push(value.toLowerCase())
            else if (value && typeof value === 'object') {
              fields.push(...Object.keys(value))
              for (const item of Object.values(value)) collect(item, depth + 1)
            }
          }
          const cloudData = 'result' in details ? details.result : data.data
          if (cloudData && typeof cloudData === 'object') collect(cloudData)
          const addresses = [
            target.alias,
            target.address,
            target.configAlias,
            sshConfigAddress(target.configAlias || target.alias),
          ]
            .filter(Boolean)
            .map((item) => item!.toLowerCase())
          const linked =
            values.some((value) => addresses.includes(value)) ||
            Boolean(
              args.resource_id &&
              facts.cloud_resource_ids?.includes(String(args.resource_id).toLowerCase()),
            )
          const substantive =
            values.some((value) => value.startsWith('ocid1.')) ||
            fields.some((field) =>
              /^(?:public-ip|private-ip|lifecycle-state|ingress-security-rules|egress-security-rules|aggregated-datapoints)$/.test(
                field,
              ),
            )
          if (linked && substantive) {
            facts.cloud = true
            facts.cloud_resource_ids = [
              ...new Set([
                ...(facts.cloud_resource_ids ?? []),
                ...values.filter((value) => value.startsWith('ocid1.')),
              ]),
            ].slice(-100)
          }
        }
        context.target_facts = facts
        context.no_new_evidence =
          priorFacts === hash(facts) ? (context.no_new_evidence ?? 0) + 1 : 0
      }
      const stage =
        name === 'read_connection_config'
          ? 'bootstrap'
          : name === 'cloud_read'
            ? 'cloud_check'
            : name === 'network_probe'
              ? args.source_host && args.source_host !== 'local'
                ? 'source_compare'
                : 'local_probe'
              : name === 'ssh_probe'
                ? 'host_verify'
                : null
      if (stage) {
        const previousStage = context.stage
        context.stage = stage
        context.observations = [
          ...(Array.isArray(context.observations) ? context.observations : []),
          {
            tool: name,
            target: host || String(args.target ?? ''),
            source: String(args.source_host ?? 'local'),
            profile: String(args.profile ?? ''),
            status: code || (result.isError ? 'error' : 'observed'),
            complete: data.complete === true,
            observed_at: data.observed_at ?? new Date().toISOString(),
          },
        ].slice(-20)
        saveExtensionPayload(db, 'runs', runId, NAMESPACE, context)
        if (previousStage !== stage) appendRunEvent(db, runId, 'diagnostic_phase', { stage })
      } else saveExtensionPayload(db, 'runs', runId, NAMESPACE, context)
    },
    completionHint(runId: string): string | undefined {
      const run = getRun(db, runId)
      if (!run || !connectionQuestion(run.question) || multipleTargets(runId)) return undefined
      const target = primary(runId)
      const context = load(runId)
      const facts = context.target_facts
      if (!target || !facts || facts.target_key !== hostKey(target.id)) return undefined
      const sources = listServerTargets(db)
        .filter((item) => allowedSource(runId, item.alias))
        .map((item) => hostKey(item.id))
      if (
        !facts.local_tcp22_negative ||
        !facts.alternative_tcp22_open?.some((source) => sources.includes(source))
      )
        return undefined
      const needsPanel = /1panel/i.test(run.question)
      const needsCloud = /\bOCI\b|oracle|甲骨文/i.test(run.question)
      const missing = [
        !facts.ssh_succeeded && 'SSH身份',
        !facts.firewall && '主机防火墙',
        needsPanel && !facts.panel && '1panel',
        needsCloud && !facts.cloud && 'OCI',
      ].filter(Boolean)
      if (!missing.length)
        return `SSH连接诊断证据已闭环（目标 ${target.alias}）。停止调用工具，仅总结已有证据：本机TCP22负向观测、已授权替代来源22开放、目标身份及必要主机/云侧查询；解释来源路径差异。未知必须明确标为未知，不编造具体丢包节点、干扰机制或未执行检查。`
      const targetScopes = Object.entries(context.scope_targets ?? {})
        .filter(([, value]) => value === facts.target_key)
        .map(([key]) => key)
      const failed = Object.keys(context.failed_checks ?? {}).filter((key) =>
        targetScopes.some((scope) => key.startsWith(`${scope}:`)),
      )
      const unsupported = targetScopes.flatMap((scope) => context.unsupported?.[scope] ?? [])
      const criticalGap = missing.some((item) =>
        item === '主机防火墙'
          ? [...failed, ...unsupported].some((check) =>
              /ufw|iptables|ip6tables|nft|firewall|fail2ban/.test(check),
            )
          : item === '1panel'
            ? failed.some((check) => /1panel/.test(check))
            : item === 'SSH身份'
              ? failed.some((check) => /ssh_probe/.test(check))
              : failed.some((check) => /cloud_read/.test(check)),
      )
      if (criticalGap && (context.no_new_evidence ?? 0) >= 3)
        return `SSH连接诊断存在关键能力缺口（${missing.join('、')}），连续至少3次未增加必要证据。停止调用工具，不扩大检查范围；仅对 ${target.alias} 的已观测来源路径差异给受限结论，缺失层保持未知，不编造主机/云状态或具体丢包节点。`
      return undefined
    },
  }
  return runtime
}
