import fs from 'node:fs'
import path from 'node:path'

import { expect, test, type Page, type Route } from '@playwright/test'

const NOW = '2026-12-28T02:00:00.000Z'
const SHOT_DIR = process.env.YOUJI_SHOT_DIR || path.join(process.cwd(), 'e2e', 'artifacts')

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
    id: 's-1',
    title: '公司服务器巡检',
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

interface MockState {
  sessions: Array<Record<string, unknown>>
  needsSetup: boolean
  apiLog: Array<{ method: string; path: string }>
}

async function installMockBackend(page: Page, state: MockState) {
  page.on('pageerror', (err) => console.error('[connection-e2e pageerror]', err))
  await page.route('**/api/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const pathname = url.pathname
    const method = req.method()
    state.apiLog.push({ method, path: pathname })

    if (pathname === '/api/settings/status') {
      return json(route, {
        needs_setup: state.needsSetup,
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
    if (pathname === '/api/usage/alerts') return json(route, { alerts: [], exceeded: false })
    if (pathname === '/api/device/capability') {
      return json(route, { canWrite: true, role: 'admin', deviceName: 'e2e' })
    }
    if (pathname === '/api/devices') {
      return json(route, { devices: [], pending: [], currentDeviceId: null })
    }
    if (pathname === '/api/device-access/status') {
      return json(route, { bootstrapped: true, deviceCount: 1, secureCookie: false })
    }
    if (pathname === '/api/sessions' && method === 'GET') {
      return json(route, state.sessions)
    }
    const snapshotMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/snapshot$/)
    if (snapshotMatch && method === 'GET') {
      return json(route, { messages: [], runs: [], run_events: {} })
    }
    if (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname)) return json(route, [])
    if (/^\/api\/sessions\/[^/]+\/runs$/.test(pathname)) return json(route, [])
    if (/^\/api\/sessions\/[^/]+\/context$/.test(pathname)) {
      return json(route, { tokens: 0, limit: 128000, percent: 0, messages_count: 0 })
    }
    if (/^\/api\/sessions\/[^/]+\/lease$/.test(pathname)) {
      return json(route, { holder: null, mine: true, canWrite: true })
    }
    if (/^\/api\/sessions\/[^/]+\/(leases|attachments|file-checkpoints)$/.test(pathname)) {
      return json(route, [])
    }
    if (/^\/api\/sessions\/[^/]+\/task-state$/.test(pathname)) {
      return json(route, { summary: null, items: [], updated_at: null })
    }
    if (/^\/api\/sessions\/[^/]+\/read$/.test(pathname)) {
      return json(route, state.sessions[0] ?? { id: 's-1', unread: false })
    }
    if (method === 'GET') return json(route, [])
    return json(route, { ok: true })
  })
}

interface BridgeOptions {
  connection: DesktopConnection
  probes?: Record<string, DesktopConnectionProbeResult>
}

