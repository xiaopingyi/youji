import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'

import { dataDir } from '../auth'
import { HttpError } from '../views'

/** 外部桌面工具配置（对齐 Python /api/external-tools），启动能力暂未在 Node 启用。 */

type Category = 'terminal' | 'sftp' | 'editor'

interface Preset {
  id: string
  name: string
  category: Category
  candidates: string[]
  argv_template: string[]
}

const PRESETS: Preset[] = [
  {
    id: 'iterm2',
    name: 'iTerm2',
    category: 'terminal',
    candidates: [
      '/Applications/iTerm 2.app',
      '/Applications/iTerm.app',
      '~/Applications/iTerm 2.app',
      '~/Applications/iTerm.app',
    ],
    argv_template: ['{ssh_argv}'],
  },
  {
    id: 'warp-terminal',
    name: 'Warp',
    category: 'terminal',
    candidates: ['/Applications/Warp.app', '~/Applications/Warp.app'],
    argv_template: ['{ssh_argv}'],
  },
  {
    id: 'termius-terminal',
    name: 'Termius',
    category: 'terminal',
    candidates: ['/Applications/Termius.app', '~/Applications/Termius.app'],
    argv_template: ['{ssh_argv}'],
  },
  {
    id: 'filezilla',
    name: 'FileZilla',
    category: 'sftp',
    candidates: ['/Applications/FileZilla.app', '~/Applications/FileZilla.app'],
    argv_template: ['{sftp_url}'],
  },
  {
    id: 'termius-sftp',
    name: 'Termius',
    category: 'sftp',
    candidates: ['/Applications/Termius.app', '~/Applications/Termius.app'],
    argv_template: ['{sftp_url}'],
  },
  {
    id: 'finder',
    name: 'Finder',
    category: 'editor',
    candidates: ['/System/Library/CoreServices/Finder.app'],
    argv_template: ['{path}'],
  },
  {
    id: 'vscode',
    name: 'Visual Studio Code',
    category: 'editor',
    candidates: [
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
      '/Applications/Visual Studio Code.app',
      '~/Applications/Visual Studio Code.app',
    ],
    argv_template: ['{path}'],
  },
  {
    id: 'qoder',
    name: 'Qoder IDE',
    category: 'editor',
    candidates: [
      '/Applications/Qoder IDE.app',
      '/Applications/Qoder.app',
      '~/Applications/Qoder IDE.app',
      '~/Applications/Qoder.app',
    ],
    argv_template: ['{path}'],
  },
]

const DEFAULTS: Record<Category, string> = {
  terminal: 'iterm2',
  sftp: 'filezilla',
  editor: 'finder',
}

interface ToolDefinition {
  id: string
  name: string
  category: Category
  preset_id: string | null
  executable_path: string
  argv_template: string[]
}

interface ToolConfig {
  tools: ToolDefinition[]
  defaults: Record<Category, string>
}

