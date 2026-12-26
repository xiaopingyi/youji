import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createModelStub } from '../fixtures/model-stub.mjs';
import { freePort, waitFor, delay } from './util.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const WEBUI = path.join(ROOT, 'webui');
export const NODE_ROOT = path.join(ROOT, 'node');
export const NODE_BIN = process.env.OPS_AGENT_NODE_BIN || process.execPath;
export const TSX = path.join(NODE_ROOT, 'node_modules', '.bin', 'tsx');
const CHROME =
  process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    'playwright-core',
    '/Users/yixiaoping/node_modules/playwright-core/index.js',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate);
      return mod.chromium ? mod : (mod.default ?? mod);
    } catch {
      // 尝试下一个来源
    }
  }
  throw new Error('找不到 playwright-core：请安装或设置 PLAYWRIGHT_CORE');
}

export async function startHarness({ realModel = false } = {}) {
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const baseDir = path.join(os.tmpdir(), `ops-e2e-${runId}`);
  const dataDir = path.join(baseDir, 'data');
  const workspaceDir = path.join(baseDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const token = `e2e-${Math.random().toString(36).slice(2)}`;
  const stub = createModelStub();
  const stubPort = await stub.listen();

  const backendPort = await freePort();
  const frontendPort = await freePort();

  const envFile = path.join(baseDir, 'e2e.env');
  const envLines = [
    `OPS_AGENT_BASE_URL=${realModel ? process.env.E2E_BASE_URL || '' : `http://127.0.0.1:${stubPort}/v1`}`,
    `OPS_AGENT_API_KEY=${realModel ? process.env.E2E_API_KEY || '' : 'e2e-stub-key'}`,
    `OPS_AGENT_MODEL=${realModel ? process.env.E2E_MODEL || '' : 'e2e-model'}`,
    'OPS_AGENT_REASONING_EFFORT=',
  ];
  fs.writeFileSync(envFile, envLines.join('\n') + '\n');

  const backendLog = path.join(baseDir, 'backend.log');
  const backendOut = fs.openSync(backendLog, 'a');
  const backendEnv = {
    ...process.env,
    OPS_AGENT_DATA_DIR: dataDir,
    OPS_AGENT_ENV_FILE: envFile,
    OPS_AGENT_STORAGE: 'local',
    OPS_AGENT_API_TOKEN: token,
    // 用例脚本用同一模型桩；把记忆整理任务推迟，避免它消费后续用例的脚本。
    OPS_AGENT_MEMORY_INTERVAL_MS: '3600000',
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
  };
  const spawnBackend = (port) => {
    return spawn(
      NODE_BIN,
      [
        TSX,
        path.join(NODE_ROOT, 'packages/server/src/main.ts'),
      ],
      {
        cwd: NODE_ROOT,
        env: {
          ...backendEnv,
          OPS_AGENT_PORT: String(port),
          OPS_AGENT_DB: path.join(dataDir, 'ops-agent.db'),
          OPS_AGENT_SCHEMA: path.join(ROOT, 'contracts', 'schema.sql'),
        },
        stdio: ['ignore', backendOut, backendOut],
      },
    )
  };
  const backend = spawnBackend(backendPort);

  const api = {
    token,
    base: `http://127.0.0.1:${backendPort}`,
  };

  const request = async (pathname, options = {}) => {
    const response = await fetch(`${api.base}${pathname}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!response.ok) {
      const error = new Error(`${options.method || 'GET'} ${pathname} -> ${response.status}: ${text.slice(0, 200)}`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  };

  const healthUrl = `http://127.0.0.1:${backendPort}/api/health`;
  await waitFor(async () => {
    try {
      const response = await fetch(healthUrl, { headers: { Authorization: `Bearer ${token}` } });
      return response.ok;
    } catch {
      return false;
    }
  }, { timeout: 30000, label: '后端健康检查' });

  const frontendLog = path.join(baseDir, 'vite.log');
  const frontendOut = fs.openSync(frontendLog, 'a');
  const frontend = spawn(
    path.join(WEBUI, 'node_modules/.bin/vite'),
    ['--port', String(frontendPort), '--strictPort', '--host', '127.0.0.1'],
    {
      cwd: WEBUI,
      env: {
        ...process.env,
        VITE_API_TARGET: api.base,
        OPS_AGENT_API_TOKEN: token,
        OPS_AGENT_DATA_DIR: dataDir,
      },
      stdio: ['ignore', frontendOut, frontendOut],
    },
  );
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${frontendPort}/`);
      return response.ok;
    } catch {
      return false;
    }
  }, { timeout: 40000, label: '前端 dev server' });

  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (error) => console.error('[pageerror]', error));

  const ctx = {
    runId,
    baseDir,
    dataDir,
    workspaceDir,
    backendPort,
    frontendPort,
    token,
    stub,
    api,
    backendKind: 'node',
    request,
    browser,
    page,
    backendLog,
    frontendLog,
    uiUrl: `http://127.0.0.1:${frontendPort}/`,
    async restartBackend() {
      const current = ctx.backendProcess || backend;
      current.kill('SIGTERM');
      try {
        await waitFor(() => current.exitCode !== null || current.signalCode !== null, { timeout: 3000, label: '后端退出' });
      } catch {
        // 浏览器还挂着 SSE，uvicorn 会等连接关闭；测试里直接强杀
        current.kill('SIGKILL');
        await waitFor(() => current.exitCode !== null || current.signalCode !== null, { timeout: 8000, label: '后端强制退出' });
      }
      // 等旧进程彻底释放端口，避免新进程 EADDRINUSE。
      await waitFor(
        async () => {
          try {
            await fetch(healthUrl, { headers: { Authorization: `Bearer ${token}` } });
            return false;
          } catch {
            return true;
          }
        },
        { timeout: 10000, label: '旧后端端口释放' },
      );
      const next = spawnBackend(backendPort);
      ctx.backendProcess = next;
      await waitFor(async () => {
        try {
          const response = await fetch(healthUrl, { headers: { Authorization: `Bearer ${token}` } });
          return response.ok;
        } catch {
          return false;
        }
      }, { timeout: 30000, label: '后端重启健康检查' });
    },
    async cleanup() {
      try { await browser.close(); } catch {}
      try { frontend.kill('SIGTERM'); } catch {}
      try { (ctx.backendProcess || backend).kill('SIGTERM'); } catch {}
      await delay(500);
      try { await stub.close(); } catch {}
      if (!process.env.E2E_KEEP_DATA) {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } else {
        console.log('[e2e] 数据保留在', baseDir);
      }
    },
  };
  ctx.backendProcess = backend;
  return ctx;
}

export function readLog(file, tail = 40) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split('\n').slice(-tail).join('\n');
  } catch {
    return '';
  }
}
