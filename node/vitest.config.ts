import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const resolvePath = (value: string) => fileURLToPath(new URL(value, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@ops-agent/contracts': resolvePath('./packages/contracts/src/index.ts'),
      '@ops-agent/core-db': resolvePath('./packages/core-db/src/index.ts'),
      '@ops-agent/server': resolvePath('./packages/server/src/index.ts'),
      '@ops-agent/core-policy': resolvePath('./packages/core-policy/src/index.ts'),
      '@ops-agent/core-tools': resolvePath('./packages/core-tools/src/index.ts'),
      '@ops-agent/core-safety': resolvePath('./packages/core-safety/src/index.ts'),
      '@ops-agent/core-agent': resolvePath('./packages/core-agent/src/index.ts'),
      '@ops-agent/core-context': resolvePath('./packages/core-context/src/index.ts'),
      '@ops-agent/core-connect': resolvePath('./packages/core-connect/src/index.ts'),
      '@ops-agent/worker': resolvePath('./packages/worker/src/index.ts'),
      '@ops-agent/core-knowledge': resolvePath('./packages/core-knowledge/src/index.ts'),
      '@ops-agent/core-app': resolvePath('./packages/core-app/src/index.ts'),
      '@ops-agent/rpc': resolvePath('./packages/rpc/src/index.ts'),
      '@ops-agent/memory-core': resolvePath('./packages/memory-core/src/index.ts'),
      '@ops-agent/memory-ops-adapter': resolvePath('./packages/memory-ops-adapter/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/*.test.ts'],
    setupFiles: ['./scripts/vitest-setup.ts'],
    environment: 'node',
    // 全量并行时 shell/agent-client 用例会 spawn 进程，5s 默认超时在负载下会误报。
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
})
