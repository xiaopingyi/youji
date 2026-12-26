import { createHash, randomUUID } from 'node:crypto'

import builtinRules from '../../../../../contracts/builtin-rules.json'
import {
  checkRules,
  findingInstances,
  listExceptions,
  opsJobs,
  projectResources,
  recordResult,
  resolveMissingFindings,
  upsertFinding,
  type CheckRuleRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { and, asc, eq, isNull, or } from 'drizzle-orm'

import { redactText as redact } from './redaction'
import { DEPLOY_COMMAND, parseDeployOutput, recordDeployFacts } from './ops-deploy-collect'
import { recordFactsFromContext, refreshServerWikiPage } from './ops-wiki-refresh'
import { getOpsJob, type OpsJobRow, type OpsJobView } from './ops-jobs-view'
import { writeFailedObservationBatch } from './ops-observation-write'
import type { RemoteToolExecutor } from './remote-executor'

/**
 * 巡检执行器：一次 SSH 采集 → 32 类确定性检查 → 结果/隐患/例外落库。
 * 命令、解析与判定口径对齐 backend/src/ops_agent/ops/checks.py，不使用模型。
 */

export const CHECK_TIMEOUT_SECONDS = 60
const MAX_EVIDENCE_CHARS = 4000

export const CHECK_COMMAND = `
printf '__OPS_CHECK_ID__\\n'; id -u 2>/dev/null; uname -r 2>/dev/null; head -5 /etc/os-release 2>/dev/null
printf '__OPS_CHECK_UPTIME__\\n'; cat /proc/uptime 2>/dev/null
printf '__OPS_CHECK_SSH__\\n'; grep -Eis '^[[:space:]]*(PermitRootLogin|PasswordAuthentication|PermitEmptyPasswords|PubkeyAuthentication|X11Forwarding|Port)[[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null | awk 'NR<=40{print} END{if (NR>40) print "__OPS_CHECK_TRUNC_SSH__"}'
printf '__OPS_CHECK_EMPTY_PW__\\n'; awk -F: '($2==""){print $1}' /etc/shadow 2>/dev/null | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_EMPTY_PW__"}'
printf '__OPS_CHECK_PERMS__\\n'; stat -c '%a %U %G %n' /etc/passwd /etc/group /etc/shadow /etc/gshadow /etc/sudoers 2>/dev/null
printf '__OPS_CHECK_SUDOERS__\\n'; s1=$(grep -HsE '^[^#].*NOPASSWD' /etc/sudoers 2>/dev/null); c1=$?; s2=''; c2=1; if [ -d /etc/sudoers.d ]; then s2=$(grep -RhsE '^[^#].*NOPASSWD' /etc/sudoers.d 2>/dev/null); c2=$?; fi; printf '%s\\n%s\\n' "$s1" "$s2" | sed '/^$/d' | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_SUDOERS__"}'; if [ "$c1" -gt 1 ] || [ "$c2" -gt 1 ]; then printf '__OPS_CHECK_SUDOERS_STATUS__\\nerror\\n'; else printf '__OPS_CHECK_SUDOERS_STATUS__\\nok\\n'; fi
printf '__OPS_CHECK_AUTHKEYS__\\n'; find /root /home -maxdepth 4 -name authorized_keys -printf '%m %u %p\\n' 2>/dev/null | awk 'NR<=40{print} END{if (NR>40) print "__OPS_CHECK_TRUNC_AUTHKEYS__"}'
printf '__OPS_CHECK_CRON_PERMS__\\n'; find /etc/cron.d /etc/cron.daily /etc/cron.hourly /etc/cron.weekly /etc/cron.monthly /var/spool/cron -maxdepth 2 -type f -printf '%m %u %p\\n' 2>/dev/null | awk 'NR<=60{print} END{if (NR>60) print "__OPS_CHECK_TRUNC_CRON_PERMS__"}'
printf '__OPS_CHECK_WORLD_WRITABLE__\\n'; find / -xdev -maxdepth 1 -type d -perm -0002 -printf '%m %p\\n' 2>/dev/null | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_WORLD_WRITABLE__"}'
printf '__OPS_CHECK_SUID__\\n'; timeout 8 find /tmp /var/tmp /dev/shm /home -xdev -type f -perm -4000 -printf '%m %u %p\\n' 2>/dev/null | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_SUID__"}'
printf '__OPS_CHECK_PORTS__\\n'; ss -tulnH 2>/dev/null | awk 'NR<=200{print} END{if (NR>200) print "__OPS_CHECK_TRUNC_PORTS__"}'
printf '__OPS_CHECK_SYSCTL__\\n'; for k in net.ipv4.ip_forward net.ipv4.conf.all.accept_redirects net.ipv4.tcp_syncookies kernel.randomize_va_space; do printf '%s=' "$k"; sysctl -n "$k" 2>/dev/null; done
printf '__OPS_CHECK_FIREWALL__\\n'; printf 'firewalld='; systemctl is-active firewalld 2>/dev/null; printf 'ufw='; systemctl is-active ufw 2>/dev/null; printf 'iptables='; iptables -S 2>/dev/null | head -1
printf '__OPS_CHECK_SELINUX__\\n'; getenforce 2>/dev/null; grep -E '^SELINUX=' /etc/selinux/config 2>/dev/null
printf '__OPS_CHECK_SERVICES__\\n'; printf 'auditd='; systemctl is-active auditd 2>/dev/null; printf 'fail2ban='; systemctl is-active fail2ban 2>/dev/null; printf 'chronyd='; systemctl is-active chronyd 2>/dev/null; printf 'ntpd='; systemctl is-active ntpd 2>/dev/null
printf '__OPS_CHECK_NTP__\\n'; timedatectl show -p NTPSynchronized --value 2>/dev/null
printf '__OPS_CHECK_DISK__\\n'; df -PkT 2>/dev/null | awk 'NR<=50{print} END{if (NR>50) print "__OPS_CHECK_TRUNC_DISK__"}'
printf '__OPS_CHECK_INODE__\\n'; df -iP 2>/dev/null | awk 'NR<=50{print} END{if (NR>50) print "__OPS_CHECK_TRUNC_INODE__"}'
printf '__OPS_CHECK_FAILED__\\n'; systemctl --failed --no-pager --no-legend 2>/dev/null | awk 'NR<=30{print} END{if (NR>30) print "__OPS_CHECK_TRUNC_FAILED__"}'
printf '__OPS_CHECK_OOM__\\n'; (dmesg -T 2>/dev/null || journalctl -k --no-pager 2>/dev/null) | grep -iE 'out of memory|oom-killer|killed process' | tail -5
printf '__OPS_CHECK_ZOMBIE__\\n'; ps -eo stat= 2>/dev/null | grep -c '^Z'
printf '__OPS_CHECK_MEM__\\n'; free -m 2>/dev/null | awk '/Mem:/{print "mem "$2" "$3} /Swap:/{print "swap "$2" "$3}'
printf '__OPS_CHECK_LOAD__\\n'; cat /proc/loadavg 2>/dev/null; nproc 2>/dev/null
printf '__OPS_CHECK_RO__\\n'; awk '$4 ~ /(^|,)ro(,|$)/ {print $2}' /proc/mounts 2>/dev/null | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_RO__"}'
printf '__OPS_CHECK_TMP_EXEC__\\n'; timeout 8 find /tmp /var/tmp /dev/shm -xdev -maxdepth 2 -type f -perm /111 -printf '%m %u %p\\n' 2>/dev/null | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_TMP_EXEC__"}'
printf '__OPS_CHECK_TMP_HIDDEN__\\n'; timeout 8 find /tmp /var/tmp /dev/shm -xdev -maxdepth 2 -name '.*' -printf '%u %p\\n' 2>/dev/null | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_TMP_HIDDEN__"}'
printf '__OPS_CHECK_LDPRELOAD__\\n'; { head -5 /etc/ld.so.preload 2>/dev/null; grep -RhsE '^[^#].*LD_PRELOAD' /etc/environment /etc/profile /etc/profile.d 2>/dev/null; } | awk 'NR<=15{print} END{if (NR>15) print "__OPS_CHECK_TRUNC_LDPRELOAD__"}'
printf '__OPS_CHECK_DOCKER__\\n'; stat -c '%a %U %G %n' /var/run/docker.sock 2>/dev/null
printf '__OPS_CHECK_MINER__\\n'; ps -eo pid,comm,args --no-headers 2>/dev/null | grep -Ei 'xmrig|kdevtmpfsi|kinsing|minerd|cpuminer|masscan|zmap' | grep -v grep | awk 'NR<=10{print} END{if (NR>10) print "__OPS_CHECK_TRUNC_MINER__"}'
printf '__OPS_CHECK_MINER_FILES__\\n'; ls -ld /tmp/kdevtmpfsi /tmp/kinsing /var/tmp/kdevtmpfsi /dev/shm/kdevtmpfsi 2>/dev/null
printf '__OPS_CHECK_CRON_SUSPICIOUS__\\n'; grep -RhsEi 'curl|wget|base64|/tmp/|/dev/shm' /etc/cron.d /etc/cron.daily /etc/cron.hourly /var/spool/cron 2>/dev/null | awk 'NR<=20{print} END{if (NR>20) print "__OPS_CHECK_TRUNC_CRON_SUSPICIOUS__"}'
printf '__OPS_CHECK_ROOT_HISTORY__\\n'; ls -l /root/.bash_history 2>/dev/null; wc -l /root/.bash_history 2>/dev/null
`

const PSEUDO_FS = new Set([
  'proc',
  'sysfs',
  'devtmpfs',
  'devpts',
  'cgroup',
  'cgroup2',
  'securityfs',
  'debugfs',
  'tracefs',
  'pstore',
  'bpf',
  'configfs',
  'fusectl',
  'mqueue',
  'hugetlbfs',
  'autofs',
  'binfmt_misc',
  'rpc_pipefs',
  'nsfs',
  'squashfs',
  'tmpfs',
  'ramfs',
  'overlay',
  'fuse.snapfuse',
  'fuse.lxcfs',
  'selinuxfs',
])

export interface CheckOutcome {
  status: 'pass' | 'fail' | 'error' | 'skipped'
  summary: string
  details: Record<string, unknown>
  fingerprint: string
  title: string
  severity: string | null
  evidence: string
}

export interface CheckContext {
  uid: number
  kernel: string
  os: string
  uptime_seconds: number
  ssh: Record<string, string>
  empty_passwords: string[]
  perms: Record<string, { mode: string; user: string; group: string }>
  sudoers_nopasswd: string[]
  /** sudoers 段采集状态：ok/error/missing/unknown。 */
  sudoers_status?: string
  authorized_keys: Array<{ mode: string; user: string; path: string }>
  cron_files: Array<{ mode: string; user: string; path: string }>
  world_writable: Array<{ mode: string; path: string }>
  suid: Array<{ mode: string; user: string; path: string }>
  ports: Array<{ proto: string; address: string; port: number }>
  sysctl: Record<string, string>
  firewall: Record<string, string>
  selinux: string
  services: Record<string, string>
  ntp: string
  disks: Array<Record<string, unknown> & { percent: number; mount: string }>
  inodes: Array<Record<string, unknown> & { percent: number; mount: string }>
  failed_services: string[]
  oom: string[]
  zombies: number
  memory: { total: number; used: number }
  swap: { total: number; used: number }
  load: number[]
  cpu_count: number
  readonly_mounts: string[]
  tmp_exec: Array<{ mode: string; user: string; path: string }>
  tmp_hidden: Array<{ user: string; path: string }>
  ld_preload: string[]
  docker_socket: string
  miner_processes: string[]
  miner_files: string[]
  suspicious_cron: string[]
  root_history: string[]
  /** 采集脚本里没有返回内容的段（权限不足、命令缺失或被截断）。 */
  missing_sections?: string[]
  /** 采集结果被行数上限截断的段；这些段里“未出现”不能证明不存在。 */
  truncated_sections?: string[]
  raw: string
}

function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function toInt(value: unknown, fallback = 0): number {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function toFloat(value: unknown, fallback = 0): number {
  const parsed = Number.parseFloat(String(value ?? '').trim())
  return Number.isFinite(parsed) ? parsed : fallback
}

function sections(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  let current: string | null = null
  let buffer: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('__OPS_CHECK_') && line.endsWith('__')) {
      if (current) result[current] = buffer.join('\n').trim()
      current = line
      buffer = []
    } else if (current) {
      buffer.push(line)
    }
  }
  if (current) result[current] = buffer.join('\n').trim()
  return result
}

