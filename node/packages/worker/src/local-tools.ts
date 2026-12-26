import { realpathSync } from 'node:fs'
import { readFile, readdir, stat, writeFile, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import type { AgentTool } from '@ops-agent/core-agent'
import type { OpsDatabase } from '@ops-agent/core-db'

import { createSettingsMiscService } from '@ops-agent/core-app'

/** 本机任意目录工具：工作区与授权根内自动放行，其余路径转审批。 */

const MAX_READ_BYTES = 1_000_000

export const LOCAL_TOOLS: AgentTool[] = [
  {
    name: 'local_read',
    description: '读取本机文本文件（授权目录内自动放行，其他路径需审批）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        max_bytes: { type: 'integer', minimum: 1, maximum: 1000000 },
      },
      required: ['path'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'local_list',
    description: '列出本机目录',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'local_write',
    description: '写入本机文本文件（需要审批）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    read_only: false,
    destructive: false,
    requires_approval: true,
    executor: 'server',
  },
]

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

function resolveReal(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    const parent = dirname(target)
    if (parent === target) return target
    const tail = target.slice(parent.length).replace(/^[/\\]+/, '')
    return resolve(resolveReal(parent), tail)
  }
}

export function expandPath(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const expanded =
    trimmed === '~'
      ? (process.env.HOME ?? trimmed)
      : trimmed.startsWith('~/')
        ? resolve(process.env.HOME ?? '~', trimmed.slice(2))
        : resolve(trimmed)
  return resolveReal(expanded)
}

function normalizeForCompare(value: string): string {
  return CASE_INSENSITIVE_FS ? value.toLowerCase() : value
}

function isInside(root: string, path: string): boolean {
  const rel = relative(normalizeForCompare(root), normalizeForCompare(path))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function matchesSensitive(path: string, sensitive: string[]): boolean {
  const extra: string[] = []
  if (process.env.OPS_AGENT_DATA_DIR?.trim()) extra.push(process.env.OPS_AGENT_DATA_DIR.trim())
  return [...sensitive, ...extra].some((item) => isInside(expandPath(item), path))
}

export type LocalDecision = 'allow' | 'ask' | 'deny'

export function decideLocalTool(
  db: OpsDatabase,
  toolName: string,
  args: Record<string, unknown>,
  workspaceRoot: string | null,
): LocalDecision {
  const path = expandPath(String(args.path ?? ''))
  if (!path) return 'deny'
  const settings = createSettingsMiscService(db).local.get()
  if (!settings.enabled) return 'deny'
  if (matchesSensitive(path, settings.sensitivePaths)) return 'deny'
  const write = toolName === 'local_write'
  if (workspaceRoot && isInside(workspaceRoot, path)) {
    return write ? 'ask' : 'allow'
  }
  const granted = settings.roots.find((root) => isInside(expandPath(root.path), path))
  if (granted) {
    if (write) return granted.write && settings.mode === 'auto' ? 'allow' : 'ask'
    return granted.read ? 'allow' : 'ask'
  }
  if (settings.mode === 'deny') return 'deny'
  if (settings.mode === 'auto' && !write) return 'allow'
  if (settings.mode === 'readonly' && write) return 'ask'
  return 'ask'
}

export async function executeLocalTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<string> {
  const path = expandPath(String(args.path ?? ''))
  if (toolName === 'local_read') {
    const limit = Math.max(1, Math.min(Number(args.max_bytes ?? MAX_READ_BYTES), MAX_READ_BYTES))
    const data = await readFile(path)
    if (data.length > limit) throw new Error(`文件超过读取上限（${limit} bytes）`)
    return data.toString('utf8')
  }
  if (toolName === 'local_list') {
    const entries = await readdir(path, { withFileTypes: true })
    return entries
      .map((entry) => `${entry.isDirectory() ? 'd' : 'f'} ${entry.name}`)
      .sort()
      .join('\n')
  }
  if (toolName === 'local_write') {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, String(args.content ?? ''), 'utf8')
    return `已写入 ${path}`
  }
  throw new Error(`未知本机工具：${toolName}`)
}

export async function localFileSize(path: string): Promise<number> {
  return (await stat(expandPath(path))).size
}
