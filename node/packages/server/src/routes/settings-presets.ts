import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  createLibraryItem,
  latestLibraryVersion,
  listAgents,
  listLibraryItems,
  publishLibraryItem,
} from '@ops-agent/core-db'
import presets from '../../../../../contracts/skill-presets.json'

import { skillPresetListView } from '@ops-agent/core-app'

import { HttpError } from '../views'

interface SkillPreset {
  id: string
  title: string
  category?: string
  icon?: string
  tags?: string[]
  description?: string
  content: string
}

const PRESETS = presets as SkillPreset[]

export function registerSkillPresetsRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/skill-presets', async () => skillPresetListView(db))

  app.post('/api/skill-presets/:presetId/install', async (request: any, reply: any) => {
    const preset = PRESETS.find((item) => item.id === String(request.params.presetId))
    if (!preset) throw new HttpError(404, '技能预设不存在')
    const existing = listLibraryItems(db, { kind: 'skill' }).find(
      (item) => item.catalogKey === preset.id,
    )
    if (existing) {
      reply.code(200)
      return existing
    }
    const item = createLibraryItem(db, {
      kind: 'skill',
      name: preset.title,
      description: preset.description ?? null,
      draftContent: preset.content,
      catalogKey: preset.id,
      permissions: {
        category: preset.category ?? null,
        icon: preset.icon ?? null,
        tags: preset.tags ?? [],
      },
    })
    const version = publishLibraryItem(db, item.id, preset.content)
    reply.code(201)
    return { ...item, version }
  })
}