function parseSsh(value: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of lines(value)) {
    const body = line.slice(line.lastIndexOf(':') + 1)
    const parts = body.split(/\s+/)
    if (parts.length < 2) continue
    const key = (parts[0] as string).toLowerCase()
    if (!(key in result)) result[key] = (parts[1] as string).toLowerCase()
  }
  return result
}

function parsePorts(value: string): CheckContext['ports'] {
  const rows: CheckContext['ports'] = []
  for (const line of lines(value)) {
    const parts = line.split(/\s+/)
    if (parts.length < 5) continue
    const local = parts[4] as string
    if (!local.includes(':')) continue
    const index = local.lastIndexOf(':')
    rows.push({
      proto: parts[0] as string,
      address: local.slice(0, index),
      port: toInt(local.slice(index + 1), -1),
    })
  }
  return rows
}

function parsePerms(value: string): CheckContext['perms'] {
  const result: CheckContext['perms'] = {}
  for (const line of lines(value)) {
    const parts = line.split(/\s+/)
    if (parts.length < 4) continue
    result[parts[parts.length - 1] as string] = {
      mode: parts[0] as string,
      user: parts[1] as string,
      group: parts[2] as string,
    }
  }
  return result
}

function parseEntries(value: string): Array<{ mode: string; user: string; path: string }> {
  const rows: Array<{ mode: string; user: string; path: string }> = []
  for (const line of lines(value)) {
    const parts = line.split(/\s+/)
    if (parts.length < 3) continue
    rows.push({
      mode: parts[0] as string,
      user: parts[1] as string,
      path: parts.slice(2).join(' '),
    })
  }
  return rows
}

function parseModePaths(value: string): Array<{ mode: string; path: string }> {
  return lines(value)
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map((parts) => ({ mode: parts[0] as string, path: parts.slice(1).join(' ') }))
}

function parseUserPaths(value: string): Array<{ user: string; path: string }> {
  return lines(value)
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map((parts) => ({ user: parts[0] as string, path: parts.slice(1).join(' ') }))
}

function parseDf(value: string): CheckContext['disks'] {
  const rows: CheckContext['disks'] = []
  for (const line of lines(value).slice(1)) {
    const parts = line.split(/\s+/)
    if (parts.length < 7) continue
    const fsType = parts[1] as string
    if (PSEUDO_FS.has(fsType)) continue
    rows.push({
      filesystem: parts[0],
      type: fsType,
      size: parts[2],
      total: parts[2],
      used: parts[3],
      available: parts[4],
      percent: toFloat(String(parts[5]).replace('%', '')),
      mount: parts.slice(6).join(' '),
    })
  }
  return rows
}

function parseDfInode(value: string): CheckContext['inodes'] {
  const rows: CheckContext['inodes'] = []
  for (const line of lines(value).slice(1)) {
    const parts = line.split(/\s+/)
    if (parts.length < 6) continue
    // inode 表同样只看真实文件系统，避免 tmpfs/devtmpfs 占满页面。
    const mount = parts.slice(5).join(' ')
    if (
      /^(?:tmpfs|udev|devtmpfs|none|overlay|shm)$/i.test(parts[0] ?? '') ||
      mount === '/dev' ||
      mount === '/sys' ||
      mount.startsWith('/dev/') ||
      mount === '/run' ||
      mount.startsWith('/run/') ||
      mount.startsWith('/snap/') ||
      /^\/dev\/loop\d+$/.test(parts[0] ?? '')
    ) {
      continue
    }
    rows.push({
      filesystem: parts[0],
      inodes: toInt(parts[1]),
      used: toInt(parts[2]),
      free: toInt(parts[3]),
      percent: toFloat(String(parts[4]).replace('%', '')),
      mount: parts.slice(5).join(' '),
    })
  }
  return rows
}

