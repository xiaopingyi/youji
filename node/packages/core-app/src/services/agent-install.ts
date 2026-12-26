import { readFileSync } from 'node:fs'

import { getEndpoint, type OpsDatabase } from '@ops-agent/core-db'

import type { RemoteToolExecutor } from './remote-executor'

export interface AgentInstallStep {
  label: string
  ok: boolean
  detail: string
}

export interface AgentInstallResult {
  endpoint_id: string
  server_alias: string
  server_url: string
  status: 'installed' | 'failed'
  node_path: string | null
  client_path: string
  env_path: string
  service_path: string
  state_dir: string
  steps: AgentInstallStep[]
  error?: string
}

const CLIENT_PATH = '/opt/ops-agent/agent-client.mjs'
const ENV_PATH = '/etc/ops-agent/agent.env'
const SERVICE_PATH = '/etc/systemd/system/ops-agent-client.service'
const SERVICE_NAME = 'ops-agent-client.service'
const STATE_DIR = '/var/lib/ops-agent'

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function base64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

function unitFile(nodePath: string): string {
  return `[Unit]
Description=YOUJI Agent Client
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${ENV_PATH}
ExecStart=${nodePath} ${CLIENT_PATH}
WorkingDirectory=/opt/ops-agent
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`
}

function envFile(serverUrl: string, token: string, stateDir: string): string {
  return [
    `OPS_AGENT_SERVER_URL=${serverUrl}`,
    `OPS_AGENT_ENROLLMENT_TOKEN=${token}`,
    `OPS_AGENT_STATE_DIR=${stateDir}`,
    '',
  ].join('\n')
}

function validateServerUrl(serverUrl: string): string | null {
  try {
    const url = new URL(serverUrl)
    if (!['http:', 'https:'].includes(url.protocol)) return '回连地址必须是 http:// 或 https://'
    if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)) {
      return '回连地址不能是本机回环地址；远程服务器无法访问 127.0.0.1'
    }
    return null
  } catch {
    return '回连地址格式不正确'
  }
}

async function runStep(
  executor: RemoteToolExecutor,
  host: string,
  steps: AgentInstallStep[],
  label: string,
  command: string,
  timeoutMs = 30_000,
): Promise<void> {
  const result = await executor.exec(host, command, timeoutMs)
  const ok = result.code === 0
  const detail = (ok ? result.stdout : result.stderr || result.stdout).trim().slice(0, 500)
  steps.push({ label, ok, detail: detail || (ok ? '完成' : '命令失败') })
  if (!ok) throw new Error(`${label}失败：${detail || `退出码 ${result.code}`}`)
}

/**
 * 通过现有 SSH 通道安装被控端。
 *
 * 前提：目标机可 SSH、Linux + systemd + Node 18+、当前 SSH 用户可 root 或免密 sudo。
 * 安装动作只写 /opt/ops-agent、/etc/ops-agent 和 systemd unit；不安装 Node、不改 SSH。
 */
