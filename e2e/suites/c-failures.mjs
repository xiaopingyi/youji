/* C. 失败注入：模型错误、运行中重启后端、恢复后可用性。
 *
 * 不依赖真实模型与外部主机（C3 需要一台密钥主机模拟长命令）。
 */

import assert from 'node:assert/strict';

import { api } from '../lib/api.mjs';
import { openApp, openSessionByTitle, waitVisibleList } from '../lib/ui.mjs';

function uniqueTitle(prefix) {
  return `${prefix}-${Date.now().toString(36)}`;
}

async function ensureHostTarget(ctx, alias) {
  const targets = await ctx.request('/api/settings/servers');
  if (targets.some((item) => item.alias === alias)) return;
  await ctx.request('/api/settings/servers', {
    method: 'POST',
    body: JSON.stringify({ alias, name: `E2E ${alias}`, auth_method: 'agent', compat_mode: 'native', enabled: true }),
  });
}

async function failingRun(ctx, errorStep) {
  const session = await api.createSession(ctx, { title: uniqueTitle('E2E-C'), permission_mode: 'full' });
  // SDK 会对 5xx/429 自动重试一次，脚本必须让重试也失败
  ctx.stub.reset([{ repeat: 4, ...errorStep }]);
  const run = await api.sendRun(ctx, session.id, '触发一次模型错误');
  const detail = await api.waitRun(ctx, run.id, ['succeeded', 'failed', 'cancelled'], 60000);
  return { session, run: detail };
}

export const cases = [
  {
    id: 'C1',
    name: '模型 5xx：运行失败且错误可读',
    priority: 'P0',
    timeout: 90000,
    async run(ctx) {
      const { run } = await failingRun(ctx, { type: 'error', status: 503, message: 'e2e upstream unavailable' });
      assert.equal(run.status, 'failed', `预期 failed，实际 ${run.status}`);
      assert.ok((run.error || '').length > 0, '缺少错误信息');
      assert.ok(/503|不可用|错误|失败|unavailable/i.test(run.error), `错误不可读：${run.error}`);
    },
  },
  {
    id: 'C2',
    name: '模型 429：运行失败且错误可读',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const { run } = await failingRun(ctx, { type: 'error', status: 429, message: 'e2e rate limited' });
      assert.equal(run.status, 'failed', `预期 failed，实际 ${run.status}`);
      assert.ok(/429|限流|rate|错误|失败/i.test(run.error || ''), `错误不可读：${run.error}`);
    },
  },
  {
    id: 'C3',
    name: '运行中重启后端：运行被标记中断，恢复后可用',
    priority: 'P0',
    timeout: 150000,
    skip: () => (process.env.E2E_HOST_KEY ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = process.env.E2E_HOST_KEY;
      await ensureHostTarget(ctx, host);
      const title = uniqueTitle('E2E-C3');
      const session = await api.createSession(ctx, { title, permission_mode: 'full' });
      ctx.stub.reset([
        { type: 'tool_call', name: 'run_shell', arguments: { host, command: 'sleep 20' } },
        { type: 'text', content: 'E2E-C3-不应出现' },
      ]);
      const run = await api.sendRun(ctx, session.id, '执行一个长命令');
      await api.waitRun(ctx, run.id, ['running'], 30000);

      await ctx.restartBackend();

      const interrupted = await api.waitRun(ctx, run.id, ['failed', 'cancelled'], 30000);
      assert.ok(
        /重启|中断|interrupt/i.test(interrupted.error || ''),
        `中断原因不明确：${interrupted.error}`,
      );

      // 恢复后能继续使用：新会话、正常回答
      await openApp(ctx);
      await openSessionByTitle(ctx, title);
      await waitVisibleList(ctx);
      ctx.stub.reset([{ type: 'text', content: 'E2E-C3-恢复可用' }]);
      const session2 = await api.createSession(ctx, { title: uniqueTitle('E2E-C3-恢复'), permission_mode: 'full' });
      const run2 = await api.sendRun(ctx, session2.id, '恢复后自检');
      const done = await api.waitRun(ctx, run2.id, ['succeeded', 'failed'], 60000);
      assert.equal(done.status, 'succeeded', done.error || '恢复后运行失败');
    },
  },
  {
    id: 'C7',
    name: '审批超时',
    priority: 'P2',
    skip: () => '审批 TTL 30 分钟，E2E 不适合等待',
    run: async () => {},
  },
  {
    id: 'C4',
    name: '数据库被占用',
    priority: 'P2',
    skip: () => '需要可控的 SQLite 写锁注入',
    run: async () => {},
  },
  {
    id: 'C5',
    name: '磁盘不足',
    priority: 'P2',
    skip: () => '需要独立的受限卷',
    run: async () => {},
  },
];
