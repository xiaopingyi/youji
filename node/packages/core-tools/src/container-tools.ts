/**
 * Docker / Kubernetes 结构化工具。
 *
 * 与 Python 的 ops_agent.container_tools 对齐：命令由模板 + 白名单参数拼装，
 * 永不接受任意 Shell；标识符先按 Python 同款正则校验再落命令。
 */

import type { BuiltinTool, ExecFn } from './builtins'

const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const DNS_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/
const SELECTOR_RE = /^[A-Za-z0-9_.\-/=!, ]{1,200}$/

const K8S_KINDS: Record<string, string> = {
  pods: 'pods',
  deployments: 'deployments',
  services: 'services',
  nodes: 'nodes',
  events: 'events',
  namespaces: 'namespaces',
}
const NAMESPACED_KINDS = new Set(['pods', 'deployments', 'services', 'events'])
const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease'])

const MAX_OUTPUT_CHARS = 20_000
const SAFE_ARG = /^[\w@%+=:,./-]+$/

export interface CreateContainerToolsOptions {
  exec: ExecFn
  allowedHosts?: readonly string[]
}

export interface ContainerTools {
  docker_ps: BuiltinTool
  docker_logs: BuiltinTool
  docker_container_action: BuiltinTool
  k8s_get: BuiltinTool
  k8s_logs: BuiltinTool
  k8s_rollout: BuiltinTool
  k8s_delete_pod: BuiltinTool
}

/** Python 的真值语义：0 / false / 空串 / null 视为缺省。 */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value.length > 0
  return true
}

function text(value: unknown, fallback = ''): string {
  return (truthy(value) ? String(value) : fallback).trim()
}

function integer(value: unknown): number {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error(`参数必须是整数：${value}`)
    return value
  }
  const raw = String(value).trim()
  if (!/^[+-]?\d+$/.test(raw)) throw new Error(`参数必须是整数：${raw}`)
  return Number(raw)
}

function intOr(value: unknown, fallback: number): number {
  return integer(truthy(value) ? value : fallback)
}

