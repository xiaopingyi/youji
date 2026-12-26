/**
 * 真实 Electron 壳 + 真实打包后端（server.mjs + better_sqlite3.node + tree-sitter-bash.wasm + MessagePort RPC）冒烟测试。
 *
 * 使用隔离的临时 userData 与端口，避免与本机正在运行的 YOUJI 实例冲突。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { _electron as electron } from '@playwright/test'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const distIndex = path.join(webuiRoot, 'dist', 'index.html')
const bundledBackend = path.join(webuiRoot, '.node-backend', 'server.mjs')

async function main() {
  assert.ok(fs.existsSync(distIndex), `缺少前端构建产物 ${distIndex}，请先执行 npm run build`)

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'youji-electron-smoke-'))
  const port = String(18700 + Math.floor(Math.random() * 800))
  const pageErrors = []

  console.log(`[electron-smoke] launching Electron (port=${port}, bundledBackend=${fs.existsSync(bundledBackend)})`)

  const launchArgs = [webuiRoot]
  if (process.platform === 'linux') {
    launchArgs.unshift('--no-sandbox', '--disable-gpu-sandbox')
  }

  const app = await electron.launch({
    args: launchArgs,
    cwd: webuiRoot,
    env: {
      ...process.env,
      OPS_AGENT_USER_DATA_DIR: tempDir,
      OPS_AGENT_PORT: port,
      OPS_AGENT_ENV_FILE: path.join(tempDir, '.env'),
      // 跳过自动更新检查，避免测试触发外网请求
      OPS_AGENT_DISABLE_UPDATER: '1',
    },
    timeout: 45_000,
  })

  try {
    const win = await app.firstWindow({ timeout: 30_000 })
    win.on('pageerror', (err) => pageErrors.push(err))

    // 等待 Electron 从启动加载页跳转至真正的 dist/index.html，避免评估在导航瞬间被打断
    await win.waitForURL(/index\.html/, { timeout: 25_000 })
    await win.waitForLoadState('domcontentloaded', { timeout: 20_000 })
    const bridgeInfo = await win.evaluate(() => {
      const bridge = window.opsDesktop
      return {
        hasBridge: Boolean(bridge),
        hasRpcInvoke: typeof bridge?.rpcInvoke === 'function',
        hasNodeRequire: typeof window.require !== 'undefined',
        protocol: window.location.protocol,
      }
    })
    assert.equal(bridgeInfo.hasBridge, true, 'window.opsDesktop preload bridge 未注入')
    assert.equal(bridgeInfo.hasRpcInvoke, true, 'window.opsDesktop.rpcInvoke 未暴露')
    assert.equal(bridgeInfo.hasNodeRequire, false, 'contextIsolation 失效：渲染进程不应有 window.require')

    // 2. 等待真实后端就绪并通过 MessagePort RPC（或回退 HTTP）验证完整读写链路
    let statusEnvelope = null
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      statusEnvelope = await win.evaluate(async () => {
        try {
          return await window.opsDesktop.rpcInvoke('settings.status.list', {})
        } catch (err) {
          return { ok: false, error: { message: String(err) } }
        }
      })
      if (statusEnvelope && statusEnvelope.ok) break
      await new Promise((r) => setTimeout(r, 400))
    }
    assert.ok(
      statusEnvelope && statusEnvelope.ok,
      `真实后端 RPC settings.status 未就绪: ${JSON.stringify(statusEnvelope)}`,
    )

    // 3. 验证真实 SQLite 写入与读取（验证 better_sqlite3.node Electron ABI 正常）
    const created = await win.evaluate(async () => {
      return await window.opsDesktop.rpcInvoke('sessions.create', {
        title: 'Electron 真壳冒烟会话',
        permission_mode: 'auto',
      })
    })
    assert.equal(created?.ok, true, `创建会话 RPC 失败: ${JSON.stringify(created)}`)
    assert.ok(created?.result?.id, '创建会话未返回 id')

    const listed = await win.evaluate(async () => {
      return await window.opsDesktop.rpcInvoke('sessions.list', {})
    })
    assert.equal(listed?.ok, true, `列出会话 RPC 失败: ${JSON.stringify(listed)}`)
    assert.ok(
      Array.isArray(listed?.result) &&
        listed.result.some((s) => s.id === created.result.id && s.title === 'Electron 真壳冒烟会话'),
      'SQLite 持久化校验失败：未在 sessions.list 中读回刚创建的会话',
    )

    // 4. 验证 React 根视图挂载且无未捕获异常
    await win.waitForSelector('#root > *', { timeout: 15_000 })
    assert.equal(
      pageErrors.length,
      0,
      `Electron 渲染进程存在未捕获 pageerror: ${pageErrors.map((e) => e.message).join('; ')}`,
    )

    // 5. 若存在打包后端产物，验证 SQLite DB 文件与 wasm 目录都已落盘/存在
    assert.ok(
      fs.existsSync(path.join(tempDir, 'ops-agent.db')),
      '隔离 userData 下未生成 ops-agent.db',
    )
    if (fs.existsSync(bundledBackend)) {
      assert.ok(
        fs.existsSync(path.join(webuiRoot, '.node-backend', 'wasm', 'tree-sitter-bash.wasm')),
        '.node-backend 缺少 tree-sitter-bash.wasm',
      )
    }

    console.log(
      `[electron-smoke] PASS: Electron shell + utilityProcess backend + better_sqlite3 + MessagePort RPC verified (session=${created.result.id})`,
    )
  } finally {
    await app.close().catch(() => undefined)
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[electron-smoke] FAIL:', err)
  process.exit(1)
})