function expand(path: string): string {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

function detected(preset: Preset): string | null {
  return preset.candidates.map(expand).find((path) => existsSync(path)) ?? null
}

function defaultConfig(): ToolConfig {
  return {
    tools: PRESETS.map((preset) => ({
      id: preset.id,
      name: preset.name,
      category: preset.category,
      preset_id: preset.id,
      executable_path:
        preset.id === 'finder'
          ? '/usr/bin/open'
          : (detected(preset) ?? expand(preset.candidates[0] ?? '')),
      argv_template: [...preset.argv_template],
    })),
    defaults: { ...DEFAULTS },
  }
}

function configPath(): string {
  return join(dataDir(), 'external-tools.json')
}

function validate(payload: unknown): ToolConfig {
  const record = (payload ?? {}) as Record<string, unknown>
  const tools = Array.isArray(record.tools) ? record.tools : []
  if (tools.length === 0) throw new HttpError(400, '至少配置一个外部工具')
  const normalized: ToolDefinition[] = tools.map((item) => {
    const tool = (item ?? {}) as Record<string, unknown>
    const category = String(tool.category ?? '') as Category
    if (!['terminal', 'sftp', 'editor'].includes(category))
      throw new HttpError(400, '工具类别不合法')
    const id = String(tool.id ?? '').trim()
    const name = String(tool.name ?? '').trim()
    const executable = String(tool.executable_path ?? '').trim()
    const template = Array.isArray(tool.argv_template)
      ? tool.argv_template.map((value) => String(value)).filter(Boolean)
      : []
    if (!id || !name || !executable || template.length === 0) {
      throw new HttpError(400, '外部工具缺少必填字段')
    }
    return {
      id,
      name,
      category,
      preset_id: tool.preset_id ? String(tool.preset_id) : null,
      executable_path: executable,
      argv_template: template,
    }
  })
  const defaults = (record.defaults ?? {}) as Record<string, unknown>
  const normalizedDefaults = {} as Record<Category, string>
  for (const category of ['terminal', 'sftp', 'editor'] as const) {
    const id = String(defaults[category] ?? '')
    if (!normalized.find((tool) => tool.id === id && tool.category === category)) {
      throw new HttpError(400, `${category} 的默认工具不存在或类别不匹配`)
    }
    normalizedDefaults[category] = id
  }
  return { tools: normalized, defaults: normalizedDefaults }
}

function loadConfig(): ToolConfig {
  try {
    return validate(JSON.parse(readFileSync(configPath(), 'utf8')))
  } catch (error) {
    if (error instanceof HttpError) throw error
    return defaultConfig()
  }
}

function saveConfig(config: ToolConfig): void {
  const directory = dataDir()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = `${configPath()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, configPath())
}

function availability(request: any) {
  const local =
    request.ip === '127.0.0.1' || request.ip === '::1' || request.ip === '::ffff:127.0.0.1'
  const available = process.platform === 'darwin' && local
  return {
    available,
    local,
    execution_scope: 'api_host',
    storage_mode: 'local',
    reason: available ? null : '外部应用启动仅支持 macOS 本机 API',
  }
}

function configPayload(request: any) {
  const config = loadConfig()
  const state = availability(request)
  const toolAvailability: Record<string, boolean> = {}
  const toolCapabilities: Record<string, Record<string, unknown>> = {}
  for (const tool of config.tools) {
    const exists = existsSync(expand(tool.executable_path))
    const supported = tool.category === 'editor' || tool.executable_path.endsWith('.app')
    const usable = Boolean(state.available && exists && supported)
    toolAvailability[tool.id] = usable
    toolCapabilities[tool.id] = {
      supported,
      available: usable,
      launch_mode: tool.executable_path.endsWith('.app') ? 'open_app' : 'exec',
      reason: usable ? null : '工具不可用或当前主机不支持启动',
    }
  }
  return {
    ...config,
    availability: state,
    tool_availability: toolAvailability,
    tool_capabilities: toolCapabilities,
  }
}

export function registerExternalToolsRoutes(app: FastifyInstance): void {
  app.get('/api/external-tools/config', async (request) => configPayload(request))

  app.get('/api/external-tools/presets', async (request) => {
    const state = availability(request)
    return {
      presets: PRESETS.map((preset) => ({
        id: preset.id,
        name: preset.name,
        category: preset.category,
        argv_template: preset.argv_template,
        detected_path: detected(preset),
        available: Boolean(state.available && detected(preset)),
      })),
      availability: state,
    }
  })

  app.put('/api/external-tools/config', async (request) => {
    const config = validate(request.body)
    saveConfig(config)
    return configPayload(request)
  })

  app.post('/api/external-tools/select-path', async (request) => {
    availability(request)
    return { path: null }
  })

  app.post('/api/external-tools/launch', async () => {
    throw new HttpError(400, '外部工具启动尚未在 Node 后端启用')
  })
}
