/* Electron 启动助手：隔离的用户数据目录 + 隔离 env 文件 + 固定 8787 端口。
 *
 * 桌面端主进程固定用 8787，并且 CSP 也写死了这个地址；测试前必须确认端口空闲，
 * 否则会连到用户正在运行的客户端，直接跳过。
 */

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

import { WEBUI, loadPlaywright } from './harness.mjs';
import { waitFor } from './util.mjs';

const execFileAsync = promisify(execFile);
export const DESKTOP_PORT = 8787;
export const KEEP_ALIVE_KEY = 'ops-agent.session-keep-alive.v1';

export function desktopPortBusy() {
  try {
    const output = execFileSync(
      'lsof',
      ['-nP', `-iTCP:${DESKTOP_PORT}`, '-sTCP:LISTEN'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return Boolean(output.trim());
  } catch {
    return false;
  }
}

export async function waitPortFree(timeout = 15000) {
  await waitFor(
    () =>
      new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port: DESKTOP_PORT });
        const done = (free) => {
          socket.destroy();
          resolve(free);
        };
        socket.setTimeout(400);
        socket.once('connect', () => done(false));
        socket.once('timeout', () => done(true));
        socket.once('error', () => done(true));
      }),
    { timeout, interval: 300, label: '桌面端端口释放' },
  );
}

let desktopSeq = 0;

export function prepareElectronConfig(ctx) {
  const base = path.join(ctx.baseDir, 'electron');
  // 每次启动独立数据目录：避免上一个用例退出不干净时 single-instance 锁把新实例顶掉。
  desktopSeq += 1;
  const userData = path.join(base, `user-data-${desktopSeq}`);
  fs.mkdirSync(userData, { recursive: true });
  const stubPort = ctx.stub.server.address().port;
  const envFile = path.join(base, 'electron.env');
  fs.writeFileSync(
    envFile,
    [
      `OPS_AGENT_BASE_URL=http://127.0.0.1:${stubPort}/v1`,
      'OPS_AGENT_API_KEY=e2e-stub-key',
      'OPS_AGENT_MODEL=e2e-model',
      'OPS_AGENT_REASONING_EFFORT=',
      'OPS_AGENT_STORAGE=local',
      `OPS_AGENT_API_TOKEN=${ctx.token}`,
      '',
    ].join('\n'),
  );
  return { base, userData, envFile, token: ctx.token };
}

function electronEnv(config) {
  return {
    ...process.env,
    OPS_AGENT_USER_DATA_DIR: config.userData,
    OPS_AGENT_ENV_FILE: config.envFile,
    // 必须清掉，否则主进程会走 Vite 开发地址，CSP 也不注入
    ELECTRON_START_URL: '',
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
  };
}

export function packagedAppPath() {
  const root = path.join(WEBUI, 'release');
  for (const entry of ['mac-arm64', 'mac', 'mac-x64']) {
    const dir = path.join(root, entry);
    if (!fs.existsSync(dir)) continue;
    const app = fs.readdirSync(dir).find((name) => name.endsWith('.app'));
    if (app) return path.join(dir, app);
  }
  return null;
}

function devElectronExecutable() {
  const dir = path.join(WEBUI, 'node_modules/electron');
  const rel = fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim();
  const executable = path.join(dir, 'dist', rel);
  if (!fs.existsSync(executable)) {
    throw new Error(`找不到 Electron 可执行文件：${executable}`);
  }
  return executable;
}

async function packagedExecutable(appPath) {
  const macos = path.join(appPath, 'Contents/MacOS');
  const names = fs.existsSync(macos) ? fs.readdirSync(macos) : [];
  const name = names.find((item) => !item.startsWith('.'));
  if (!name) throw new Error(`打包产物缺少可执行文件：${macos}`);
  return path.join(macos, name);
}

let rendererBuilt = false;

export async function ensureRendererBuild() {
  if (rendererBuilt || process.env.E2E_SKIP_BUILD === '1') return;
  await execFileAsync('npm', ['run', 'build'], {
    cwd: WEBUI,
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' },
  });
  rendererBuilt = true;
}

export async function launchElectron(ctx, { packaged = false } = {}) {
  const config = prepareElectronConfig(ctx);
  const { _electron: electron } = await loadPlaywright();
  let app;
  if (packaged) {
    const appPath = packagedAppPath();
    if (!appPath) throw new Error('没有找到打包产物');
    // 打包版从 userData/.env 读配置；先放好隔离配置
    fs.writeFileSync(path.join(config.userData, '.env'), fs.readFileSync(config.envFile));
    app = await electron.launch({
      executablePath: await packagedExecutable(appPath),
      args: [`--user-data-dir=${config.userData}`],
      env: electronEnv(config),
    });
  } else {
    app = await electron.launch({
      executablePath: devElectronExecutable(),
      cwd: WEBUI,
      args: ['.'],
      env: electronEnv(config),
    });
  }
  const page = await app.firstWindow();
  page.on('pageerror', (error) => console.error('[electron pageerror]', error));
  const close = async () => {
    try {
      await app.close();
    } catch {
      // 应用可能已经退出
    }
  };
  return { app, page, config, close };
}

export async function desktopHealth(token) {
  try {
    const response = await fetch(`http://127.0.0.1:${DESKTOP_PORT}/api/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function waitDesktopReady(ctx, page, timeout = 60000) {
  await page.waitForSelector('.messages-scroll', { timeout });
  await waitFor(() => desktopHealth(ctx.token), {
    timeout: 30000,
    interval: 400,
    label: '桌面端后端健康检查',
  });
}

export function desktopApi(ctx) {
  const base = `http://127.0.0.1:${DESKTOP_PORT}`;
  return async (pathname, options = {}) => {
    const response = await fetch(`${base}${pathname}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${ctx.token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${options.method || 'GET'} ${pathname} -> ${response.status}: ${text.slice(0, 200)}`);
    }
    return text ? JSON.parse(text) : null;
  };
}
