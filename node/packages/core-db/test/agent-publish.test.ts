import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  composeAgentVersionConfig,
  createAgent,
  createLibraryItem,
  openDatabase,
  publishAgent,
  publishLibraryItem,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-publish-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('agent publish (workshop)', () => {
  it('发布时合成 base_prompt + 提示词版本 + Skill 文本，并冻结工具白名单', () => {
    const db = createDatabase()
    const prompt = createLibraryItem(db, {
      kind: 'prompt',
      name: '巡检提示词',
      draftContent: 'draft prompt',
    })
    publishLibraryItem(db, prompt.id, '你负责生产环境巡检')
    const skill = createLibraryItem(db, {
      kind: 'skill',
      name: '磁盘排查',
      draftContent: 'draft skill',
    })
    publishLibraryItem(db, skill.id, '先 df -h，再 du -sh。')
    const agent = createAgent(db, {
      name: '巡检专家',
      draftConfig: {
        base_prompt: '基础角色',
        prompt_item_id: prompt.id,
        skill_item_ids: [skill.id, 'missing-skill'],
        tools: ['run_command', 'bad name', 'run_command'],
        max_iterations: 20,
        category: 'ops',
        tags: ['巡检', ''],
      },
    })

    const version = publishAgent(db, agent.id)
    expect(version).toBeTruthy()
    const config = version?.config as Record<string, any>
    expect(config.system_prompt).toContain('基础角色')
    expect(config.system_prompt).toContain('你负责生产环境巡检')
    expect(config.system_prompt).toContain('## 技能：磁盘排查')
    expect(config.system_prompt).toContain('先 df -h，再 du -sh。')
    expect(config.tools).toEqual(['run_command'])
    expect(config.max_iterations).toBe(20)
    expect(config.prompt).toMatchObject({ item_id: prompt.id, version: 1 })
    expect(config.skills).toEqual([{ item_id: skill.id, name: '磁盘排查', version: 1 }])
    expect(config.tags).toEqual(['巡检'])
    expect(config.knowledge_scope).toBe('public')
  })

  it('引用不存在或未发布的提示词/Skill 时拒绝发布', () => {
    const db = createDatabase()
    expect(() => composeAgentVersionConfig(db, { prompt_item_id: 'missing' })).toThrow(
      '引用的提示词不存在',
    )
    const unpublished = createLibraryItem(db, {
      kind: 'prompt',
      name: '未发布',
      draftContent: 'x',
    })
    expect(() => composeAgentVersionConfig(db, { prompt_item_id: unpublished.id })).toThrow(
      '还没有已发布版本',
    )
    const skill = createLibraryItem(db, {
      kind: 'skill',
      name: '未发布技能',
      draftContent: 'x',
    })
    expect(() => composeAgentVersionConfig(db, { skill_item_ids: [skill.id] })).toThrow(
      '还没有已发布版本',
    )
  })
})
