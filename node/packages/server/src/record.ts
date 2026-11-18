import { recordInteraction } from '@ops-agent/core-app'
import { openDatabase } from '@ops-agent/core-db'
import { resolve } from 'node:path'

/**
 * 交互录制 CLI：由「开始录制」返回的 .command 脚本在终端里启动。
 * 必须运行在真正的 TTY 中，stdout 直接转给用户，录制结果写入 dataDir。
 */

function argOf(name: string): string {
  const index = process.argv.indexOf(name)
  return index >= 0 ? String(process.argv[index + 1] ?? '').trim() : ''
}

async function main(): Promise<void> {
  const targetId = argOf('--target-id')
  const recordingId = argOf('--recording-id')
  if (!targetId || !recordingId) {
    throw new Error('用法：record --target-id <id> --recording-id <id>')
  }
  const databasePath = process.env.OPS_AGENT_DB ?? resolve(process.cwd(), '.data/ops-agent.db')
  const { sqlite, db } = openDatabase(databasePath)
  try {
    const result = await recordInteraction(db, { targetId, recordingId })
    if (result.status === 'failed') {
      throw new Error(result.error || '录制失败')
    }
  } finally {
    sqlite.close()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
