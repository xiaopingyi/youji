import { randomUUID } from 'node:crypto'
import { loadExtensionPayload, saveExtensionPayload, type OpsDatabase } from '@ops-agent/core-db'
import type { ChatMessage, ToolBatchStore, ToolCall, ToolCallState } from './types'

const NAMESPACE = 'core.tool_batch'

interface BatchCall {
  call: ToolCall
  state: ToolCallState
  fingerprint?: string
  dependsOn?: string
}

interface Batch {
  id: string
  calls: BatchCall[]
  messages: ChatMessage[]
}

export function createToolBatchStore(db: OpsDatabase, runId: string): ToolBatchStore {
  const read = (): Batch | null => {
    const value = loadExtensionPayload(db, 'runs', runId, NAMESPACE)
    return Array.isArray(value.calls) && Array.isArray(value.messages)
      ? (value as unknown as Batch)
      : null
  }
  const save = (batch: Batch) =>
    saveExtensionPayload(db, 'runs', runId, NAMESPACE, {
      id: batch.id,
      calls: batch.calls,
      messages: batch.messages,
    })
  return {
    start(calls, messages) {
      const existing = read()
      if (existing?.calls.some((item) => item.state === 'running' || item.state === 'unknown')) {
        throw new Error('前次工具执行结果未知，不能创建新批次，请先核验实际结果')
      }
      save({
        id: randomUUID(),
        calls: calls.map((call) => ({ call, state: 'pending' })),
        messages: structuredClone(messages),
      })
    },
    update(call, state, messages, fingerprint, dependsOn) {
      db.transaction(() => {
        const batch = read()
        const item = batch?.calls.find((item) => item.call.id === call.id)
        if (!batch || !item) return
        if (state === 'running' && ['running', 'completed', 'unknown'].includes(item.state)) {
          throw new Error(`工具调用 ${call.id} 已执行或结果未知，禁止重复执行`)
        }
        if (state === 'pending' && ['running', 'completed', 'unknown'].includes(item.state)) {
          throw new Error(`工具调用 ${call.id} 已执行或结果未知，不能退回待执行`)
        }
        item.call = call
        item.state = state
        if (fingerprint) item.fingerprint = fingerprint
        if (dependsOn) item.dependsOn = dependsOn
        batch.messages = structuredClone(messages)
        save(batch)
      })
    },
    snapshot() {
      const batch = read()
      if (!batch) return null
      return {
        messages: structuredClone(batch.messages),
        pending: batch.calls
          .filter((item) => ['pending', 'blocked'].includes(item.state))
          .map((item) => ({
            call: item.call,
            fingerprint: item.fingerprint,
            dependsOn: item.dependsOn,
          })),
        uncertain: batch.calls.some((item) => item.state === 'running' || item.state === 'unknown'),
      }
    },
  }
}
