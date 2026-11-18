import {
  createLibraryItem,
  evalResults,
  evalRuns,
  getContextRef,
  getFileCheckpoint,
  listFileCheckpoints,
  listLibraryItems,
  markFileCheckpointRestored,
  publishLibraryItem,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { gunzipSync } from 'node:zlib'
import { readFile, writeFile } from 'node:fs/promises'
import presets from '../../../../../contracts/skill-presets.json' with { type: 'json' }

import { skillPresetListView } from './settings-views'

interface SkillPreset {
  id: string
  title: string
  category?: string
  icon?: string
  tags?: string[]
  description?: string
  content: string
  permissions?: Record<string, unknown>
}

const EXTENSIONS = [
  {
    id: 'ops',
    version: '1.0',
    display_name: '运维领域包',
    settings_namespace: 'ops',
    settings_sections: ['servers', 'connections', 'interactions', 'command_policy', 'otp'],
    owned_routes: [
      '/api/settings/servers',
      '/api/settings/ssh-config',
      '/api/settings/access-nodes',
      '/api/settings/connection-groups',
      '/api/settings/connections',
      '/api/settings/interaction-profiles',
      '/api/settings/interaction-recordings',
      '/api/settings/command-policy',
      '/api/settings/otp-credentials',
      '/api/ops',
    ],
  },
  {
    id: 'workspace',
    version: '1.0',
    display_name: '本地工作区包',
    settings_namespace: 'workspace',
    settings_sections: ['workspace'],
    owned_routes: [],
  },
]

const PRESETS = presets as SkillPreset[]

function httpError(statusCode: number, message: string): Error {
  const error = new Error(message)
  ;(error as { statusCode?: number }).statusCode = statusCode
  return error
}

export function createMiscReadService(db: OpsDatabase) {
  return {
    contextRefs: {
      async get(refId: string) {
        const row = getContextRef(db, refId)
        if (!row) throw httpError(404, '上下文引用不存在')
        let content = row.preview ?? ''
        try {
          const raw = await readFile(row.storagePath)
          content = row.storagePath.endsWith('.gz')
            ? gunzipSync(raw).toString('utf8')
            : raw.toString('utf8')
        } catch {
          content = row.preview ?? ''
        }
        return {
          id: row.id,
          session_id: row.sessionId,
          run_id: row.runId ?? null,
          kind: row.kind,
          label: row.label ?? null,
          preview: row.preview,
          size_bytes: row.sizeBytes,
          stored_bytes: row.storedBytes,
          content,
          created_at: row.createdAt,
          expires_at: row.expiresAt,
        }
      },
    },
    fileCheckpoints: {
      list(sessionId: string) {
        return listFileCheckpoints(db, sessionId)
      },
      diff(checkpointId: string) {
        const row = getFileCheckpoint(db, checkpointId)
        if (!row) throw httpError(404, '文件检查点不存在')
        return {
          id: row.id,
          path: row.path,
          operation: row.operation,
          before_exists: row.beforeExists,
          before_sha256: row.beforeSha256,
          after_sha256: row.afterSha256,
          before_content: row.beforeContent,
          size_bytes: row.sizeBytes,
          status: row.status,
          created_at: row.createdAt,
        }
      },
      async restore(checkpointId: string) {
        const row = getFileCheckpoint(db, checkpointId)
        if (!row) throw httpError(404, '文件检查点不存在')
        if (process.env.OPS_AGENT_ALLOW_CHECKPOINT_RESTORE !== '1') {
          throw httpError(409, '文件恢复需要显式开启 OPS_AGENT_ALLOW_CHECKPOINT_RESTORE')
        }
        if (!row.beforeExists || row.beforeContent === null) {
          throw httpError(400, '该检查点没有可恢复的原始内容')
        }
        await writeFile(row.path, row.beforeContent, { mode: row.beforeMode ?? 0o644 })
        markFileCheckpointRestored(db, row.id)
        return { id: row.id, restored: true, path: row.path }
      },
    },
    evaluations: {
      list: () =>
        (db.select().from(evalRuns).all() as any[]).sort((a, b) =>
          String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
        ),
      get(evalRunId: string) {
        const run = (db.select().from(evalRuns).all() as any[]).find((row) => row.id === evalRunId)
        if (!run) throw httpError(404, '评测不存在')
        const results = (db.select().from(evalResults).all() as any[]).filter(
          (row) => row.evalRunId === evalRunId,
        )
        return { ...run, results }
      },
    },
    extensions: {
      list: () => ({ extensions: EXTENSIONS }),
    },
    skillPresets: {
      list() {
        return skillPresetListView(db)
      },
      _deadlist() {
        const installed = new Set(
          listLibraryItems(db, { kind: 'skill' })
            .map((item) => item.catalogKey)
            .filter(Boolean),
        )
        return PRESETS.map((preset) => ({ ...preset, installed: installed.has(preset.id) }))
      },
      install(presetId: string) {
        const preset = PRESETS.find((item) => item.id === presetId)
        if (!preset) throw httpError(404, '技能预设不存在')
        const existing = listLibraryItems(db, { kind: 'skill' }).find(
          (item) => item.catalogKey === preset.id,
        )
        if (existing) return existing
        const item = createLibraryItem(db, {
          kind: 'skill',
          name: preset.title,
          description: preset.description ?? null,
          draftContent: preset.content,
          catalogKey: preset.id,
          permissions: {
            ...((preset.permissions as Record<string, unknown> | undefined) ?? {}),
            category: preset.category ?? null,
            icon: preset.icon ?? null,
            tags: preset.tags ?? [],
          },
        })
        const version = publishLibraryItem(db, item.id, preset.content)
        return { ...item, version }
      },
    },
  }
}
