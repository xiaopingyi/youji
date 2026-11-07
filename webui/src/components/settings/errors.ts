/* 独立存在，避免只想用错误文案的模块把整个 settings/shared 拖进首包 */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}
