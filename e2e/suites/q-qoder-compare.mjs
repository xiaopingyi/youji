/* Q. Qoder 客户端 × YOUJI 客户端对照（Qoder 只读，YOUJI 隔离环境）。
 *
 * 前置：
 *   1. 退出 Qoder CN；
 *   2. open -a "Qoder CN" --args --remote-debugging-port=9333
 *   3. curl -sf http://127.0.0.1:9333/json/version
 *
 * 安全边界：
 * - 只打开设置/记忆面板、读取文本与截图，不点开关、不同步、不导入、不清空。
 * - 用例前后对比 Qoder 记忆表计数与 Markdown 哈希，发生变化即失败。
 * - 不复制 Qoder 记忆内容到 YOUJI；YOUJI 侧使用合成记忆。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadPlaywright, ROOT } from '../lib/harness.mjs';
import { api } from '../lib/api.mjs';
import { openApp } from '../lib/ui.mjs';

const QODER_CDP_URL = process.env.QODER_CDP_URL || 'http://127.0.0.1:9333';
const QODER_HOME = process.env.QODER_CN_HOME || path.join(os.homedir(), '.qoder-cn');
const QODER_DB = path.join(QODER_HOME, 'memories/db/memory.db');
const QODER_MD_DIR = path.join(QODER_HOME, 'memory');
const SETTINGS_LABELS = (
  process.env.QODER_SETTINGS_LABELS || '设置,Settings,偏好设置'
).split(',');
const MEMORY_LABELS = (process.env.QODER_MEMORY_LABELS || '记忆,Memory').split(',');

let qoderClient = null;
let qoderSnapshotCache = null;
let youjiSnapshotCache = null;

function reportDir(ctx) {
  const dir = path.join(ROOT, 'e2e', 'reports', ctx.runId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function qoderUnavailableReason() {
  if (process.env.QODER_E2E === '0') return 'QODER_E2E=0，跳过 Qoder 对照';
  if (!fs.existsSync(QODER_DB)) return `Qoder 记忆库不存在：${QODER_DB}`;
  try {
    execFileSync('curl', ['-sf', '--max-time', '1', `${QODER_CDP_URL}/json/version`], {
      stdio: 'ignore',
    });
    return null;
  } catch {
    return `Qoder CDP 未开启：${QODER_CDP_URL}（用 --remote-debugging-port=9333 重启 Qoder CN）`;
  }
}

function qoderDataSignature() {
  const signature = {
    db: fs.existsSync(QODER_DB) ? path.basename(QODER_DB) : null,
    counts: {},
    mdCount: 0,
    mdHash: null,
  };
  if (fs.existsSync(QODER_DB)) {
    const query = (sql) =>
      execFileSync('sqlite3', ['-readonly', QODER_DB, sql], { encoding: 'utf8' }).trim();
    signature.counts = {
      longTerm: Number(query('select count(*) from long_term_memory;')),
      shortTerm: Number(query('select count(*) from short_term_memory;')),
      operationLog: Number(query('select count(*) from operation_log;')),
      categories: Number(query('select count(*) from system_category;')),
    };
  }
  if (fs.existsSync(QODER_MD_DIR)) {
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
      }
    };
    walk(QODER_MD_DIR);
    files.sort();
    const hash = crypto.createHash('sha256');
    for (const file of files) {
      hash.update(path.relative(QODER_MD_DIR, file));
      hash.update(fs.readFileSync(file));
    }
    signature.mdCount = files.length;
    signature.mdHash = hash.digest('hex');
  }
  return signature;
}

async function attachQoder() {
  if (qoderClient) return qoderClient;
  const { chromium } = await loadPlaywright();
  const browser = await chromium.connectOverCDP(QODER_CDP_URL);
  const pages = browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((page) => !page.isClosed());
  assert.ok(pages.length > 0, 'Qoder 没有可连接的页面');
  const page =
    pages.find((item) => /qoder/i.test(item.url()) || /qoder/i.test(item.title?.() || '')) ??
    pages[0];
  await page.bringToFront();
  qoderClient = { browser, page };
  return qoderClient;
}

async function bodyText(page) {
  return page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
}

async function clickFirstText(page, labels) {
  for (const label of labels) {
    const locator = page.getByText(String(label).trim(), { exact: true }).first();
    try {
      if ((await locator.count()) === 0) continue;
      await locator.click({ timeout: 2000 });
      return String(label).trim();
    } catch {
      // 继续尝试下一个标签
    }
  }
  return null;
}

async function openQoderMemory(page) {
  let text = await bodyText(page);
  if (!text.includes('记忆')) {
    await page.keyboard.press('Meta+,');
    await page.waitForTimeout(1200);
    text = await bodyText(page);
  }
  if (!text.includes('记忆')) {
    await clickFirstText(page, SETTINGS_LABELS);
    await page.waitForTimeout(800);
    text = await bodyText(page);
  }
  if (
    !text.includes('本地全局记忆') &&
    !text.includes('云端记忆') &&
    !/查看.*记忆文件|查看云端记忆文件/.test(text)
  ) {
    await clickFirstText(page, MEMORY_LABELS);
    await page.waitForTimeout(800);
    text = await bodyText(page);
  }
  return text;
}

function qoderFlags(text) {
  return {
    hasMemory: /记忆|Memory/i.test(text),
    localGlobal: /本地全局记忆|本地记忆/.test(text),
    cloudMemory: /云端记忆|云端记忆文件/.test(text),
    importMemory: /导入本地全局记忆|同步.*记忆/.test(text),
    clearMemory: /清空.*记忆/.test(text),
    viewFiles: /查看.*记忆文件|查看云端记忆文件/.test(text),
    memoryUpdate: /记忆更新|Memory Update/i.test(text),
  };
}

function youjiFlags(text) {
  return {
    hasMemory: text.includes('项目记忆'),
    corePanel: text.includes('内核'),
    quality: text.includes('质量'),
    sourceLevel: text.includes('用户确认') || text.includes('工具验证'),
    shortTerm: text.includes('最近任务记忆'),
    mirror: text.includes('镜像'),
    needsVerification: text.includes('需核实'),
  };
}

async function ensureWorkspace(ctx) {
  if (ctx.workspace) return ctx.workspace;
  ctx.workspace = await api.createWorkspace(ctx, 'Qoder 对照工作区', [ctx.workspaceDir]);
  return ctx.workspace;
}

async function openYoujiMemory(ctx) {
  const workspace = await ensureWorkspace(ctx);
  await openApp(ctx);
  await ctx.request(`/api/workspaces/${workspace.id}/memories`, {
    method: 'POST',
    body: JSON.stringify({
      value: 'Qoder 对照用例：生产数据库使用 PostgreSQL 16',
      title: 'Qoder 对照记忆',
      entity: 'Qoder 对照',
      predicate: '版本',
      kind: 'fact',
      keywords: ['qoder-comparison'],
      source: 'user',
    }),
  });
  await ctx.page.keyboard.press('Meta+K');
  const palette = ctx.page.getByPlaceholder('搜索文档、记忆、会话、功能、技能…');
  await palette.waitFor({ state: 'visible', timeout: 10000 });
  await palette.fill('知识库');
  await ctx.page.getByText('知识库', { exact: true }).first().click();
  const drawer = ctx.page.locator('.kb-drawer');
  await drawer.waitFor({ state: 'visible', timeout: 15000 });
  await drawer.getByText('项目记忆', { exact: true }).click();
  await drawer.getByText('Qoder 对照记忆').first().waitFor({ state: 'visible', timeout: 15000 });
  const text = await drawer.innerText();
  return { workspace, drawer, flags: youjiFlags(text), text };
}

async function snapshotQoder(ctx) {
  const { page } = await attachQoder();
  const before = qoderDataSignature();
  const text = await openQoderMemory(page);
  const screenshot = path.join(reportDir(ctx), 'Q-qoder-memory.png');
  await page.screenshot({ path: screenshot });
  const flags = qoderFlags(text);
  const result = {
    cdpUrl: QODER_CDP_URL,
    dbPath: QODER_DB,
    mdDir: QODER_MD_DIR,
    flags,
    signature: before,
    screenshot: path.relative(ROOT, screenshot),
  };
  fs.writeFileSync(
    path.join(reportDir(ctx), 'qoder-snapshot.json'),
    JSON.stringify(result, null, 2),
  );
  qoderSnapshotCache = result;
  return result;
}

async function snapshotYouji(ctx) {
  const { drawer, flags } = await openYoujiMemory(ctx);
  const screenshot = path.join(reportDir(ctx), 'Q-youji-memory.png');
  await ctx.page.screenshot({ path: screenshot });
  const result = {
    flags,
    screenshot: path.relative(ROOT, screenshot),
    drawerText: (await drawer.innerText()).slice(0, 1500),
  };
  fs.writeFileSync(
    path.join(reportDir(ctx), 'youji-snapshot.json'),
    JSON.stringify(result, null, 2),
  );
  youjiSnapshotCache = result;
  return result;
}

export const cases = [
  {
    id: 'Q1',
    name: 'Qoder 记忆界面只读快照',
    priority: 'P1',
    timeout: 60000,
    skip: qoderUnavailableReason,
    async run(ctx) {
      const snapshot = await snapshotQoder(ctx);
      assert.ok(snapshot.flags.hasMemory, 'Qoder 界面没有识别到“记忆”');
      assert.ok(
        snapshot.flags.localGlobal ||
          snapshot.flags.cloudMemory ||
          snapshot.flags.importMemory ||
          snapshot.flags.viewFiles,
        `Qoder 记忆界面关键项缺失：${JSON.stringify(snapshot.flags)}`,
      );
    },
  },
  {
    id: 'Q2',
    name: 'YOUJI 记忆界面快照',
    priority: 'P1',
    timeout: 60000,
    async run(ctx) {
      const snapshot = await snapshotYouji(ctx);
      assert.ok(snapshot.flags.hasMemory, 'YOUJI 没有打开项目记忆');
      assert.ok(snapshot.flags.corePanel, 'YOUJI 缺少内核统计行');
      assert.ok(snapshot.flags.quality, 'YOUJI 缺少质量分');
      assert.ok(snapshot.flags.sourceLevel, 'YOUJI 缺少来源等级');
    },
  },
  {
    id: 'Q3',
    name: 'Qoder × YOUJI 能力对照矩阵',
    priority: 'P1',
    timeout: 90000,
    skip: qoderUnavailableReason,
    async run(ctx) {
      const qoder = qoderSnapshotCache || (await snapshotQoder(ctx));
      await snapshotYouji(ctx);
      const youji = youjiSnapshotCache;
      const matrix = {
        generatedAt: new Date().toISOString(),
        qoder: { flags: qoder.flags, signature: qoder.signature },
        youji: { flags: youji.flags },
        comparison: {
          bothHaveMemorySurface: qoder.flags.hasMemory && youji.flags.hasMemory,
          qoderLocalGlobal: qoder.flags.localGlobal,
          qoderCloudMemory: qoder.flags.cloudMemory,
          youjiQuality: youji.flags.quality,
          youjiSourceLevel: youji.flags.sourceLevel,
          youjiShortTerm: youji.flags.shortTerm,
          youjiMirror: youji.flags.mirror,
          knownDeltas: [
            'Qoder 以本地/云端记忆文件为主，YOUJI 以 DB+revision+质量/时效为主',
            'Qoder 镜像平铺；YOUJI 按 tenant/user/agent/scope 分层',
            'Qoder 原生 vec0 512；YOUJI 可配 dim/model + VectorStore 接口',
          ],
        },
      };
      fs.writeFileSync(
        path.join(reportDir(ctx), 'comparison-matrix.json'),
        JSON.stringify(matrix, null, 2),
      );
      assert.equal(matrix.comparison.bothHaveMemorySurface, true, '两端记忆界面未对齐');
      assert.equal(matrix.comparison.youjiQuality, true, 'YOUJI 质量字段缺失');
      assert.equal(matrix.comparison.youjiSourceLevel, true, 'YOUJI 来源字段缺失');
      assert.ok(
        matrix.comparison.qoderLocalGlobal || matrix.comparison.qoderCloudMemory,
        'Qoder 本地/云端记忆入口缺失',
      );
    },
  },
  {
    id: 'Q4',
    name: 'Qoder 只读安全性：记忆数据哈希不变',
    priority: 'P0',
    timeout: 60000,
    skip: qoderUnavailableReason,
    async run(ctx) {
      const before = qoderDataSignature();
      await snapshotQoder(ctx);
      const after = qoderDataSignature();
      assert.deepEqual(after.counts, before.counts, 'Qoder 记忆表计数发生变化');
      assert.equal(after.mdCount, before.mdCount, 'Qoder Markdown 数量发生变化');
      assert.equal(after.mdHash, before.mdHash, 'Qoder Markdown 内容发生变化');
    },
  },
  {
    id: 'Q5',
    name: 'Qoder 记忆文件只读查看（可选）',
    priority: 'P2',
    timeout: 60000,
    skip: () =>
      process.env.QODER_E2E_VIEW_FILES === '1'
        ? qoderUnavailableReason()
        : '默认跳过：设置 QODER_E2E_VIEW_FILES=1 后只读查看记忆文件',
    async run(ctx) {
      const before = qoderDataSignature();
      const { page } = await attachQoder();
      await openQoderMemory(page);
      const clicked = await clickFirstText(page, [
        '查看云端记忆文件',
        '查看记忆文件',
        '查看',
      ]);
      assert.ok(clicked, '没有找到“查看记忆文件”入口');
      await page.waitForTimeout(800);
      const screenshot = path.join(reportDir(ctx), 'Q-qoder-memory-files.png');
      await page.screenshot({ path: screenshot });
      const after = qoderDataSignature();
      assert.deepEqual(after.counts, before.counts, '查看文件后 Qoder 记忆表发生变化');
      assert.equal(after.mdHash, before.mdHash, '查看文件后 Qoder Markdown 发生变化');
    },
  },
];
