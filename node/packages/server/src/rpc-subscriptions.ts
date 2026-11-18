import type { RpcGateway } from '@ops-agent/rpc'

/**
 * MessagePort 订阅注册表：纯内存，无 DB、无定时器。
 *
 * 语义对齐 docs/rpc-transport-contract.md §3：
 * - subscribe 成功后 register；end 是终态，登记立即失效，之后 cancel 返回 false；
 * - cancel / end 幂等，重复调用不抛错（未知 id 返回 false）；
 * - port 关闭时 releaseAll 释放该 port 上的全部订阅。
 */
export interface SubscriptionRegistry {
  /** 登记一个已建立的订阅；同 id 重复登记会先释放旧订阅。 */
  register(id: string, subscriptionId: string, disposer?: () => void): void
  /** 取消并释放：成功 true，已 end / 未知 id 返回 false。 */
  cancel(id: string): boolean
  /** 订阅自行结束：登记失效，成功 true，重复调用返回 false。 */
  end(id: string): boolean
  /** 释放全部登记（port 关闭时调用），可重复调用。 */
  releaseAll(): void
}

interface Entry {
  subscriptionId: string
  disposer?: () => void
}

export function createSubscriptionRegistry(
  gateway: Pick<RpcGateway, 'cancel'>,
): SubscriptionRegistry {
  const entries = new Map<string, Entry>()

  const dispose = (entry: Entry) => {
    // 释放路径必须幂等：任一清理抛错都不能让 end/cancel 变成异常路径。
    try {
      gateway.cancel(entry.subscriptionId)
    } catch {
      // 流已自行结束或清理失败：忽略，登记表已摘除。
    }
    try {
      entry.disposer?.()
    } catch {
      // 调用方提供的清理同样不允许影响幂等语义。
    }
  }

  const terminate = (id: string): boolean => {
    const entry = entries.get(id)
    if (!entry) return false
    // 先摘表再清理：清理过程中重入 cancel/end 也会看到 false。
    entries.delete(id)
    dispose(entry)
    return true
  }

  return {
    register(id, subscriptionId, disposer) {
      const existing = entries.get(id)
      if (existing) dispose(existing)
      entries.set(id, { subscriptionId, disposer })
    },
    cancel: terminate,
    end: terminate,
    releaseAll() {
      const all = [...entries.values()]
      entries.clear()
      for (const entry of all) dispose(entry)
    },
  }
}
