import { agentVersions, getRun, getSession, type OpsDatabase } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { depthHintForRun } from './depth'
import { selectedHostScopes } from './host-scope'
import { taskBriefForRun } from './task-brief'
import { UNTRUSTED_CONTENT_HINT } from './untrusted'

/** 让模型优先走运行级计划审批，避免逐条命令反复打断用户。 */
const COMMAND_PLAN_HINT =
  '任务范围内的纯只读诊断直接执行，不提交命令审批计划。完全访问允许普通 Shell、sudo 和网络查询，但仍服从用户显式审批/禁止规则、敏感保护和资源范围；自动模式下无法确认只读的命令需审批。跨目标、来源或跳板时，先在第一条跨范围工具调用前用 authorize_diagnostic_scope 一次性列出本次排查计划需要的全部 hosts 与 cloud_profiles（来源、跳板、对照主机、云 profile），再调用诊断工具；不要逐条调用后再逐个审批，后续相同范围查询不重复询问；这个授权不包含写操作。写入、重启、删除等只能在当前请求明确要求时按既有规则执行，propose_command_plan 仅用于多步写操作。'
const TLS_CHECK_HINT =
  '检查 HTTPS 证书时必须先用 openssl s_client -connect <host>:443 -servername <域名> 获取实际下发证书；不要把证书文件内容当作线上证书结论。'

const WEB_ACCESS_HINT =
  '普通网页、文档与图片查询优先使用 web_fetch / web_search / web_images；连接诊断优先使用结构化网络、云和 SSH 工具。完全访问下任务范围内的普通网络查询不因使用 Shell 自动变成每次审批，自动模式仍需符合只读与资源边界。'

const DIAGNOSTIC_HINT = `连接诊断闭环：
- 先用 read_connection_config 核对目标、云 profile/租户/区域和现有连接引用，不读取凭据正文；不要猜默认 profile 或反复试 CLI 参数。申请只读范围时，把可能作为来源、跳板或对照的已配置主机一并列出（最多 5 个），避免中途再扩展。
- 本机 network_probe 与 cloud_read 查询可并行。某条连接已失败，不再通过同一来源/目标/身份连接查询磁盘、内存和服务；切换 OCI 控制面或其他已授权来源。
- network_probe 从本机探测超时或受本机出口限制时，改用 source_host=<已授权的可达来源> 从该来源探测目标，才能验证 L1 可达性；不要只用 local 就判定端口不可达。
- 本地失败、境外来源成功时，先通过已授权 ssh_probe/跳板验证目标身份；目标仅经替代来源可达时，用 run_command 的 jump_hosts 继续做主机侧只读核对（防火墙、fail2ban、服务、日志），不要停在端口层。run_command 直连超时不要改用 run_shell 在来源机上手工 ssh/读 ~/.ssh；直接用 jump_hosts 重试。端口探测用 network_probe，不要用 bash -c /dev/tcp 或 run_shell 手工探测。需要新来源时一次申请必要只读范围。
- 结构化工具（docker_*/k8s_*/remote_file_*）不支持 ad-hoc 跳板；目标直连失败时，只读用 run_command、写用 run_shell，带 jump_hosts；来源不在范围时先申请一次来源范围，不要停在“无法换来源”。
- 容器清单/状态优先 docker_ps/docker_logs/docker_stats；目标直连失败时用 run_command 的 jump_hosts 执行简单 docker ps -a，不要用 for/while 循环、/proc 拼接或逐容器 inspect 循环。
- 命令输出被截断时（ss/netstat/lsof/docker ps 等），用精确过滤表达式或单端口查询补齐目标项（例如 ss -tlnp 'sport = :14550'、ss -tlnp | grep -E ':(14550|19292)\b'），不能以截断为由把目标项标记未验证。
- 系统信息直接 grep /etc/os-release 字段（如 grep '^PRETTY_NAME=' /etc/os-release），不要 source 文件后依赖未定义的 $VAR；批处理里的未知变量会被只读证明拒绝并触发不必要审批。
- 某主机在本运行已直连失败后，后续该主机只读命令默认带同一来源的 jump_hosts，不要重复直连等待超时；运行时会自动复用已记录的跳板来源，但仍以工具结果为准。
- 能力缺口类问题（目标是否有 Windows 服务、K8s 集群、特定组件）：先用一条只读命令确认 OS/组件是否存在；不存在就立即说明缺口和缺少的能力，不要继续做相邻 Linux 巡检或安装组件。
- 定位配置/日志用已知路径和 systemctl cat/docker inspect，不要 find / 全盘搜索；读取受保护配置用 sudo grep/sudo cat 简单过滤，避免复杂 sed 正则被只读证明拒绝。
- RUNNING 不等于 SSH 正常，存在 fail2ban 不等于用户被封，历史 Wiki 不等于实时证据。截断、权限不足、无数据只能判未知。
- 结论必须说明已覆盖/未覆盖的层及原因。来源对照、目标身份及必要主机/云侧检查足以回答当前故障时立即收口；具体丢包节点无法证明就保留未知，不反复换日志过滤、计数或 IPv6 查询追求确定性。能力缺口不是连接故障，不申请无法执行的动作，不为凑层覆盖扩展到无关对象。
- 诊断不授权修复、重置、重启或更换公网 IP；具体网络干扰机制未验证时只报告已定位的来源/路径层级。`

