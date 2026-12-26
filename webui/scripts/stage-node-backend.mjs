#!/usr/bin/env node
/* 构建桌面端内置 Node 后端目录 .node-backend/。
 *
 * Electron 的 utilityProcess 跑的是 Electron 自带 Node（NODE_MODULE_VERSION 与系统
 * Node 不同），better-sqlite3 的原生模块必须按 Electron ABI 重新编译；直接复用
 * node/node_modules 里的系统版本会 ERR_DLOPEN_FAILED 或 SIGSEGV。这里把 dist、
 * schema、重编后的 better-sqlite3 及其运行时依赖放进同一目录，开发态与打包态共用。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const webui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const root = path.resolve(webui, '..')
const dest = path.join(webui, '.node-backend')
const srcDist = path.join(root, 'node', 'dist')
const srcSchema = path.join(root, 'contracts', 'schema.sql')
const srcModules = path.join(root, 'node', 'node_modules')
const destModules = path.join(dest, 'node_modules')
const nativeDeps = ['better-sqlite3', 'bindings', 'file-uri-to-path']

if (!fs.existsSync(path.join(srcDist, 'server.mjs'))) {
  throw new Error(
    `缺少后端构建产物：${path.join(srcDist, 'server.mjs')}（先运行 npm run build:backend）`,
  )
}

fs.rmSync(dest, { recursive: true, force: true })
fs.cpSync(srcDist, dest, { recursive: true })
fs.copyFileSync(srcSchema, path.join(dest, 'schema.sql'))
fs.mkdirSync(destModules, { recursive: true })
for (const name of nativeDeps) {
  const src = path.join(srcModules, name)
  if (!fs.existsSync(src)) throw new Error(`找不到依赖：${src}`)
  fs.cpSync(src, path.join(destModules, name), { recursive: true })
}

const betterSqliteVersion = JSON.parse(
  fs.readFileSync(path.join(destModules, 'better-sqlite3', 'package.json'), 'utf8'),
).version
fs.writeFileSync(
  path.join(dest, 'package.json'),
  `${JSON.stringify(
    {
      name: 'ops-agent-node-backend',
      private: true,
      dependencies: Object.fromEntries(
        nativeDeps.map((name) => [
          name,
          JSON.parse(
            fs.readFileSync(path.join(destModules, name, 'package.json'), 'utf8'),
          ).version,
        ]),
      ),
    },
    null,
    2,
  )}\n`,
)

const electronVersion = JSON.parse(
  fs.readFileSync(path.join(webui, 'node_modules', 'electron', 'package.json'), 'utf8'),
).version
const buildEnv = { ...process.env }
// macOS 部分机器上 CommandLineTools 的 libc++ 头目录不完整（缺 climits），
// 会遮蔽 SDK 里的完整头文件；探针失败时显式把 SDK 的 libc++ 加进搜索路径。
if (process.platform === 'darwin') {
  const probe = spawnSync('clang++', ['-x', 'c++', '-E', '-'], {
    input: '#include <climits>\n',
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  if (probe.status !== 0) {
    const sdk = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim()
    const include = `-isystem ${path.join(sdk, 'usr/include/c++/v1')}`
    buildEnv.CXXFLAGS = `${buildEnv.CXXFLAGS ?? ''} ${include}`.trim()
    buildEnv.CFLAGS = `${buildEnv.CFLAGS ?? ''} ${include}`.trim()
  }
}

const rebuildCli = path.join(webui, 'node_modules', '@electron', 'rebuild', 'lib', 'cli.js')
if (!fs.existsSync(rebuildCli)) {
  throw new Error(`找不到 @electron/rebuild CLI：${rebuildCli}`)
}

execFileSync(
  process.execPath,
  [
    rebuildCli,
    '-v',
    electronVersion,
    '-f',
    '-o',
    'better-sqlite3',
    '-m',
    dest,
    '--build-from-source',
  ],
  { stdio: 'inherit', cwd: webui, env: buildEnv },
)

const binary = path.join(destModules, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')
if (!fs.existsSync(binary)) throw new Error(`重编后缺少原生模块：${binary}`)
for (const wasmFile of ['web-tree-sitter.wasm', 'tree-sitter-bash.wasm']) {
  const wasmPath = path.join(dest, 'wasm', wasmFile)
  if (!fs.existsSync(wasmPath)) {
    throw new Error(`缺少命令安全解析 WASM 资产：${wasmPath}（先运行 npm run build:backend）`)
  }
}
console.log(
  `已生成桌面后端：${dest}（better-sqlite3 ${betterSqliteVersion} / Electron ${electronVersion} ABI）`,
)
