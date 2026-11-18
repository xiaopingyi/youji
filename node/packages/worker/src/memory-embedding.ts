import { embedTexts, resolveEmbeddingConfig } from '@ops-agent/core-app'
import type { OpsMemoryRuntime } from '@ops-agent/memory-ops-adapter'
import type { OpsDatabase } from '@ops-agent/core-db'

/**
 * 缺失向量回填：消费 organize/reembed:* 任务，按租户公平领取、失败重试。
 * 单次只处理少量，避免阻塞运行主链路。
 */
export async function processMemoryEmbeddingJobs(options: {
  db: OpsDatabase
  memory: OpsMemoryRuntime
  maxJobs?: number
}): Promise<number> {
  const config = resolveEmbeddingConfig(options.db)
  if (!config) return 0
  let processed = 0
  for (let index = 0; index < Math.max(1, options.maxJobs ?? 2); index += 1) {
    const task = options.memory.core.claimTask({
      taskType: 'organize',
      tenantId: options.memory.ctx.tenantId,
      agentId: options.memory.ctx.agentId,
    })
    if (!task) break
    if (!task.taskId.startsWith('reembed:')) {
      options.memory.core.skipTask(task.id, 'not_reembed')
      processed += 1
      continue
    }
    const memoryId = task.taskId.slice('reembed:'.length)
    const view = options.memory.core.getMemory(options.memory.ctx, memoryId)
    if (!view) {
      options.memory.core.finishTask(task.id)
      processed += 1
      continue
    }
    try {
      const [vector] = await embedTexts(config, [
        `${view.title}\n${(view.content ?? '').slice(0, 2000)}`,
      ])
      if (!vector) throw new Error('embedding 返回空向量')
      options.memory.core.applyEmbedding(
        options.memory.ctx,
        memoryId,
        vector,
        `${config.baseUrl}|${config.model}`,
      )
      options.memory.core.finishTask(task.id)
    } catch (error) {
      options.memory.core.failTask(
        task.id,
        error instanceof Error ? error.message : String(error),
      )
    }
    processed += 1
  }
  return processed
}
