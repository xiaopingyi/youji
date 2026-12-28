import fs from 'node:fs'
import path from 'node:path'

import { expect, test, type Page, type Route } from '@playwright/test'

const NOW = '2026-12-28T06:00:00.000Z'
const SHOT_DIR = process.env.YOUJI_SHOT_DIR || path.join(process.cwd(), 'e2e', 'artifacts')
const ICON_PNG = fs.readFileSync(path.join(process.cwd(), 'build', 'icon.png'))
const ICON_128_PNG = fs.readFileSync(
  path.join(process.cwd(), 'build', 'icon.iconset', 'icon_128x128.png'),
)

function shotPath(name: string): string {
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  return path.join(SHOT_DIR, name)
}

function json(route: Route, data: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(data),
  })
}

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 's-attach',
    title: '附件预览测试',
    workspace_id: null,
    model_provider_id: 'prov-1',
    model_entry_id: 'model-1',
    project_alias: null,
    project_aliases: [],
    skill_item_ids: [],
    mcp_server_ids: null,
    permission_mode: 'auto',
    plan_approval: false,
    goal_mode: false,
    goal_max_rounds: 3,
    share_memory: true,
    pinned: false,
    unread: false,
    last_run_status: null,
    last_run_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  }
}

interface MockAttachment {
  id: string
  session_id: string
  filename: string
  content_type: string | null
  size: number
  has_text: boolean
  created_at: string
}

interface MockState {
  sessions: Array<Record<string, unknown>>
  messages: Array<Record<string, unknown>>
  attachments: Map<string, { info: MockAttachment; bytes: Buffer | null }>
  downloadRequests: Array<{ path: string; search: string; authorization: string | null }>
  nextId: number
}

function makeAttachment(
  overrides: Partial<MockAttachment> & { id: string; filename: string },
): MockAttachment {
  return {
    session_id: 's-attach',
    content_type: null,
    size: 128,
    has_text: false,
    created_at: NOW,
    ...overrides,
  }
}

