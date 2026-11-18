#!/usr/bin/env node
/**
 * Generate Drizzle table definitions from contracts/schema.sql.
 *
 * The frozen SQL stays authoritative; this file only provides typed query
 * mappings for tables that are not already hand-mapped in schema.ts.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..')
const schemaSql = readFileSync(resolve(root, 'contracts', 'schema.sql'), 'utf8')
const handMapped = new Set([
  'sessions',
  'messages',
  'runs',
  'run_events',
  'session_events',
  'approvals',
  'capability_leases',
  'task_states',
  'app_settings',
  'workspaces',
  'server_targets',
  'model_providers',
  'provider_models',
])

const identifier = (value) =>
  value.replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase()).replace(/[^A-Za-z0-9_$]/g, '')

const variableName = (table) => {
  const base = identifier(table)
  return /^[A-Za-z_$]/.test(base) ? base : `table_${base}`
}

const escape = (value) => value.replace(/'/g, "''")

function columnBuilder(name, type, rest, primaryKeys) {
  const baseType = type.replace(/\(.*$/, '').toUpperCase()
  const quoted = `'${name}'`
  let builder
  if (baseType === 'BOOLEAN') builder = `integer(${quoted}, { mode: 'boolean' })`
  else if (baseType === 'JSON') builder = `text(${quoted}, { mode: 'json' })`
  else if (baseType === 'FLOAT' || baseType === 'REAL' || baseType === 'DOUBLE') builder = `real(${quoted})`
  else if (baseType === 'INTEGER' || baseType === 'BIGINT') builder = `integer(${quoted})`
  else builder = `text(${quoted})`

  if (primaryKeys.has(name)) {
    builder += name === 'id' && (baseType === 'INTEGER' || baseType === 'BIGINT')
      ? '.primaryKey({ autoIncrement: true })'
      : '.primaryKey()'
  }

  const defaultMatch = rest.match(/DEFAULT\s+(CURRENT_TIMESTAMP|'[^']*'|[-0-9.]+)/i)
  if (defaultMatch) {
    const raw = defaultMatch[1]
    if (/^CURRENT_TIMESTAMP$/i.test(raw)) builder += '.default(sql`CURRENT_TIMESTAMP`)'
    else if (raw.startsWith("'")) builder += `.default('${escape(raw.slice(1, -1))}')`
    else if (baseType === 'BOOLEAN') builder += `.default(${Number(raw) ? 1 : 0})`
    else if (baseType === 'FLOAT' || baseType === 'REAL' || baseType === 'INTEGER' || baseType === 'BIGINT')
      builder += `.default(${raw})`
    else builder += `.default('${raw}')`
  }

  if (/\bNOT NULL\b/i.test(rest)) builder += '.notNull()'
  return builder
}

const blocks = [...schemaSql.matchAll(/CREATE TABLE (\w+) \(\n([\s\S]*?)\n\);/g)]
const output = []

for (const match of blocks) {
  const table = match[1]
  if (handMapped.has(table)) continue
  const body = match[2]
  const primaryKeys = new Set()
  const pkLine = body.match(/PRIMARY KEY \(([^)]+)\)/)
  if (pkLine) pkLine[1].split(',').forEach((item) => primaryKeys.add(item.trim().replace(/"/g, '')))

  const columns = []
  for (const line of body.split('\n')) {
    const clean = line.trim().replace(/,$/, '')
    if (!clean) continue
    if (/^(CONSTRAINT|FOREIGN KEY|PRIMARY KEY|UNIQUE)\b/i.test(clean)) continue
    const column = clean.match(/^(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s+([A-Za-z]+(?:\([^)]*\))?)(.*)$/)
    if (!column) continue
    const name = column[1] ?? column[2]
    const builder = columnBuilder(name, column[3], column[4], primaryKeys)
    columns.push(`  ${identifier(name)}: ${builder},`)
  }
  if (columns.length === 0) continue

  output.push(
    `export const ${variableName(table)} = sqliteTable('${table}', {\n${columns.join('\n')}\n})`,
  )
}

const header = `/* Generated from contracts/schema.sql by node/tools/generate-schema.mjs. */\nimport { sql } from 'drizzle-orm'\nimport { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'\n\n`
const target = resolve(root, 'node', 'packages', 'core-db', 'src', 'schema.generated.ts')
writeFileSync(target, header + output.join('\n\n') + '\n')
console.log(JSON.stringify({ generatedTables: output.length, file: target }))
