/* F. 平台与打包：Electron 启动、CSP/token、子窗口隔离、打包产物。
 *
 * 桌面端固定 8787 端口；运行前若端口被占用（用户自己的客户端），直接跳过，
 * 绝不连接或改动用户正在使用的实例。数据目录与配置都指向临时目录。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { waitFor } from '../lib/util.mjs';
import { cleanupStaleE2EListeners } from '../lib/port-cleanup.mjs';
import { openSessionByTitle } from '../lib/ui.mjs';
import {
  DESKTOP_PORT,
  KEEP_ALIVE_KEY,
  desktopApi,
  desktopPortBusy,
  ensureRendererBuild,
  launchElectron,
  packagedAppPath,
  waitDesktopReady,
  waitPortFree,
} from '../lib/electron.mjs';


async function startUpdateFeed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-update-feed-'))
  const payload = Buffer.from('fake-update-package')
  const sha = crypto.createHash('sha512').update(payload).digest('base64')
  fs.writeFileSync(path.join(dir, 'OpsAgent-0.1.1-mac-arm64.zip'), payload)
  fs.writeFileSync(
    path.join(dir, 'latest-mac.yml'),
    [
      'version: 0.1.1',
      'files:',
      '  - url: OpsAgent-0.1.1-mac-arm64.zip',
      `    sha512: ${sha}`,
      `    size: ${payload.length}`,
      'path: OpsAgent-0.1.1-mac-arm64.zip',
      `sha512: ${sha}`,
      "releaseDate: '2026-11-11T00:00:00.000Z'",
      '',
    ].join('\n'),
  )
  const sockets = new Set()
  const server = http.createServer((request, response) => {
    const name = path.basename(String(request.url || '').split('?')[0])
    const file = path.join(dir, name)
    if (!name || !fs.existsSync(file)) {
      response.writeHead(404)
      response.end('not found')
      return
    }
    response.writeHead(200)
    fs.createReadStream(file).pipe(response)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function uniqueTitle(prefix) {
  return `${prefix}-${Date.now().toString(36)}`;
}

async function readCsp(page) {
  return page.evaluate(
    () =>
      document
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content') || '',
  );
}

async function launchDesktop(ctx, options) {
  await ensureRendererBuild();
  const desktop = await launchElectron(ctx, options);
  await waitDesktopReady(ctx, desktop.page);
  return desktop;
}

async function closeDesktop(desktop) {
  await desktop.close();
  try {
    await waitPortFree(15000);
  } catch {
    // 只清理 E2E 自己留下的进程；用户实例仍会让用例在开始前跳过。
    await cleanupStaleE2EListeners(DESKTOP_PORT);
    await waitPortFree(5000);
  }
}

async function waitRun(request, runId, timeout = 60000) {
  return waitFor(
    async () => {
      const run = await request(`/api/runs/${runId}`);
      return ['succeeded', 'failed', 'cancelled'].includes(run.status) ? run : null;
    },
    { timeout, interval: 300, label: `桌面端运行 ${runId}` },
  );
}

export const cases = [
  {
    id: 'F1',
    name: 'Electron 启动：CSP、token 注入与后端随包运行',
    priority: 'P1',
    timeout: 240000,
    skip: () =>
      desktopPortBusy()
        ? `${DESKTOP_PORT} 端口被占用（可能已有桌面客户端在运行）`
        : null,
    async run(ctx) {
      const desktop = await launchDesktop(ctx);
      try {
        const { page, config } = desktop;
        assert.ok(
          page.url().startsWith('file://'),
          `渲染进程没有加载构建产物：${page.url()}`,
        );

        const csp = await readCsp(page);
        assert.ok(csp.includes("default-src 'none'"), `CSP 缺失：${csp}`);
        assert.ok(csp.includes("script-src 'self'"), `CSP 未限制脚本：${csp}`);
        assert.ok(
          csp.includes(`connect-src 'self' http://127.0.0.1:${DESKTOP_PORT}`),
          `CSP connect-src 不符：${csp}`,
        );

        const bridge = await page.evaluate(() => ({
          isDesktop: window.opsDesktop?.isDesktop === true,
          hasToken: typeof window.opsDesktop?.getApiToken === 'function',
        }));
        assert.equal(bridge.isDesktop, true, 'preload 未注入 opsDesktop');
        assert.equal(bridge.hasToken, true, 'preload 缺少 getApiToken');
        const token = await page.evaluate(() => window.opsDesktop.getApiToken());
        assert.equal(token, ctx.token, '渲染进程拿到的 API token 不符');

        // 后端随客户端启动：创建会话 + 跑一轮桩模型
        const request = desktopApi(ctx);
        const title = uniqueTitle('E2E-F1');
        const session = await request('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ title, permission_mode: 'full' }),
        });
        ctx.stub.reset([{ type: 'text', content: 'E2E-F1-桌面端回答' }]);
        const run = await request(`/api/sessions/${session.id}/runs`, {
          method: 'POST',
          body: JSON.stringify({ question: '桌面端自检' }),
        });
        const done = await waitRun(request, run.id);
        assert.equal(done.status, 'succeeded', done.error || '桌面端运行失败');
        assert.ok(
          (done.answer || '').includes('E2E-F1-桌面端回答'),
          `桌面端回答不符：${done.answer}`,
        );

        // 刷新后侧栏能通过 token 拉到会话，说明浏览器侧请求也通了
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.messages-scroll', { timeout: 30000 });
        await openSessionByTitle({ page }, title);

        assert.ok(
          fs.existsSync(path.join(config.userData, 'ops-agent.db')),
          '隔离数据目录里没有生成数据库',
        );
      } finally {
        await closeDesktop(desktop);
      }
    },
  },
  {
    id: 'F2',
    name: '打包产物启动：asar 页面、CSP 与内置后端',
    priority: 'P2',
    timeout: 240000,
    skip: () => {
      if (!packagedAppPath()) {
        return '未找到打包产物（先运行 npm run dist:app；打包时机由用户决定）';
      }
      if (desktopPortBusy()) {
        return `${DESKTOP_PORT} 端口被占用（可能已有桌面客户端在运行）`;
      }
      return null;
    },
    async run(ctx) {
      const desktop = await launchDesktop(ctx, { packaged: true });
      try {
        const { page } = desktop;
        assert.ok(page.url().startsWith('file://'), `打包页面未加载：${page.url()}`);
        assert.ok(page.url().includes('.asar'), `没有从 asar 加载：${page.url()}`);
        const csp = await readCsp(page);
        assert.ok(csp.includes("script-src 'self'"), `打包版 CSP 缺失：${csp}`);
        const token = await page.evaluate(() => window.opsDesktop.getApiToken());
        assert.equal(token, ctx.token, '打包版 token 注入不符');

        const request = desktopApi(ctx);
        const session = await request('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ title: uniqueTitle('E2E-F2'), permission_mode: 'full' }),
        });
        assert.ok(session.id, '打包版后端不可用');
      } finally {
        await closeDesktop(desktop);
      }
    },
  },
  {
    id: 'F3',
    name: '子窗口 ?session=：独立会话视图不覆盖主窗口保活',
    priority: 'P1',
    timeout: 240000,
    skip: () =>
      desktopPortBusy()
        ? `${DESKTOP_PORT} 端口被占用（可能已有桌面客户端在运行）`
        : null,
    async run(ctx) {
      const desktop = await launchDesktop(ctx);
      try {
        const { app, page } = desktop;
        const request = desktopApi(ctx);
        const titleA = uniqueTitle('E2E-F3-A');
        const titleB = uniqueTitle('E2E-F3-B');
        const sessionA = await request('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ title: titleA, permission_mode: 'full' }),
        });
        const sessionB = await request('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ title: titleB, permission_mode: 'full' }),
        });

        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.messages-scroll', { timeout: 30000 });
        await openSessionByTitle({ page }, titleA);
        await waitFor(
          () =>
            page.evaluate(
              (key) => Boolean(localStorage.getItem(key)),
              KEEP_ALIVE_KEY,
            ),
          { timeout: 15000, label: '主窗口保活写入' },
        );
        const mainBefore = await page.evaluate(
          (key) => localStorage.getItem(key),
          KEEP_ALIVE_KEY,
        );

        const childPromise = app.waitForEvent('window');
        const opened = await page.evaluate(
          (sessionId) => window.opsDesktop.openSessionWindow(sessionId),
          sessionB.id,
        );
        assert.equal(opened, true, 'openSessionWindow 返回失败');
        const child = await childPromise;
        await child.waitForSelector('.messages-scroll', { timeout: 45000 });
        await child.waitForSelector('.session-item.active', { timeout: 30000 });
        assert.ok(
          child.url().includes(`session=${sessionB.id}`),
          `子窗口地址不含 session：${child.url()}`,
        );

        await waitFor(
          async () =>
            child.evaluate((key) => Boolean(sessionStorage.getItem(key)), KEEP_ALIVE_KEY),
          { timeout: 15000, label: '子窗口 sessionStorage 保活写入' },
        );
        // 同源窗口共享 localStorage：子窗口能读到主窗口的值是正常的，
        // 关键是不能改写它（子窗口自己的状态放 sessionStorage）
        const childLocal = await child.evaluate(
          (key) => localStorage.getItem(key),
          KEEP_ALIVE_KEY,
        );
        assert.equal(childLocal, mainBefore, '子窗口改写了主窗口的 localStorage 保活');
        const childText = await child.locator('.session-item.active').innerText();
        assert.ok(childText.includes(titleB), `子窗口没有定位到指定会话：${childText}`);

        const mainAfter = await page.evaluate(
          (key) => localStorage.getItem(key),
          KEEP_ALIVE_KEY,
        );
        assert.equal(mainAfter, mainBefore, '子窗口改动了主窗口的保活列表');

        await child.close();
        assert.ok(sessionA.id && sessionB.id);
      } finally {
        await closeDesktop(desktop);
      }
    },
  },
  {
    id: 'F4',
    name: 'Windows 构建产物',
    priority: 'P2',
    skip: () => '当前是 macOS，且未安装 Wine；Windows 产物需在 Windows 环境验证',
    run: async () => {},
  },
  {
    id: 'F6',
    name: '本地静态更新源：检查到新版本（不下载）',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const feed = await startUpdateFeed()
      const previous = process.env.OPS_AGENT_UPDATE_URL
      process.env.OPS_AGENT_UPDATE_URL = feed.url
      try {
        const desktop = await launchDesktop(ctx)
        try {
          const status = await desktop.page.evaluate(() =>
            window.opsDesktop.updater.check(),
          )
          assert.equal(status.state, 'available')
          assert.equal(status.version, '0.1.1')
        } finally {
          await closeDesktop(desktop)
        }
      } finally {
        if (previous === undefined) delete process.env.OPS_AGENT_UPDATE_URL
        else process.env.OPS_AGENT_UPDATE_URL = previous
        await feed.close()
      }
    },
  },
  {
    id: 'F5',
    name: '软件更新桥接：开发态禁用、状态读取与关于页展示',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const previousFeed = process.env.OPS_AGENT_UPDATE_URL;
      delete process.env.OPS_AGENT_UPDATE_URL;
      let desktop;
      try {
        desktop = await launchDesktop(ctx);
        const { page } = desktop;
        const status = await page.evaluate(
          () => window.opsDesktop?.updater?.getStatus(),
        );
        assert.ok(status, 'preload 未暴露 updater');
        assert.equal(status.state, 'disabled');
        assert.ok(
          String(status.message).includes('开发模式'),
          `开发态应禁用更新：${status.message}`,
        );
        const checked = await page.evaluate(() =>
          window.opsDesktop.updater.check(),
        );
        assert.equal(checked.state, 'disabled');

        await page.click('[aria-label="设置"]')
        await page.getByRole('menuitem', { name: '设置中心' }).click()
        await page.waitForTimeout(800)
        const openedAbout = await page.evaluate(() => {
          const item = [...document.querySelectorAll('*')].find(
            (element) => element.textContent?.trim() === '关于与诊断',
          )
          if (!item) return false
          item.click()
          return true
        })
        assert.ok(openedAbout, '未进入设置导航')
        await page.waitForFunction(
          () => document.body.innerText.includes('开发模式不检查更新'),
          null,
          { timeout: 20000 },
        )
      } finally {
        if (desktop) await closeDesktop(desktop);
        if (previousFeed === undefined) {
          delete process.env.OPS_AGENT_UPDATE_URL;
        } else {
          process.env.OPS_AGENT_UPDATE_URL = previousFeed;
        }
      }
    },
  },
];
