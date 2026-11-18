/* 真实模型主路径验收（一次性/可重复）：问答流式 → 审批+远程执行 → 停止 → 重启恢复。
 *
 * 模型渠道：复用 dev 实例（~/.ops-agent-dev）里配置的【公司】基元律动 provider，
 * 密钥用该实例的 settings.key 在内存解密，不落盘、不打印；后端数据目录完全隔离。
 * 远程主机：e2e/config/hosts.env 的 E2E_HOST_KEY（默认 xinjiapo，只读+临时文件）。
 *
 * 运行：node e2e/real-acceptance.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { api } from './lib/api.mjs';
import { NODE_ROOT, startHarness } from './lib/harness.mjs';
import { runCases } from './lib/report.mjs';
import {
  clickStop,
  maybeApprove,
  openApp,
  openSessionByTitle,
  reloadApp,
  sendMessage,
  waitApprovalCard,
  waitText,
} from './lib/ui.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEV_DIR = path.join(os.homedir(), '.ops-agent-dev');
const PROVIDER_ID = '9b8c7ced-4d12-4e11-b9d2-40a7ffbb7941'; // 【公司】基元律动
const BASE_URL = 'https://tokenrhythm.studio/v1';
const MODEL = process.env.E2E_REAL_MODEL || 'deepseek-v4.1-flash-1017';
const HOST = process.env.E2E_HOST_KEY || 'xinjiapo';

function readSettingsKey(file) {
  const decoded = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  if (decoded.length !== 32) throw new Error(`settings.key 长度非法：${file}`);
  return decoded;
}

function decryptSecret(payload, key) {
  const raw = Buffer.from(payload, 'base64');
  if (raw.length < 29) throw new Error('密文格式非法');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

function loadProviderKey() {
  const Database = createRequire(`${NODE_ROOT}/package.json`)('better-sqlite3');
  const db = new Database(path.join(DEV_DIR, 'ops-agent.db'), {
    readonly: true,
    fileMustExist: true,
  });
  const row = db
    .prepare('SELECT api_key_ciphertext FROM model_providers WHERE id = ?')
    .get(PROVIDER_ID);
  db.close();
  if (!row?.api_key_ciphertext) throw new Error('dev 库里没有该 provider 的密钥');
  const candidates = [
    path.join(DEV_DIR, 'settings.key'),
    path.join(os.homedir(), '.ops-agent', 'settings.key'),
  ];
  for (const file of candidates) {
    try {
      return decryptSecret(row.api_key_ciphertext, readSettingsKey(file));
    } catch {
      // 换下一个候选密钥
    }
  }
  throw new Error('无法用本地 settings.key 解密 provider 密钥');
}

function uniqueTitle(prefix) {
  return `${prefix}-${Date.now().toString(36)}`;
}

async function latestRun(ctx, sessionId) {
  const runs = await api.listRuns(ctx, sessionId);
  assert.ok(runs.length > 0, '会话没有运行');
  return runs[0];
}

async function prepareSession(ctx, title) {
  if (!ctx.workspace) {
    ctx.workspace = await api.createWorkspace(ctx, '真实验收工作区', [ctx.workspaceDir]);
  }
  const session = await api.createSession(ctx, {
    title,
    permission_mode: 'auto',
    workspace_id: ctx.workspace.id,
  });
  await openApp(ctx);
  await openSessionByTitle(ctx, title);
  return session;
}

async function ensureHost(ctx) {
  const targets = await ctx.request('/api/settings/servers');
  if (targets.some((item) => item.alias === HOST)) return;
  await ctx.request('/api/settings/servers', {
    method: 'POST',
    body: JSON.stringify({
      alias: HOST,
      name: `真实验收 ${HOST}`,
      auth_method: 'agent',
      compat_mode: 'native',
      enabled: true,
    }),
  });
}

async function shot(ctx, name) {
  const file = path.join(HERE, 'reports', ctx.runId, `${name}.png`);
  try {
    await ctx.page.screenshot({ path: file });
  } catch {
    // 截图失败不影响验收结论
  }
}

// history 接口刻意剔除瞬态 assistant_delta；SSE 从 seq 0 回放全量事件，终态后自动关闭
async function replayEventKinds(ctx, runId) {
  const response = await fetch(`${ctx.api.base}/api/runs/${runId}/events?after=0`, {
    headers: { Authorization: `Bearer ${ctx.token}` },
  });
  assert.ok(response.ok, `SSE 回放失败：HTTP ${response.status}`);
  const text = await response.text();
  return [...text.matchAll(/^event: (.+)$/gm)].map((match) => match[1]);
}

const cases = [
  {
    id: 'R1',
    name: '真实模型问答：流式输出并成功结束',
    priority: 'P0',
    timeout: 240000,
    async run(ctx) {
      const session = await prepareSession(ctx, uniqueTitle('REAL-R1'));
      await sendMessage(ctx, '请用一句话回答：1+1 等于几？回答中必须包含标记 REAL-R1-OK。');
      await waitText(ctx, 'REAL-R1-OK', 150000);
      const run = await latestRun(ctx, session.id);
      const done = await api.waitRun(ctx, run.id, ['succeeded'], 120000);
      assert.equal(done.status, 'succeeded', done.error || '问答运行未成功');
      const kinds = await replayEventKinds(ctx, run.id);
      assert.ok(kinds.includes('assistant_delta'), `SSE 回放没有 assistant_delta，流式输出未生效：${[...new Set(kinds)].join(',')}`);
      await shot(ctx, 'R1-answer');
    },
  },
  {
    id: 'R2',
    name: '真实模型工具调用：审批同意 + 远程写读删 + 临时文件清理',
    priority: 'P0',
    timeout: 360000,
    async run(ctx) {
      await ensureHost(ctx);
      const session = await prepareSession(ctx, uniqueTitle('REAL-R2'));
      const markerFile = `/tmp/real-accept-r2-${ctx.runId}`;
      // auto 模式不提供 run_shell（仅 full 模式）；远程写文件 remote_file_write 必走审批
      await sendMessage(
        ctx,
        `请调用 remote_file_write 工具在主机 ${HOST} 上写入文件 ${markerFile}，内容为 REAL-R2-OK 。这是写操作，需要我在界面审批。写入成功后再用 remote_file_read 读回该文件，把内容告诉我。`,
      );
      await waitApprovalCard(ctx, 150000);
      await ctx.page.locator('.approval-approve').first().click();
      const run = await latestRun(ctx, session.id);
      const done = await api.waitRun(ctx, run.id, ['succeeded'], 240000);
      assert.equal(done.status, 'succeeded', done.error || '远程执行运行未成功');
      const history = await api.history(ctx, run.id);
      const outputs = history
        .filter((item) => item.kind === 'tool_result')
        .map((item) => String(item.payload?.content || ''))
        .join('\n');
      assert.ok(outputs.includes('REAL-R2-OK'), `远程输出缺少标记：${outputs.slice(0, 300)}`);
      await shot(ctx, 'R2-remote');

      // 清理远程临时文件（删除同样走审批）
      await sendMessage(ctx, `请调用 remote_file_delete 工具删除主机 ${HOST} 上的 ${markerFile}，清理刚才的临时文件，删完告诉我。`);
      await waitApprovalCard(ctx, 150000);
      await ctx.page.locator('.approval-approve').first().click();
      const cleanRun = await latestRun(ctx, session.id);
      const cleaned = await api.waitRun(ctx, cleanRun.id, ['succeeded'], 180000);
      assert.equal(cleaned.status, 'succeeded', cleaned.error || '清理运行未成功');
    },
  },
  {
    id: 'R3',
    name: '真实模型长命令运行中停止：3 秒内取消且杀掉在途进程',
    priority: 'P0',
    timeout: 300000,
    async run(ctx) {
      const session = await prepareSession(ctx, uniqueTitle('REAL-R3'));
      await sendMessage(ctx, '请调用 workspace_shell 工具执行命令：sleep 30 。不要做其他事。');
      await maybeApprove(ctx, 3000);
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['running'], 120000);
      // 等工具真正开始执行（出现 tool_call 后再起算）
      const deadline = Date.now() + 90000;
      let toolStarted = false;
      while (Date.now() < deadline) {
        const history = await api.history(ctx, run.id);
        if (history.some((item) => item.kind === 'tool_call')) { toolStarted = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      assert.ok(toolStarted, '模型未发起工具调用，无法验收停止');
      const startedAt = await clickStop(ctx);
      const cancelled = await api.waitRun(ctx, run.id, ['cancelled'], 8000);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 3000, `停止耗时 ${elapsed}ms，超过 3 秒`);
      assert.equal(cancelled.status, 'cancelled');
      await shot(ctx, 'R3-cancelled');
      // 在途 sleep 应已被杀掉
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const leftover = execFileSync('/bin/bash', ['-c', 'pgrep -fl "sleep 30" || true'], { encoding: 'utf8' }).trim();
      assert.ok(!leftover, `停止后仍有在途进程：${leftover}`);
    },
  },
  {
    id: 'R4',
    name: '真实模型运行中重启后端： orphan 标记中断，恢复后可继续问答',
    priority: 'P0',
    timeout: 300000,
    async run(ctx) {
      const title = uniqueTitle('REAL-R4');
      const session = await prepareSession(ctx, title);
      await sendMessage(ctx, '请调用 workspace_shell 工具执行命令：sleep 30 。不要做其他事。');
      await maybeApprove(ctx, 3000);
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['running'], 120000);
      await ctx.restartBackend();
      const orphan = await api.waitRun(ctx, run.id, ['failed'], 30000);
      assert.ok(
        String(orphan.error || '').includes('服务重启') || String(orphan.error || '').includes('中断'),
        `中断原因不可读：${orphan.error}`,
      );
      await reloadApp(ctx);
      await openSessionByTitle(ctx, title);
      await sendMessage(ctx, '重启后自检：请用一句话回答包含标记 REAL-R4-OK。');
      await waitText(ctx, 'REAL-R4-OK', 150000);
      const run2 = await latestRun(ctx, session.id);
      const done = await api.waitRun(ctx, run2.id, ['succeeded'], 120000);
      assert.equal(done.status, 'succeeded', done.error || '重启后问答未成功');
      await shot(ctx, 'R4-recovered');
    },
  },
];

const apiKey = loadProviderKey();
assert.ok(apiKey, '未能从 dev 实例解密【公司】基元律动密钥');
process.env.E2E_BASE_URL = BASE_URL;
process.env.E2E_API_KEY = apiKey;
process.env.E2E_MODEL = MODEL;

// 先确认渠道可达（不打印密钥）
const probe = await fetch(`${BASE_URL}/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
assert.ok(probe.ok, `模型渠道不可达：HTTP ${probe.status}`);
console.log(`[real] 渠道可达，模型 ${MODEL}`);

const ctx = await startHarness({ realModel: true });
try {
  await runCases(ctx, cases);
} finally {
  await ctx.cleanup();
}