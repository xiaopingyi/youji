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

const STEP_NARRATION_HINT = `过程说明（对标 Qoder，宁缺毋滥）：
- 格式固定为一句「已确认什么 + 下一步查什么」，不超过 40 字；只在拿到新结论、方向改变或需要用户确认时写，例行读取可以不写。
- 具体信息优先用文件名、函数/服务名、路径、端口、版本、提交号等标识，不要写泛泛的“分析一下/确认一下”。
- 原因和推理只放在思考里，说明里不要写背景、不要复述思考、不要贴工具输出；不要用“可能/大概/需要确认”这类空话，除非真的要用户确认。
- 示例：
  · 12 个容器的 restart policy 已确认，hiking-backend 已退出。接下来核对 cron 与自启单元。
  · 磁盘都在 /dev/sda1，无独立数据盘。下一步查证书与入口配置。
  · 证书有效至 2027-01-04。只剩防火墙规则未核对。
- 排查拆成多轮：每轮只调用 1 个工具，拿到结果先一句话总结，再决定下一步；但一条只读命令要把同一类检查打包（优先用 run_shell 跑整段只读脚本，auto 模式下只读脚本直接放行）：用 \`;\` 串联、\`|\` 管道、简单 \`for\` 循环和 \`$()\` 子命令一次取回整类信息，不要把一个类别拆成很多次单独的 run_command；含写操作会被拒绝。最终再给完整结论与建议。`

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
