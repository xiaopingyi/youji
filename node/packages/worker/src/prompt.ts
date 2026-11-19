import { agentVersions, getRun, getSession, type OpsDatabase } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { selectedHostScopes } from './host-scope'
import { taskBriefForRun } from './task-brief'
import { UNTRUSTED_CONTENT_HINT } from './untrusted'

/** 让模型优先走运行级计划审批，避免逐条命令反复打断用户。 */
const COMMAND_PLAN_HINT =
  '纯只读检查（查看版本、进程、端口、容器、日志、数据库 SELECT、HTTP 健康检查等）直接执行，不要提交计划；只有包含写入、重启、删除、改权限等会改变状态的操作时才调用 propose_command_plan 提交完整命令清单，等待用户一次批准后再执行。读取敏感文件、密钥、环境变量或口令会被强制要求审批。计划里最多列 5 条命令；不要把多类只读检查拼成一条长命令，按检查类别分开执行、逐步判断。'
const TLS_CHECK_HINT =
  '检查 HTTPS 证书时必须先用 openssl s_client -connect <host>:443 -servername <域名> 获取实际下发证书；不要把证书文件内容当作线上证书结论。'

const WEB_ACCESS_HINT =
  '访问网页、README、API 文档、搜索资料或找图片时，必须使用 web_fetch / web_search / web_images（只读自动放行），不要用 workspace_shell 执行 curl/wget；后者会触发审批。'

const STEP_NARRATION_HINT = `过程说明（对标 Qoder）：
- 普通步骤一句话：「已确认什么 + 下一步查什么」，不超过 40 字；例行读取可以不写。
- 出现重要发现、根因、风险或方案变化时，可以写 2-4 句（或分行列表），但只写结论与证据（文件/服务/路径/端口/版本/数字），不写推理过程和背景。
- 原因、假设、试错过程只放在思考里；说明里不要写“可能/大概/需要确认”这类空话，除非确实要用户确认。
- 示例（短）：12 个容器的 restart policy 已确认，hiking-backend 已退出。接下来核对 cron 与自启单元。
- 示例（有重要发现）：根因确认：容器仍在使用旧镜像层，compose 里的挂载被另一个容器占用。影响面是 openresty 与 sub2api 两个入口；先停旧容器再重建才能生效。
- 排查拆成多轮：每轮只调用 1 个工具，拿到结果先总结，再决定下一步；但一条只读命令要把同一类检查打包（优先用 run_shell 跑整段只读脚本，auto 模式下只读脚本直接放行）：用 \`;\` 串联、\`|\` 管道、简单 \`for\` 循环和 \`$()\` 子命令一次取回整类信息，不要把一个类别拆成很多次单独的 run_command；含写操作会被拒绝。最终再给完整结论与建议。`

const MEMORY_HINT =
  '记忆：当用户明确陈述或工具结果证实时，如果出现稳定事实（版本、路径、端口、部署位置、配置项、依赖关系），调用 remember_fact 记录，每次最多 3 条；entity/predicate 简短稳定，environment 填服务器别名。不要记录临时状态、日志原文、未确认的猜测，也不要写入密码、Token 或私钥。'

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
    return [
      deps.systemPrompt,
      versionPrompt,
      COMMAND_PLAN_HINT,
      WEB_ACCESS_HINT,
      TLS_CHECK_HINT,
      UNTRUSTED_CONTENT_HINT,
      STEP_NARRATION_HINT,
      MEMORY_HINT,
      hostHint,
      brief,
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  }
}