function parseServices(value: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of lines(value)) {
    const index = line.indexOf('=')
    const key = (index >= 0 ? line.slice(0, index) : line).trim().toLowerCase()
    const state = (index >= 0 ? line.slice(index + 1) : '').trim().toLowerCase()
    result[key] = state || 'unknown'
  }
  return result
}

function parseSysctl(value: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of lines(value)) {
    const index = line.indexOf('=')
    if (index < 0) continue
    result[line.slice(0, index).trim()] = line.slice(index + 1).trim()
  }
  return result
}

const EXPECTED_SECTIONS = [
  'ID',
  'UPTIME',
  'SSH',
  'SUDOERS',
  'AUTHKEYS',
  'PORTS',
  'SYSCTL',
  'FIREWALL',
  'SELINUX',
  'SERVICES',
  'DISK',
  'INODE',
  'FAILED',
  'MEM',
  'LOAD',
  'RO',
] as const

const TRUNCATED_SECTIONS = [
  'SSH',
  'EMPTY_PW',
  'SUDOERS',
  'AUTHKEYS',
  'CRON_PERMS',
  'WORLD_WRITABLE',
  'SUID',
  'PORTS',
  'DISK',
  'INODE',
  'FAILED',
  'RO',
  'TMP_EXEC',
  'TMP_HIDDEN',
  'LDPRELOAD',
  'MINER',
  'CRON_SUSPICIOUS',
] as const

export function parseCheckOutput(raw: string): CheckContext {
  const parts = sections(raw)
  // 只有段落标记整体缺失（输出被截断）才算未采集；标记存在但没有内容代表“没有该项”。
  const missingSections = EXPECTED_SECTIONS.filter(
    (name) => !(`__OPS_CHECK_${name}__` in parts),
  ).map((name) => `__OPS_CHECK_${name}__`)
  const truncatedSections = TRUNCATED_SECTIONS.filter(
    (name) => `__OPS_CHECK_TRUNC_${name}__` in parts,
  )
  const idLines = lines(parts.__OPS_CHECK_ID__ ?? '')
  const uid = idLines.length > 0 ? toInt(idLines[0], -1) : -1
  const kernel = idLines[1] ?? ''
  let os = ''
  for (const line of idLines.slice(2)) {
    if (line.startsWith('PRETTY_NAME=')) {
      os = line.slice('PRETTY_NAME='.length).trim().replace(/^"|"$/g, '')
      break
    }
  }
  const uptime = toFloat(lines(parts.__OPS_CHECK_UPTIME__ ?? '')[0] ?? '0')
  const memory = { total: 0, used: 0 }
  const swap = { total: 0, used: 0 }
  for (const line of lines(parts.__OPS_CHECK_MEM__ ?? '')) {
    const fields = line.split(/\s+/)
    if (fields.length < 3) continue
    if (fields[0] === 'mem') {
      memory.total = toInt(fields[1])
      memory.used = toInt(fields[2])
    } else if (fields[0] === 'swap') {
      swap.total = toInt(fields[1])
      swap.used = toInt(fields[2])
    }
  }
  const loadLines = lines(parts.__OPS_CHECK_LOAD__ ?? '')
  const load = (loadLines[0]?.split(/\s+/).slice(0, 3) ?? []).map((item) => toFloat(item))
  const cpuCount = loadLines.length > 1 ? toInt(loadLines[1], 1) : 1

  let selinux = ''
  for (const line of lines(parts.__OPS_CHECK_SELINUX__ ?? '')) {
    if (line.startsWith('SELINUX=')) selinux = line.slice('SELINUX='.length).trim().toLowerCase()
    else if (['enforcing', 'permissive', 'disabled'].includes(line.toLowerCase())) {
      selinux = line.toLowerCase()
    }
  }
  const failedServices = lines(parts.__OPS_CHECK_FAILED__ ?? '')
    .map((line) => line.split(/\s+/)[0] ?? '')
    .filter((name) => name.endsWith('.service'))

  return {
    uid,
    kernel,
    os,
    uptime_seconds: Math.trunc(uptime),
    ssh: parseSsh(parts.__OPS_CHECK_SSH__ ?? ''),
    empty_passwords: lines(parts.__OPS_CHECK_EMPTY_PW__ ?? ''),
    perms: parsePerms(parts.__OPS_CHECK_PERMS__ ?? ''),
    sudoers_nopasswd: lines(parts.__OPS_CHECK_SUDOERS__ ?? ''),
    sudoers_status:
      (parts.__OPS_CHECK_SUDOERS_STATUS__ ?? '').trim().toLowerCase() ||
      (missingSections.includes('__OPS_CHECK_SUDOERS__') ? 'missing' : 'unknown'),
    authorized_keys: parseEntries(parts.__OPS_CHECK_AUTHKEYS__ ?? ''),
    cron_files: parseEntries(parts.__OPS_CHECK_CRON_PERMS__ ?? ''),
    world_writable: parseModePaths(parts.__OPS_CHECK_WORLD_WRITABLE__ ?? ''),
    suid: parseEntries(parts.__OPS_CHECK_SUID__ ?? ''),
    ports: parsePorts(parts.__OPS_CHECK_PORTS__ ?? ''),
    sysctl: parseSysctl(parts.__OPS_CHECK_SYSCTL__ ?? ''),
    firewall: parseServices(parts.__OPS_CHECK_FIREWALL__ ?? ''),
    selinux,
    services: parseServices(parts.__OPS_CHECK_SERVICES__ ?? ''),
    ntp: (parts.__OPS_CHECK_NTP__ ?? '').trim().toLowerCase(),
    disks: parseDf(parts.__OPS_CHECK_DISK__ ?? ''),
    inodes: parseDfInode(parts.__OPS_CHECK_INODE__ ?? ''),
    failed_services: failedServices,
    oom: lines(parts.__OPS_CHECK_OOM__ ?? ''),
    zombies: toInt(lines(parts.__OPS_CHECK_ZOMBIE__ ?? '')[0] ?? '0'),
    memory,
    swap,
    load,
    cpu_count: cpuCount,
    readonly_mounts: lines(parts.__OPS_CHECK_RO__ ?? '').filter(
      // 系统自带的只读挂载不是风险：cgroup、snap、/sys、/proc、/run、/dev 一律忽略。
      (mount) => !/^\/(?:sys|proc|run|dev|snap)(?:\/|$)/.test(mount),
    ),
    tmp_exec: parseEntries(parts.__OPS_CHECK_TMP_EXEC__ ?? ''),
    tmp_hidden: parseUserPaths(parts.__OPS_CHECK_TMP_HIDDEN__ ?? ''),
    ld_preload: lines(parts.__OPS_CHECK_LDPRELOAD__ ?? ''),
    docker_socket: (parts.__OPS_CHECK_DOCKER__ ?? '').trim(),
    miner_processes: lines(parts.__OPS_CHECK_MINER__ ?? ''),
    miner_files: lines(parts.__OPS_CHECK_MINER_FILES__ ?? ''),
    suspicious_cron: lines(parts.__OPS_CHECK_CRON_SUSPICIOUS__ ?? ''),
    root_history: lines(parts.__OPS_CHECK_ROOT_HISTORY__ ?? ''),
    missing_sections: missingSections,
    truncated_sections: truncatedSections,
    raw: redact(raw).slice(0, MAX_EVIDENCE_CHARS),
  }
}

function digest(value: string): string {
  return createHash('sha1').update(value).digest('hex')
}

function fingerprint(ruleId: string, suffix: string): string {
  const value = `${ruleId}:${suffix}`
  return value.length <= 200 ? value : `${value.slice(0, 150)}:${digest(value).slice(0, 32)}`
}

