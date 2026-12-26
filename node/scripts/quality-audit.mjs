#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const nodeRoot = resolve(here, '..')
const routesDir = resolve(nodeRoot, 'packages', 'server', 'src', 'routes')
const contract = JSON.parse(
  readFileSync(resolve(nodeRoot, '..', 'contracts', 'routes.unique.json'), 'utf8'),
)
const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const normalizePath = (path) =>
  path
    .replace(/\{[^}]+\}/g, ':x')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':x')
    .replace(/\/$/, '') || '/'
const generatedSchemasPath = join(routesDir, 'bridged-body-schemas.generated.ts')
let generatedBodySchemas = 0
let noBodyBridgedRoutes = 0
try {
  const generated = readFileSync(generatedSchemasPath, 'utf8')
  generatedBodySchemas = (generated.match(/^  ['"][^'"]+['"]: z$/gm) ?? []).length
  const marker = 'BRIDGED_WRITE_ROUTES_WITHOUT_BODY'
  const tail = generated.slice(generated.indexOf(marker))
  noBodyBridgedRoutes = (tail.match(/^  ['"][^'"]+['"],?$/gm) ?? []).length
} catch {
  // 生成文件缺失时保持 0，便于发现漏生成。
}
const files = readdirSync(routesDir)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => join(routesDir, name))

const handwrittenWrites = new Set()
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  for (const match of source.matchAll(/app\.(post|put|patch|delete)\(['"]([^'"]+)['"]/g)) {
    handwrittenWrites.add(`${match[1].toUpperCase()} ${normalizePath(match[2])}`)
  }
}
const contractWriteRoutes = contract.filter((route) =>
  writeMethods.has(String(route.method).toUpperCase()),
)
const bridgedWrites = contractWriteRoutes.filter(
  (route) =>
    !handwrittenWrites.has(`${String(route.method).toUpperCase()} ${normalizePath(route.path)}`),
).length

let anySignatures = 0
let directDb = 0
let writeHandlers = 0
let zodWriteHandlers = 0
let listHandlers = 0
let boundedListHandlers = 0
let filesOver500 = 0

for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const lines = source.split('\n')
  if (lines.length > 500) filesOver500 += 1
  anySignatures += (source.match(/\b(app|db): any\b/g) ?? []).length
  directDb += (source.match(/\bdb\.(select|insert|update|delete)\(/g) ?? []).length
  for (const match of source.matchAll(
    /app\.(post|put|patch|delete)\(([\s\S]{0,500}?)\n\s*(?:async\s*)?\(/g,
  )) {
    writeHandlers += 1
    if (/parse\(|\.safeParse\(|\bz\./.test(match[2] ?? '')) zodWriteHandlers += 1
  }
  for (const match of source.matchAll(/app\.get\(([\s\S]{0,500}?)\n\s*(?:async\s*)?\(/g)) {
    listHandlers += 1
    if (/\blimit\b|\.limit\(/.test(match[1] ?? '')) boundedListHandlers += 1
  }
}

console.log(
  JSON.stringify(
    {
      route_files: files.length,
      route_signature_any: anySignatures,
      direct_db_calls_in_routes: directDb,
      write_handlers: writeHandlers,
      write_handlers_with_zod_heuristic: zodWriteHandlers,
      contract_write_routes: contractWriteRoutes.length,
      handwritten_write_routes: handwrittenWrites.size,
      bridged_write_routes: bridgedWrites,
      bridged_body_schemas: generatedBodySchemas,
      bridged_no_body_routes: noBodyBridgedRoutes,
      bridged_validation:
        '有 JSON body 的路由逐字段 Zod（OpenAPI 生成 + 手工 refine）；无 body 仅路径参数',
      get_handlers: listHandlers,
      get_handlers_with_limit_heuristic: boundedListHandlers,
      files_over_500_lines: filesOver500,
    },
    null,
    2,
  ),
)
