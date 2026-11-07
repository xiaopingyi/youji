/* 流式文本的组件树外状态：快照每 0.1s 更新一次，不能让整棵应用跟着重渲染。 */

import { useSyncExternalStore } from 'react'

type Listener = () => void

let text = ''
let thinking = ''
let textPresent = false
let activity = false

const textListeners = new Set<Listener>()
const presenceListeners = new Set<Listener>()

function notifyText(): void {
  for (const listener of textListeners) listener()
}

function updatePresence(): void {
  const nextText = text.trim() !== ''
  const nextActivity = nextText || thinking.trim() !== ''
  if (nextText === textPresent && nextActivity === activity) return
  textPresent = nextText
  activity = nextActivity
  for (const listener of presenceListeners) listener()
}

export function setStreamText(next: string): void {
  if (next === text) return
  text = next
  updatePresence()
  notifyText()
}

export function setThinkingText(next: string): void {
  if (next === thinking) return
  thinking = next
  updatePresence()
}

export function getStreamText(): string {
  return text
}

function subscribeText(listener: Listener): () => void {
  textListeners.add(listener)
  return () => {
    textListeners.delete(listener)
  }
}

function subscribePresence(listener: Listener): () => void {
  presenceListeners.add(listener)
  return () => {
    presenceListeners.delete(listener)
  }
}

function getTextSnapshot(): string {
  return text
}

function getPresenceSnapshot(): boolean {
  return textPresent
}

function getActivitySnapshot(): boolean {
  return activity
}

/** 只有渲染流式正文的组件订阅全文。 */
export function useStreamText(): string {
  return useSyncExternalStore(subscribeText, getTextSnapshot, getTextSnapshot)
}

/** 列表是否需要挂载流式项：只在空↔非空时变化。 */
export function useStreamPresence(): boolean {
  return useSyncExternalStore(
    subscribePresence,
    getPresenceSnapshot,
    getPresenceSnapshot,
  )
}

/** 欢迎页/滚动按钮用：文本或思考任一存在。 */
export function useStreamActivity(): boolean {
  return useSyncExternalStore(
    subscribePresence,
    getActivitySnapshot,
    getActivitySnapshot,
  )
}