function outcome(
  rule: CheckRuleRow,
  status: CheckOutcome['status'],
  summary: string,
  options: {
    suffix?: string
    title?: string
    details?: Record<string, unknown>
    severity?: string | null
    evidence?: string
  } = {},
): CheckOutcome {
  return {
    status,
    summary,
    details: options.details ?? {},
    fingerprint: options.suffix ? fingerprint(rule.id, options.suffix) : '',
    title: options.title ?? rule.name,
    severity: options.severity ?? null,
    evidence: options.evidence ?? '',
  }
}

function badMode(mode: string, mask: number): boolean {
  const parsed = Number.parseInt(mode, 8)
  return Number.isFinite(parsed) && (parsed & mask) !== 0
}

type Evaluator = (
  rule: CheckRuleRow,
  ctx: CheckContext,
  params: Record<string, unknown>,
) => CheckOutcome[]

const EVALUATORS: Record<string, Evaluator> = {
  ssh_option(rule, ctx, params) {
    const option = String(params.option ?? '').toLowerCase()
    if (Object.keys(ctx.ssh).length === 0) {
      return [outcome(rule, 'skipped', '未读取到 sshd 配置')]
    }
    const value = ctx.ssh[option]
    if (value === undefined) return [outcome(rule, 'pass', `未显式配置 ${option}，使用默认值`)]
    const bad = new Set(
      (Array.isArray(params.bad) ? params.bad : []).map((item) => String(item).toLowerCase()),
    )
    if (bad.has(value)) {
      return [
        outcome(rule, 'fail', `sshd 配置 ${option} = ${value}`, {
          suffix: `ssh:${option}`,
          title: `SSH 配置不安全：${option}=${value}`,
          details: { option, value },
        }),
      ]
    }
    return [outcome(rule, 'pass', `sshd 配置 ${option} = ${value}`)]
  },
  empty_passwords(rule, ctx) {
    if (ctx.uid !== 0) return [outcome(rule, 'skipped', '需要 root 权限读取 /etc/shadow')]
    if (ctx.empty_passwords.length === 0) return [outcome(rule, 'pass', '未发现空密码账号')]
    return ctx.empty_passwords.map((user) =>
      outcome(rule, 'fail', `账号 ${user} 为空密码`, {
        suffix: `user:${user}`,
        title: `空密码账号：${user}`,
        details: { user },
      }),
    )
  },
  file_mode(rule, ctx, params) {
    const paths = (params.paths ?? {}) as Record<string, string[]>
    if (Object.keys(ctx.perms).length === 0) return [outcome(rule, 'skipped', '未读取到文件权限')]
    const failures: CheckOutcome[] = []
    let checked = 0
    for (const [path, allowed] of Object.entries(paths)) {
      const info = ctx.perms[path]
      if (!info) continue
      checked += 1
      const allowedModes = new Set((allowed ?? []).map((item) => String(item)))
      if (!allowedModes.has(info.mode)) {
        failures.push(
          outcome(rule, 'fail', `${path} 权限为 ${info.mode}，应为 ${(allowed ?? []).join('/')}`, {
            suffix: `path:${path}`,
            title: `权限过宽：${path} (${info.mode})`,
            details: { path, ...info },
          }),
        )
      }
    }
    if (failures.length > 0) return failures
    if (checked === 0) return [outcome(rule, 'skipped', '目标文件不存在')]
    return [outcome(rule, 'pass', `${checked} 个文件权限正常`)]
  },
  sudoers_nopasswd(rule, ctx) {
    if (ctx.uid !== 0) return [outcome(rule, 'skipped', '需要 root 权限读取 sudoers')]
    if (ctx.sudoers_status !== 'ok') {
      return [
        outcome(
          rule,
          'skipped',
          ctx.sudoers_status === 'missing' ? 'sudoers 段未采集' : '无法确认 sudoers 读取状态',
        ),
      ]
    }
    if (ctx.sudoers_nopasswd.length === 0) return [outcome(rule, 'pass', '未发现 NOPASSWD 配置')]
    return ctx.sudoers_nopasswd.map((line) =>
      outcome(rule, 'fail', `sudo 免密配置：${line.slice(0, 160)}`, {
        suffix: `line:${digest(line).slice(0, 16)}`,
        title: 'sudo 免密提权配置',
        details: { line: line.slice(0, 500) },
      }),
    )
  },
  authorized_keys_mode(rule, ctx) {
    if (ctx.authorized_keys.length === 0) return [outcome(rule, 'pass', '未发现 authorized_keys')]
    const failures = ctx.authorized_keys
      .filter((item) => badMode(item.mode, 0o022))
      .map((item) =>
        outcome(rule, 'fail', `${item.path} 权限为 ${item.mode}，组/其他用户可写`, {
          suffix: `path:${item.path}`,
          title: `authorized_keys 权限过宽：${item.path}`,
          details: item,
        }),
      )
    return failures.length > 0 ? failures : [outcome(rule, 'pass', 'authorized_keys 权限正常')]
  },
  cron_mode(rule, ctx) {
    if (ctx.cron_files.length === 0) return [outcome(rule, 'skipped', '未发现计划任务文件')]
    const failures = ctx.cron_files
      .filter((item) => badMode(item.mode, 0o022))
      .map((item) =>
        outcome(rule, 'fail', `${item.path} 权限为 ${item.mode}，组/其他用户可写`, {
          suffix: `path:${item.path}`,
          title: `计划任务权限过宽：${item.path}`,
          details: item,
        }),
      )
    return failures.length > 0 ? failures : [outcome(rule, 'pass', '计划任务文件权限正常')]
  },
  world_writable(rule, ctx) {
    if (ctx.world_writable.length === 0) return [outcome(rule, 'pass', '根目录未发现全局可写目录')]
    const failures = ctx.world_writable
      .filter((item) => {
        const parsed = Number.parseInt(item.mode, 8)
        return !(Number.isFinite(parsed) && (parsed & 0o1000) !== 0)
      })
      .map((item) =>
        outcome(rule, 'fail', `${item.path} 全局可写且无 sticky bit`, {
          suffix: `path:${item.path}`,
          title: `全局可写目录：${item.path}`,
          details: item,
        }),
      )
    return failures.length > 0 ? failures : [outcome(rule, 'pass', '全局可写目录均带 sticky bit')]
  },
  suid_paths(rule, ctx) {
    if (ctx.suid.length === 0) return [outcome(rule, 'pass', '可写目录未发现 SUID 文件')]
    return ctx.suid.map((item) =>
      outcome(rule, 'fail', `${item.path} 带 SUID 位`, {
        suffix: `path:${item.path}`,
        title: `可写目录中的 SUID 文件：${item.path}`,
        details: item,
      }),
    )
  },
  public_ports(rule, ctx, params) {
    const risky = new Set(
      (Array.isArray(params.ports) ? params.ports : []).map((item) => toInt(item, -1)),
    )
    if (ctx.ports.length === 0) return [outcome(rule, 'skipped', '未读取到监听端口')]
    const publicAddresses = new Set(['0.0.0.0', '::', '[::]', '*', ''])
    const failures = ctx.ports
      .filter((item) => risky.has(item.port) && publicAddresses.has(item.address))
      .map((item) =>
        outcome(rule, 'fail', `${item.proto} 端口 ${item.port} 监听在 ${item.address || '*'}`, {
          suffix: `port:${item.port}:${item.proto}`,
          title: `高风险端口暴露：${item.port}/${item.proto}`,
          details: item,
        }),
      )
    return failures.length > 0 ? failures : [outcome(rule, 'pass', '高风险端口未暴露到公网')]
  },
  sysctl(rule, ctx, params) {
    const key = String(params.key ?? '')
    const value = ctx.sysctl[key]
    if (value === undefined) return [outcome(rule, 'skipped', `未读取到 ${key}`)]
    const bad = new Set((Array.isArray(params.bad) ? params.bad : []).map((item) => String(item)))
    if (bad.has(value)) {
      return [
        outcome(rule, 'fail', `${key} = ${value}`, {
          suffix: `sysctl:${key}`,
          title: `内核参数不安全：${key}=${value}`,
          details: { key, value },
        }),
      ]
    }
    return [outcome(rule, 'pass', `${key} = ${value}`)]
  },
  firewall_active(rule, ctx) {
    if (Object.keys(ctx.firewall).length === 0)
      return [outcome(rule, 'skipped', '未读取到防火墙状态')]
    let active = ctx.firewall.firewalld === 'active' || ctx.firewall.ufw === 'active'
    if (!active) {
      const iptables = ctx.firewall.iptables ?? ''
      active = iptables.startsWith('-P') || iptables.startsWith('-A')
    }
    if (active) return [outcome(rule, 'pass', '主机防火墙已启用')]
    return [
      outcome(rule, 'fail', 'firewalld/ufw 均未运行，iptables 未发现规则', {
        suffix: 'firewall',
        title: '主机防火墙未启用',
        details: ctx.firewall,
      }),
    ]
  },
  selinux(rule, ctx) {
    if (!ctx.selinux) return [outcome(rule, 'skipped', '未检测到 SELinux')]
    if (ctx.selinux === 'enforcing') return [outcome(rule, 'pass', 'SELinux 处于 enforcing')]
    return [
      outcome(rule, 'fail', `SELinux 状态为 ${ctx.selinux}`, {
        suffix: 'selinux',
        title: `SELinux 未强制：${ctx.selinux}`,
        details: { state: ctx.selinux },
      }),
    ]
  },
  service_active(rule, ctx, params) {
    const service = String(params.service ?? '')
    const state = ctx.services[service]
    if (!state || state === 'unknown') return [outcome(rule, 'skipped', `未检测到 ${service}`)]
    if (state === 'active') return [outcome(rule, 'pass', `${service} 正在运行`)]
    return [
      outcome(rule, 'fail', `${service} 状态为 ${state}`, {
        suffix: `service:${service}`,
        title: `服务未运行：${service}`,
        details: { service, state },
      }),
    ]
  },
  ntp_synced(rule, ctx) {
    const value = ctx.ntp
    if (['yes', 'true', '1'].includes(value)) return [outcome(rule, 'pass', '系统时间已同步')]
    if (['no', 'false', '0'].includes(value)) {
      return [
        outcome(rule, 'fail', 'timedatectl 报告时间未同步', {
          suffix: 'ntp',
          title: '系统时间未同步',
        }),
      ]
    }
    return [outcome(rule, 'skipped', '未读取到时间同步状态')]
  },
  docker_socket(rule, ctx) {
    if (!ctx.docker_socket) return [outcome(rule, 'skipped', '未发现 docker.sock')]
    const mode = ctx.docker_socket.split(/\s+/)[0] ?? ''
    if (badMode(mode, 0o006)) {
      return [
        outcome(rule, 'fail', `docker.sock 权限为 ${mode}`, {
          suffix: 'docker:socket',
          title: `Docker Socket 权限过宽：${mode}`,
          details: { line: ctx.docker_socket },
        }),
      ]
    }
    return [outcome(rule, 'pass', `docker.sock 权限为 ${mode}`)]
  },
  root_history(rule, ctx) {
    if (ctx.uid !== 0) return [outcome(rule, 'skipped', '需要 root 权限读取 root 历史')]
    if (ctx.root_history.length === 0) {
      return [
        outcome(rule, 'fail', '未找到 /root/.bash_history', {
          suffix: 'root:history',
          title: 'root 命令历史缺失',
        }),
      ]
    }
    let count = 0
    for (const line of ctx.root_history) {
      const first = line.split(/\s+/)[0] ?? ''
      if (/^\d+$/.test(first)) count = toInt(first)
    }
    if (count === 0) {
      return [
        outcome(rule, 'fail', 'root 命令历史为空', {
          suffix: 'root:history',
          title: 'root 命令历史为空',
        }),
      ]
    }
    return [outcome(rule, 'pass', `root 命令历史 ${count} 行`)]
  },
  ld_preload(rule, ctx) {
    const items = ctx.ld_preload.filter((line) => line.trim() !== '')
    if (items.length === 0) return [outcome(rule, 'pass', '未发现 LD_PRELOAD 注入')]
    return items.map((line) =>
      outcome(rule, 'fail', `发现 LD_PRELOAD：${line.slice(0, 160)}`, {
        suffix: `line:${digest(line).slice(0, 16)}`,
        title: '发现 LD_PRELOAD 注入',
        details: { line: line.slice(0, 500) },
      }),
    )
  },
  tmp_exec(rule, ctx) {
    if (ctx.tmp_exec.length === 0) return [outcome(rule, 'pass', '临时目录未发现可执行文件')]
    return ctx.tmp_exec.map((item) =>
      outcome(rule, 'fail', `${item.path} 可执行`, {
        suffix: `path:${item.path}`,
        title: `临时目录可执行文件：${item.path}`,
        details: item,
      }),
    )
  },
  tmp_hidden(rule, ctx) {
    if (ctx.tmp_hidden.length === 0) return [outcome(rule, 'pass', '临时目录未发现隐藏文件')]
    return ctx.tmp_hidden.map((item) =>
      outcome(rule, 'fail', `${item.path} 为隐藏文件`, {
        suffix: `path:${item.path}`,
        title: `临时目录隐藏文件：${item.path}`,
        details: item,
      }),
    )
  },
  disk_usage(rule, ctx, params) {
    if (ctx.disks.length === 0) return [outcome(rule, 'skipped', '未读取到磁盘使用率')]
    const warning = toFloat(params.warning ?? 80, 80)
    const critical = toFloat(params.critical ?? 90, 90)
    const failures: CheckOutcome[] = []
    for (const item of ctx.disks) {
      if (item.percent >= critical) {
        failures.push(
          outcome(rule, 'fail', `${item.mount} 使用率 ${item.percent.toFixed(1)}%`, {
            suffix: `mount:${item.mount}`,
            title: `磁盘使用率过高：${item.mount} ${item.percent.toFixed(0)}%`,
            details: item,
            severity: 'critical',
          }),
        )
      } else if (item.percent >= warning) {
        failures.push(
          outcome(rule, 'fail', `${item.mount} 使用率 ${item.percent.toFixed(1)}%`, {
            suffix: `mount:${item.mount}`,
            title: `磁盘使用率偏高：${item.mount} ${item.percent.toFixed(0)}%`,
            details: item,
            severity: 'warning',
          }),
        )
      }
    }
    return failures.length > 0 ? failures : [outcome(rule, 'pass', '磁盘使用率正常')]
  },
  inode_usage(rule, ctx, params) {
    if (ctx.inodes.length === 0) return [outcome(rule, 'skipped', '未读取到 inode 使用率')]
    const warning = toFloat(params.warning ?? 80, 80)
    const critical = toFloat(params.critical ?? 90, 90)
    const failures = ctx.inodes
      .filter((item) => item.percent >= warning)
      .map((item) =>
        outcome(rule, 'fail', `${item.mount} inode 使用率 ${item.percent.toFixed(1)}%`, {
          suffix: `mount:${item.mount}`,
          title: `inode 使用率过高：${item.mount} ${item.percent.toFixed(0)}%`,
          details: item,
          severity: item.percent >= critical ? 'critical' : 'warning',
        }),
      )
    return failures.length > 0 ? failures : [outcome(rule, 'pass', 'inode 使用率正常')]
  },
  failed_services(rule, ctx) {
    if (ctx.failed_services.length === 0) return [outcome(rule, 'pass', '没有失败的系统服务')]
    return ctx.failed_services.map((name) =>
      outcome(rule, 'fail', `${name} 处于 failed`, {
        suffix: `service:${name}`,
        title: `服务失败：${name}`,
        details: { service: name },
      }),
    )
  },
  oom_events(rule, ctx) {
    if (ctx.oom.length === 0) return [outcome(rule, 'pass', '近期未发现 OOM')]
    return [
      outcome(rule, 'fail', `近期 OOM 记录：${(ctx.oom[ctx.oom.length - 1] ?? '').slice(0, 160)}`, {
        suffix: 'oom:recent',
        title: '近期发生 OOM',
        details: { lines: ctx.oom },
      }),
    ]
  },
  zombie_processes(rule, ctx, params) {
    const threshold = toInt(params.threshold ?? 1, 1)
    if (ctx.zombies < threshold) return [outcome(rule, 'pass', `僵尸进程 ${ctx.zombies} 个`)]
    return [
      outcome(rule, 'fail', `存在 ${ctx.zombies} 个僵尸进程`, {
        suffix: 'zombie',
        title: `存在 ${ctx.zombies} 个僵尸进程`,
        details: { count: ctx.zombies },
      }),
    ]
  },
  swap_usage(rule, ctx, params) {
    if (ctx.swap.total <= 0) return [outcome(rule, 'skipped', '未配置 swap')]
    const percent = (ctx.swap.used / ctx.swap.total) * 100
    const threshold = toFloat(params.threshold ?? 80, 80)
    if (percent >= threshold) {
      return [
        outcome(rule, 'fail', `swap 使用率 ${percent.toFixed(1)}%`, {
          suffix: 'swap',
          title: `Swap 使用率过高：${percent.toFixed(0)}%`,
          details: { used_mb: ctx.swap.used, total_mb: ctx.swap.total },
        }),
      ]
    }
    return [outcome(rule, 'pass', `swap 使用率 ${percent.toFixed(1)}%`)]
  },
  memory_usage(rule, ctx, params) {
    if (ctx.memory.total <= 0) return [outcome(rule, 'skipped', '未读取到内存信息')]
    const percent = (ctx.memory.used / ctx.memory.total) * 100
    const threshold = toFloat(params.threshold ?? 90, 90)
    if (percent >= threshold) {
      return [
        outcome(rule, 'fail', `内存使用率 ${percent.toFixed(1)}%`, {
          suffix: 'memory',
          title: `内存使用率过高：${percent.toFixed(0)}%`,
          details: { used_mb: ctx.memory.used, total_mb: ctx.memory.total },
        }),
      ]
    }
    return [outcome(rule, 'pass', `内存使用率 ${percent.toFixed(1)}%`)]
  },
  load_high(rule, ctx, params) {
    if (ctx.load.length === 0) return [outcome(rule, 'skipped', '未读取到系统负载')]
    const load1 = ctx.load[0] as number
    const limit = Math.max(1, ctx.cpu_count) * toFloat(params.factor ?? 2, 2)
    if (load1 > limit) {
      return [
        outcome(rule, 'fail', `1 分钟负载 ${load1.toFixed(2)} 超过 ${limit.toFixed(1)}`, {
          suffix: 'load',
          title: `系统负载过高：${load1.toFixed(2)}`,
          details: { load1, limit, cpus: ctx.cpu_count },
        }),
      ]
    }
    return [outcome(rule, 'pass', `1 分钟负载 ${load1.toFixed(2)}`)]
  },
  readonly_mounts(rule, ctx) {
    if (ctx.readonly_mounts.length === 0) return [outcome(rule, 'pass', '没有只读挂载')]
    return ctx.readonly_mounts.map((mount) =>
      outcome(rule, 'fail', `${mount} 处于只读`, {
        suffix: `mount:${mount}`,
        title: `文件系统只读：${mount}`,
        details: { mount },
      }),
    )
  },
  uptime_low(rule, ctx, params) {
    const seconds = toInt(params.seconds ?? 3600, 3600)
    const uptime = ctx.uptime_seconds
    if (uptime <= 0) return [outcome(rule, 'skipped', '未读取到运行时长')]
    if (uptime < seconds) {
      return [
        outcome(rule, 'fail', `主机运行 ${uptime} 秒`, {
          suffix: 'uptime',
          title: `主机近期重启（运行 ${Math.trunc(uptime / 60)} 分钟）`,
          details: { uptime_seconds: uptime },
        }),
      ]
    }
    return [outcome(rule, 'pass', `主机已运行 ${Math.trunc(uptime / 3600)} 小时`)]
  },
  miner_process(rule, ctx) {
    if (ctx.miner_processes.length === 0) return [outcome(rule, 'pass', '未发现已知挖矿/扫描进程')]
    return ctx.miner_processes.map((line) =>
      outcome(rule, 'fail', `可疑进程：${line.slice(0, 160)}`, {
        suffix: `pid:${line.split(/\s+/)[0] || digest(line).slice(0, 12)}`,
        title: `可疑挖矿/扫描进程：${line.slice(0, 80)}`,
        details: { line: line.slice(0, 500) },
      }),
    )
  },
  miner_files(rule, ctx) {
    if (ctx.miner_files.length === 0) return [outcome(rule, 'pass', '未发现已知挖矿文件')]
    return ctx.miner_files.map((line) =>
      outcome(rule, 'fail', `可疑文件：${line.slice(0, 160)}`, {
        suffix: `path:${line.split(/\s+/).pop() || digest(line).slice(0, 12)}`,
        title: '发现已知挖矿文件',
        details: { line: line.slice(0, 500) },
      }),
    )
  },
  suspicious_cron(rule, ctx) {
    if (ctx.suspicious_cron.length === 0)
      return [outcome(rule, 'pass', '计划任务未发现下载/执行行为')]
    return ctx.suspicious_cron.map((line) =>
      outcome(rule, 'fail', `可疑计划任务：${line.slice(0, 160)}`, {
        suffix: `line:${digest(line).slice(0, 16)}`,
        title: '计划任务包含下载/执行行为',
        details: { line: line.slice(0, 500) },
      }),
    )
  },
}

