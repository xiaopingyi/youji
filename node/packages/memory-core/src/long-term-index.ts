import type { SqliteLike } from './db'

export interface LongTermIndexInput {
  id: string
  title: string
  content: string
  keywords: string[]
  usageScenario: string[]
}

/** 显式维护 FTS trigram 行；写入/确认/遗忘都必须调用。 */
export function insertLongTermIndex(sqlite: SqliteLike, input: LongTermIndexInput): void {
  sqlite.prepare('DELETE FROM long_term_memory_fts WHERE memory_id = ?').run(input.id)
  sqlite
    .prepare(
      `INSERT INTO long_term_memory_fts (memory_id, title, content, keywords, usage_scenario)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.title,
      input.content,
      input.keywords.join(' '),
      input.usageScenario.join(' '),
    )
}

export function deleteLongTermIndex(sqlite: SqliteLike, memoryId: string): void {
  sqlite.prepare('DELETE FROM long_term_memory_fts WHERE memory_id = ?').run(memoryId)
}
