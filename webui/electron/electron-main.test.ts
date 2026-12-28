import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)

const here = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(here, '..')

describe('Electron 主进程、安全策略与打包脚本校验', () => {
  it('主进程、preload 与打包脚本均通过 Node 语法校验', () => {
    for (const rel of [
      'electron/main.cjs',
      'electron/preload.cjs',
      'electron/connection-config.cjs',
      'electron/connection-probe.cjs',
      'electron/csp-policy.cjs',
      'scripts/after-pack.cjs',
      'scripts/stage-node-backend.mjs',
    ]) {
      const target = path.join(webuiRoot, rel)
      expect(fs.existsSync(target), rel).toBe(true)
      expect(() => execFileSync(process.execPath, ['--check', target])).not.toThrow()
    }
  })

  it('CSP 策略禁用 unsafe-eval、object-src、frame-src 与 base-uri', () => {
    const raw = fs.readFileSync(path.join(webuiRoot, 'electron/csp-policy.cjs'), 'utf8')
    expect(raw).not.toContain('unsafe-eval')
    expect(raw).toContain("object-src 'none'")
    expect(raw).toContain("frame-src 'none'")
    expect(raw).toContain("base-uri 'none'")
  })

  it('CSP 支持远程模式：connect-src 只保留 self，本机模式放行 127.0.0.1', () => {
    const policy = require(path.join(webuiRoot, 'electron/csp-policy.cjs'))
    expect(policy.CSP_POLICY).toContain("connect-src 'self' http://127.0.0.1:8787")
    const remote = policy.buildCspPolicy({ connectOrigins: [] })
    expect(remote).toContain("connect-src 'self'")
    expect(remote).not.toContain('127.0.0.1')
    expect(remote).toContain("script-src 'self'")
  })

  it('远程模式加载服务器同源 webui，并只信任配置的远程 origin', () => {
    const main = fs.readFileSync(path.join(webuiRoot, 'electron/main.cjs'), 'utf8')
    expect(main).toContain('function remoteOrigin()')
    expect(main).toContain('conn.mode === \'remote\' && conn.baseUrl')
    expect(main).toContain('win.loadURL(sessionId ? `${base}/?${query}` : `${base}/`)')
    expect(main).toContain('parsed.origin === origin')
    expect(main).toContain('切换回本机模式')
  })

  it('切换连接方式由主进程原地重载窗口，避免旧 origin 被 IPC 信任校验拒绝', () => {
    const main = fs.readFileSync(path.join(webuiRoot, 'electron/main.cjs'), 'utf8')
    expect(main).toContain('function reloadAllWindows()')
    expect(main).toContain('function prepareConnection(connection)')
    expect(main).toContain('function scheduleReloadWindows(')
    expect(main).toContain("ipcMain.handle('ops-agent:connection-activate'")
    expect(main).toContain("ipcMain.handle('ops-agent:connection-profile-save'")
    expect(main).toContain("ipcMain.handle('ops-agent:connection-profile-delete'")
    expect(main).toContain("ipcMain.handle('ops-agent:connection-probe'")
    expect(main).toContain("ipcMain.on('ops-agent:active-runs'")
    expect(main).toContain('reloading: true')
    expect(main).toContain('relaunching: true')
    expect(main).toContain('connectionMenuItems()')
  })

  it('preload 暴露多服务器配置、切换、探测与菜单打开设置接口', () => {
    const preload = fs.readFileSync(path.join(webuiRoot, 'electron/preload.cjs'), 'utf8')
    for (const method of [
      'activateConnection',
      'saveConnectionProfile',
      'deleteConnectionProfile',
      'probeConnection',
      'setActiveRuns',
      'onOpenSettings',
    ]) {
      expect(preload).toContain(method)
    }
  })

  it('Electron 主进程启用沙箱隔离、safeStorage 钥匙串托管、WASM 路径透传与优雅退出', () => {
    const main = fs.readFileSync(path.join(webuiRoot, 'electron/main.cjs'), 'utf8')
    expect(main).toContain('contextIsolation: true')
    expect(main).toContain('nodeIntegration: false')
    expect(main).toContain('sandbox: true')
    expect(main).toContain('safeStorage')
    expect(main).toContain('settings.key.enc')
    expect(main).toContain('OPS_AGENT_WASM_DIR')
    expect(main).toContain('quittingAfterBackend')
  })

  it('after-pack.cjs 兼容 macOS 与 Windows/Linux 跨平台原生依赖拷贝', () => {
    const afterPack = fs.readFileSync(path.join(webuiRoot, 'scripts/after-pack.cjs'), 'utf8')
    expect(afterPack).not.toMatch(/if\s*\(context\.electronPlatformName\s*!==\s*'darwin'\)\s*return/)
    expect(afterPack).toContain("'resources'")
  })
})
