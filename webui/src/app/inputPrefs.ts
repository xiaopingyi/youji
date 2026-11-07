export type InputWhileRunning = 'queue' | 'interject'

const KEY = 'ops-agent.input-while-running'
const EVENT = 'ops-agent:input-while-running'

export function getInputWhileRunning(): InputWhileRunning {
  try {
    return window.localStorage.getItem(KEY) === 'interject' ? 'interject' : 'queue'
  } catch {
    return 'queue'
  }
}

export function setInputWhileRunning(value: InputWhileRunning): void {
  try {
    window.localStorage.setItem(KEY, value)
  } catch {
    // 本地存储不可用时只影响偏好持久化
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: value }))
}

export function subscribeInputWhileRunning(
  handler: (value: InputWhileRunning) => void,
): () => void {
  const listener = (event: Event) => {
    const value = (event as CustomEvent<InputWhileRunning>).detail
    handler(value === 'interject' ? 'interject' : 'queue')
  }
  window.addEventListener(EVENT, listener)
  return () => window.removeEventListener(EVENT, listener)
}
