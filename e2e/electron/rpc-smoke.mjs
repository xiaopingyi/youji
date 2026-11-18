#!/usr/bin/env node
/**
 * Electron RPC 冒烟（真机，需 GUI 会话）。
 *
 * 前置：
 *   cd node && node scripts/build.mjs         # 生成 node/dist/server.mjs
 *   cd webui && npm run build                 # 生成 renderer dist
 *   npm i -D playwright-core                  # 或使用全局安装
 *   macOS/Windows 图形会话（此脚本会启动应用窗口）
 *
 * 运行：
 *   node e2e/electron/rpc-smoke.mjs
 *   OPS_AGENT_TRANSPORT=http node e2e/electron/rpc-smoke.mjs   # 回退验证
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

let electron
try {
  ;({ _electron: electron } = await import('playwright-core'))
} catch {
  console.error('缺少 playwright-core：npm i -D playwright-core')
  process.exit(2)
}

const repoRoot = resolve(import.meta.dirname, '..', '..')
let executablePath = process.env.ELECTRON_PATH
if (!executablePath) {
  try {
    const { createRequire } = await import('node:module')
    executablePath = createRequire(import.meta.url)(join(repoRoot, 'webui', 'node_modules', 'electron'))
  } catch {
    console.error('缺少 electron：cd webui && npm i')
    process.exit(2)
  }
}
const workDir = mkdtempSync(join(tmpdir(), 'ops-agent-e2e-'))
const app = await electron.launch({
  executablePath,
  args: ['.'],
  cwd: join(repoRoot, 'webui'),
  env: {
    ...process.env,
    OPS_AGENT_USER_DATA_DIR: workDir,
    OPS_AGENT_DATA_DIR: workDir,
    OPS_AGENT_DB: join(workDir, 'ops-agent.db'),
    ...(process.env.OPS_AGENT_TRANSPORT ? { OPS_AGENT_TRANSPORT: process.env.OPS_AGENT_TRANSPORT } : {}),
  },
  timeout: 120_000,
})

let failed = false
try {
  const page = await app.firstWindow({ timeout: 60_000 })
  await page.waitForFunction(() => Boolean(window.opsDesktop?.rpcInvoke), null, { timeout: 60_000 })

  const list = await page.evaluate(() => window.opsDesktop.rpcInvoke('sessions.list', {}))
  if (!list || list.ok !== true || !Array.isArray(list.result)) {
    throw new Error(`sessions.list 失败：${JSON.stringify(list).slice(0, 300)}`)
  }
  console.log('sessions.list ok')

  const subscribe = await page.evaluate(() =>
    window.opsDesktop.rpcSubscribe('runs.events', { run_id: 'missing-run' }),
  )
  if (!subscribe || subscribe.ok !== false || subscribe.error?.code !== 'not_found') {
    throw new Error(`订阅错误码不符合契约：${JSON.stringify(subscribe).slice(0, 300)}`)
  }
  console.log('rpcSubscribe not_found ok')

  const unavailable = await page.evaluate(() =>
    window.opsDesktop.rpcInvoke('settings.local.pick-folder.create', {}),
  )
  if (!unavailable || unavailable.ok !== false || unavailable.error?.status !== 503) {
    throw new Error(`unavailable 映射不符合契约：${JSON.stringify(unavailable).slice(0, 300)}`)
  }
  console.log('unavailable -> 503 ok')
  console.log('RPC E2E OK')
} catch (error) {
  failed = true
  console.error('RPC E2E FAILED:', error instanceof Error ? error.message : error)
  try {
    const page = await app.firstWindow()
    await page.screenshot({ path: join(repoRoot, 'e2e', 'electron', 'failure.png') })
    console.error('失败截图：e2e/electron/failure.png')
  } catch {
    // 截图失败不影响退出码
  }
} finally {
  await app.close()
  process.exit(failed ? 1 : 0)
}
