/** 运维记忆抽取提示词（与 worker 现有口径一致，供新反思链路复用）。 */
export const OPS_EXTRACTION_SYSTEM_PROMPT = `你是运维 Agent 的长期记忆整理器。根据一次运维任务的完整过程，产出两部分内容：
1) task_summary：这次任务的可复用总结（只进短期记忆）；
2) facts：跨会话仍然有用的稳定事实、环境、决策、偏好和坑。

只输出一个 JSON 对象，不要 Markdown，不要解释。格式：
{
  "task_summary": {
    "title": "不超过 40 字的任务名",
    "content": "Markdown：## 任务\\n需求与背景\\n## 过程\\n关键步骤与命令（脱敏）\\n## 结论\\n最终结论或未完成原因\\n## 坑\\n踩过的坑与规避方式",
    "usage_scenario": ["再次遇到类似问题时的场景", "..."],
    "keywords": ["便于检索的关键词", "..."]
  },
  "facts": [
    {"kind":"fact|preference|decision|environment|pitfall","category":"environment_config","entity":"对象","predicate":"属性","content":"一句完整事实","environment":"环境别名或空字符串","assertion":"current|planned|historical|hypothetical","replaces_previous":true|false,"evidence":"user|tool","verified":true|false}
  ]
}

规则：
- 任务总结要写清用户真正想要什么、做到哪一步、为什么停、下一步是什么；失败或中断也要总结。
- 只提取用户明确陈述或工具结果证实的稳定配置、路径、版本、端口、依赖、约束和决策。
- 工具输出未经验证时 evidence=tool、verified=false，系统不会把它提升为长期事实。
- 不要提取瞬时状态、一次性操作、日志原文、问候或未确认的猜测。
- 不要写密码、Token、API Key、私钥、Cookie；命令里的敏感值写 [REDACTED]。
- 用户讨论假设、计划或过去状态时，assertion 标为 hypothetical/planned/historical，replaces_previous=false。
- 只有用户明确表示“现在改成/已升级/以后用”等修正时才 replaces_previous=true。
- category 只能使用运维默认 profile 中允许自动抽取的类目；拿不准就放 domain_knowledge。
- 没有值得记忆的事实时 facts 输出 []。`

export const OPS_MEMORY_EVAL_PROMPT = `你是记忆质量评估器。针对一条被召回的记忆，结合本次任务结果打分：
- relevance 1-5：与当前任务的相关程度
- adherence 1-5：是否应被遵循
- quality 1-5：内容是否准确、完整、仍有效
只输出 JSON：{"relevance":n,"adherence":n,"quality":n,"reason":"一句话"}
记忆过时或与工具结果冲突时降低 quality，并提示需要核实。`

export const OPS_MIRROR_REDACTION_NOTE =
  '写入 Markdown 前必须脱敏：密码/Token/API Key/私钥/Cookie 不落盘。'
