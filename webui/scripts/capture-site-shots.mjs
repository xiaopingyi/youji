/**
 * 使用构建后的真实 React UI + 确定性示例数据（10.20.0.x 虚构主机），
 * 以 1440×900（16:10 标准桌面比例）自动重拍官网全部 12 张浅色/深色高清截图。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from '@playwright/test'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const outDir = path.resolve(webuiRoot, '..', 'docs', 'assets')
const PORT = 4179
const BASE_URL = `http://127.0.0.1:${PORT}`

const NOW = '2026-11-25T09:10:00.000Z'
const START = '2026-11-25T09:09:42.000Z'
const END = '2026-11-25T09:09:50.000Z'

const WORKSPACES = [
  {
    id: 'ws-prod',
    name: '核心业务集群',
    description: '生产 Web、API 与数据库集群（示例环境 10.20.0.x）',
    folders: [{ path: '/srv/ecommerce-ops', label: 'ecommerce-ops' }],
    enabled: true,
    created_at: NOW,
    updated_at: NOW,
  },
]

function makeServer(s) {
  return {
    id: s.id,
    alias: s.alias,
    name: s.name,
    group_name: s.group_name,
    description: s.description ?? null,
    config_alias: null,
    interaction_profile_id: null,
    interaction_profile_name: null,
    interaction_vars: {},
    address: s.address,
    ssh_user: s.ssh_user,
    ssh_port: s.ssh_port ?? 22,
    identity_file: '~/.ssh/id_ed25519',
    resolved_ssh: null,
    auth_method: s.auth_method ?? 'key',
    has_password: false,
    otp_credential_id: null,
    otp_mode: 'interactive',
    jump_target_id: s.jump_target_id ?? null,
    jump_target_alias: s.jump_target_alias ?? null,
    jump_only: Boolean(s.jump_only),
    compat_mode: 'native',
    compat_menu_pattern: '',
    compat_menu_choice: '',
    compat_otp_pattern: '',
    compat_tssh_path: null,
    compat_post_steps: '',
    compat_user: null,
    has_compat_password: false,
    connections: [],
    default_connection: null,
    legacy_connection: false,
    restartable_services: s.restartable_services ?? ['nginx'],
    read_roots: s.read_roots ?? ['/etc/nginx', '/var/log'],
    enabled: true,
    last_tested_at: NOW,
    last_test_ok: true,
    last_test_error: null,
    created_at: NOW,
    updated_at: NOW,
  }
}

const SERVERS = [
  makeServer({
    id: 'srv-web-01',
    alias: 'web-01',
    name: 'web-01（华东入口）',
    address: '10.20.0.11',
    ssh_user: 'ops',
    group_name: '生产接入层',
    description: '生产 Nginx 反向代理与 Go 订单网关入口',
    read_roots: ['/etc/nginx', '/var/log', '/opt/app'],
  }),
  makeServer({
    id: 'srv-web-02',
    alias: 'web-02',
    name: 'web-02（华东备机）',
    address: '10.20.0.12',
    ssh_user: 'ops',
    group_name: '生产接入层',
    description: '生产双活入口备机，承担灰度切流与热备',
    read_roots: ['/etc/nginx', '/var/log'],
  }),
  makeServer({
    id: 'srv-db-01',
    alias: 'db-primary',
    name: 'db-primary（主库）',
    address: '10.20.0.21',
    ssh_user: 'dba',
    ssh_port: 2222,
    jump_target_id: 'srv-bastion',
    jump_target_alias: 'bastion-prod',
    group_name: '核心数据层',
    description: 'PostgreSQL 16 主库，经由 bastion-prod 跳板直连',
    read_roots: ['/var/log/postgresql', '/etc/postgresql'],
  }),
  makeServer({
    id: 'srv-redis-01',
    alias: 'redis-01',
    name: 'redis-01（缓存节点）',
    address: '10.20.0.31',
    ssh_user: 'ops',
    group_name: '核心数据层',
    description: 'Redis 7 会话与热点商品缓存节点',
    read_roots: ['/etc/redis', '/var/log/redis'],
  }),
  makeServer({
    id: 'srv-bastion',
    alias: 'bastion-prod',
    name: 'bastion-prod（生产跳板）',
    address: '10.20.0.1',
    ssh_user: 'jump',
    auth_method: 'otp',
    jump_only: true,
    group_name: '入口堡垒',
    description: '生产内网统一跳板机，支持硬件 TOTP 动态码',
    read_roots: [],
  }),
]

const SESSIONS = [
  {
    id: 's-inspect',
    title: 'web-01 磁盘与服务巡检',
    workspace_id: 'ws-prod',
    model_provider_id: 'prov-ds',
    model_entry_id: 'm-ds-flash',
    project_alias: 'web-01',
    project_aliases: ['web-01'],
    permission_mode: 'auto',
    plan_approval: false,
    goal_mode: false,
    goal_max_rounds: 3,
    share_memory: true,
    pinned: true,
    unread: false,
    last_run_status: 'succeeded',
    last_run_at: NOW,
    created_at: START,
    updated_at: NOW,
  },
  {
    id: 's-approval',
    title: 'web-01 Nginx 并发参数调整',
    workspace_id: 'ws-prod',
    model_provider_id: 'prov-ds',
    model_entry_id: 'm-ds-flash',
    project_alias: 'web-01',
    project_aliases: ['web-01'],
    permission_mode: 'auto',
    plan_approval: false,
    goal_mode: false,
    goal_max_rounds: 3,
    share_memory: true,
    pinned: false,
    unread: false,
    last_run_status: 'waiting_approval',
    last_run_at: NOW,
    created_at: START,
    updated_at: NOW,
  },
  {
    id: 's-redis',
    title: 'redis-01 内存碎片率排查',
    workspace_id: 'ws-prod',
    model_provider_id: 'prov-ds',
    model_entry_id: 'm-ds-flash',
    project_alias: 'redis-01',
    project_aliases: ['redis-01'],
    permission_mode: 'auto',
    plan_approval: false,
    goal_mode: false,
    goal_max_rounds: 3,
    share_memory: true,
    pinned: false,
    unread: false,
    last_run_status: 'succeeded',
    last_run_at: START,
    created_at: START,
    updated_at: START,
  },
]

const INSPECT_ANSWER = `已完成 **web-01**（\`10.20.0.11\`）只读巡检，核心服务均正常，但 \`/var/log\` 分区占用达到 **89%** 需要关注：

### 磁盘占用明细
| 挂载点 | 容量 | 已用 | 可用 | 使用率 | 状态 |
| --- | --- | --- | --- | --- | --- |
| \`/\` | 50G | 18.2G | 29.4G | 39% | 正常 |
| \`/var/log\` | 30G | 25.4G | 3.1G | **89%** | **需清理** |
| \`/data\` | 200G | 84.0G | 106G | 45% | 正常 |

### 根因与服务状态
- **大文件定位**：\`/var/log/nginx/access.log.1\` 占用 **18.4 GB**，logrotate 压缩策略未开启 \`delaycompress\`。
- **核心进程**：\`nginx\`（active）、\`app-api\`（active，RSS 412 MB）、\`redis-server\`（active）均正常监听。

> 以上全部通过只读命令采集，未修改主机文件。如需调整 logrotate 配置或归档清理，请直接回复确认，我将先生成变更 Diff 并等待你的审批。`

const SNAPSHOTS = {
  's-inspect': {
    messages: [
      {
        id: 1,
        role: 'user',
        content: '帮我排查 web-01 的磁盘占用和核心服务状态，只读检查，不要改动任何文件。',
        attachment_ids: [],
        attachments: [],
        run_id: null,
        usage: null,
        feedback: null,
        created_at: START,
      },
      {
        id: 2,
        role: 'assistant',
        content: INSPECT_ANSWER,
        attachment_ids: [],
        attachments: [],
        run_id: 'run-inspect-1',
        usage: { prompt_tokens: 46800, completion_tokens: 1400, total_tokens: 48200 },
        feedback: null,
        created_at: END,
      },
    ],
    runs: [
      {
        id: 'run-inspect-1',
        session_id: 's-inspect',
        status: 'succeeded',
        question: '帮我排查 web-01 的磁盘占用和核心服务状态，只读检查，不要改动任何文件。',
        question_message_id: 1,
        answer: INSPECT_ANSWER,
        error: null,
        cancel_requested: false,
        agent_version_id: null,
        attachment_ids: [],
        created_at: START,
        started_at: START,
        finished_at: END,
      },
    ],
    run_events: {
      'run-inspect-1': [
        { seq: 1, kind: 'tool_call', payload: { id: 'c1', name: 'check_disk_usage', arguments: { host: 'web-01' } } },
        { seq: 2, kind: 'tool_call', payload: { id: 'c2', name: 'check_service', arguments: { host: 'web-01', service: 'nginx' } } },
        { seq: 3, kind: 'tool_result', payload: { id: 'c1', name: 'check_disk_usage', ok: true, executed: true, output: '/var/log 89%' } },
        { seq: 4, kind: 'tool_result', payload: { id: 'c2', name: 'check_service', ok: true, executed: true, output: 'active (running)' } },
        { seq: 5, kind: 'tool_call', payload: { id: 'c3', name: 'run_command', arguments: { host: 'web-01', command: 'du -sh /var/log/* | sort -hr | head -n 5' } } },
        { seq: 6, kind: 'tool_result', payload: { id: 'c3', name: 'run_command', ok: true, executed: true, output: '18.4G /var/log/nginx' } },
        {
          seq: 7,
          kind: 'context_usage',
          payload: {
            percent: 24,
            prompt_tokens: 16200,
            cached_input_tokens: 12600,
            output_tokens: 680,
            run_tokens: 48200,
            run_input_tokens: 46800,
            run_cached_input_tokens: 36500,
            run_output_tokens: 1400,
            run_cost_usd: 0.0082,
            run_cache_saved_usd: 0.0195,
          },
        },
        { seq: 8, kind: 'status', payload: { status: 'succeeded' } },
      ],
    },
  },
  's-approval': {
    messages: [
      {
        id: 11,
        role: 'user',
        content: '把 web-01 的 /etc/nginx/nginx.conf 中 worker_connections 从 1024 调整到 4096，并在变更前让我核对 Diff。',
        attachment_ids: [],
        attachments: [],
        run_id: null,
        usage: null,
        feedback: null,
        created_at: START,
      },
    ],
    runs: [
      {
        id: 'run-appr-1',
        session_id: 's-approval',
        status: 'waiting_approval',
        question: '把 web-01 的 /etc/nginx/nginx.conf 中 worker_connections 从 1024 调整到 4096，并在变更前让我核对 Diff。',
        question_message_id: 11,
        answer: null,
        error: null,
        cancel_requested: false,
        agent_version_id: null,
        attachment_ids: [],
        created_at: START,
        started_at: START,
        finished_at: null,
      },
    ],
    run_events: {
      'run-appr-1': [
        { seq: 1, kind: 'status', payload: { status: 'waiting_approval' } },
        {
          seq: 2,
          kind: 'tool_call',
          payload: {
            id: 'c-read',
            name: 'remote_file_read',
            arguments: { host: 'web-01', path: '/etc/nginx/nginx.conf' },
          },
        },
        {
          seq: 3,
          kind: 'tool_result',
          payload: { id: 'c-read', name: 'remote_file_read', ok: true, executed: true, output: 'worker_connections 1024;' },
        },
        {
          seq: 4,
          kind: 'tool_call',
          payload: {
            id: 'c-patch',
            name: 'remote_file_patch',
            arguments: {
              host: 'web-01',
              path: '/etc/nginx/nginx.conf',
              old_text: 'events {\n    worker_connections 1024;\n    multi_accept off;\n}',
              new_text: 'events {\n    worker_connections 4096;\n    multi_accept on;\n}',
            },
          },
        },
        {
          seq: 5,
          kind: 'approval_required',
          payload: {
            approval_id: 'appr-nginx-patch',
            call_id: 'c-patch',
            tool: 'remote_file_patch',
            tool_name: 'remote_file_patch',
            risk_level: 'medium',
            risk_source: 'policy+ai',
            summary: '修改 web-01:/etc/nginx/nginx.conf 并发连接配置',
            arguments: {
              host: 'web-01',
              path: '/etc/nginx/nginx.conf',
              old_text: 'events {\n    worker_connections 1024;\n    multi_accept off;\n}',
              new_text: 'events {\n    worker_connections 4096;\n    multi_accept on;\n}',
            },
            policy: {
              decision: 'ask',
              target_host: 'web-01',
              reason: '写操作需人工核对变更内容后批准',
            },
            risk_review: {
              status: 'ok',
              risk: 'medium',
              intent: '将 Nginx 单 worker 最大连接数从 1024 提升至 4096 并开启 multi_accept',
              why_approval: '涉及生产入口反向代理核心配置，写入后需 nginx -t 校验并平滑 reload',
              recommendation: 'ask',
              model: 'DeepSeek Flash',
              latency_ms: 420,
            },
            lease: {
              eligible: true,
              minutes: 30,
              label: 'web-01 /etc/nginx/nginx.conf 修改',
              kind: 'exact_command',
            },
          },
        },
        {
          seq: 6,
          kind: 'context_usage',
          payload: {
            percent: 18,
            run_tokens: 28400,
            run_input_tokens: 27600,
            run_cached_input_tokens: 21500,
            run_output_tokens: 800,
            run_cost_usd: 0.0046,
            run_cache_saved_usd: 0.0112,
          },
        },
      ],
    },
  },
}

const PROVIDERS = [
  {
    id: 'prov-ds',
    name: 'DeepSeek API',
    base_url: 'https://api.deepseek.com/v1',
    protocol: 'openai',
    model: 'deepseek-chat',
    model_count: 2,
    default_model_id: 'm-ds-flash',
    default_model_name: 'DeepSeek Flash',
    models: [
      {
        id: 'm-ds-flash',
        provider_id: 'prov-ds',
        model_id: 'deepseek-chat',
        display_name: 'DeepSeek Flash',
        protocol: 'openai',
        context_window: 128000,
        max_output_tokens: 8192,
        context_budget_tokens: 96000,
        context_source: 'detected',
        input_price_per_million: 0.27,
        output_price_per_million: 1.1,
        reasoning_mode: 'none',
        reasoning_effort: null,
        reasoning_budget_tokens: 0,
        extra_body: null,
        supports_tools: true,
        enabled: true,
        is_default: true,
        last_tested_at: NOW,
        last_test_ok: true,
        last_test_error: null,
        created_at: NOW,
        updated_at: NOW,
      },
      {
        id: 'm-ds-reasoner',
        provider_id: 'prov-ds',
        model_id: 'deepseek-reasoner',
        display_name: 'DeepSeek Reasoner',
        protocol: 'openai',
        context_window: 128000,
        max_output_tokens: 16384,
        context_budget_tokens: 96000,
        context_source: 'detected',
        input_price_per_million: 0.55,
        output_price_per_million: 2.19,
        reasoning_mode: 'native',
        reasoning_effort: 'medium',
        reasoning_budget_tokens: 8000,
        extra_body: null,
        supports_tools: true,
        enabled: true,
        is_default: false,
        last_tested_at: NOW,
        last_test_ok: true,
        last_test_error: null,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    context_window: 128000,
    max_output_tokens: 8192,
    context_source: 'detected',
    context_budget_tokens: 96000,
    input_price_per_million: 0.27,
    output_price_per_million: 1.1,
    reasoning_effort: null,
    embedding_base_url: null,
    embedding_model: null,
    supports_tool_list_change: true,
    has_api_key: true,
    has_embedding_api_key: false,
    is_default: true,
    enabled: true,
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: 'prov-anthropic',
    name: 'Anthropic Claude',
    base_url: 'https://api.anthropic.com',
    protocol: 'anthropic',
    model: 'claude-sonnet-4-5',
    model_count: 2,
    default_model_id: 'm-claude-sonnet',
    default_model_name: 'Claude Sonnet 4.5',
    models: [
      {
        id: 'm-claude-sonnet',
        provider_id: 'prov-anthropic',
        model_id: 'claude-sonnet-4-5',
        display_name: 'Claude Sonnet 4.5',
        protocol: 'anthropic',
        context_window: 200000,
        max_output_tokens: 8192,
        context_budget_tokens: 150000,
        context_source: 'detected',
        input_price_per_million: 3.0,
        output_price_per_million: 15.0,
        reasoning_mode: 'thinking',
        reasoning_effort: 'medium',
        reasoning_budget_tokens: 10000,
        extra_body: null,
        supports_tools: true,
        enabled: true,
        is_default: true,
        last_tested_at: NOW,
        last_test_ok: true,
        last_test_error: null,
        created_at: NOW,
        updated_at: NOW,
      },
      {
        id: 'm-claude-haiku',
        provider_id: 'prov-anthropic',
        model_id: 'claude-haiku-4-5',
        display_name: 'Claude Haiku 4.5（风控快判）',
        protocol: 'anthropic',
        context_window: 200000,
        max_output_tokens: 8192,
        context_budget_tokens: 150000,
        context_source: 'detected',
        input_price_per_million: 0.8,
        output_price_per_million: 4.0,
        reasoning_mode: 'none',
        reasoning_effort: null,
        reasoning_budget_tokens: 0,
        extra_body: null,
        supports_tools: true,
        enabled: true,
        is_default: false,
        last_tested_at: NOW,
        last_test_ok: true,
        last_test_error: null,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    context_window: 200000,
    max_output_tokens: 8192,
    context_source: 'detected',
    context_budget_tokens: 150000,
    input_price_per_million: 3.0,
    output_price_per_million: 15.0,
    reasoning_effort: null,
    embedding_base_url: null,
    embedding_model: null,
    supports_tool_list_change: true,
    has_api_key: true,
    has_embedding_api_key: false,
    is_default: false,
    enabled: true,
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: 'prov-openai',
    name: 'OpenAI 备用通道',
    base_url: 'https://api.openai.com/v1',
    protocol: 'openai',
    model: 'gpt-4.1',
    model_count: 1,
    default_model_id: 'm-gpt-41',
    default_model_name: 'GPT-4.1',
    models: [
      {
        id: 'm-gpt-41',
        provider_id: 'prov-openai',
        model_id: 'gpt-4.1',
        display_name: 'GPT-4.1',
        protocol: 'openai',
        context_window: 128000,
        max_output_tokens: 8192,
        context_budget_tokens: 96000,
        context_source: 'detected',
        input_price_per_million: 2.0,
        output_price_per_million: 8.0,
        reasoning_mode: 'none',
        reasoning_effort: null,
        reasoning_budget_tokens: 0,
        extra_body: null,
        supports_tools: true,
        enabled: true,
        is_default: true,
        last_tested_at: NOW,
        last_test_ok: true,
        last_test_error: null,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    context_window: 128000,
    max_output_tokens: 8192,
    context_source: 'detected',
    context_budget_tokens: 96000,
    input_price_per_million: 2.0,
    output_price_per_million: 8.0,
    reasoning_effort: null,
    embedding_base_url: null,
    embedding_model: null,
    supports_tool_list_change: true,
    has_api_key: true,
    has_embedding_api_key: false,
    is_default: false,
    enabled: true,
    created_at: NOW,
    updated_at: NOW,
  },
]

const MCP_SERVERS = [
  {
    id: 'mcp-prom',
    name: 'prometheus-prod',
    description: '查询 Prometheus 集群指标、告警与容量趋势（工具描述已过投毒清洗）',
    command: 'npx',
    args: ['-y', '@ops/mcp-prometheus'],
    has_env: true,
    env_keys: ['PROMETHEUS_URL'],
    enabled: true,
    approval_mode: 'auto',
    allowed_tools: [],
    trust_readonly_annotations: true,
    timeout_seconds: 20,
    preset_id: 'preset-prom',
    workspace_id: 'ws-prod',
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: 'mcp-k8s',
    name: 'kubernetes-readonly',
    description: '只读查看 Pod、Deployment、Event 与容器日志',
    command: 'npx',
    args: ['-y', '@ops/mcp-k8s', '--readonly'],
    has_env: true,
    env_keys: ['KUBECONFIG'],
    enabled: true,
    approval_mode: 'auto',
    allowed_tools: [],
    trust_readonly_annotations: true,
    timeout_seconds: 25,
    preset_id: null,
    workspace_id: 'ws-prod',
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: 'mcp-gitlab',
    name: 'gitlab-ops',
    description: '读取发布流水线、MR 变更记录与配置仓库差异（强制每次审批）',
    command: 'uvx',
    args: ['mcp-gitlab'],
    has_env: true,
    env_keys: ['GITLAB_TOKEN'],
    enabled: true,
    approval_mode: 'always',
    allowed_tools: [],
    trust_readonly_annotations: false,
    timeout_seconds: 20,
    preset_id: null,
    workspace_id: 'ws-prod',
    created_at: NOW,
    updated_at: NOW,
  },
]

const WIKI_PAGES = [
  {
    id: 'wiki-web-01-identity',
    workspace_id: 'ws-prod',
    scope_type: 'server',
    scope_id: 'web-01',
    category: 'identity',
    title: 'web-01 身份与访问',
    current_version: 4,
    freshness_at: NOW,
    updated_at: NOW,
    content_md: `# web-01 身份与访问

- **主机地址**：\`10.20.0.11:22\`（SSH 密钥认证 · 会话连接池复用）
- **业务角色**：生产华东入口 Nginx + Go 订单网关
- **系统与内核**：Ubuntu 24.04.1 LTS (aarch64) · 4 vCPU · 16 GB RAM · Linux 6.8
- **只读白名单目录**：\`/etc/nginx\`、\`/var/log\`、\`/opt/app\``,
    note_md: '变更高峰期（19:00–22:00）禁止直接 reload，需先在 LB 摘除流量切至 web-02。',
    versions: [
      { version: 4, content_hash: 'h4', change_kind: 'scan', pinned: true, created_at: NOW },
      { version: 3, content_hash: 'h3', change_kind: 'scan', pinned: false, created_at: START },
    ],
  },
  {
    id: 'wiki-web-01-services',
    workspace_id: 'ws-prod',
    scope_type: 'server',
    scope_id: 'web-01',
    category: 'services',
    title: 'web-01 服务与端口',
    current_version: 4,
    freshness_at: NOW,
    updated_at: NOW,
    content_md: `# web-01 服务与端口

| 端口 | 协议 | 进程 | 状态 | 说明 |
| --- | --- | --- | --- | --- |
| 80 / 443 | TCP | \`nginx 1.27\` | 运行 | TLS 终止与反向代理（证书有效至 2027-03-12） |
| 8080 | TCP | \`app-api\` | 运行 | Go 订单网关，systemd 托管，RSS 412 MB |
| 9100 | TCP | \`node_exporter\` | 运行 | Prometheus 主机指标采集 |`,
    note_md: '',
    versions: [
      { version: 4, content_hash: 's4', change_kind: 'scan', pinned: false, created_at: NOW },
    ],
  },
  {
    id: 'wiki-web-01-storage',
    workspace_id: 'ws-prod',
    scope_type: 'server',
    scope_id: 'web-01',
    category: 'storage',
    title: 'web-01 存储与容量',
    current_version: 4,
    freshness_at: NOW,
    updated_at: NOW,
    content_md: `# web-01 存储与容量

- \`/\`：18.2G / 50G（39%）
- \`/var/log\`：25.4G / 30G（**89%**，\`/var/log/nginx/access.log.1\` 占 18.4 GB）
- \`/data\`：84.0G / 200G（45%）
- 定时归档：每日 \`03:15\` 执行 \`/opt/scripts/rotate-nginx.sh\``,
    note_md: '',
    versions: [
      { version: 4, content_hash: 'st4', change_kind: 'scan', pinned: false, created_at: NOW },
    ],
  },
  {
    id: 'wiki-db-01-identity',
    workspace_id: 'ws-prod',
    scope_type: 'server',
    scope_id: 'db-primary',
    category: 'identity',
    title: 'db-primary 身份与访问',
    current_version: 2,
    freshness_at: NOW,
    updated_at: NOW,
    content_md: '# db-primary\n\nPostgreSQL 16 主库（`10.20.0.21:2222`），仅允许经由 `bastion-prod` 跳板只读诊断。',
    note_md: '禁止在主库执行全表 DDL，慢查询分析优先走 pg_stat_statements。',
    versions: [
      { version: 2, content_hash: 'd2', change_kind: 'scan', pinned: false, created_at: NOW },
    ],
  },
]

function json(route, data, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(data),
  })
}

async function attachMockApi(page) {
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const p = url.pathname
    const m = req.method()

    if (p === '/api/settings/status') {
      return json(route, {
        needs_setup: false,
        default_model: 'deepseek-chat',
        default_provider: 'DeepSeek API',
        providers_count: PROVIDERS.length,
        servers_count: SERVERS.length,
      })
    }
    if (p === '/api/models') {
      return json(route, [
        {
          id: 'm-ds-flash',
          provider_id: 'prov-ds',
          provider_name: 'DeepSeek API',
          model: 'deepseek-chat',
          display_name: 'DeepSeek Flash',
          is_default: true,
          enabled: true,
        },
        {
          id: 'm-claude-sonnet',
          provider_id: 'prov-anthropic',
          provider_name: 'Anthropic Claude',
          model: 'claude-sonnet-4-5',
          display_name: 'Claude Sonnet 4.5',
          is_default: false,
          enabled: true,
        },
      ])
    }
    if (p === '/api/settings/model-providers') return json(route, PROVIDERS)
    if (p === '/api/workspaces') return json(route, WORKSPACES)
    if (p === '/api/settings/servers') return json(route, SERVERS)
    if (p === '/api/settings/access-nodes') return json(route, [])
    if (p === '/api/settings/connections') return json(route, [])
    if (p === '/api/settings/connection-groups') {
      return json(route, [
        { name: '生产接入层', count: 2 },
        { name: '核心数据层', count: 2 },
        { name: '入口堡垒', count: 1 },
      ])
    }
    if (p === '/api/settings/mcp-servers') return json(route, MCP_SERVERS)
    if (p === '/api/settings/mcp-presets') {
      return json(route, [
        {
          id: 'preset-prom',
          title: 'Prometheus',
          name: 'prometheus-prod',
          description: '查询 Prometheus 集群指标、告警趋势与容量水位',
          category: '监控与观测',
          command: 'npx',
          args: ['-y', '@ops/mcp-prometheus'],
          fields: [],
          approval_mode: 'auto',
          allowed_tools: [],
          trust_readonly_annotations: true,
          timeout_seconds: 20,
          homepage: 'https://prometheus.io',
          notes: '',
          runtime_available: true,
          runtime_hint: 'npx 已就绪',
          installed_server_ids: ['mcp-prom'],
        },
        {
          id: 'preset-grafana',
          title: 'Grafana',
          name: 'grafana',
          description: '只读查询仪表盘面板、注释记录与告警规则',
          category: '监控与观测',
          command: 'npx',
          args: ['-y', '@ops/mcp-grafana'],
          fields: [],
          approval_mode: 'auto',
          allowed_tools: [],
          trust_readonly_annotations: true,
          timeout_seconds: 20,
          homepage: 'https://grafana.com',
          notes: '',
          runtime_available: true,
          runtime_hint: 'npx 已就绪',
          installed_server_ids: [],
        },
      ])
    }
    if (p === '/api/tools/catalog') {
      return json(route, {
        tools: [
          { name: 'check_disk_usage', source: 'builtin', requires_approval: false, description: '检查磁盘使用率' },
          { name: 'check_service', source: 'builtin', requires_approval: false, description: '检查服务状态' },
          { name: 'remote_file_patch', source: 'builtin', requires_approval: true, description: '修改远端文件并展示 Diff' },
          { name: 'prometheus_query', source: 'mcp', requires_approval: false, description: '查询 Prometheus 指标' },
        ],
      })
    }
    if (p === '/api/agents') {
      return json(route, [
        {
          id: 'agent-ops',
          name: 'SRE 排障专家',
          description: '先收集事实证据、再给最小变更建议，严守读写边界',
          draft_config: {
            category: '故障诊断',
            tags: ['只读优先', 'Diff 审批'],
            tool_names: ['check_disk_usage', 'check_service'],
          },
          published_version_id: 'v3',
          created_at: NOW,
          updated_at: NOW,
        },
        {
          id: 'agent-dba',
          name: '数据库只读诊断专家',
          description: '聚焦慢查询、锁等待、连接池与主从复制延迟排查',
          draft_config: {
            category: '巡检',
            tags: ['PostgreSQL', '只读'],
            tool_names: ['check_service'],
          },
          published_version_id: 'v2',
          created_at: NOW,
          updated_at: NOW,
        },
      ])
    }
    if (p === '/api/library') {
      return json(route, [
        {
          id: 'skill-nginx',
          kind: 'skill',
          name: 'Nginx 502 根因排查',
          description: '对照 upstream、错误日志与端口监听，定位 502/504 根因',
          draft_content: '# Nginx 502 排障步骤\n1. 检查 upstream 监听端口\n2. 核对 error.log 最近 100 行',
          latest_version: 2,
          created_at: NOW,
          updated_at: NOW,
        },
        {
          id: 'skill-disk',
          kind: 'skill',
          name: '磁盘满应急只读巡检',
          description: '定位大文件、已删未释放句柄（lsof +L1）与 inode 耗尽',
          draft_content: '# 磁盘满排查\n1. df -h 与 df -i\n2. du -sh 排序定位大目录',
          latest_version: 1,
          created_at: NOW,
          updated_at: NOW,
        },
      ])
    }
    if (p === '/api/skill-presets') return json(route, [])
    if (p === '/api/settings/custom-tools') return json(route, [])
    if (p === '/api/external-tools/config') return json(route, { tools: [], defaults: {} })
    if (p === '/api/extensions') return json(route, { plugins: [], skills: [] })
    if (p === '/api/sessions' && m === 'GET') return json(route, SESSIONS)

    const snap = p.match(/^\/api\/sessions\/([^/]+)\/snapshot$/)
    if (snap) {
      const id = decodeURIComponent(snap[1])
      return json(route, SNAPSHOTS[id] ?? { messages: [], runs: [], run_events: {} })
    }
    const msgs = p.match(/^\/api\/sessions\/([^/]+)\/messages$/)
    if (msgs) return json(route, SNAPSHOTS[decodeURIComponent(msgs[1])]?.messages ?? [])
    const runs = p.match(/^\/api\/sessions\/([^/]+)\/runs$/)
    if (runs) return json(route, SNAPSHOTS[decodeURIComponent(runs[1])]?.runs ?? [])
    const ctx = p.match(/^\/api\/sessions\/([^/]+)\/context$/)
    if (ctx) {
      return json(route, {
        tokens: 31200,
        projected_tokens: 31200,
        raw_tokens: 48200,
        budget_tokens: 128000,
        model_window: 128000,
        limit: 128000,
        percent: 24.4,
        messages_count: 2,
        event_count: 8,
        live_event_count: 8,
      })
    }
    const readM = p.match(/^\/api\/sessions\/([^/]+)\/read$/)
    if (readM) {
      const found = SESSIONS.find((s) => s.id === decodeURIComponent(readM[1]))
      return json(route, found ?? { id: readM[1], unread: false })
    }
    if (/^\/api\/runs\/[^/]+\/events$/.test(p)) {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: ': keepalive\n\n',
      })
    }
    if (/^\/api\/ops\/projects\/[^/]+\/resources$/.test(p)) {
      return json(
        route,
        SERVERS.filter((s) => !s.jump_only).map((s) => ({
          id: `res-${s.id}`,
          workspace_id: 'ws-prod',
          resource_type: 'server',
          resource_id: s.alias,
          environment: 'prod',
          role: s.group_name,
          enabled: true,
          created_at: NOW,
        })),
      )
    }
    if (/^\/api\/ops\/projects\/[^/]+\/wiki\/pages$/.test(p) || p === '/api/ops/wiki/pages') {
      return json(route, WIKI_PAGES)
    }
    const wikiDetail = p.match(/^\/api\/ops\/wiki\/pages\/([^/]+)$/)
    if (wikiDetail) {
      const found = WIKI_PAGES.find((w) => w.id === decodeURIComponent(wikiDetail[1])) ?? WIKI_PAGES[0]
      return json(route, found)
    }
    if (/^\/api\/ops\/projects\/[^/]+\/monitoring$/.test(p)) {
      const metricsByAlias = {
        'web-01': [
          { metric: 'cpu.percent', value: 34.2, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'memory.percent', value: 62.5, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'disk.percent', value: 89.0, unit: '%', dimensions: { mount: '/var/log' }, collected_at: NOW },
        ],
        'web-02': [
          { metric: 'cpu.percent', value: 21.8, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'memory.percent', value: 51.0, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'disk.percent', value: 44.0, unit: '%', dimensions: { mount: '/' }, collected_at: NOW },
        ],
        'db-primary': [
          { metric: 'cpu.percent', value: 48.6, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'memory.percent', value: 74.2, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'disk.percent', value: 61.5, unit: '%', dimensions: { mount: '/var/lib/postgresql' }, collected_at: NOW },
        ],
        'redis-01': [
          { metric: 'cpu.percent', value: 15.4, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'memory.percent', value: 68.0, unit: '%', dimensions: {}, collected_at: NOW },
          { metric: 'disk.percent', value: 28.0, unit: '%', dimensions: { mount: '/' }, collected_at: NOW },
        ],
      }
      return json(route, {
        enabled: true,
        rules: [],
        alerts: [
          {
            id: 'al-1',
            workspace_id: 'ws-prod',
            server_id: 'web-01',
            rule_id: 'rule-disk',
            rule_name: '磁盘高水位告警',
            metric: 'disk_usage_pct',
            dimensions: { mount: '/var/log' },
            severity: 'warning',
            condition_state: 'firing',
            workflow_state: 'open',
            value: 89.0,
            threshold: 85,
            first_fired_at: START,
            last_fired_at: NOW,
            last_value_at: NOW,
            recovered_at: null,
            notification_count: 1,
            diagnostic_run_id: 'run-inspect-1',
            last_diagnosed_at: END,
          },
        ],
        servers: SERVERS.filter((s) => !s.jump_only).map((s) => ({
          server_id: s.alias,
          last_sample_at: NOW,
          metrics: metricsByAlias[s.alias] ?? [],
          alerts: s.alias === 'web-01'
            ? [
                {
                  id: 'al-1',
                  workspace_id: 'ws-prod',
                  server_id: 'web-01',
                  rule_id: 'rule-disk',
                  rule_name: '磁盘高水位告警',
                  metric: 'disk_usage_pct',
                  dimensions: { mount: '/var/log' },
                  severity: 'warning',
                  condition_state: 'firing',
                  workflow_state: 'open',
                  value: 89.0,
                  threshold: 85,
                  first_fired_at: START,
                  last_fired_at: NOW,
                  last_value_at: NOW,
                  recovered_at: null,
                  notification_count: 1,
                  diagnostic_run_id: 'run-inspect-1',
                  last_diagnosed_at: END,
                },
              ]
            : [],
        })),
      })
    }
    if (/^\/api\/ops\/projects\/[^/]+\/findings$/.test(p)) {
      return json(route, [
        {
          id: 'f-1',
          workspace_id: 'ws-prod',
          server_id: 'web-01',
          rule_id: 'disk-high',
          fingerprint: 'web-01:disk:/var/log',
          title: '/var/log 分区占用达到 89%',
          category: 'capacity',
          category_title: '容量基线',
          severity: 'warning',
          status: 'active',
          first_seen_at: START,
          last_seen_at: NOW,
          last_checked_at: NOW,
          resolved_at: null,
          details: {},
          check_result_id: null,
        },
      ])
    }
    if (p === '/api/ops/jobs') return json(route, [])
    if (p === '/api/usage/alerts') return json(route, { alerts: [], exceeded: false })
    if (p === '/api/settings/defaults') {
      return json(route, {
        run_max_steps: 24,
        run_max_tool_calls: 40,
        run_max_seconds: 900,
        run_max_cost_usd: 1.0,
      })
    }
    if (p === '/api/settings/local') return json(route, { data_dir: '~/.youji', shell: '/bin/zsh' })
    if (p === '/api/settings/command-policy') {
      return json(route, {
        mode: 'auto',
        allow_patterns: [],
        deny_patterns: [],
        ask_patterns: [],
        ai_review_enabled: true,
      })
    }
    if (p === '/api/settings/embedding') {
      return json(route, { enabled: false, base_url: '', model: '', has_api_key: false })
    }
    if (m === 'GET') return json(route, [])
    return json(route, { ok: true })
  })
}

async function captureTheme(browser, theme) {
  const suffix = theme === 'dark' ? '-dark' : ''
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  })
  const page = await context.newPage()
  page.on('pageerror', (err) => console.error(`[${theme} PAGEERROR]`, err.stack || err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error(`[${theme} CONSOLE]`, msg.text())
  })
  page.on('response', (res) => {
    if (res.status() >= 400) console.error(`[${theme} HTTP ${res.status()}]`, res.url())
  })
  await page.addInitScript((t) => {
    window.localStorage.clear()
    window.localStorage.setItem('ops-agent.theme', t)
    window.localStorage.setItem('ops-agent.palette', 'pine')
    window.localStorage.setItem('ops-agent.workspace', 'ws-prod')
  }, theme)
  await attachMockApi(page)

  // 1. 会话巡检界面（chat-inspection）
  await page.goto(`${BASE_URL}/?session=s-inspect`, { waitUntil: 'networkidle' })
  await page.getByText('核心服务均正常').waitFor({ timeout: 15_000 })
  await page.waitForTimeout(600)
  await page.evaluate(() => {
    document.querySelectorAll('*').forEach((el) => {
      if (el.scrollTop > 0) el.scrollTop = 0
    })
  })
  await page.waitForTimeout(250)
  await page.screenshot({ path: path.join(outDir, `chat-inspection${suffix}.png`) })
  console.log(`captured chat-inspection${suffix}.png`)

  // 2. 写操作 Diff 审批卡（approval）
  await page.goto(`${BASE_URL}/?session=s-approval`, { waitUntil: 'networkidle' })
  await page.locator('.approval-diff-line.is-add').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(300)
  await page.evaluate(() => {
    document.querySelectorAll('.messages, [data-virtuoso-scroller]').forEach((el) => {
      el.scrollTop = 0
    })
  })
  await page.waitForTimeout(200)
  await page.screenshot({ path: path.join(outDir, `approval${suffix}.png`) })
  console.log(`captured approval${suffix}.png`)

  // 3. 运维控制台 · 服务器（ops-servers）
  await page.locator('.sider').getByText('运维', { exact: true }).click()
  await page.getByText('运维控制台').first().waitFor({ timeout: 15_000 })
  await page.locator('nav').getByText('服务器', { exact: true }).first().click()
  await page.getByText('10.20.0.11').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(outDir, `ops-servers${suffix}.png`) })
  console.log(`captured ops-servers${suffix}.png`)

  // 4. 运维控制台 · 服务器 Wiki（ops-wiki）
  await page.locator('nav').getByText('Wiki', { exact: true }).first().click()
  await page.waitForTimeout(400)
  const web01WikiItem = page.locator('.ops-page-body').getByText('web-01', { exact: false }).first()
  if (await web01WikiItem.isVisible().catch(() => false)) {
    await web01WikiItem.click().catch(() => {})
  }
  await page.getByText('服务与端口').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(outDir, `ops-wiki${suffix}.png`) })
  console.log(`captured ops-wiki${suffix}.png`)

  // 5. 专家·技能·MCP 工坊（capability-mcp）
  await page.locator('.sider').getByText('专家·技能·MCP').click()
  await page.getByText('SRE 排障专家').first().waitFor({ timeout: 15_000 })
  await page.locator('nav.ops-tabs button.ops-tab').filter({ hasText: /^MCP$/ }).first().click()
  await page.getByText('kubernetes-readonly').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(outDir, `capability-mcp${suffix}.png`) })
  console.log(`captured capability-mcp${suffix}.png`)

  // 6. 设置 · 模型服务（settings-models）
  await page.goto(`${BASE_URL}/#settings`, { waitUntil: 'networkidle' })
  await page.getByText('DeepSeek API').first().waitFor({ timeout: 15_000 })
  await page.waitForTimeout(400)
  await page.screenshot({ path: path.join(outDir, `settings-models${suffix}.png`) })
  console.log(`captured settings-models${suffix}.png`)

  await context.close()
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true })
  const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'], {
    cwd: webuiRoot,
    stdio: 'ignore',
  })

  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(BASE_URL)
      if (res.ok) break
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250))
  }

  const browser = await chromium.launch({ headless: true })
  try {
    await captureTheme(browser, 'light')
    await captureTheme(browser, 'dark')
    console.log('ALL 12 SCREENSHOTS CAPTURED AT 1440x900 (16:10)')
  } finally {
    await browser.close()
    server.kill()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
