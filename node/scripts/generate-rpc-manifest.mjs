#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const routes = JSON.parse(
  readFileSync(resolve(repoRoot, 'contracts', 'routes.unique.json'), 'utf8'),
)

const ACTIONS = new Set([
  'cancel',
  'stop',
  'publish',
  'install',
  'test',
  'submit',
  'execute',
  'rollback',
  'restore',
  'confirm',
  'forget',
  'toggle',
  'reset',
  'retry',
  'claim',
  'enroll',
  'heartbeat',
  'refresh',
  'discover',
  'duplicate',
  'detect',
  'fetch',
  'import',
  'export',
  'compact',
  'rebuild',
  'read',
  'ack',
  'resolve',
  'edit',
  'branch',
  'interject',
  'move',
  'rerun',
  'run',
  'connect',
])

function rpcName(method, path) {
  const segments = path
    .replace(/^\/api\//, '')
    .split('/')
    .filter(Boolean)
  const staticSegments = []
  let lastParam = false
  for (const segment of segments) {
    if (segment.startsWith(':') || /^\{.+\}$/.test(segment)) {
      lastParam = true
      continue
    }
    staticSegments.push(segment)
    lastParam = false
  }
  const verb = method.toUpperCase()
  const tail = staticSegments.at(-1) ?? ''
  let name
  if (verb === 'GET') {
    if (tail === 'events' || tail === 'history') name = tail
    else name = lastParam ? 'get' : 'list'
  } else if (verb === 'DELETE') name = 'delete'
  else if (verb === 'PUT' || verb === 'PATCH') name = 'update'
  else if (verb === 'POST') name = ACTIONS.has(tail) ? tail : 'create'
  else name = verb.toLowerCase()

  const resources = staticSegments.filter((segment) => !ACTIONS.has(segment))
  const namespace = resources.length > 0 ? resources.slice(0, 3) : staticSegments.slice(0, 1)
  if (namespace.at(-1) === name) namespace.pop()
  return `${namespace.join('.')}.${name}`.replace(/^\./, '')
}

const entries = routes.map((route) => {
  const segments = route.path
    .replace(/^\/api\//, '')
    .split('/')
    .filter(Boolean)
  const staticSegments = []
  let lastParam = false
  for (const segment of segments) {
    if (segment.startsWith(':') || /^\{.+\}$/.test(segment)) {
      lastParam = true
      continue
    }
    staticSegments.push(segment)
    lastParam = false
  }
  const streaming = route.path.endsWith('/events') && route.method === 'GET'
  return {
    route,
    staticSegments,
    lastParam,
    streaming,
    baseRpc: rpcName(route.method, route.path),
  }
})

const groups = new Map()
for (const entry of entries) {
  const list = groups.get(entry.baseRpc) ?? []
  list.push(entry)
  groups.set(entry.baseRpc, list)
}

function commonPrefix(arrays) {
  if (arrays.length === 0) return []
  const prefix = [...arrays[0]]
  for (const array of arrays.slice(1)) {
    let index = 0
    while (index < prefix.length && index < array.length && prefix[index] === array[index]) {
      index += 1
    }
    prefix.length = index
  }
  return prefix
}

function disambiguate(entry, group) {
  if (group.length === 1) return entry.baseRpc
  const prefix = commonPrefix(group.map((item) => item.staticSegments))
  const suffix = entry.staticSegments.slice(prefix.length)
  if (suffix.length === 0) return entry.baseRpc
  let name = suffix.join('.')
  if (entry.lastParam && entry.route.method === 'GET') name = `${name}.get`
  return [...prefix, name].join('.')
}

const manifest = entries.map((entry) => {
  const group = groups.get(entry.baseRpc)
  const rpc = disambiguate(entry, group)
  const parts = rpc.split('.')
  return {
    rpc,
    service: parts.slice(0, -1).join('.'),
    operation: parts.at(-1),
    http: { method: entry.route.method, path: entry.route.path },
    streaming: entry.streaming,
    input: { type: 'object', additionalProperties: true },
    output: { type: 'object', additionalProperties: true },
    handlers: entry.route.handlers,
  }
})

const byRpc = new Map()
for (const entry of manifest) {
  if (byRpc.has(entry.rpc)) byRpc.get(entry.rpc).push(entry)
  else byRpc.set(entry.rpc, [entry])
}
const collisions = [...byRpc.entries()]
  .filter(([, items]) => items.length > 1)
  .map(([rpc, items]) => ({ rpc, http: items.map((item) => item.http) }))

writeFileSync(
  resolve(repoRoot, 'contracts', 'rpc-manifest.json'),
  JSON.stringify(
    { generated_at: new Date().toISOString(), count: manifest.length, methods: manifest },
    null,
    2,
  ) + '\n',
)
writeFileSync(
  resolve(repoRoot, 'contracts', 'rpc-collisions.json'),
  JSON.stringify(collisions, null, 2) + '\n',
)
// Renderer 只保留路由匹配需要的最小字段，避免把完整 schema 打进前端包。
writeFileSync(
  resolve(repoRoot, 'webui', 'src', 'api', 'rpc-routes.json'),
  JSON.stringify(
    manifest
      .filter((entry) => !entry.streaming)
      .map((entry) => ({
        method: entry.http.method,
        path: entry.http.path,
        rpc: entry.rpc,
      })),
    null,
    0,
  ) + '\n',
)
console.log(JSON.stringify({ methods: manifest.length, collisions: collisions.length }))