async function installDesktopBridge(page: Page, options: BridgeOptions) {
  await page.addInitScript((initial) => {
    const state = {
      connection: initial.connection,
      probes: initial.probes ?? {},
      calls: [] as Array<{ method: string; args: unknown }>,
    }
    ;(window as unknown as { __opsDesktopTest: typeof state }).__opsDesktopTest = state

    const okProbe = (): DesktopConnectionProbeResult => ({
      state: 'ok',
      reachable: true,
      authenticated: true,
      bootstrapped: true,
      deviceCount: 1,
      status: 200,
      message: null,
    })

    const bridge = {
      isDesktop: true,
      transport: 'http',
      openSessionWindow: async () => true,
      getApiToken: async () => 'test-token',
      getBootstrapToken: async () => null,
      getConnection: async () => state.connection,
      saveConnection: async (input: Record<string, unknown>) => {
        state.calls.push({ method: 'saveConnection', args: input })
        return { ok: true, connection: state.connection, reloading: true, relaunching: true }
      },
      activateConnection: async (profileId: string | null) => {
        state.calls.push({ method: 'activateConnection', args: profileId })
        return { ok: true, connection: state.connection, switching: true }
      },
      saveConnectionProfile: async (input: Record<string, unknown>) => {
        state.calls.push({ method: 'saveConnectionProfile', args: input })
        const profiles = [...state.connection.profiles]
        if (typeof input.id === 'string' && input.id) {
          const index = profiles.findIndex((profile) => profile.id === input.id)
          if (index >= 0) {
            profiles[index] = {
              ...profiles[index],
              name:
                typeof input.name === 'string' && input.name.trim()
                  ? input.name.trim()
                  : profiles[index].name,
              baseUrl:
                typeof input.baseUrl === 'string' && input.baseUrl
                  ? input.baseUrl
                  : profiles[index].baseUrl,
              hasToken:
                typeof input.deviceToken === 'string' && input.deviceToken
                  ? true
                  : profiles[index].hasToken,
            }
          }
        } else {
          const baseUrl = String(input.baseUrl ?? '')
          let host = baseUrl
          try {
            host = new URL(baseUrl).host
          } catch {
            // keep raw
          }
          profiles.push({
            id: `prof-new-${profiles.length + 1}`,
            name:
              typeof input.name === 'string' && input.name.trim()
                ? input.name.trim()
                : host,
            baseUrl,
            hasToken: typeof input.deviceToken === 'string' && Boolean(input.deviceToken),
            lastUsedAt: null,
            updatedAt: null,
          })
        }
        const activate = input.activate === true
        const target = activate
          ? profiles.find(
              (profile) =>
                profile.id === input.id ||
                (typeof input.baseUrl === 'string' && profile.baseUrl === input.baseUrl),
            )
          : null
        state.connection = {
          ...state.connection,
          profiles,
          ...(activate && target
            ? {
                mode: 'remote' as const,
                activeProfileId: target.id,
                baseUrl: target.baseUrl,
                name: target.name,
                hasToken: target.hasToken,
              }
            : {}),
        }
        return { ok: true, connection: state.connection, switching: activate }
      },
      deleteConnectionProfile: async (id: string) => {
        state.calls.push({ method: 'deleteConnectionProfile', args: id })
        const wasActive =
          state.connection.mode === 'remote' && state.connection.activeProfileId === id
        const profiles = state.connection.profiles.filter((profile) => profile.id !== id)
        state.connection = {
          ...state.connection,
          profiles,
          ...(wasActive
            ? {
                mode: 'local' as const,
                activeProfileId: null,
                baseUrl: null,
                name: null,
                hasToken: false,
              }
            : {}),
        }
        return { ok: true, connection: state.connection, switching: wasActive }
      },
      probeConnection: async (input: Record<string, unknown>) => {
        state.calls.push({ method: 'probeConnection', args: input })
        const result =
          (typeof input.profileId === 'string' && state.probes[input.profileId]) || okProbe()
        return { ok: true, result }
      },
      setActiveRuns: (count: number) => {
        state.calls.push({ method: 'setActiveRuns', args: count })
      },
      onOpenSettings: () => () => {},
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
      relaunch: async () => {},
    }
    Object.defineProperty(window, 'opsDesktop', {
      value: bridge,
      configurable: true,
    })
  }, options)
}

function profile(
  id: string,
  name: string,
  baseUrl: string,
  hasToken = true,
): DesktopConnectionProfile {
  return { id, name, baseUrl, hasToken, lastUsedAt: null, updatedAt: null }
}

function localConnection(profiles: DesktopConnectionProfile[]): DesktopConnection {
  return {
    mode: 'local',
    baseUrl: null,
    name: null,
    hasToken: false,
    activeProfileId: null,
    profiles,
  }
}

async function bridgeCalls(page: Page) {
  return page.evaluate(
    () =>
      (window as unknown as { __opsDesktopTest: { calls: Array<{ method: string; args: unknown }> } })
        .__opsDesktopTest.calls,
  )
}