export async function installAgentEndpoint(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  input: {
    endpointId: string
    serverUrl: string
    enrollmentToken: string
    agentClientPath: string
  },
): Promise<AgentInstallResult> {
  const endpoint = getEndpoint(db, input.endpointId)
  const base = {
    endpoint_id: input.endpointId,
    server_alias: endpoint?.serverAlias ?? '',
    server_url: input.serverUrl,
    node_path: null as string | null,
    client_path: CLIENT_PATH,
    env_path: ENV_PATH,
    service_path: SERVICE_PATH,
    state_dir: STATE_DIR,
    steps: [] as AgentInstallStep[],
  }
  const steps = base.steps
  if (!endpoint) {
    return { ...base, status: 'failed', error: 'Agent 端点不存在' }
  }
  const urlError = validateServerUrl(input.serverUrl)
  if (urlError) {
    steps.push({ label: '检查回连地址', ok: false, detail: urlError })
    return { ...base, status: 'failed', error: urlError }
  }
  if (!input.enrollmentToken.trim()) {
    steps.push({ label: '检查注册令牌', ok: false, detail: '注册令牌为空' })
    return { ...base, status: 'failed', error: '注册令牌为空' }
  }
  let clientSource: string
  try {
    clientSource = readFileSync(input.agentClientPath, 'utf8')
  } catch {
    const error = `找不到被控端客户端：${input.agentClientPath}`
    steps.push({ label: '读取客户端', ok: false, detail: error })
    return { ...base, status: 'failed', error }
  }

  try {
    const probe = await executor.exec(
      endpoint.serverAlias,
      'echo UID:$(id -u); echo NODE:$(command -v node || true); echo SYSTEMCTL:$(command -v systemctl || true)',
      15_000,
    )
    const lines = probe.stdout.split('\n')
    const field = (prefix: string) =>
      lines.find((line) => line.trim().startsWith(prefix))?.trim().slice(prefix.length) ?? ''
    const uidRaw = field('UID:')
    const nodePath = field('NODE:')
    const systemctl = field('SYSTEMCTL:')
    const uid = Number(uidRaw)
    steps.push({
      label: '检查运行环境',
      ok: probe.code === 0 && Boolean(nodePath) && Boolean(systemctl),
      detail: `uid=${uidRaw || '未知'} · node=${nodePath || '未找到'} · systemd=${systemctl || '未找到'}`,
    })
    if (probe.code !== 0 || !nodePath || !systemctl) {
      throw new Error('目标机缺少 Node.js 或 systemd，已停止安装')
    }
    base.node_path = nodePath

    let prefix = ''
    if (uid !== 0) {
      const sudo = await executor.exec(endpoint.serverAlias, 'sudo -n true', 10_000)
      steps.push({
        label: '检查 sudo 权限',
        ok: sudo.code === 0,
        detail: sudo.code === 0 ? '免密 sudo 可用' : '当前 SSH 用户不是 root，且没有免密 sudo',
      })
      if (sudo.code !== 0) throw new Error('需要 root 或免密 sudo 才能写系统目录和启动服务')
      prefix = 'sudo -n '
    } else {
      steps.push({ label: '检查 sudo 权限', ok: true, detail: '当前用户为 root' })
    }

    await runStep(
      executor,
      endpoint.serverAlias,
      steps,
      '创建目录',
      `${prefix}mkdir -p /opt/ops-agent /etc/ops-agent /var/lib/ops-agent`,
    )
    await runStep(
      executor,
      endpoint.serverAlias,
      steps,
      '写入客户端',
      `printf %s ${shellQuote(base64(clientSource))} | base64 -d | ${prefix}tee ${CLIENT_PATH} >/dev/null && ${prefix}chmod 0755 ${CLIENT_PATH}`,
    )
    await runStep(
      executor,
      endpoint.serverAlias,
      steps,
      '写入环境文件',
      `printf %s ${shellQuote(base64(envFile(input.serverUrl, input.enrollmentToken, STATE_DIR)))} | base64 -d | ${prefix}tee ${ENV_PATH} >/dev/null && ${prefix}chmod 0600 ${ENV_PATH}`,
    )
    await runStep(
      executor,
      endpoint.serverAlias,
      steps,
      '写入 systemd 服务',
      `printf %s ${shellQuote(base64(unitFile(nodePath)))} | base64 -d | ${prefix}tee ${SERVICE_PATH} >/dev/null && ${prefix}chmod 0644 ${SERVICE_PATH}`,
    )
    await runStep(
      executor,
      endpoint.serverAlias,
      steps,
      '启动服务',
      `${prefix}systemctl daemon-reload && ${prefix}systemctl enable ${SERVICE_NAME} && ${prefix}systemctl restart ${SERVICE_NAME}`,
      60_000,
    )
    const active = await executor.exec(
      endpoint.serverAlias,
      `${prefix}systemctl is-active ${SERVICE_NAME}`,
      15_000,
    )
    const activeOk = active.code === 0 && active.stdout.trim() === 'active'
    steps.push({
      label: '检查服务状态',
      ok: activeOk,
      detail: activeOk ? '服务 active' : active.stderr || active.stdout || '服务未启动',
    })
    if (!activeOk) throw new Error('服务已写入但未启动，请查看 systemctl status')

    let sawActive = false
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      const current = getEndpoint(db, endpoint.id)
      if (current?.status === 'active') {
        sawActive = true
        break
      }
    }
    steps.push({
      label: '等待心跳',
      ok: sawActive,
      detail: sawActive ? '端点状态已变为已连接' : '20 秒内未收到心跳，请检查回连地址和 Agent 日志',
    })
    if (!sawActive) throw new Error('服务已启动，但 YOUJI 未收到被控端心跳')
    return { ...base, status: 'installed' }
  } catch (error) {
    return {
      ...base,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