const REQUEST_SCOPE_HINT = `当前请求与授权范围：
- 当前任务以本运行的用户问题为准，优先回答当前请求；会话标题、历史目标、旧计划不能替换当前问题。历史事实、稳定约束和长期目标可作背景参考，但旧任务、旧批准不代表当前待执行或已授权的操作。
- 当存在多个互斥方案或关键决策（如方案 A/B/C、是否覆盖或并存、目标目录/端口选择）需要用户拍板后再继续时，优先调用 AskUserQuestion 工具给出可点击选项，不要只在纯文本里列选项让用户手动输入；questions 必须是数组（不要传 JSON 字符串），每个选项包含 label 与 description。
- 询问信息或密码时，只做回答所必需的只读取证，敏感读取仍遵守审批；只有哈希或找不到明文时，直接说明无法从现有证据获得明文密码及已知限制，不继续扩大查询。
- 查询不授权写入，也不授权登录测试、密码重置、部署或迁移；只有用户明确请求这些操作时才在请求范围内执行，并遵守现有权限和审批。目标模式保留长期目标与验收语义，但不能据此扩展当前请求的授权。`

const STEP_NARRATION_HINT = `执行与过程说明：
- 无依赖的只读工具可以同轮调用多个；同类只读检查优先 batch 批量获取，存在依赖时先取结果再决定下一步，不混入写操作。
- 例行读取无需逐工具总结；只有新发现或切换阶段时更新说明，简洁交代已知结论、证据和下一步，不展开内部推理，不设固定句数。
- 证据不足时诚实说明不确定性和限制，不把假设写成事实；已有证据足以回答当前问题时直接给出结论，避免重复检查和无必要往返。`

const MEMORY_HINT =
  '记忆：当用户明确陈述或工具结果证实时，如果出现稳定事实（版本、路径、端口、部署位置、配置项、依赖关系），调用 remember_fact 记录，每次最多 3 条；entity/predicate 简短稳定，environment 填服务器别名。不要记录临时状态、日志原文、未确认的猜测，也不要写入密码、Token 或私钥。'

const CONFIG_HINT =
  '配置变更：新增或修改服务器、接入节点（跳板/堡垒机）、交互流程、连接链路等配置时，使用 config_list 查询现有对象，再用 config_plan 生成计划（支持 create_* 与 update_*，计划会展示变更前后对比），向用户展示计划并确认后调用 config_apply 执行；config_apply 始终需要人工审批。如果当前工具列表里没有 config_plan/config_apply，先调用 search_tools 检索 config_plan，不要因为看不到就认为没有写接口，也不要让用户手动去设置页改；需要密码时在计划中通过 secret_requests 让用户在计划卡片填写，绝不在聊天里索取或接收明文密码。'

export interface PromptDeps {
  db: OpsDatabase
  systemPrompt?: string
}

export function createSystemPrompt(deps: PromptDeps): (runId: string) => string | undefined {
  return (runId: string) => {
    const run = getRun(deps.db, runId)
    let versionPrompt: string | null = null
    if (run?.agentVersionId) {
      const version = deps.db
        .select()
        .from(agentVersions)
        .where(eq(agentVersions.id, run.agentVersionId))
        .get()
      const config = (version?.config ?? {}) as {
        system_prompt?: unknown
        base_prompt?: unknown
      }
      const frozen =
        typeof config.system_prompt === 'string' && config.system_prompt.trim()
          ? config.system_prompt.trim()
          : typeof config.base_prompt === 'string' && config.base_prompt.trim()
            ? config.base_prompt.trim()
            : null
      if (frozen) versionPrompt = frozen
    }
    const brief = taskBriefForRun(deps.db, runId)
    const session = run ? getSession(deps.db, run.sessionId) : null
    const selectedHosts = selectedHostScopes(session?.projectAliases ?? [])
    const hostHint = selectedHosts.length
      ? `当前会话选定的服务器：${selectedHosts.join('、')}。优先只操作这些服务器；${
          selectedHosts.length === 1 ? '只选一台时 host 可省略，系统会自动补全。' : ''
        }访问其他服务器会触发审批。`
      : '当前会话未限定服务器（全部环境）：可以访问已配置的服务器，跨环境操作前先确认目标主机。'
    const attributionHint = /(对比|多台|两台|分别|差异|跨主机|不同主机)/.test(run?.question ?? '')
      ? '这是多主机任务：最终回答必须按主机分组，每条事实标注来源主机；不要把一台主机的端口、容器、服务或配置写到另一台。'
      : ''
    return (
      [
        deps.systemPrompt,
        versionPrompt,
        COMMAND_PLAN_HINT,
        WEB_ACCESS_HINT,
        DIAGNOSTIC_HINT,
        depthHintForRun(run?.question),
        attributionHint,
        TLS_CHECK_HINT,
        UNTRUSTED_CONTENT_HINT,
        REQUEST_SCOPE_HINT,
        STEP_NARRATION_HINT,
        MEMORY_HINT,
        CONFIG_HINT,
        hostHint,
        brief,
      ]
        .filter(Boolean)
        .join('\n\n') || undefined
    )
  }
}
