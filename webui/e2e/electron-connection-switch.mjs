/**
 * 真实 Electron 壳 + 真实主进程连接配置/切换冒烟测试。
 *
 * 覆盖：
 * - 多服务器配置保存（凭证经 safeStorage 加密，不落明文）
 * - 探测服务器可达性 / 凭证有效性 / 未授权 / 不可达
 * - 原生菜单「连接」子菜单列出本机与已保存服务器
 * - 本机 → 远程 → 本机 原地切换（不重启应用，窗口重载到新 origin）
 * - 删除配置、重命名、重复地址校验
 *
 * 使用隔离的临时 userData 与端口，避免与本机正在运行的 YOUJI 实例冲突。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { _electron as electron } from '@playwright/test'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const distIndex = path.join(webuiRoot, 'dist', 'index.html')

function startFakeRemote() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname.endsWith('/api/device-access/status')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ bootstrapped: true, deviceCount: 1, secureCookie: false }))
      return
    }
    if (url.pathname.endsWith('/api/sessions')) {
      const auth = req.headers.authorization || ''
      if (auth === 'Bearer nas-token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('[]')
      } else {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'unauthorized' }))
      }
      return
    }
    if (url.pathname === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' })
      res.end(
        `document.title = 'FAKE REMOTE';
         window.opsDesktop.getConnection().then((c) => {
           document.body.dataset.connection = JSON.stringify(c);
         });
         window.opsDesktop.getDeviceToken().then((t) => {
           document.body.dataset.token = t || '';
         });`,
      )
      return
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>FAKE REMOTE</title></head><body><div id="remote">remote</div><script src="/app.js"></script></body></html>',
      )
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'not found' }))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({ server, origin: `http://127.0.0.1:${address.port}` })
    })
  })
}

async function waitForBridge(win) {
  await win.waitForFunction(() => Boolean(window.opsDesktop?.getConnection), null, {
    timeout: 20_000,
  })
}

async function main() {
  assert.ok(fs.existsSync(distIndex), `缺少前端构建产物 ${distIndex}，请先执行 npm run build`)

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'youji-electron-conn-'))
  const port = String(19700 + Math.floor(Math.random() * 600))
  const fakeRemote = await startFakeRemote()
  const pageErrors = []

  console.log(`[electron-connection] launching Electron (port=${port}, remote=${fakeRemote.origin})`)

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
      OPS_AGENT_DISABLE_UPDATER: '1',
    },
    timeout: 45_000,
  })

  try {
    const win = await app.firstWindow({ timeout: 30_000 })
    win.on('pageerror', (err) => pageErrors.push(err))
    await win.waitForURL(/index\.html/, { timeout: 25_000 })
    await win.waitForLoadState('domcontentloaded', { timeout: 20_000 })
    await waitForBridge(win)

    // 1. 保存两个服务器配置；凭证加密落盘
    const nas = await win.evaluate(
      (origin) =>
        window.opsDesktop.saveConnectionProfile({
          name: '家里的 NAS',
          baseUrl: origin,
          deviceToken: 'nas-token',
        }),
      fakeRemote.origin,
    )
    assert.equal(nas?.ok, true, `保存 NAS 配置失败: ${JSON.stringify(nas)}`)
    assert.equal(nas.connection.profiles.length, 1)
    assert.equal(nas.connection.profiles[0].hasToken, true)
    const nasId = nas.connection.profiles[0].id

    const company = await win.evaluate(() =>
      window.opsDesktop.saveConnectionProfile({
        name: '公司服务器',
        baseUrl: 'http://127.0.0.1:1',
        deviceToken: 'company-token',
      }),
    )
    assert.equal(company?.ok, true, `保存公司配置失败: ${JSON.stringify(company)}`)
    assert.equal(company.connection.profiles.length, 2)
    const companyId = company.connection.profiles.find((p) => p.name === '公司服务器').id

    const rawFile = fs.readFileSync(path.join(tempDir, 'connection.json'), 'utf8')
    assert.ok(!rawFile.includes('nas-token'), 'connection.json 不应包含明文 nas-token')
    assert.ok(!rawFile.includes('company-token'), 'connection.json 不应包含明文 company-token')
    assert.ok(rawFile.includes('"version": 2'), 'connection.json 应升级为 version 2')

    // 2. 重复地址校验
    const duplicate = await win.evaluate(
      (origin) =>
        window.opsDesktop.saveConnectionProfile({
          name: '重复地址',
          baseUrl: origin,
        }),
      fakeRemote.origin,
    )
    assert.equal(duplicate?.ok, false)
    assert.match(duplicate.error, /家里的 NAS/)

    // 3. 探测：在线 / 凭证失效 / 未授权 / 不可达
    const probeOk = await win.evaluate(
      (id) => window.opsDesktop.probeConnection({ profileId: id }),
      nasId,
    )
    assert.equal(probeOk?.ok, true)
    assert.equal(probeOk.result.state, 'ok', `NAS 探测失败: ${JSON.stringify(probeOk)}`)

    const probeBadToken = await win.evaluate(
      (origin) =>
        window.opsDesktop.probeConnection({
          baseUrl: origin,
          deviceToken: 'bad-token',
        }),
      fakeRemote.origin,
    )
    assert.equal(probeBadToken?.ok, true)
    assert.equal(probeBadToken.result.state, 'unauthorized')

    const probeNoToken = await win.evaluate(
      (origin) => window.opsDesktop.probeConnection({ baseUrl: `${origin}/alt` }),
      fakeRemote.origin,
    )
    assert.equal(probeNoToken?.ok, true)
    assert.equal(probeNoToken.result.state, 'needs-auth')

    const probeUnreachable = await win.evaluate(
      (id) => window.opsDesktop.probeConnection({ profileId: id }),
      companyId,
    )
    assert.equal(probeUnreachable?.ok, true)
    assert.equal(probeUnreachable.result.state, 'unreachable')

    // 4. 原生菜单「连接」子菜单
    const menuLabels = await app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu()
      const connect = menu?.items.find((item) => item.label === '连接')
      return connect?.submenu?.items.map((item) => item.label) ?? []
    })
    assert.ok(menuLabels.includes('本机模式'), `菜单缺少本机模式: ${menuLabels.join(',')}`)
    assert.ok(menuLabels.includes('家里的 NAS'), `菜单缺少 NAS: ${menuLabels.join(',')}`)
    assert.ok(menuLabels.includes('公司服务器'), `菜单缺少公司服务器: ${menuLabels.join(',')}`)
    assert.ok(menuLabels.includes('管理服务器配置…'))

    // 5. 重命名非当前配置，凭证保留
    const renamed = await win.evaluate(
      (id) =>
        window.opsDesktop.saveConnectionProfile({
          id,
          name: '公司内网',
        }),
      companyId,
    )
    assert.equal(renamed?.ok, true)
    assert.equal(renamed.connection.profiles.find((p) => p.id === companyId).name, '公司内网')
    assert.equal(renamed.connection.profiles.find((p) => p.id === companyId).hasToken, true)

    // 6. 本机 → 远程：原地重载到远程 origin，不重启应用
    const beforePid = await app.evaluate(() => process.pid)
    const activated = await win.evaluate(
      (id) => window.opsDesktop.activateConnection(id),
      nasId,
    )
    assert.equal(activated?.ok, true, `切换 NAS 失败: ${JSON.stringify(activated)}`)
    assert.equal(activated.connection.mode, 'remote')
    assert.equal(activated.connection.name, '家里的 NAS')
    await win.waitForURL((url) => url.origin === fakeRemote.origin, { timeout: 15_000 })
    await win.waitForLoadState('domcontentloaded')
    await waitForBridge(win)
    await win.waitForFunction(
      () => document.body.dataset.connection && document.body.dataset.token,
      null,
      { timeout: 10_000 },
    )
    const remoteState = await win.evaluate(() => ({
      connection: JSON.parse(document.body.dataset.connection),
      token: document.body.dataset.token,
    }))
    assert.equal(remoteState.connection.mode, 'remote')
    assert.equal(remoteState.connection.name, '家里的 NAS')
    assert.equal(remoteState.connection.activeProfileId, nasId)
    assert.equal(remoteState.token, 'nas-token')
    const afterPid = await app.evaluate(() => process.pid)
    assert.equal(afterPid, beforePid, '原地切换不应重启 Electron 主进程')

    // 7. 远程 → 本机：保留已保存配置，凭证不泄露到本机模式
    const backLocal = await win.evaluate(() => window.opsDesktop.activateConnection(null))
    assert.equal(backLocal?.ok, true, `切回本机失败: ${JSON.stringify(backLocal)}`)
    assert.equal(backLocal.connection.mode, 'local')
    assert.equal(backLocal.connection.profiles.length, 2)
    await win.waitForURL(/index\.html/, { timeout: 15_000 })
    await win.waitForLoadState('domcontentloaded')
    await waitForBridge(win)
    const localState = await win.evaluate(async () => ({
      connection: await window.opsDesktop.getConnection(),
      token: await window.opsDesktop.getDeviceToken(),
    }))
    assert.equal(localState.connection.mode, 'local')
    assert.equal(localState.connection.profiles.length, 2)
    assert.equal(localState.token, null)

    // 8. 删除非当前配置
    const deleted = await win.evaluate(
      (id) => window.opsDesktop.deleteConnectionProfile(id),
      companyId,
    )
    assert.equal(deleted?.ok, true)
    assert.equal(deleted.connection.profiles.length, 1)
    assert.equal(deleted.connection.profiles[0].id, nasId)

    // 9. 无效配置 id
    const missing = await win.evaluate(() => window.opsDesktop.activateConnection('missing-id'))
    assert.equal(missing?.ok, false)
    assert.match(missing.error, /不存在/)

    assert.equal(
      pageErrors.length,
      0,
      `渲染进程存在未捕获 pageerror: ${pageErrors.map((e) => e.message).join('; ')}`,
    )

    console.log(
      '[electron-connection] PASS: profiles + encrypted tokens + probe + menu + in-place local↔remote switch verified',
    )
  } finally {
    await app.close().catch(() => undefined)
    await new Promise((resolve) => fakeRemote.server.close(resolve))
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[electron-connection] FAIL:', err)
  process.exit(1)
})
