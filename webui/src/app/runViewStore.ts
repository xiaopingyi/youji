/* 运行块的展开状态：虚拟列表滚出视野会卸载条目，放模块里才能滚回来还保留。 */

const OPEN_STATES = new Map<string, boolean>()
const LIMIT = 200

export function getRunOpen(runId: string): boolean | undefined {
  return OPEN_STATES.get(runId)
}

export function rememberRunOpen(runId: string, open: boolean): void {
  if (OPEN_STATES.size >= LIMIT && !OPEN_STATES.has(runId)) {
    const oldest = OPEN_STATES.keys().next().value
    if (oldest) OPEN_STATES.delete(oldest)
  }
  OPEN_STATES.set(runId, open)
}
