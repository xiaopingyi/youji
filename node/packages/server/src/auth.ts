import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])

export function dataDir(): string {
  return process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
}

export function apiAuthDisabled(): boolean {
  return TRUTHY.has((process.env.OPS_AGENT_DISABLE_API_AUTH ?? '').trim().toLowerCase())
}

export function loadOrCreateApiToken(): string | null {
  if (apiAuthDisabled()) return null
  const configured = process.env.OPS_AGENT_API_TOKEN?.trim()
  if (configured) return configured

  const directory = dataDir()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'api-token')
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim()
    if (existing) return existing
  }

  const token = randomBytes(32).toString('base64url')
  try {
    writeFileSync(path, `${token}\n`, { mode: 0o600, flag: 'wx' })
    return token
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return readFileSync(path, 'utf8').trim() || token
  }
}

export function bearerMatches(header: string | undefined, expected: string): boolean {
  const [scheme, supplied = ''] = (header ?? '').split(' ')
  if (scheme?.toLowerCase() !== 'bearer') return false
  const left = Buffer.from(supplied)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}
