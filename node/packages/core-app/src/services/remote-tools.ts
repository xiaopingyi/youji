import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'

import type { RemoteToolContext, RemoteToolExecutor } from './remote-executor'

const HOST = { type: 'string', description: '服务器别名或 ID（必须在项目授权范围内）' } as const
const WORKSPACE = { type: 'string', description: '项目 ID；省略时使用当前会话绑定项目' } as const

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  flags: { read_only: boolean; destructive?: boolean; requires_approval?: boolean },
): AgentTool {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required },
    read_only: flags.read_only,
    destructive: flags.destructive ?? false,
    requires_approval: flags.requires_approval ?? false,
    executor: 'server',
  }
}

/** Node 侧已接入真实执行链路的运维工具；与 contracts/tools.json 的参数保持一致。 */
export const REMOTE_AGENT_TOOLS: AgentTool[] = [
  tool(
    'run_command',
    '在目标主机执行单条受控只读命令（由命令策略判定 allow/ask/deny）；可用 jump_hosts 指定已授权的 ad-hoc 跳板链',
    {
      host: HOST,
      command: { type: 'string' },
      jump_hosts: {
        type: 'array',
        maxItems: 4,
        uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: 200 },
        description: '按顺序连接的 ad-hoc 跳板链，每跳必须在授权范围内',
      },
      timeout_seconds: { type: 'integer', minimum: 1, maximum: 600 },
    },
    ['host', 'command'],
    { read_only: false, destructive: false, requires_approval: true },
  ),
  tool(
    'run_shell',
    '完全访问模式下在目标主机执行 Shell（支持管道/重定向，仍受命令策略约束）；可用 jump_hosts 指定已授权的 ad-hoc 跳板链',
    {
      host: HOST,
      command: { type: 'string' },
      jump_hosts: {
        type: 'array',
        maxItems: 4,
        uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: 200 },
        description: '按顺序连接的 ad-hoc 跳板链，每跳必须在授权范围内',
      },
      timeout_seconds: { type: 'integer', minimum: 1, maximum: 600 },
    },
    ['host', 'command'],
    { read_only: false, destructive: true, requires_approval: true },
  ),
  tool(
    'remote_file_stat',
    '查看远程文件大小、权限、修改时间和类型。',
    { host: HOST, path: { type: 'string' } },
    ['host', 'path'],
    { read_only: true },
  ),
  tool(
    'remote_file_read',
    '读取远程文本文件（直连 SFTP 最多 5MB，命令通道最多 64KB）。',
    {
      host: HOST,
      path: { type: 'string' },
      max_bytes: { type: 'integer', minimum: 1, maximum: 1_000_000 },
    },
    ['host', 'path'],
    { read_only: true },
  ),
  tool(
    'remote_file_write',
    '原子写入远程文本文件；写入前自动备份当前文件。',
    {
      host: HOST,
      path: { type: 'string' },
      content: { type: 'string' },
      workspace_id: WORKSPACE,
    },
    ['host', 'path', 'content'],
    { read_only: false, destructive: true, requires_approval: true },
  ),
  tool(
    'remote_file_delete',
    '删除远程文件；删除前自动备份。',
    { host: HOST, path: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'path'],
    { read_only: false, destructive: true, requires_approval: true },
  ),
  tool(
    'file_backup_create',
    '按规则为远程文件创建备份；jar 等制品默认同目录备份。',
    { host: HOST, path: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'path'],
    { read_only: false, requires_approval: true },
  ),
  tool(
    'file_backup_list',
    '列出某个远程文件的历史备份版本。',
    { host: HOST, path: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'path'],
    { read_only: true },
  ),
  tool(
    'file_backup_diff',
    '对比备份与当前文件；文本显示 diff，制品显示哈希/大小。',
    { host: HOST, backup_id: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'backup_id'],
    { read_only: true },
  ),
  tool(
    'file_backup_restore',
    '恢复指定备份版本；恢复前会再次备份当前文件。',
    { host: HOST, backup_id: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'backup_id'],
    { read_only: false, destructive: true, requires_approval: true },
  ),
  tool(
    'file_backup_cleanup_plan',
    '列出可清理的备份版本，不删除任何文件。',
    { host: HOST, path: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'path'],
    { read_only: true },
  ),
  tool(
    'file_backup_cleanup',
    '按保留策略清理过期备份版本；只删除清理计划中的未 pin 版本。',
    { host: HOST, path: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'path'],
    { read_only: false, destructive: true, requires_approval: true },
  ),
  tool(
    'upload_to_server',
    '把已授权本地上传目录中的文件通过 SFTP 上传到服务器；远端路径必须位于服务器允许写入的根目录内。需要人工审批，上传后校验大小并返回 sha256。',
    {
      host: HOST,
      local_path: { type: 'string' },
      remote_path: { type: 'string' },
      timeout_seconds: { type: 'integer', minimum: 5, maximum: 300 },
    },
    ['host', 'local_path', 'remote_path'],
    { read_only: false, destructive: true, requires_approval: true },
  ),
  tool(
    'file_backup_delete',
    '删除一个未 pin 的备份版本；需要人工确认。',
    { host: HOST, backup_id: { type: 'string' }, workspace_id: WORKSPACE },
    ['host', 'backup_id'],
    { read_only: false, destructive: true, requires_approval: true },
  ),
]

export interface RemoteAgentTools {
  tools: AgentTool[]
  call(
    toolName: string,
    args: Record<string, unknown>,
    context?: RemoteToolContext,
  ): Promise<ToolExecution>
}

export function createRemoteAgentTools(executor: RemoteToolExecutor): RemoteAgentTools {
  return {
    tools: REMOTE_AGENT_TOOLS,
    async call(toolName, args, context = {}) {
      const result = await executor.run(toolName, args, context)
      return { content: result.content, isError: !result.ok }
    },
  }
}
