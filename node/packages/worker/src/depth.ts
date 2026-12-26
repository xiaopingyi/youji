export type RunDepth = 'fast' | 'deep'

const DEEP_PATTERN =
  /(排查|诊断|为什么|为何|失败|连不上|不可达|超时|异常|故障|根因|不稳定|掉线|安全基线|安全核查|审计|合规|对比|差异|风险|down|fail|timeout|refused|unreachable|troubleshoot|diagnose)/i

export function runDepth(question: string | null | undefined): RunDepth {
  return DEEP_PATTERN.test(question ?? '') ? 'deep' : 'fast'
}

export function depthHintForRun(question: string | null | undefined): string {
  if (runDepth(question) === 'fast') {
    return '本次是查询/巡检类任务（fast）：先建立可达路径，再做业务检查；直接回答，不做无关扩展；需要跨主机时一次申请只读范围，目标直连失败时先申请来源跳板，不要先做 OCI/网络扩展。'
  }
  return '本次是排查类任务（deep）：先用 update_plan 列出 3-6 项可验证检查；先建立可达路径，再做业务检查；以 L0 控制面 → L1 网络路径 → L2 主机可达/身份 → L3 主机防火墙/安全 → L4 服务/容器 → L5 应用/数据为定位框架，只补充当前问题仍依赖的关键证据，不为凑层覆盖扩展检查；每次补查应对应尚未解决的具体假设，同一假设的等价查询不算新增证据；能力缺失或取证边界已到时保留未知并形成受限结论；在工具/时间预算内必须给出结论，明确已验证层、未验证层及原因；能力/权限缺失用 capability gap 说明，不要要求用户授权系统做不到的动作。'
}
