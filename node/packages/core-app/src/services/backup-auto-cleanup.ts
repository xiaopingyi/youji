import {
  getServerTarget,
  getWorkspace,
  listBackupSources,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { RemoteAgentTools } from './remote-tools'

/**
 * 备份自动清理（Python `maybe_enqueue_backup_cleanup` + backup_cleanup job）。
 * 只处理已存在备份的项目；默认关闭，由调用方按开关与间隔触发。
 */
export async function runBackupAutoCleanup(
  db: OpsDatabase,
  remoteTools: Pick<RemoteAgentTools, 'call'>,
): Promise<{ cleaned: number; failed: number; skipped: number }> {
  let cleaned = 0
  let failed = 0
  let skipped = 0
  for (const source of listBackupSources(db)) {
    const workspace = getWorkspace(db, source.workspaceId)
    if (!workspace || workspace.archivedAt || !workspace.enabled) {
      skipped += 1
      continue
    }
    const server = getServerTarget(db, source.serverId)
    if (!server) {
      skipped += 1
      continue
    }
    try {
      const result = await remoteTools.call(
        'file_backup_cleanup',
        {
          host: server.alias,
          path: source.sourcePath,
          workspace_id: source.workspaceId,
        },
        {},
      )
      if (result.isError) failed += 1
      else cleaned += 1
    } catch {
      failed += 1
    }
  }
  return { cleaned, failed, skipped }
}
