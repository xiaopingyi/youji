import { getAppSettings, type OpsDatabase } from '@ops-agent/core-db'

/** OpenAI 兼容 embedding 客户端：配置来自设置页 + 环境变量密钥。 */

export interface EmbeddingConfig {
  baseUrl: string
  model: string
  apiKey?: string
}

const TIMEOUT_MS = 15_000

export function resolveEmbeddingConfig(
  db: OpsDatabase,
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingConfig | null {
  const settings = getAppSettings(db)
  if (!settings.embeddingEnabled) return null
  const baseUrl = String(settings.embeddingBaseUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
  const model = String(settings.embeddingModel ?? '').trim()
  if (!baseUrl || !model) return null
  const apiKey = (env.OPS_AGENT_EMBEDDING_API_KEY ?? '').trim()
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) }
}

export class EmbeddingError extends Error {}

export async function embedTexts(config: EmbeddingConfig, texts: string[]): Promise<number[][]> {
  const inputs = texts.map((text) => String(text ?? '').slice(0, 8000))
  if (inputs.length === 0) return []
  let response: Response
  try {
    response = await fetch(`${config.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: config.model, input: inputs }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (error) {
    throw new EmbeddingError(
      `Embedding 请求失败：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!response.ok) {
    throw new EmbeddingError(`Embedding 返回 HTTP ${response.status}`)
  }
  let payload: { data?: Array<{ embedding?: unknown; index?: number }> }
  try {
    payload = (await response.json()) as typeof payload
  } catch {
    throw new EmbeddingError('Embedding 响应不是合法 JSON')
  }
  const rows = Array.isArray(payload.data) ? payload.data : []
  if (rows.length !== inputs.length) {
    throw new EmbeddingError(`Embedding 返回条数不匹配：${rows.length}/${inputs.length}`)
  }
  const vectors: number[][] = new Array(inputs.length)
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] as { embedding?: unknown; index?: number }
    const target = Number.isInteger(row.index) ? Number(row.index) : index
    if (!Array.isArray(row.embedding) || row.embedding.length === 0) {
      throw new EmbeddingError('Embedding 返回空向量')
    }
    vectors[target] = row.embedding.map((value) => Number(value))
  }
  for (const vector of vectors) {
    if (!vector) throw new EmbeddingError('Embedding 返回条目不完整')
  }
  return vectors
}

export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length === 0 || right.length === 0 || left.length !== right.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] as number
    const b = right[index] as number
    dot += a * b
    leftNorm += a * a
    rightNorm += b * b
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}
