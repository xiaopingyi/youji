import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function dataDir(): string {
  return process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
}

function loadKey(): Buffer {
  const configured = process.env.OPS_AGENT_SETTINGS_KEY?.trim()
  if (configured) {
    const decoded = Buffer.from(configured, 'base64')
    if (decoded.length === 32) return decoded
  }
  const directory = dataDir()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'settings.key')
  if (existsSync(path)) {
    const raw = readFileSync(path, 'utf8').trim()
    const decoded = Buffer.from(raw, 'base64')
    if (decoded.length === 32) return decoded
  }
  const key = randomBytes(32)
  writeFileSync(path, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' })
  return key
}

let cachedKey: Buffer | null = null

function key(): Buffer {
  if (!cachedKey) cachedKey = loadKey()
  return cachedKey
}

/** 返回 base64(iv | tag | ciphertext)。 */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, ciphertext]).toString('base64')
}

export function decryptSecret(payload: string): string {
  const raw = Buffer.from(payload, 'base64')
  if (raw.length < 29) throw new Error('密文格式非法')
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ciphertext = raw.subarray(28)
  const decipher = createDecipheriv('aes-256-gcm', key(), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}