/** 等价于 Python shlex.join：安全参数原样输出，其余单引号包裹。 */
function shellJoin(argv: readonly string[]): string {
  return argv.map((arg) => (SAFE_ARG.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`)).join(' ')
}

/** 等价于 Python 的 _format_output：stdout + stderr 合并、裁剪、空输出占位。 */
function formatOutput(stdout: string, stderr: string): string {
  const output = `${stdout}${stderr}`.trim()
  if (!output) return '(无输出)'
  if (output.length <= MAX_OUTPUT_CHARS) return output
  const marker = '\n...[输出已截断]'
  return output.slice(0, MAX_OUTPUT_CHARS - marker.length) + marker
}

export function createContainerTools(options: CreateContainerToolsOptions): ContainerTools {
  const { exec, allowedHosts } = options

  function hostOf(arguments_: Record<string, unknown>): string {
    const host = truthy(arguments_.host) ? String(arguments_.host) : ''
    if (!host) throw new Error('host 不能为空')
    if (allowedHosts !== undefined && !allowedHosts.includes(host)) {
      throw new Error(`主机 ${host} 不在授权列表`)
    }
    return host
  }

  function containerOf(arguments_: Record<string, unknown>): string {
    const value = text(arguments_.container)
    if (!CONTAINER_RE.test(value)) throw new Error('容器名格式不合法')
    return value
  }

  function namespaceOf(arguments_: Record<string, unknown>, fallback = 'default'): string {
    const value = text(arguments_.namespace, fallback)
    if (!DNS_LABEL_RE.test(value) || value.length > 63) throw new Error('命名空间格式不合法')
    return value
  }

  function k8sName(arguments_: Record<string, unknown>, field: string): string {
    const value = text(arguments_[field])
    if (!DNS_NAME_RE.test(value) || value.length > 253) throw new Error(`${field} 格式不合法`)
    return value
  }

  async function run(host: string, argv: readonly string[]): Promise<string> {
    const command = shellJoin(argv)
    const result = await exec(host, command)
    // 非零退出码必须作为错误返回，否则 SSH/命令失败会被当成「(无输出)」。
    if (result.code !== 0) {
      throw new Error(`命令失败（${result.code}）：${result.stderr.trim() || command}`)
    }
    return formatOutput(result.stdout, result.stderr)
  }

  const dockerPs: BuiltinTool = {
    name: 'docker_ps',
    description: '列出目标主机上的 Docker 容器（只读）。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '目标主机别名' },
        all: { type: 'boolean', description: '是否包含已停止容器' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: '最多返回容器数，默认 50',
        },
      },
      required: ['host'],
    },
    read_only: true,
    policy_driven: true,
    domain: 'container',
    tags: ['docker', 'container', 'readonly'],
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const limit = intOr(arguments_.limit, 50)
      if (limit < 1 || limit > 200) throw new Error('limit 必须在 1-200 之间')
      const argv = [
        'docker',
        'ps',
        '--no-trunc',
        '--format',
        '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}',
      ]
      if (truthy(arguments_.all)) argv.push('-a')
      else argv.push('--last', String(limit))
      return run(host, argv)
    },
  }

  const dockerLogs: BuiltinTool = {
    name: 'docker_logs',
    description: '读取指定 Docker 容器日志（只读）。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '目标主机别名' },
        container: { type: 'string', description: '容器名或 ID' },
        lines: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: '日志行数，默认 200',
        },
        timestamps: { type: 'boolean', description: '是否显示时间戳' },
      },
      required: ['host', 'container'],
    },
    read_only: true,
    policy_driven: true,
    domain: 'container',
    tags: ['docker', 'logs', 'readonly'],
    content_trust: 'untrusted',
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const container = containerOf(arguments_)
      const lines = intOr(arguments_.lines, 200)
      if (lines < 1 || lines > 500) throw new Error('lines 必须在 1-500 之间')
      const argv = ['docker', 'logs', '--tail', String(lines)]
      if (truthy(arguments_.timestamps)) argv.push('--timestamps')
      argv.push(container)
      return run(host, argv)
    },
  }

  const dockerContainerAction: BuiltinTool = {
    name: 'docker_container_action',
    description: '对 Docker 容器执行 start/stop/restart/remove（写操作，需要审批）。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '目标主机别名' },
        container: { type: 'string', description: '容器名或 ID' },
        action: {
          type: 'string',
          enum: ['start', 'stop', 'restart', 'remove'],
          description: '容器操作',
        },
      },
      required: ['host', 'container', 'action'],
    },
    read_only: false,
    destructive: true,
    requires_approval: true,
    policy_driven: true,
    approval_summary: (arguments_) =>
      `Docker ${display(arguments_.action)} 容器 ${display(arguments_.container)}` +
      `（主机 ${display(arguments_.host)}）`,
    domain: 'container',
    tags: ['docker', 'container', 'write'],
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const container = containerOf(arguments_)
      const action = text(arguments_.action).toLowerCase()
      if (!['start', 'stop', 'restart', 'remove'].includes(action)) {
        throw new Error('action 必须是 start/stop/restart/remove')
      }
      const command = action === 'remove' ? 'rm' : action
      return run(host, ['docker', command, container])
    },
  }

  const k8sGet: BuiltinTool = {
    name: 'k8s_get',
    description: '查询 Kubernetes 资源（只读），支持 pods/deployments/services/nodes/events。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '执行 kubectl 的主机别名' },
        kind: {
          type: 'string',
          enum: ['pods', 'deployments', 'services', 'nodes', 'events', 'namespaces'],
          description: '资源类型，默认 pods',
        },
        namespace: {
          type: 'string',
          description: '命名空间，默认 default；集群级资源忽略',
        },
        name: { type: 'string', description: '可选，单个资源名' },
        label_selector: {
          type: 'string',
          description: '可选，标签选择器，例如 app=web',
        },
      },
      required: ['host'],
    },
    read_only: true,
    policy_driven: true,
    domain: 'kubernetes',
    tags: ['k8s', 'kubernetes', 'readonly'],
    content_trust: 'untrusted',
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const kind = text(arguments_.kind, 'pods').toLowerCase()
      if (!(kind in K8S_KINDS)) {
        throw new Error('kind 必须是 pods/deployments/services/nodes/events/namespaces')
      }
      const argv = ['kubectl', 'get', K8S_KINDS[kind] ?? kind]
      if (NAMESPACED_KINDS.has(kind)) argv.push('-n', namespaceOf(arguments_))
      if (text(arguments_.name)) argv.push(k8sName(arguments_, 'name'))
      const selector = text(arguments_.label_selector)
      if (selector) {
        if (!SELECTOR_RE.test(selector)) throw new Error('label_selector 格式不合法')
        argv.push('-l', selector)
      }
      argv.push('-o', 'wide')
      return run(host, argv)
    },
  }

  const k8sLogs: BuiltinTool = {
    name: 'k8s_logs',
    description: '读取 Kubernetes Pod 日志（只读）。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '执行 kubectl 的主机别名' },
        pod: { type: 'string', description: 'Pod 名称' },
        namespace: { type: 'string', description: '命名空间，默认 default' },
        container: { type: 'string', description: '可选，Pod 内的容器名' },
        lines: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
          description: '日志行数，默认 200',
        },
        previous: {
          type: 'boolean',
          description: '是否读取上一次实例的日志',
        },
      },
      required: ['host', 'pod'],
    },
    read_only: true,
    policy_driven: true,
    domain: 'kubernetes',
    tags: ['k8s', 'logs', 'readonly'],
    content_trust: 'untrusted',
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const namespace = namespaceOf(arguments_)
      const pod = k8sName(arguments_, 'pod')
      const lines = intOr(arguments_.lines, 200)
      if (lines < 1 || lines > 1000) throw new Error('lines 必须在 1-1000 之间')
      const argv = ['kubectl', 'logs', '-n', namespace, pod, '--tail', String(lines)]
      const container = text(arguments_.container)
      if (container) {
        if (!CONTAINER_RE.test(container)) throw new Error('container 格式不合法')
        argv.push('-c', container)
      }
      if (truthy(arguments_.previous)) argv.push('--previous')
      return run(host, argv)
    },
  }

  const k8sRollout: BuiltinTool = {
    name: 'k8s_rollout',
    description: '重启或扩缩 Kubernetes Deployment（写操作，需要审批）。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '执行 kubectl 的主机别名' },
        deployment: { type: 'string', description: 'Deployment 名称' },
        namespace: { type: 'string', description: '命名空间，默认 default' },
        action: {
          type: 'string',
          enum: ['restart', 'scale'],
          description: 'restart 或 scale',
        },
        replicas: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          description: 'scale 时的副本数',
        },
      },
      required: ['host', 'deployment', 'action'],
    },
    read_only: false,
    destructive: false,
    requires_approval: true,
    policy_driven: true,
    approval_summary: (arguments_) =>
      `Kubernetes ${display(arguments_.action)} Deployment ` +
      `${display(arguments_.deployment)}（命名空间 ${namespaceLabel(arguments_.namespace)}）`,
    domain: 'kubernetes',
    tags: ['k8s', 'deployment', 'write'],
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const namespace = namespaceOf(arguments_)
      const deployment = k8sName(arguments_, 'deployment')
      const action = text(arguments_.action, 'restart').toLowerCase()
      let argv: string[]
      if (action === 'restart') {
        argv = ['kubectl', 'rollout', 'restart', `deployment/${deployment}`, '-n', namespace]
      } else if (action === 'scale') {
        if (arguments_.replicas === undefined || arguments_.replicas === null) {
          throw new Error('scale 必须提供 replicas')
        }
        const replicas = integer(arguments_.replicas)
        if (replicas < 0 || replicas > 100) throw new Error('replicas 必须在 0-100 之间')
        argv = [
          'kubectl',
          'scale',
          `deployment/${deployment}`,
          `--replicas=${replicas}`,
          '-n',
          namespace,
        ]
      } else {
        throw new Error('action 必须是 restart 或 scale')
      }
      return run(host, argv)
    },
  }

  const k8sDeletePod: BuiltinTool = {
    name: 'k8s_delete_pod',
    description: '删除 Kubernetes Pod（写操作，需要审批）。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '执行 kubectl 的主机别名' },
        pod: { type: 'string', description: 'Pod 名称' },
        namespace: { type: 'string', description: '命名空间，默认 default' },
      },
      required: ['host', 'pod'],
    },
    read_only: false,
    destructive: true,
    requires_approval: true,
    policy_driven: true,
    approval_summary: (arguments_) =>
      `删除 Pod ${display(arguments_.pod)}` +
      `（命名空间 ${namespaceLabel(arguments_.namespace)}，主机 ${display(arguments_.host)}）`,
    domain: 'kubernetes',
    tags: ['k8s', 'pod', 'write', 'destructive'],
    execute: async (arguments_) => {
      const host = hostOf(arguments_)
      const namespace = namespaceOf(arguments_)
      const pod = k8sName(arguments_, 'pod')
      // Python 在 command_policy 层硬拒绝系统命名空间，这里保持同一错误文案。
      if (SYSTEM_NAMESPACES.has(namespace)) {
        throw new Error(`禁止删除系统命名空间 ${namespace} 中的 Pod：${pod}`)
      }
      return run(host, ['kubectl', 'delete', 'pod', pod, '-n', namespace, '--wait=false'])
    },
  }

  return {
    docker_ps: dockerPs,
    docker_logs: dockerLogs,
    docker_container_action: dockerContainerAction,
    k8s_get: k8sGet,
    k8s_logs: k8sLogs,
    k8s_rollout: k8sRollout,
    k8s_delete_pod: k8sDeletePod,
  }
}

/** Python f-string 的 None 展示。 */
function display(value: unknown): string {
  return value === undefined || value === null ? 'None' : String(value)
}

function namespaceLabel(value: unknown): string {
  return truthy(value) ? String(value) : 'default'
}
