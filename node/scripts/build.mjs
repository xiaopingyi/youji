#!/usr/bin/env node
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const nodeRoot = resolve(here, '..')
const repoRoot = resolve(nodeRoot, '..')
const dist = resolve(nodeRoot, 'dist')

const alias = {
  '@ops-agent/contracts': resolve(nodeRoot, 'packages/contracts/src/index.ts'),
  '@ops-agent/core-db': resolve(nodeRoot, 'packages/core-db/src/index.ts'),
  '@ops-agent/core-policy': resolve(nodeRoot, 'packages/core-policy/src/index.ts'),
  '@ops-agent/core-tools': resolve(nodeRoot, 'packages/core-tools/src/index.ts'),
  '@ops-agent/core-safety': resolve(nodeRoot, 'packages/core-safety/src/index.ts'),
  '@ops-agent/core-agent': resolve(nodeRoot, 'packages/core-agent/src/index.ts'),
  '@ops-agent/core-context': resolve(nodeRoot, 'packages/core-context/src/index.ts'),
  '@ops-agent/core-connect': resolve(nodeRoot, 'packages/core-connect/src/index.ts'),
  '@ops-agent/core-knowledge': resolve(nodeRoot, 'packages/core-knowledge/src/index.ts'),
  '@ops-agent/memory-core': resolve(nodeRoot, 'packages/memory-core/src/index.ts'),
  '@ops-agent/memory-ops-adapter': resolve(nodeRoot, 'packages/memory-ops-adapter/src/index.ts'),
  '@ops-agent/worker': resolve(nodeRoot, 'packages/worker/src/index.ts'),
  '@ops-agent/server': resolve(nodeRoot, 'packages/server/src/index.ts'),
}

rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })

const shared = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  minify: false,
  external: ['better-sqlite3', 'cpu-features', '*.node'],
  alias,
  banner: {
    js: [
      "import { createRequire as __createRequire } from 'node:module';",
      "import { fileURLToPath as __fileURLToPath } from 'node:url';",
      "import { dirname as __dirnameOf } from 'node:path';",
      'const require = __createRequire(import.meta.url);',
      'const __filename = __fileURLToPath(import.meta.url);',
      'const __dirname = __dirnameOf(__filename);',
    ].join(' '),
  },
}

await build({
  ...shared,
  entryPoints: [resolve(nodeRoot, 'packages/server/src/main.ts')],
  outfile: resolve(dist, 'server.mjs'),
})

await build({
  ...shared,
  entryPoints: [resolve(nodeRoot, 'packages/server/src/record.ts')],
  outfile: resolve(dist, 'record.mjs'),
})

await build({
  ...shared,
  entryPoints: [resolve(nodeRoot, 'packages/agent-client/src/main.ts')],
  outfile: resolve(dist, 'agent-client.mjs'),
})

await build({
  ...shared,
  entryPoints: [resolve(nodeRoot, 'packages/server/src/cli.ts')],
  outfile: resolve(dist, 'ops-agent.mjs'),
})

cpSync(resolve(repoRoot, 'contracts/schema.sql'), resolve(dist, 'schema.sql'))
cpSync(resolve(nodeRoot, 'assets/knowledge'), resolve(dist, 'knowledge'), { recursive: true })
mkdirSync(resolve(dist, 'wasm'), { recursive: true })
cpSync(
  resolve(nodeRoot, 'node_modules/web-tree-sitter/web-tree-sitter.wasm'),
  resolve(dist, 'wasm/web-tree-sitter.wasm'),
)
cpSync(
  resolve(nodeRoot, 'node_modules/tree-sitter-bash/tree-sitter-bash.wasm'),
  resolve(dist, 'wasm/tree-sitter-bash.wasm'),
)
console.log(
  JSON.stringify({
    outfile: resolve(dist, 'server.mjs'),
    schema: resolve(dist, 'schema.sql'),
    wasm: resolve(dist, 'wasm'),
  }),
)