test.describe('本机 / 远程服务器切换与多服务器配置', () => {
  test('顶栏切换器展示已保存服务器与探测状态，运行中任务切换前确认', async ({ page }) => {
    const state: MockState = {
      sessions: [makeSession({ id: 's-run', last_run_status: 'running' })],
      needsSetup: false,
      apiLog: [],
    }
    await installMockBackend(page, state)
    await installDesktopBridge(page, {
      connection: localConnection([
        profile('p-nas', '家里的 NAS', 'http://192.168.1.226:8787'),
        profile('p-company', '公司服务器', 'https://youji.company.example'),
      ]),
      probes: {
        'p-nas': {
          state: 'ok',
          reachable: true,
          authenticated: true,
          bootstrapped: true,
          deviceCount: 2,
          status: 200,
          message: null,
        },
        'p-company': {
          state: 'unauthorized',
          reachable: true,
          authenticated: false,
          bootstrapped: true,
          deviceCount: 2,
          status: 401,
          message: '设备凭证无效或已撤销',
        },
      },
    })
    await page.goto('/')

    const chip = page.getByRole('button', { name: /当前连接：本机模式/ })
    await expect(chip).toBeVisible()
    await chip.click()

    const panel = page.locator('.connection-switcher-panel')
    await expect(panel).toBeVisible()
    await expect(panel.getByText('家里的 NAS')).toBeVisible()
    await expect(panel.getByText('公司服务器')).toBeVisible()
    await expect(panel.getByText('在线')).toBeVisible()
    await expect(panel.getByText(/凭证失效/)).toBeVisible()
    await page.screenshot({ path: shotPath('connection-switcher.png') })

    await panel.getByRole('menuitemradio', { name: /家里的 NAS/ }).click()
    await expect(panel).toBeHidden()
    const confirm = page.locator('.ant-modal-confirm')
    await expect(confirm).toBeVisible()
    await expect(confirm.locator('.ant-modal-confirm-title')).toHaveText('切换到「家里的 NAS」？')
    await expect(confirm.getByText(/当前有 1 个任务正在运行/)).toBeVisible()
    await page.screenshot({ path: shotPath('connection-switch-confirm.png') })

    await confirm.getByRole('button', { name: '切换' }).click()
    await expect(confirm).toBeHidden()
    await expect(page.locator('.connection-switching-overlay')).toBeVisible()
    await expect(page.getByText('正在切换到「家里的 NAS」…')).toBeVisible()
    const calls = await bridgeCalls(page)
    expect(calls.some((call) => call.method === 'activateConnection' && call.args === 'p-nas')).toBe(
      true,
    )
    await page.screenshot({ path: shotPath('connection-switching-overlay.png') })
  })

  test('凭证失效的服务器切换前给出明确提示，取消不会触发切换', async ({ page }) => {
    const state: MockState = {
      sessions: [makeSession({ id: 's-idle', last_run_status: 'succeeded' })],
      needsSetup: false,
      apiLog: [],
    }
    await installMockBackend(page, state)
    await installDesktopBridge(page, {
      connection: localConnection([
        profile('p-company', '公司服务器', 'https://youji.company.example'),
      ]),
      probes: {
        'p-company': {
          state: 'unauthorized',
          reachable: true,
          authenticated: false,
          bootstrapped: true,
          deviceCount: 1,
          status: 401,
          message: '设备凭证无效或已撤销',
        },
      },
    })
    await page.goto('/')
    await page.getByRole('button', { name: /当前连接：本机模式/ }).click()
    const panel = page.locator('.connection-switcher-panel')
    await expect(panel.getByText(/凭证失效/)).toBeVisible()
    await panel.getByRole('menuitemradio', { name: /公司服务器/ }).click()

    const confirm = page.locator('.ant-modal-confirm')
    await expect(confirm.getByText(/设备凭证已失效/)).toBeVisible()
    await confirm.getByRole('button', { name: '取消' }).click()
    await expect(confirm).toBeHidden()
    expect((await bridgeCalls(page)).some((call) => call.method === 'activateConnection')).toBe(
      false,
    )

    await page.getByRole('button', { name: /当前连接：本机模式/ }).click()
    await page
      .locator('.connection-switcher-panel')
      .getByRole('menuitemradio', { name: /公司服务器/ })
      .click()
    await page.locator('.ant-modal-confirm').getByRole('button', { name: '切换' }).click()
    await expect(page.locator('.connection-switching-overlay')).toBeVisible()
    const calls = await bridgeCalls(page)
    expect(
      calls.some((call) => call.method === 'activateConnection' && call.args === 'p-company'),
    ).toBe(true)
  })

  test('设置页管理服务器配置：添加、重命名、删除', async ({ page }) => {
    const state: MockState = {
      sessions: [makeSession({ id: 's-idle', last_run_status: 'succeeded' })],
      needsSetup: false,
      apiLog: [],
    }
    await installMockBackend(page, state)
    await installDesktopBridge(page, {
      connection: localConnection([
        profile('p-nas', '家里的 NAS', 'http://192.168.1.226:8787'),
      ]),
    })
    await page.goto('/')

    await page.locator('.side-nav-util-gear').click()
    await page.getByText('设置中心').click()
    await page.locator('.settings-nav-item', { hasText: '连接与设备' }).click()

    await expect(page.getByText('连接方式与服务器')).toBeVisible()
    await expect(page.locator('.connection-profile-row', { hasText: '家里的 NAS' })).toBeVisible()
    await page.screenshot({ path: shotPath('settings-connection-profiles.png') })

    await page.locator('.device-context').getByRole('button', { name: '添加服务器' }).click()
    const modal = page
      .locator('.ant-modal-content')
      .filter({ has: page.locator('#connection-profile-name') })
    await expect(modal).toBeVisible()
    await modal.locator('#connection-profile-name').fill('公司服务器')
    await modal.locator('#connection-profile-url').fill('http://10.0.0.5:8787')
    await modal.locator('#connection-profile-token').fill('company-token')
    await page.screenshot({ path: shotPath('settings-add-server-modal.png') })
    await modal
      .locator('.connection-profile-modal-actions')
      .getByRole('button', { name: '保存', exact: true })
      .click()

    await expect(page.locator('.connection-profile-row', { hasText: '公司服务器' })).toBeVisible()
    let calls = await bridgeCalls(page)
    const saved = calls.find((call) => call.method === 'saveConnectionProfile')
    expect(saved?.args).toMatchObject({
      name: '公司服务器',
      baseUrl: 'http://10.0.0.5:8787',
      deviceToken: 'company-token',
      activate: false,
    })

    await page.getByRole('button', { name: '编辑 公司服务器' }).click()
    const editModal = page
      .locator('.ant-modal-content')
      .filter({ has: page.locator('#connection-profile-name') })
    await expect(editModal).toBeVisible()
    await expect(editModal.getByText('编辑服务器「公司服务器」')).toBeVisible()
    await editModal.locator('#connection-profile-name').fill('公司内网')
    await editModal
      .locator('.connection-profile-modal-actions')
      .getByRole('button', { name: '保存', exact: true })
      .click()
    await expect(page.locator('.connection-profile-row', { hasText: '公司内网' })).toBeVisible()
    calls = await bridgeCalls(page)
    expect(
      calls.some(
        (call) =>
          call.method === 'saveConnectionProfile' &&
          (call.args as Record<string, unknown>).name === '公司内网' &&
          Boolean((call.args as Record<string, unknown>).id),
      ),
    ).toBe(true)

    await page.getByRole('button', { name: '删除 公司内网' }).click()
    await page.locator('.ant-popconfirm').getByRole('button', { name: '删除' }).click()
    await expect(page.locator('.connection-profile-row', { hasText: '公司内网' })).toHaveCount(0)
    calls = await bridgeCalls(page)
    expect(calls.some((call) => call.method === 'deleteConnectionProfile')).toBe(true)
  })

  test('接入页展示已保存的服务器并可直接连接', async ({ page }) => {
    const state: MockState = {
      sessions: [],
      needsSetup: true,
      apiLog: [],
    }
    await installMockBackend(page, state)
    await installDesktopBridge(page, {
      connection: localConnection([
        profile('p-nas', '家里的 NAS', 'http://192.168.1.226:8787'),
        profile('p-company', '公司服务器', 'https://youji.company.example'),
      ]),
    })
    await page.goto('/')

    await expect(page.getByText('选择使用方式')).toBeVisible()
    await expect(page.getByText('已保存的服务器')).toBeVisible()
    await expect(page.locator('.device-gate-saved-item', { hasText: '家里的 NAS' })).toBeVisible()
    await expect(page.locator('.device-gate-saved-item', { hasText: '公司服务器' })).toBeVisible()
    await page.screenshot({ path: shotPath('device-gate-saved-servers.png') })

    await page.locator('.device-gate-saved-item', { hasText: '家里的 NAS' }).click()
    await expect(page.getByText('正在切换到「家里的 NAS」…')).toBeVisible()
    const calls = await bridgeCalls(page)
    expect(calls.some((call) => call.method === 'activateConnection' && call.args === 'p-nas')).toBe(
      true,
    )
  })

  test('设置页「保存并切换」保存配置并触发切换', async ({ page }) => {
    const state: MockState = {
      sessions: [makeSession({ id: 's-idle', last_run_status: 'succeeded' })],
      needsSetup: false,
      apiLog: [],
    }
    await installMockBackend(page, state)
    await installDesktopBridge(page, {
      connection: localConnection([
        profile('p-nas', '家里的 NAS', 'http://192.168.1.226:8787'),
      ]),
    })
    await page.goto('/')
    await page.locator('.side-nav-util-gear').click()
    await page.getByText('设置中心').click()
    await page.locator('.settings-nav-item', { hasText: '连接与设备' }).click()
    await page.locator('.device-context').getByRole('button', { name: '添加服务器' }).click()
    const modal = page
      .locator('.ant-modal-content')
      .filter({ has: page.locator('#connection-profile-name') })
    await modal.locator('#connection-profile-name').fill('公司服务器')
    await modal.locator('#connection-profile-url').fill('http://10.0.0.5:8787')
    await modal
      .locator('.connection-profile-modal-actions')
      .getByRole('button', { name: '保存并切换' })
      .click()
    await expect(page.locator('.connection-switching-overlay')).toBeVisible()
    await expect(page.getByText('正在切换到「公司服务器」…')).toBeVisible()
    const calls = await bridgeCalls(page)
    const saved = calls.find((call) => call.method === 'saveConnectionProfile')
    expect(saved?.args).toMatchObject({
      name: '公司服务器',
      baseUrl: 'http://10.0.0.5:8787',
      activate: true,
    })
  })

  test('顶栏切换器的「添加服务器」直达设置页添加弹窗', async ({ page }) => {
    const state: MockState = {
      sessions: [makeSession({ id: 's-idle', last_run_status: 'succeeded' })],
      needsSetup: false,
      apiLog: [],
    }
    await installMockBackend(page, state)
    await installDesktopBridge(page, {
      connection: localConnection([
        profile('p-nas', '家里的 NAS', 'http://192.168.1.226:8787'),
      ]),
    })
    await page.goto('/')
    await page.getByRole('button', { name: /当前连接：本机模式/ }).click()
    await page
      .locator('.connection-switcher-panel')
      .getByRole('button', { name: '添加服务器' })
      .click()
    await expect(page.locator('.settings-panel-title', { hasText: '连接与权限' })).toBeVisible()
    const modal = page
      .locator('.ant-modal-content')
      .filter({ has: page.locator('#connection-profile-name') })
    await expect(modal).toBeVisible()
  })

  test('命令面板可搜索并切换到已保存的服务器', async ({ page }) => {
    const state: MockState = {
      sessions: [makeSession({ id: 's-idle', last_run_status: 'succeeded' })],
      needsSetup: false,
      apiLog: [],
    }
    await installMockBackend(page, state)
    await installDesktopBridge(page, {
      connection: localConnection([
        profile('p-nas', '家里的 NAS', 'http://192.168.1.226:8787'),
      ]),
    })
    await page.goto('/')
    await expect(page.getByRole('button', { name: /当前连接：本机模式/ })).toBeVisible()
    await page.keyboard.press('Control+K')
    const palette = page.locator('.palette')
    await expect(palette).toBeVisible()
    await palette.locator('input').fill('NAS')
    await expect(palette.getByText('切换到 家里的 NAS')).toBeVisible()
    await palette.getByText('切换到 家里的 NAS').click()
    await expect(page.locator('.connection-switching-overlay')).toBeVisible()
    const calls = await bridgeCalls(page)
    expect(calls.some((call) => call.method === 'activateConnection' && call.args === 'p-nas')).toBe(
      true,
    )
  })
})