async function installMockBackend(page: Page, state: MockState) {
  page.on('pageerror', (err) => console.error('[attachment-e2e pageerror]', err))
  await page.addInitScript(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  })
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const pathname = url.pathname
    const method = req.method()

    let body: Record<string, unknown> | undefined
    const rawBody = req.postData()
    if (rawBody) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>
      } catch {
        body = undefined
      }
    }

    if (pathname === '/api/settings/status') {
      return json(route, {
        needs_setup: false,
        default_model: 'deepseek-v4.1-flash-1017',
        default_provider: 'aihub',
        providers_count: 1,
        servers_count: 0,
      })
    }
    if (pathname === '/api/models') {
      return json(route, [
        {
          id: 'model-1',
          provider_id: 'prov-1',
          provider_name: 'MockLLM',
          model: 'deepseek-v4.1-flash-1017',
          display_name: 'DeepSeek Flash',
          is_default: true,
          enabled: true,
        },
      ])
    }
    if (pathname === '/api/agents') {
      return json(route, [
        { id: 'default', name: '默认运维专家', description: '通用远程运维助手', is_default: true },
      ])
    }
    if (pathname === '/api/workspaces') return json(route, [])
    if (pathname === '/api/server-targets' || pathname === '/api/servers') return json(route, [])
    if (pathname === '/api/external-tools/config') {
      return json(route, { tools: [], defaults: {} })
    }
    if (pathname === '/api/runs/active' || pathname === '/api/needs-me') return json(route, [])
    if (pathname === '/api/extensions') return json(route, { plugins: [], skills: [] })
    if (pathname === '/api/usage/alerts') {
      return json(route, { alerts: [], exceeded: false })
    }
    if (pathname === '/api/device/capability') {
      return json(route, { canWrite: true, role: 'admin', deviceName: 'e2e' })
    }
    if (pathname === '/api/device-access/status') {
      return json(route, { bootstrapped: true, deviceCount: 1, secureCookie: false })
    }
    if (pathname === '/api/sessions' && method === 'GET') {
      return json(route, state.sessions)
    }

    const snapshotMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/snapshot$/)
    if (snapshotMatch && method === 'GET') {
      return json(route, { messages: state.messages, runs: [], run_events: {} })
    }
    if (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname) && method === 'GET') {
      return json(route, state.messages)
    }
    if (/^\/api\/sessions\/[^/]+\/runs$/.test(pathname) && method === 'GET') {
      return json(route, [])
    }
    if (/^\/api\/sessions\/[^/]+\/context$/.test(pathname)) {
      return json(route, {
        tokens: 0,
        limit: 128000,
        percent: 0,
        messages_count: state.messages.length,
      })
    }
    if (/^\/api\/sessions\/[^/]+\/lease$/.test(pathname)) {
      return json(route, { holder: null, mine: true, canWrite: true })
    }
    if (/^\/api\/sessions\/[^/]+\/(leases|file-checkpoints)$/.test(pathname)) {
      return json(route, [])
    }
    if (/^\/api\/sessions\/[^/]+\/task-state$/.test(pathname)) {
      return json(route, { summary: null, items: [], updated_at: null })
    }
    if (/^\/api\/sessions\/[^/]+\/read$/.test(pathname) && method === 'POST') {
      return json(route, state.sessions[0] ?? { id: 's-attach', unread: false })
    }

    const attachmentsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/attachments$/)
    if (attachmentsMatch && method === 'GET') {
      return json(route, [])
    }
    if (attachmentsMatch && method === 'POST') {
      const filename = String(body?.filename ?? 'file')
      const contentType = body?.content_type ? String(body.content_type) : null
      const bytes = Buffer.from(String(body?.data_base64 ?? ''), 'base64')
      const info = makeAttachment({
        id: `att-upload-${state.nextId++}`,
        filename,
        content_type: contentType,
        size: bytes.length,
        has_text: Boolean(contentType?.startsWith('text/')),
      })
      state.attachments.set(info.id, {
        info,
        bytes: filename.startsWith('broken') ? null : bytes,
      })
      return json(route, info, 201)
    }

    const downloadMatch = pathname.match(/^\/api\/attachments\/([^/]+)\/download$/)
    if (downloadMatch && method === 'GET') {
      const id = decodeURIComponent(downloadMatch[1] ?? '')
      state.downloadRequests.push({
        path: pathname,
        search: url.search,
        authorization: req.headers()['authorization'] ?? null,
      })
      const stored = state.attachments.get(id)
      if (!stored || !stored.bytes) {
        return json(route, { detail: '附件内容已丢失' }, 404)
      }
      const contentType =
        stored.info.content_type && stored.info.content_type !== 'application/octet-stream'
          ? stored.info.content_type
          : stored.info.filename.toLowerCase().endsWith('.png')
            ? 'image/png'
            : 'application/octet-stream'
      return route.fulfill({
        status: 200,
        headers: {
          'content-type': contentType,
          'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(stored.info.filename)}`,
        },
        body: stored.bytes,
      })
    }

    const deleteMatch = pathname.match(/^\/api\/attachments\/([^/]+)$/)
    if (deleteMatch && method === 'DELETE') {
      const id = decodeURIComponent(deleteMatch[1] ?? '')
      state.attachments.delete(id)
      return json(route, { id, deleted: true })
    }

    if (method === 'GET') return json(route, [])
    return json(route, { ok: true })
  })
}

