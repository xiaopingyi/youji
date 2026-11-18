/**
 * Server-Sent Events 帧序列化。
 *
 * 与 Python 后端保持一致：`id: {seq}\nevent: {kind}\ndata: {json}\n\n`，
 * 心跳是一条 SSE 注释行 `: keep-alive\n\n`。
 */

export const SSE_KEEPALIVE = ': keep-alive\n\n'

export function sseEventFrame(seq: number, kind: string, payload: unknown): string {
  return `id: ${seq}\nevent: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`
}
