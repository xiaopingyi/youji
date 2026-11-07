/* D. 并发与容量：并行运行、保活上限、反复切换的泄漏检查。 */

import assert from 'node:assert/strict';

import { api } from '../lib/api.mjs';
import { seedSession } from '../lib/seed.mjs';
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

async function counters(ctx) {
  const client = await ctx.page.context().newCDPSession(ctx.page);
  try {
    await client.send('HeapProfiler.collectGarbage');
    const dom = await client.send('Memory.getDOMCounters');
    const heap = await client.send('Runtime.getHeapUsage');
    return {
      nodes: dom.nodes,
      listeners: dom.jsEventListeners,
      heapMB: Math.round((heap.usedSize / 1048576) * 10) / 10,
    };
  } finally {
    await client.detach().catch(() => {});
  }
}

export const cases = [
  {
    id: 'D1',
    name: '三个运行并行执行互不串扰',
    priority: 'P1',
    timeout: 180000,
    skip: () => (process.env.E2E_HOST_KEY ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = process.env.E2E_HOST_KEY;
      await ensureHostTarget(ctx, host);
      const tags = ['d1a', 'd1b', 'd1c'];
      ctx.stub.setScripts(
        Object.fromEntries(
          tags.map((tag) => [
            tag,
            [
              { type: 'tool_call', name: 'run_shell', arguments: { host, command: `sleep 2; echo ${tag}-done` } },
              { type: 'text', content: `E2E-${tag}-完成` },
            ],
          ]),
        ),
      );
      const sessions = [];
      for (const tag of tags) {
        sessions.push(await api.createSession(ctx, { title: uniqueTitle(`E2E-${tag}`), permission_mode: 'full' }));
      }
      const runs = await Promise.all(
        sessions.map((session, index) => api.sendRun(ctx, session.id, `[[${tags[index]}]] 并行检查`)),
      );
      const finals = await Promise.all(
        runs.map((run) => api.waitRun(ctx, run.id, ['succeeded', 'failed'], 120000)),
      );
      finals.forEach((item, index) => {
        assert.equal(item.status, 'succeeded', `${tags[index]}：${item.error || '未成功'}`);
      });
      for (let index = 0; index < runs.length; index += 1) {
        const history = await api.history(ctx, runs[index].id);
        const output = history
          .filter((item) => item.kind === 'tool_result')
          .map((item) => String(item.payload.content || ''))
          .join('\n');
        assert.ok(output.includes(`${tags[index]}-done`), `${tags[index]} 输出缺失：${output.slice(0, 120)}`);
        for (const other of tags.filter((tag) => tag !== tags[index])) {
          assert.ok(!output.includes(`${other}-done`), `${tags[index]} 输出串扰 ${other}`);
        }
      }
    },
  },
  {
    id: 'D2',
    name: '保活上限 8：连开 10 个会话',
    priority: 'P1',
    timeout: 150000,
    async run(ctx) {
      const titles = [];
      for (let index = 0; index < 10; index += 1) {
        const title = uniqueTitle(`E2E-D2-${index}`);
        titles.push(title);
        await api.createSession(ctx, { title, permission_mode: 'full' });
      }
      await openApp(ctx);
      for (const title of titles) {
        await openSessionByTitle(ctx, title);
        await waitVisibleList(ctx);
      }
      const state = await ctx.page.evaluate(() => ({
        panes: document.querySelectorAll('.session-view').length,
        stored: JSON.parse(localStorage.getItem('ops-agent.session-keep-alive.v1') || '{"sessions":[]}').sessions.length,
      }));
      assert.ok(state.panes <= 8, `面板数 ${state.panes} 超过上限`);
      assert.equal(state.stored, 8, `保活列表 ${state.stored} 条`);
    },
  },
  {
    id: 'D5',
    name: '反复切换 20 次：节点与监听器不增长',
    priority: 'P1',
    timeout: 150000,
    async run(ctx) {
      const titles = [];
      for (let index = 0; index < 4; index += 1) {
        const title = uniqueTitle(`E2E-D5-${index}`);
        titles.push(title);
        await api.createSession(ctx, { title, permission_mode: 'full' });
      }
      await openApp(ctx);
      await openSessionByTitle(ctx, titles[0]);
      await waitVisibleList(ctx);
      const before = await counters(ctx);
      for (let index = 0; index < 20; index += 1) {
        await openSessionByTitle(ctx, titles[index % titles.length]);
      }
      const after = await counters(ctx);
      assert.ok(after.listeners - before.listeners < 60, `监听器增长 ${after.listeners - before.listeners}`);
      assert.ok(after.nodes - before.nodes < 1200, `节点增长 ${after.nodes - before.nodes}`);
    },
  },
  {
    id: 'D3',
    name: '320 条消息的长会话切换',
    priority: 'P1',
    timeout: 180000,
    async run(ctx) {
      const short = await api.createSession(ctx, {
        title: uniqueTitle('E2E-D3-short'),
        permission_mode: 'full',
      });
      const title = uniqueTitle('E2E-D3');
      await seedSession(ctx, { title, messages: 320 });

      await openApp(ctx);
      const coldStart = Date.now();
      await openSessionByTitle(ctx, title);
      await ctx.page
        .locator('.messages-flow .message-row')
        .first()
        .waitFor({ state: 'visible', timeout: 30000 });
      const cold = Date.now() - coldStart;
      assert.ok(cold < 8000, `长会话首次打开 ${cold}ms，超过 8s`);

      // Virtuoso 先按估算高度渲染一批，测量完成后再回收；等它稳定再断言
      await ctx.page.waitForTimeout(1200);
      const rows = await ctx.page.locator('.message-row').count();
      assert.ok(rows > 0, '长会话没有渲染任何消息');
      assert.ok(rows < 120, `渲染了 ${rows} 条消息，虚拟化未生效`);

      await openSessionByTitle(ctx, short.title);
      const warmStart = Date.now();
      await openSessionByTitle(ctx, title);
      await ctx.page
        .locator('.messages-flow .message-row')
        .first()
        .waitFor({ state: 'visible', timeout: 20000 });
      const warm = Date.now() - warmStart;
      assert.ok(warm < 4000, `再次切回长会话 ${warm}ms，超过 4s`);
    },
  },
  {
    id: 'D4',
    name: '5200 个事件的运行快照',
    priority: 'P1',
    timeout: 180000,
    async run(ctx) {
      const title = uniqueTitle('E2E-D4');
      const seeded = await seedSession(ctx, { title, events: 5200 });

      const started = Date.now();
      const snapshot = await ctx.request(`/api/sessions/${seeded.session_id}/snapshot`);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 6000, `快照耗时 ${elapsed}ms，超过 6s`);

      const history = snapshot.run_events[seeded.run_id] || [];
      assert.ok(history.length > 0, '快照里没有运行事件');
      // 连续思考快照只保留最新一条，否则前端要渲染 2600 段
      assert.ok(
        history.length < 3000,
        `快照返回 ${history.length} 条事件，思考快照未折叠`,
      );

      await openApp(ctx);
      const uiStart = Date.now();
      await openSessionByTitle(ctx, title);
      await ctx.page
        .locator('.inline-run-block')
        .first()
        .waitFor({ state: 'visible', timeout: 20000 });
      const uiElapsed = Date.now() - uiStart;
      assert.ok(uiElapsed < 8000, `大会话渲染 ${uiElapsed}ms，超过 8s`);
      const blocks = await ctx.page.locator('.inline-run-block').count();
      assert.equal(blocks, 1, `运行块数量 ${blocks}，预期 1`);
    },
  },
];
