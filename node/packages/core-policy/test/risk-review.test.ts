import { describe, expect, it } from 'vitest'

import { reviewCommand, reviewToolApproval, type ReviewModel } from '../src/risk-review'

const reviewJson = JSON.stringify({
  risk: 'high',
  summary: '脚本会递归删除 /opt/app。',
  categories: ['destructive'],
  evidence: ["shutil.rmtree('/opt/app')"],
  recommendation: 'deny',
  confidence: 'high',
})

function modelOf(content: string | Error): ReviewModel {
  return {
    chat: async () => {
      if (content instanceof Error) throw content
      return { content }
    },
  }
}

const base = {
  model: 'review-model',
  tool: 'run_shell',
  host: 'web-1',
  command: 'python3 -c "import shutil; shutil.rmtree(\'/opt/app\')"',
  parserStatus: 'unresolved',
  mode: 'full',
}

describe('AI risk review', () => {
  it('解析 JSON 与 fenced 输出', async () => {
    const direct = await reviewCommand({ ...base, client: modelOf(reviewJson) })
    expect(direct).toMatchObject({
      status: 'ok',
      risk: 'high',
      recommendation: 'deny',
      advisory: true,
      prompt_version: 'risk-review-3',
      history_count: 0,
    })
    const fenced = await reviewCommand({
      ...base,
      client: modelOf('```json\n' + reviewJson + '\n```'),
    })
    expect(fenced?.status).toBe('ok')
    expect(fenced?.risk).toBe('high')
  })

  it('非法输出返回 unavailable 且不抛错', async () => {
    const result = await reviewCommand({ ...base, client: modelOf('这不是 JSON') })
    expect(result).toMatchObject({ status: 'unavailable', risk: 'unknown', recommendation: 'ask' })
    expect(result?.error).toContain('JSON')
    expect(result?.summary).toContain('命令：')
  })

  it('容忍 JSON 前后解释，并在首次非法时重试一次', async () => {
    const noisy = await reviewCommand({
      ...base,
      client: modelOf(`这里是审查结果：\n${reviewJson}\n以上仅供参考。`),
    })
    expect(noisy?.status).toBe('ok')
    expect(noisy?.risk).toBe('high')

    let calls = 0
    const retrying: ReviewModel = {
      chat: async () => {
        calls += 1
        return { content: calls === 1 ? '好的，我来审查' : reviewJson }
      },
    }
    const recovered = await reviewCommand({ ...base, client: retrying })
    expect(calls).toBe(2)
    expect(recovered?.status).toBe('ok')
  })

  it('模型异常或超时返回 unavailable', async () => {
    const failed = await reviewCommand({ ...base, client: modelOf(new Error('boom')) })
    expect(failed?.status).toBe('unavailable')
    const timedOut = await reviewCommand({
      ...base,
      client: {
        chat: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')))
          }),
      },
      timeoutMs: 1000,
    })
    expect(timedOut?.status).toBe('unavailable')
  })

  it('高风险不会采纳 AI 的 allow 建议', async () => {
    const result = await reviewCommand({
      ...base,
      client: modelOf(
        JSON.stringify({ risk: 'critical', recommendation: 'allow', confidence: 'low' }),
      ),
    })
    expect(result?.risk).toBe('critical')
    expect(result?.recommendation).toBe('ask')
  })

  it('命令与历史先脱敏再送给模型', async () => {
    const calls: Array<{ messages: Array<{ content: string }> }> = []
    const chat = async (request: { messages: Array<{ content: string }> }) => {
      calls.push(request)
      return { content: reviewJson }
    }
    await reviewCommand({
      ...base,
      command: 'mysql -p PASSWORD=secret123 --execute="select 1"',
      history: [{ command: 'export API_TOKEN=abc123', at: '2026-11-13T00:00:00Z' }],
      client: { chat },
    })
    const text = (calls[0]?.messages ?? []).map((message) => message.content).join('\n')
    expect(text).not.toContain('secret123')
    expect(text).not.toContain('abc123')
    expect(text).toContain('<HISTORY>')
  })

  it('没有模型或 client 时返回 null', async () => {
    expect(await reviewCommand({ ...base, model: '', client: modelOf(reviewJson) })).toBeNull()
    expect(await reviewCommand({ ...base, client: null })).toBeNull()
  })

  it('非命令审批生成意图与审批原因摘要', async () => {
    const calls: Array<{ messages: Array<{ content: string }> }> = []
    const content = JSON.stringify({
      risk: 'medium',
      intent: '在 nas 上写入 NGi 的 docker-compose 配置，用于启动 mdc-ngi 容器',
      why_approval: '会覆盖服务器上的 compose 文件并新增容器，需要确认路径和配置',
      summary: '写入一个包含 NGi 服务的 compose 文件。',
      categories: ['file_write'],
      evidence: ['path=/tmp/zfsv3/nvme13/18166430246a/data/docker/ngi/docker-compose.yml'],
      recommendation: 'ask',
      confidence: 'high',
    })
    const result = await reviewToolApproval({
      client: {
        chat: async (request) => {
          calls.push(request)
          return { content }
        },
      },
      model: 'review-model',
      tool: 'remote_file_write',
      host: 'nas',
      reason: '工具声明每次调用都需要审批',
      mode: 'auto',
      arguments: {
        host: 'nas',
        path: '/tmp/zfsv3/nvme13/18166430246a/data/docker/ngi/docker-compose.yml',
        content: 'services:\n  ngi:\n    image: leolitaly/mdc-ngi:latest\n',
      },
    })
    expect(result).toMatchObject({
      status: 'ok',
      risk: 'medium',
      intent: '在 nas 上写入 NGi 的 docker-compose 配置，用于启动 mdc-ngi 容器',
      why_approval: '会覆盖服务器上的 compose 文件并新增容器，需要确认路径和配置',
    })
    const prompt = (calls[0]?.messages ?? []).map((message) => message.content).join('\n')
    expect(prompt).toContain('<ARGUMENTS>')
    expect(prompt).toContain('leolitaly/mdc-ngi')
    expect(prompt).toContain('工具声明每次调用都需要审批')
  })
})
