import { estimateToolSchemaTokens, type AgentTool } from '@ops-agent/core-agent'
import { ToolCatalog } from '@ops-agent/core-tools'

const RESIDENT = new Set([
  'search_tools',
  'update_plan',
  'AskUserQuestion',
  'authorize_diagnostic_scope',
  'complete_goal',
  'read_context_ref',
  'check_subagent',
  'run_command',
  'run_shell',
])

const CONFIG_TOOLS = ['config_list', 'config_plan', 'config_apply']
const CONFIG_INTENT_RE =
  /(改|配置|设置|新增|新建|创建|修改|更新|删除|绑定|跳板|堡垒机|交互流程|连接链路|认证方式)/

export function selectVisibleTools(
  available: AgentTool[],
  question: string,
  contextBudget: number,
  loaded: string[] = [],
  staticList = false,
): AgentTool[] {
  const catalog = new ToolCatalog(
    available.map((tool) => ({
      ...tool,
      description: tool.description ?? '',
      defer_loading: !RESIDENT.has(tool.name),
      domain: ['network_probe', 'ssh_probe', 'cloud_read', 'read_connection_config'].includes(
        tool.name,
      )
        ? 'diagnostic'
        : null,
      tags: [],
    })),
  )
  const names = staticList
    ? new Set(Object.keys(catalog.staticTools(question)))
    : new Set([
        ...RESIDENT,
        ...new ToolCatalog(catalog.list().filter((tool) => tool.defer_loading))
          .searchLexical(question, 3)
          .map((tool) => tool.name),
      ])
  const intentTools: string[] = []
  if (/(读|看|读取).*(配置|文件)/.test(question)) intentTools.push('remote_file_read')
  if (/(改|修改|写).*(配置|文件)/.test(question)) intentTools.push('remote_file_write')
  for (const name of intentTools) names.add(name)
  if (CONFIG_INTENT_RE.test(question)) {
    for (const name of CONFIG_TOOLS) names.add(name)
  }
  if (/ssh|oci|连接|连不上|端口|网络|甲骨文/i.test(question)) {
    for (const name of ['read_connection_config', 'network_probe', 'cloud_read']) names.add(name)
  }
  for (const name of loaded) names.add(name)
  const preferred = available.filter(
    (tool) => names.has(tool.name) && (!staticList || tool.name !== 'search_tools'),
  )
  const ceiling = Math.max(256, Math.floor(contextBudget * 0.25))
  const selected: AgentTool[] = []
  for (const tool of preferred.filter((tool) => RESIDENT.has(tool.name))) {
    selected.push(tool)
  }
  for (const name of loaded) {
    const tool = available.find((tool) => tool.name === name)
    if (tool && !selected.some((item) => item.name === name)) selected.push(tool)
  }
  const priority = [...intentTools, 'read_connection_config', 'network_probe', 'cloud_read']
  const candidates = preferred
    .filter((tool) => !RESIDENT.has(tool.name))
    .sort(
      (a, b) =>
        (priority.includes(a.name) ? priority.indexOf(a.name) : 10) -
        (priority.includes(b.name) ? priority.indexOf(b.name) : 10),
    )
  for (const tool of candidates) {
    if (selected.some((item) => item.name === tool.name)) continue
    if (estimateToolSchemaTokens([...selected, tool]) <= ceiling) selected.push(tool)
  }
  return selected
}
