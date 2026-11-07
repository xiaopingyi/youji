import { Fragment } from 'react'
import { Tag, Tooltip } from 'antd'

import { authFetch } from '../../api/client'

export const JOB_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  succeeded: '已完成',
  failed: '失败',
  partial: '部分完成',
  cancelled: '已取消',
}

export const JOB_TYPE_LABELS: Record<string, string> = {
  scan: '只读采集',
  wiki_refresh: 'Wiki 刷新',
  wiki_ai: 'AI 手册生成',
  check: '巡检扫描',
  backup: '备份',
  backup_cleanup: '备份清理',
  change: '变更执行',
  remediation: '自动处置',
}

export const CONDITION_STATE_LABELS: Record<string, string> = {
  firing: '触发中',
  recovered: '已恢复',
  unknown: '状态未知',
  pending: '等待中',
  nodata: '无数据',
}

export const WORKFLOW_STATE_LABELS: Record<string, string> = {
  open: '待处理',
  acknowledged: '已确认',
  investigating: '处理中',
  resolved: '已解决',
  suppressed: '已抑制',
}

export const SEVERITY_LABELS: Record<string, string> = {
  critical: '严重',
  warning: '警告',
  info: '提示',
}

export const CHECK_CATEGORY_LABELS: Record<string, string> = {
  security_baseline: '安全基线',
  fault_sign: '故障征兆',
  anomaly: '异常行为',
  virus: '病毒特征',
}

export const FINDING_STATUS_LABELS: Record<string, string> = {
  open: '待处理',
  acknowledged: '已确认',
  investigating: '处理中',
  resolved: '已解决',
  suppressed: '已例外',
}

export function checkSeverityColor(severity: string) {
  return severity === 'critical' ? 'red' : severity === 'warning' ? 'orange' : 'blue'
}

export const SEVERITY_OPTIONS = [
  { value: 'info', label: '提示' },
  { value: 'warning', label: '警告' },
  { value: 'critical', label: '严重' },
]

export const CHECK_CATEGORY_OPTIONS = [
  { value: 'security_baseline', label: '安全基线' },
  { value: 'fault_sign', label: '故障征兆' },
  { value: 'anomaly', label: '异常行为' },
  { value: 'virus', label: '病毒特征' },
]

export const CHECK_TYPE_OPTIONS = [
  { value: 'ssh_option', label: 'SSH 配置项' },
  { value: 'empty_passwords', label: '空密码账号' },
  { value: 'file_mode', label: '文件权限' },
  { value: 'sudoers_nopasswd', label: 'sudo 免密' },
  { value: 'authorized_keys_mode', label: 'authorized_keys 权限' },
  { value: 'cron_mode', label: '计划任务权限' },
  { value: 'world_writable', label: '全局可写目录' },
  { value: 'suid_paths', label: '可写目录 SUID' },
  { value: 'public_ports', label: '公网端口暴露' },
  { value: 'sysctl', label: '内核参数' },
  { value: 'firewall_active', label: '防火墙状态' },
  { value: 'selinux', label: 'SELinux 状态' },
  { value: 'service_active', label: '服务运行状态' },
  { value: 'ntp_synced', label: '时间同步' },
  { value: 'docker_socket', label: 'Docker Socket 权限' },
  { value: 'root_history', label: 'root 命令历史' },
  { value: 'ld_preload', label: 'LD_PRELOAD 注入' },
  { value: 'tmp_exec', label: '临时目录可执行文件' },
  { value: 'tmp_hidden', label: '临时目录隐藏文件' },
  { value: 'disk_usage', label: '磁盘使用率' },
  { value: 'inode_usage', label: 'inode 使用率' },
  { value: 'failed_services', label: '失败服务' },
  { value: 'oom_events', label: 'OOM 事件' },
  { value: 'zombie_processes', label: '僵尸进程' },
  { value: 'swap_usage', label: 'Swap 使用率' },
  { value: 'memory_usage', label: '内存使用率' },
  { value: 'load_high', label: '系统负载' },
  { value: 'readonly_mounts', label: '只读文件系统' },
  { value: 'uptime_low', label: '近期重启' },
  { value: 'miner_process', label: '挖矿/扫描进程' },
  { value: 'miner_files', label: '挖矿文件' },
  { value: 'suspicious_cron', label: '可疑计划任务' },
]

/* 统一渲染「彩色标签 + 中文」，避免每个表格各写一套 Tag */
export function EnumTag({
  value,
  labels,
  color,
}: {
  value: string
  labels: Record<string, string>
  color?: string
}) {
  return (
    <Tooltip title={value} mouseEnterDelay={0.4}>
      <Tag color={color} className="ops-enum-tag">
        {labels[value] || value}
      </Tag>
    </Tooltip>
  )
}

export function statusColor(status: string) {
  if (status === 'succeeded') return 'green'
  if (status === 'failed') return 'red'
  if (status === 'partial') return 'orange'
  if (status === 'running') return 'blue'
  if (status === 'queued') return 'default'
  return 'default'
}

export function formatDuration(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined) return '—'
  const total = Math.round(seconds)
  if (total < 60) return `${total}s`
  if (total < 3600) return `${Math.floor(total / 60)}m${total % 60}s`
  return `${Math.floor(total / 3600)}h${Math.floor((total % 3600) / 60)}m`
}

export function capacityStatusColor(status: string) {
  if (status === 'exceeded') return 'red'
  if (status === 'forecast') return 'orange'
  if (status === 'low_confidence') return 'gold'
  if (status === 'stable') return 'green'
  if (status === 'no_forecast') return 'blue'
  return 'default'
}

export async function fetchText(url: string): Promise<string> {
  const response = await authFetch(url)
  if (!response.ok) {
    throw new Error((await response.text()) || `HTTP ${response.status}`)
  }
  return response.text()
}

export function downloadText(content: string, filename: string, type: string) {
  const blob = new Blob([content], { type })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

// 容器/快照类伪挂载会在 df 里重复几十行，磁盘列只保留真实文件系统
export function diskIsNoise(mount: string, filesystem = '') {
  const fs = filesystem.trim().toLowerCase()
  if (
    ['tmpfs', 'devtmpfs', 'squashfs', 'overlay', 'aufs', 'nsfs', 'shm', 'efivarfs'].includes(
      fs,
    )
  ) {
    return true
  }
  const path = mount.trim()
  return [
    '/var/lib/docker/',
    '/var/lib/containerd/',
    '/var/lib/containers/',
    '/var/lib/kubelet/',
    '/run/docker/',
    '/run/containerd/',
    '/snap/',
    '/sys/',
  ].some((prefix) => path.startsWith(prefix))
}

export function diskCell(rows: { mount: string; value: number }[]) {
  if (!rows.length) return '—'
  const peak = rows[0]
  const body = (
    <span className="ops-disk-cell">
      <span className="ops-disk-value">{peak.value.toFixed(0)}%</span>
      <span className="ops-disk-mount">{peak.mount}</span>
      {rows.length > 1 && <span className="ops-disk-more">+{rows.length - 1}</span>}
    </span>
  )
  if (rows.length === 1) return body
  return (
    <Tooltip
      title={
        <div className="ops-disk-tip">
          {rows.map((row) => (
            <Fragment key={row.mount}>
              <span>{row.mount}</span>
              <span>{row.value.toFixed(0)}%</span>
            </Fragment>
          ))}
        </div>
      }
    >
      {body}
    </Tooltip>
  )
}