export const CHECK_TYPES = new Set(Object.keys(EVALUATORS))

/** 检查类型依赖的采集段；该段被行数截断时不能给出“正常”结论。 */
const TRUNCATION_BY_CHECK: Record<string, string> = {
  ssh_option: 'SSH',
  empty_passwords: 'EMPTY_PW',
  sudoers_nopasswd: 'SUDOERS',
  authorized_keys_mode: 'AUTHKEYS',
  cron_mode: 'CRON_PERMS',
  world_writable: 'WORLD_WRITABLE',
  suid_paths: 'SUID',
  public_ports: 'PORTS',
  disk_usage: 'DISK',
  inode_usage: 'INODE',
  failed_services: 'FAILED',
  readonly_mounts: 'RO',
  tmp_exec: 'TMP_EXEC',
  tmp_hidden: 'TMP_HIDDEN',
  ld_preload: 'LDPRELOAD',
  miner_process: 'MINER',
  suspicious_cron: 'CRON_SUSPICIOUS',
}

export function evaluateRule(rule: CheckRuleRow, ctx: CheckContext): CheckOutcome[] {
  const evaluator = EVALUATORS[rule.checkType]
  if (!evaluator) {
    return [outcome(rule, 'error', `未知检查类型：${rule.checkType}`)]
  }
  try {
    const results = evaluator(rule, ctx, (rule.params ?? {}) as Record<string, unknown>)
    for (const item of results) {
      if (!item.evidence && (item.status === 'fail' || item.status === 'error')) {
        item.evidence = ctx.raw.slice(0, MAX_EVIDENCE_CHARS)
      }
    }
    const section = TRUNCATION_BY_CHECK[rule.checkType]
    if (section && ctx.truncated_sections?.includes(section)) {
      // 只看到截断后的部分结果时，未出现的项目不能判定为正常；
      // 已发现的失败仍保留，同时用 skipped 阻止解除旧隐患。
      const message = `采集结果被行数上限截断（${section}），未出现在结果中的项目不能判定为正常`
      const failures = results.filter((item) => item.status === 'fail')
      return failures.length > 0
        ? [...failures, outcome(rule, 'skipped', message)]
        : [outcome(rule, 'skipped', message)]
    }
    return results
  } catch (error) {
    return [
      outcome(
        rule,
        'error',
        `规则执行失败：${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
      ),
    ]
  }
}

export function ensureDefaultCheckRules(db: OpsDatabase): void {
  const existing = db.select().from(checkRules).where(isNull(checkRules.workspaceId)).all()
  if (existing.length > 0) return
  const defaults = (builtinRules as { check_rules: Array<Record<string, unknown>> }).check_rules
  const now = new Date()
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  for (const rule of defaults) {
    db.insert(checkRules)
      .values({
        id: String(rule.id),
        workspaceId: null,
        serverId: null,
        name: String(rule.name),
        category: String(rule.category),
        severity: String(rule.severity),
        description: rule.description == null ? null : String(rule.description),
        checkType: String(rule.check_type),
        params: (rule.params ?? {}) as Record<string, unknown>,
        remediation: rule.remediation == null ? null : String(rule.remediation),
        enabled: Boolean(rule.enabled),
        builtin: true,
        heavy: Boolean(rule.heavy),
        updatedAt: now,
      })
      .run()
  }
}

function applicableRules(db: OpsDatabase, workspaceId: string, serverId: string): CheckRuleRow[] {
  return db
    .select()
    .from(checkRules)
    .where(
      and(
        eq(checkRules.enabled, true),
        or(isNull(checkRules.workspaceId), eq(checkRules.workspaceId, workspaceId)),
        or(isNull(checkRules.serverId), eq(checkRules.serverId, serverId)),
      ),
    )
    .orderBy(asc(checkRules.name), asc(checkRules.id))
    .all() as CheckRuleRow[]
}

export interface CheckScanInput {
  workspaceId: string
  servers?: string[]
  timeoutSeconds?: number
  now?: Date
  createdBy?: string
}

/** 目标服务器范围；不在项目内的会被跳过。 */
function planCheckScan(
  db: OpsDatabase,
  input: Pick<CheckScanInput, 'workspaceId' | 'servers'>,
): { planned: string[]; skipped: string[] } {
  const scope = db
    .select()
    .from(projectResources)
    .where(
      and(
        eq(projectResources.workspaceId, input.workspaceId),
        eq(projectResources.resourceType, 'server'),
        eq(projectResources.enabled, true),
      ),
    )
    .all()
    .map((row) => row.resourceId)
  const allowed = new Set(scope)
  const requested = input.servers && input.servers.length > 0 ? input.servers : scope
  return {
    planned: requested.filter((server) => allowed.has(server)),
    skipped: requested.filter((server) => !allowed.has(server)),
  }
}

function sqliteNowAt(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

/** 提交巡检任务：只入队，立刻返回任务视图；执行由后台运行器完成。 */
export function enqueueCheckScan(db: OpsDatabase, input: CheckScanInput): OpsJobView {
  ensureDefaultCheckRules(db)
  const { planned, skipped } = planCheckScan(db, input)
  const nowSql = sqliteNowAt(input.now ?? new Date())
  const jobId = randomUUID()
  db.insert(opsJobs)
    .values({
      id: jobId,
      workspaceId: input.workspaceId,
      jobType: 'check_scan',
      scopeType: 'workspace',
      scopeId: input.workspaceId,
      status: 'queued',
      progress: {
        done: 0,
        planned: planned.length,
        succeeded: 0,
        failed: 0,
        skipped: skipped.length,
        servers: [],
      },
      payload: {
        servers: input.servers ?? [],
        skipped,
        timeout_seconds: input.timeoutSeconds ?? null,
      },
      createdBy: input.createdBy ?? 'manual',
      attempts: 0,
      createdAt: nowSql,
      startedAt: null,
    })
    .run()
  return getOpsJob(db, jobId)!
}

/** 执行已入队的巡检任务；重复执行同一任务会被忽略。 */
export async function runCheckScanJob(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  jobId: string,
): Promise<OpsJobView | null> {
  const job = db.select().from(opsJobs).where(eq(opsJobs.id, jobId)).get() as OpsJobRow | undefined
  if (!job || job.jobType !== 'check_scan') return null
  // 原子认领：只有 queued 的任务才会被置为 running，避免重复执行。
  const claimed = db
    .update(opsJobs)
    .set({
      status: 'running',
      attempts: (job.attempts ?? 0) + 1,
      startedAt: sqliteNowAt(new Date()),
      finishedAt: null,
      error: null,
    })
    .where(and(eq(opsJobs.id, jobId), eq(opsJobs.status, 'queued')))
    .run()
  if (Number(claimed.changes ?? 0) === 0) return getOpsJob(db, jobId)
  const payload = (job.payload ?? {}) as { servers?: string[]; skipped?: string[] }
  try {
    await executeCheckScan(db, executor, {
      jobId,
      workspaceId: job.workspaceId ?? '',
      servers: payload.servers ?? [],
      skipped: payload.skipped ?? [],
      timeoutSeconds:
        Number((payload as { timeout_seconds?: number }).timeout_seconds) || undefined,
      now: new Date(),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    db.update(opsJobs)
      .set({ status: 'failed', error: message.slice(0, 500), finishedAt: sqliteNowAt(new Date()) })
      .where(eq(opsJobs.id, jobId))
      .run()
  }
  return getOpsJob(db, jobId)
}

/** 同步执行（Agent 工具/脚本调用）；网页按钮走后台任务。 */
export async function runCheckScan(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  input: CheckScanInput,
): Promise<OpsJobView> {
  const job = enqueueCheckScan(db, input)
  return (await runCheckScanJob(db, executor, job.id)) ?? job
}

const runningScans = new Set<string>()

/** 后台启动一个巡检任务；调用方立即返回，不等待执行完成。 */
export function startCheckScanInBackground(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  jobId: string,
): void {
  if (runningScans.has(jobId)) return
  runningScans.add(jobId)
  void runCheckScanJob(db, executor, jobId)
    .catch(() => undefined)
    .finally(() => runningScans.delete(jobId))
}

/**
 * 进程启动时恢复巡检任务：上个进程遗留的 running 任务没有执行者，先退回队列，
 * 再把所有排队任务交给后台运行器。
 */
export function resumeQueuedCheckScans(db: OpsDatabase, executor: RemoteToolExecutor): number {
  db.update(opsJobs)
    .set({ status: 'queued', startedAt: null })
    .where(and(eq(opsJobs.jobType, 'check_scan'), eq(opsJobs.status, 'running')))
    .run()
  const queued = db
    .select()
    .from(opsJobs)
    .where(and(eq(opsJobs.jobType, 'check_scan'), eq(opsJobs.status, 'queued')))
    .all() as OpsJobRow[]
  for (const job of queued) startCheckScanInBackground(db, executor, job.id)
  return queued.length
}

/** 周期兜底：把排队中的巡检任务启动起来（多入口写入时不会漏跑）。 */
export function pumpQueuedCheckScans(db: OpsDatabase, executor: RemoteToolExecutor): number {
  const queued = db
    .select()
    .from(opsJobs)
    .where(and(eq(opsJobs.jobType, 'check_scan'), eq(opsJobs.status, 'queued')))
    .all() as OpsJobRow[]
  let started = 0
  for (const job of queued) {
    if (runningScans.has(job.id)) continue
    startCheckScanInBackground(db, executor, job.id)
    started += 1
  }
  return started
}

async function executeCheckScan(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  input: {
    jobId: string
    workspaceId: string
    servers: string[]
    skipped: string[]
    timeoutSeconds?: number
    now: Date
  },
): Promise<void> {
  const scope = db
    .select()
    .from(projectResources)
    .where(
      and(
        eq(projectResources.workspaceId, input.workspaceId),
        eq(projectResources.resourceType, 'server'),
        eq(projectResources.enabled, true),
      ),
    )
    .all()
    .map((row) => row.resourceId)
  const allowed = new Set(scope)
  const requested = input.servers.length > 0 ? input.servers : scope
  const planned = requested.filter((server) => allowed.has(server))
  const skipped =
    input.skipped.length > 0 ? input.skipped : requested.filter((server) => !allowed.has(server))
  const jobId = input.jobId
  const now = input.now
  const nowSql = sqliteNowAt(now)
  const timeoutMs = Math.max(1, Math.trunc(input.timeoutSeconds ?? CHECK_TIMEOUT_SECONDS)) * 1000
  const serverResults: Array<Record<string, unknown>> = []
  let succeeded = 0
  let failed = 0
  const updateProgress = () => {
    db.update(opsJobs)
      .set({
        progress: {
          done: serverResults.length,
          planned: planned.length,
          succeeded,
          failed,
          skipped: skipped.length,
          servers: serverResults,
        },
      })
      .where(eq(opsJobs.id, jobId))
      .run()
  }

  for (const serverId of planned) {
    const rules = applicableRules(db, input.workspaceId, serverId)
    let ctx: CheckContext | null = null
    let error: string | null = null
    try {
      const raw = await executor.exec(serverId, CHECK_COMMAND, timeoutMs)
      // 脚本末尾命令（如读取 /root 下的文件）可能以非 0 退出，但采集内容完整，按输出判断。
      if (raw.stdout.includes('__OPS_CHECK_ID__')) {
        ctx = parseCheckOutput(raw.stdout)
      } else if (!raw.stdout.trim()) {
        error = '巡检命令没有返回输出'
      } else {
        error = (raw.stderr.trim() || `SSH 退出码 ${raw.code}`).slice(0, 500)
      }
    } catch (caught) {
      error = (caught instanceof Error ? caught.message : String(caught)).slice(0, 500)
    }

    if (!ctx) {
      failed += 1
      try {
        writeFailedObservationBatch(db, {
          workspaceId: input.workspaceId,
          resourceId: serverId,
          jobId,
          mode: 'check_scan',
          observedAt: nowSql,
          error: error ?? '采集失败',
        })
      } catch {
        // 批次记录失败不改变巡检结果。
      }
      for (const rule of rules) {
        recordResult(db, {
          jobId,
          workspaceId: input.workspaceId,
          serverId,
          ruleId: rule.id,
          ruleName: rule.name,
          category: rule.category,
          severity: rule.severity,
          status: 'error',
          summary: `采集失败：${error}`,
          details: {},
          checkedAt: nowSql,
        })
      }
      serverResults.push({ server_id: serverId, status: 'failed', error })
      updateProgress()
      continue
    }

    const counts = { pass: 0, fail: 0, error: 0, skipped: 0, new: 0, resolved: 0, excepted: 0 }
    try {
      recordFactsFromContext(db, {
        workspaceId: input.workspaceId,
        serverId,
        jobId,
        context: ctx,
        observedAt: now,
      })
      let deployRaw = ''
      try {
        const deploy = await executor.exec(serverId, DEPLOY_COMMAND, Math.min(timeoutMs, 20_000))
        if (deploy.code === 0) deployRaw = deploy.stdout ?? ''
      } catch {
        deployRaw = ''
      }
      if (deployRaw.trim()) {
        recordDeployFacts(db, {
          workspaceId: input.workspaceId,
          serverId,
          jobId,
          facts: parseDeployOutput(deployRaw),
          observedAt: now,
        })
      }
      refreshServerWikiPage(db, input.workspaceId, serverId)
    } catch {
      // Wiki 事实写入失败不影响巡检结果。
    }
    for (const rule of rules) {
      const ruleCounts = recordOutcomes(db, {
        jobId,
        workspaceId: input.workspaceId,
        serverId,
        rule,
        outcomes: evaluateRule(rule, ctx),
        nowSql,
      })
      for (const [key, value] of Object.entries(ruleCounts)) {
        counts[key as keyof typeof counts] += value
      }
    }
    succeeded += 1
    serverResults.push({
      server_id: serverId,
      status: 'succeeded',
      rules: rules.length,
      ...counts,
    })
    updateProgress()
  }

  const status =
    failed > 0 && succeeded === 0
      ? 'failed'
      : failed > 0 || skipped.length > 0
        ? 'partial'
        : 'succeeded'
  const result = {
    workspace_id: input.workspaceId,
    servers: serverResults,
    planned: planned.length,
    succeeded,
    failed,
    skipped,
  }
  const finishedAt = new Date()
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  db.update(opsJobs)
    .set({
      status,
      result,
      finishedAt,
      progress: {
        done: serverResults.length,
        planned: planned.length,
        succeeded,
        failed,
        skipped: skipped.length,
        servers: serverResults,
      },
    })
    .where(eq(opsJobs.id, jobId))
    .run()
}

function recordOutcomes(
  db: OpsDatabase,
  input: {
    jobId: string
    workspaceId: string
    serverId: string
    rule: CheckRuleRow
    outcomes: CheckOutcome[]
    nowSql: string
  },
): Record<'pass' | 'fail' | 'error' | 'skipped' | 'new' | 'resolved' | 'excepted', number> {
  const counts = { pass: 0, fail: 0, error: 0, skipped: 0, new: 0, resolved: 0, excepted: 0 }
  const seen = new Set<string>()
  const exceptions = listExceptions(db).filter(
    (item) =>
      item.workspaceId === input.workspaceId &&
      item.serverId === input.serverId &&
      item.ruleId === input.rule.id &&
      (!item.expiresAt || item.expiresAt > input.nowSql),
  )
  const exceptionFingerprints = new Set(exceptions.map((item) => item.fingerprint))

  for (const item of input.outcomes) {
    let status = item.status
    const excepted =
      status === 'fail' && item.fingerprint !== '' && exceptionFingerprints.has(item.fingerprint)
    if (excepted) {
      status = 'skipped'
      counts.excepted += 1
    }
    counts[status] += 1
    const result = recordResult(db, {
      jobId: input.jobId,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      ruleId: input.rule.id,
      ruleName: input.rule.name,
      category: input.rule.category,
      severity: item.severity ?? input.rule.severity,
      status,
      summary: excepted ? `已例外：${item.summary}` : item.summary,
      details: excepted ? { ...item.details, excepted: true } : item.details,
      evidence: item.evidence || null,
      checkedAt: input.nowSql,
    })

    if (status !== 'fail' || item.fingerprint === '') continue
    seen.add(item.fingerprint)
    const existing = db
      .select()
      .from(findingInstances)
      .where(
        and(
          eq(findingInstances.workspaceId, input.workspaceId),
          eq(findingInstances.serverId, input.serverId),
          eq(findingInstances.ruleId, input.rule.id),
          eq(findingInstances.fingerprint, item.fingerprint),
        ),
      )
      .get()
    const severity = item.severity ?? input.rule.severity
    if (!existing) {
      upsertFinding(db, {
        workspaceId: input.workspaceId,
        serverId: input.serverId,
        ruleId: input.rule.id,
        fingerprint: item.fingerprint,
        title: item.title,
        category: input.rule.category,
        severity,
        status: 'open',
        details: item.details,
        checkResultId: result.id,
      })
      counts.new += 1
    } else {
      const nextStatus =
        existing.status === 'resolved' || existing.status === 'suppressed'
          ? 'open'
          : existing.status
      db.update(findingInstances)
        .set({
          title: item.title,
          category: input.rule.category,
          severity,
          status: nextStatus,
          lastSeenAt: input.nowSql,
          lastCheckedAt: input.nowSql,
          resolvedAt: nextStatus === 'resolved' ? existing.resolvedAt : null,
          details: item.details,
          checkResultId: result.id,
          updatedAt: input.nowSql,
        })
        .where(eq(findingInstances.id, existing.id))
        .run()
    }
  }

  // 只有本轮真正观察到了结果（pass/fail）才允许解除“未出现”的隐患。
  // skipped 表示没有能力检查、error 表示检查失败，都不能据此判定风险已消失。
  const observed = input.outcomes.some((item) => item.status === 'pass' || item.status === 'fail')
  const fullyObserved = input.outcomes.every(
    (item) => item.status === 'pass' || item.status === 'fail',
  )
  counts.resolved =
    observed && fullyObserved
      ? resolveMissingFindings(db, {
          workspaceId: input.workspaceId,
          serverId: input.serverId,
          ruleId: input.rule.id,
          seenFingerprints: [...seen],
          now: input.nowSql,
        })
      : 0
  return counts
}
