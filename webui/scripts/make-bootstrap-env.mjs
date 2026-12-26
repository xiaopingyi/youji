#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const webui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = path.join(webui, 'build')
const target = path.join(buildDir, 'bootstrap.env')

fs.mkdirSync(buildDir, { recursive: true })
// 桌面版默认使用本地 SQLite。数据库、Redis、模型密钥都不进入安装包。
fs.writeFileSync(target, 'OPS_AGENT_STORAGE=local\n', { mode: 0o600 })
console.log(`已生成 ${target}（本地 SQLite，无数据库/Redis/模型凭据）`)