async function installDesktopBridge(page: Page) {
  await page.addInitScript(() => {
    const bridge = {
      isDesktop: true,
      transport: 'http',
      getApiToken: async () => 'test-token',
      getBootstrapToken: async () => null,
      getConnection: async () => ({
        mode: 'local',
        baseUrl: null,
        name: null,
        hasToken: false,
        activeProfileId: null,
        profiles: [],
      }),
      getDeviceToken: async () => null,
      getApiOrigin: async () => 'http://127.0.0.1:8787',
      rpcInvoke: async () => ({
        ok: false,
        error: { code: 'unavailable', message: 'no rpc', status: 503 },
      }),
      rpcSubscribe: async () => ({
        ok: false,
        error: { code: 'unavailable', message: 'no rpc', status: 503 },
      }),
      rpcCancel: async () => ({ ok: true }),
      onRpcEvent: () => () => {},
      setActiveRuns: () => {},
      onOpenSettings: () => () => {},
      openSessionWindow: async () => true,
      relaunch: async () => {},
    }
    Object.defineProperty(window, 'opsDesktop', { value: bridge, configurable: true })
  })
}

test.describe('附件图片预览', () => {
  test('消息与输入框显示小缩略图，Image #N 引用与悬停高亮联动，点击打开大图并支持 Esc 关闭与失败回退', async ({
    page,
  }) => {
    const imageAttachment = makeAttachment({
      id: 'att-img-1',
      filename: 'screenshot.png',
      content_type: 'image/png',
      size: ICON_PNG.length,
    })
    const diagramAttachment = makeAttachment({
      id: 'att-img-2',
      filename: 'diagram.png',
      content_type: 'image/png',
      size: ICON_128_PNG.length,
    })
    const textAttachment = makeAttachment({
      id: 'att-txt-1',
      filename: 'notes.md',
      content_type: 'text/markdown',
      size: 321,
      has_text: true,
    })
    const brokenAttachment = makeAttachment({
      id: 'att-img-broken',
      filename: 'broken.png',
      content_type: 'image/png',
      size: 100,
    })
    const state: MockState = {
      sessions: [makeSession()],
      messages: [
        {
          id: 1,
          role: 'user',
          content: '请看 Image #1 和 [Image #2] 的截图',
          attachment_ids: [
            imageAttachment.id,
            diagramAttachment.id,
            textAttachment.id,
            brokenAttachment.id,
          ],
          attachments: [imageAttachment, diagramAttachment, textAttachment, brokenAttachment],
          run_id: null,
          usage: null,
          feedback: null,
          created_at: NOW,
        },
      ],
      attachments: new Map([
        [imageAttachment.id, { info: imageAttachment, bytes: ICON_PNG }],
        [diagramAttachment.id, { info: diagramAttachment, bytes: ICON_128_PNG }],
        [textAttachment.id, { info: textAttachment, bytes: Buffer.from('# notes') }],
        [brokenAttachment.id, { info: brokenAttachment, bytes: null }],
      ]),
      downloadRequests: [],
      nextId: 1,
    }

    await installMockBackend(page, state)
    await installDesktopBridge(page)
    await page.goto('/')

    await expect(page.getByText('请看')).toBeVisible()
    const thumbnails = page.locator('.message-image-strip .message-image-thumb')
    await expect(thumbnails).toHaveCount(2)
    await expect
      .poll(async () =>
        thumbnails
          .first()
          .locator('img')
          .evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0)
    await expect
      .poll(async () =>
        thumbnails
          .nth(1)
          .locator('img')
          .evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0)
    const brokenFallback = page.locator('.message-image-strip .message-image-fallback')
    await expect(brokenFallback).toHaveCount(1)
    await expect(brokenFallback).toContainText('broken.png')
    const messageChips = page.locator('.message-attachments .attachment-chip')
    await expect(messageChips).toHaveCount(1)
    await expect(messageChips.filter({ hasText: 'notes.md' })).toBeVisible()

    const refChips = page.locator('.image-ref-chip')
    await expect(refChips).toHaveCount(2)
    await expect(refChips.nth(0)).toHaveText('Image #1')
    await expect(refChips.nth(1)).toHaveText('Image #2')
    await page.screenshot({ path: shotPath('attachment-message-thumbnails.png') })

    const firstThumb = page.getByRole('button', { name: '预览 Image #1 screenshot.png' })
    const secondThumb = page.getByRole('button', { name: '预览 Image #2 diagram.png' })
    const firstRef = page.getByRole('button', { name: '查看 Image #1' })
    const secondRef = page.getByRole('button', { name: '查看 Image #2' })

    await firstThumb.hover()
    await expect(firstThumb).toHaveClass(/is-active/)
    await expect(firstRef).toHaveClass(/is-active/)
    await expect(secondThumb).not.toHaveClass(/is-active/)
    await expect(secondRef).not.toHaveClass(/is-active/)
    await page.screenshot({ path: shotPath('attachment-hover-thumbnail.png') })

    await secondRef.hover()
    await expect(secondThumb).toHaveClass(/is-active/)
    await expect(secondRef).toHaveClass(/is-active/)
    await expect(firstThumb).not.toHaveClass(/is-active/)
    await expect(firstRef).not.toHaveClass(/is-active/)
    await page.screenshot({ path: shotPath('attachment-hover-chip.png') })

    await page.mouse.move(20, 20)
    await expect(firstThumb).not.toHaveClass(/is-active/)
    await expect(secondThumb).not.toHaveClass(/is-active/)

    await firstThumb.click()
    const lightbox = page.locator('.attachment-lightbox')
    await expect(lightbox).toBeVisible()
    const lightboxImage = lightbox.locator('.attachment-lightbox-body img')
    await expect(lightboxImage).toBeVisible()
    await expect
      .poll(async () =>
        lightboxImage.evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0)
    await page.screenshot({ path: shotPath('attachment-lightbox.png') })
    await page.keyboard.press('Escape')
    await expect(lightbox).toBeHidden()

    await secondRef.click()
    await expect(lightbox).toBeVisible()
    await expect(lightbox.locator('.attachment-lightbox-title')).toHaveText('diagram.png')
    await page.keyboard.press('Escape')
    await expect(lightbox).toBeHidden()

    const fileInput = page.locator('input[type="file"]')
    await fileInput.setInputFiles([
      { name: 'upload.png', mimeType: 'image/png', buffer: ICON_PNG },
      { name: 'readme.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
    ])
    const composerImage = page.locator('.composer-attachments .composer-image-thumb img')
    await expect(composerImage).toHaveCount(1)
    await expect
      .poll(async () =>
        composerImage.first().evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0)
    await expect(page.locator('.composer-attachments .attachment-chip')).toContainText('readme.txt')
    await page.screenshot({ path: shotPath('attachment-composer-thumbnails.png') })

    await page.getByRole('button', { name: '预览 Image #1 upload.png' }).click()
    await expect(lightbox).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(lightbox).toBeHidden()

    await page.getByRole('button', { name: '移除附件 upload.png' }).click()
    await expect(composerImage).toHaveCount(0)
    await expect(page.locator('.composer-attachments .attachment-chip')).toContainText('readme.txt')

    await fileInput.setInputFiles([
      { name: 'broken-upload.png', mimeType: 'image/png', buffer: ICON_PNG },
    ])
    const fallbackChip = page
      .locator('.composer-attachments .attachment-chip')
      .filter({ hasText: 'broken-upload.png' })
    await expect(fallbackChip).toBeVisible()
    await page.screenshot({ path: shotPath('attachment-fallback.png') })

    const imageDownloads = state.downloadRequests.filter(
      (item) =>
        item.path.includes('/api/attachments/att-img-1/') ||
        item.path.includes('/api/attachments/att-img-2/'),
    )
    expect(imageDownloads.length).toBeGreaterThan(0)
    expect(imageDownloads.every((item) => item.authorization === 'Bearer test-token')).toBe(true)
    expect(imageDownloads.some((item) => item.search.includes('inline=1'))).toBe(true)
  })
})
