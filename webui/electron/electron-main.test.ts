import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(here, '..')

describe('Electron 主进程、安全策略与打包脚本校验', () => {
  it('主进程、preload 与打包脚本均通过 Node 语法校验', () => {
    for (const rel of [
      'electron/main.cjs',
      'electron/preload.cjs',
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
