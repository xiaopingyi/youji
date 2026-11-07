/* B. 主机场景：真实主机上的只读命令、持久会话、截断、超时、白名单与未知主机。
 *
 * 主机来自 e2e/config/hosts.env：
 *   E2E_HOST_KEY=xinjiapo        密钥/agent 认证，可读可写测试用
 *   E2E_HOST_JUMP=               跳板链（可选）
 * 未配置的场景会被标记 skipped（不等于通过）。
 */

import assert from 'node:assert/strict';

import { api } from '../lib/api.mjs';

function uniqueTitle(prefix) {
  return `${prefix}-${Date.now().toString(36)}`;
}

async function ensureHostTarget(ctx, alias) {
  const targets = await ctx.request('/api/settings/servers');
  if (targets.some((item) => item.alias === alias)) return;
  try {
    // 别名已在 ~/.ssh/config 中：只需要登记别名，ssh 会走本机配置
    await ctx.request('/api/settings/servers', {
      method: 'POST',
      body: JSON.stringify({
        alias,
        name: `E2E ${alias}`,
        auth_method: 'agent',
        compat_mode: 'native',
        enabled: true,
      }),
    });
  } catch (error) {
    if (!String(error.message).includes('409')) throw error;
  }
}

async function runScript(ctx, { title, steps, expect = 'succeeded', timeout = 90000 }) {
  const session = await api.createSession(ctx, { title, permission_mode: 'full' });
  ctx.stub.reset([...steps, { type: 'text', content: `E2E-${title}-完成` }]);
  const run = await api.sendRun(ctx, session.id, '执行主机自检');
  await api.waitRun(ctx, run.id, ['succeeded', 'failed', 'cancelled'], timeout);
  const history = await api.history(ctx, run.id);
  const detail = await api.getRun(ctx, run.id);
  const results = history
    .filter((item) => item.kind === 'tool_result')
    .map((item) => ({ ok: item.payload.ok, name: item.payload.name, content: String(item.payload.content || '') }));
  return { session, run: detail, results, history };
}

function keyHost(ctx) {
  return process.env.E2E_HOST_KEY || '';
}

export const cases = [
  {
    id: 'B1',
    name: '密钥主机：跨命令保持 cwd / 环境变量',
    priority: 'P0',
    timeout: 120000,
    skip: (ctx) => (keyHost(ctx) ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = keyHost(ctx);
      await ensureHostTarget(ctx, host);
      const { run, results } = await runScript(ctx, {
        title: uniqueTitle('E2E-B1'),
        steps: [
          { type: 'tool_call', name: 'run_shell', arguments: { host, command: 'export E2E_FLAG=1; cd /tmp; pwd' } },
          { type: 'tool_call', name: 'run_shell', arguments: { host, command: 'echo flag=$E2E_FLAG; pwd' } },
        ],
      });
      assert.equal(run.status, 'succeeded', run.error || '运行未成功');
      assert.equal(results.length, 2, `工具结果数量 ${results.length}`);
      assert.ok(results[0].content.includes('/tmp'), `第一条输出异常：${results[0].content.slice(0, 120)}`);
      assert.ok(results[1].content.includes('flag=1'), `环境变量未保持：${results[1].content.slice(0, 160)}`);
      assert.ok(results[1].content.includes('/tmp'), `目录未保持：${results[1].content.slice(0, 160)}`);
    },
  },
  {
    id: 'B9',
    name: '巨量输出按 max_output_chars 截断',
    priority: 'P1',
    timeout: 120000,
    skip: (ctx) => (keyHost(ctx) ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = keyHost(ctx);
      await ensureHostTarget(ctx, host);
      const { run, results } = await runScript(ctx, {
        title: uniqueTitle('E2E-B9'),
        steps: [
          {
            type: 'tool_call',
            name: 'run_shell',
            arguments: { host, command: 'seq 1 5000', max_output_chars: 1000 },
          },
        ],
      });
      assert.equal(run.status, 'succeeded', run.error || '运行未成功');
      const content = results[0]?.content || '';
      assert.ok(content.includes('输出已截断'), `缺少截断标记：${content.slice(-120)}`);
      assert.ok(content.length < 1600, `截断后仍然过长：${content.length}`);
    },
  },
  {
    id: 'B10',
    name: '命令超时后会话重建，后续命令可继续',
    priority: 'P1',
    timeout: 120000,
    skip: (ctx) => (keyHost(ctx) ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = keyHost(ctx);
      await ensureHostTarget(ctx, host);
      const { run, results } = await runScript(ctx, {
        title: uniqueTitle('E2E-B10'),
        steps: [
          {
            type: 'tool_call',
            name: 'run_shell',
            arguments: { host, command: 'echo before; sleep 30', timeout_seconds: 5 },
          },
          { type: 'tool_call', name: 'run_shell', arguments: { host, command: 'echo alive' } },
        ],
      });
      assert.equal(run.status, 'succeeded', run.error || '运行未成功');
      assert.ok(
        /超时|未结束|已终止/.test(results[0].content),
        `超时提示缺失：${results[0].content.slice(-160)}`,
      );
      assert.ok(results[0].content.includes('before'), '超时前输出缺失');
      assert.ok(results[1].content.includes('alive'), `超时后命令未恢复：${results[1].content.slice(0, 160)}`);
    },
  },
  {
    id: 'B13',
    name: 'run_command 只读白名单拒绝管道串联',
    priority: 'P1',
    timeout: 120000,
    skip: (ctx) => (keyHost(ctx) ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = keyHost(ctx);
      await ensureHostTarget(ctx, host);
      const { results } = await runScript(ctx, {
        title: uniqueTitle('E2E-B13'),
        steps: [
          { type: 'tool_call', name: 'run_command', arguments: { host, command: 'ls /tmp | head -1' } },
        ],
      });
      const content = results[0]?.content || '';
      assert.equal(results[0]?.ok, false, `管道命令未被拒绝：${content.slice(0, 160)}`);
      assert.ok(
        /管道|串联|白名单|不允许|拒绝/.test(content),
        `拒绝原因不明确：${content.slice(0, 200)}`,
      );
    },
  },
  {
    id: 'B6',
    name: '未知主机给出明确错误',
    priority: 'P0',
    timeout: 90000,
    async run(ctx) {
      const { results } = await runScript(ctx, {
        title: uniqueTitle('E2E-B6'),
        steps: [
          { type: 'tool_call', name: 'run_shell', arguments: { host: 'e2e-unknown-host', command: 'echo hi' } },
        ],
      });
      const content = results[0]?.content || '';
      assert.equal(results[0]?.ok, false, `未知主机未被拒绝：${content.slice(0, 160)}`);
      assert.ok(/授权|主机|不存在|白名单/.test(content), `错误信息不可读：${content.slice(0, 200)}`);
    },
  },

  {
    id: 'B15',
    name: '同一主机两个运行并发执行互不串扰',
    priority: 'P1',
    timeout: 150000,
    skip: (ctx) => (keyHost(ctx) ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = keyHost(ctx);
      await ensureHostTarget(ctx, host);
      ctx.stub.reset([]);
      ctx.stub.setScripts({
        'b15a': [
              { type: 'tool_call', name: 'run_shell', arguments: { host, command: 'sleep 2; echo marker-a' } },
              { type: 'text', content: 'E2E-B15-a-完成' },
            ],
        'b15b': [
          { type: 'tool_call', name: 'run_shell', arguments: { host, command: 'sleep 2; echo marker-b' } },
          { type: 'text', content: 'E2E-B15-b-完成' },
        ],
      });
      const sessionA = await api.createSession(ctx, { title: uniqueTitle('E2E-B15-a'), permission_mode: 'full' });
      const sessionB = await api.createSession(ctx, { title: uniqueTitle('E2E-B15-b'), permission_mode: 'full' });
      const [runA, runB] = await Promise.all([
        api.sendRun(ctx, sessionA.id, '[[b15a]] 并发检查 A'),
        api.sendRun(ctx, sessionB.id, '[[b15b]] 并发检查 B'),
      ]);
      const [finalA, finalB] = await Promise.all([
        api.waitRun(ctx, runA.id, ['succeeded', 'failed'], 90000),
        api.waitRun(ctx, runB.id, ['succeeded', 'failed'], 90000),
      ]);
      assert.equal(finalA.status, 'succeeded', finalA.error || 'A 未成功');
      assert.equal(finalB.status, 'succeeded', finalB.error || 'B 未成功');
      const historyA = await api.history(ctx, runA.id);
      const historyB = await api.history(ctx, runB.id);
      const outA = historyA.filter((i) => i.kind === 'tool_result').map((i) => String(i.payload.content || '')).join('\n');
      const outB = historyB.filter((i) => i.kind === 'tool_result').map((i) => String(i.payload.content || '')).join('\n');
      assert.ok(outA.includes('marker-a') && !outA.includes('marker-b'), `A 输出串扰：${outA.slice(0, 160)}`);
      assert.ok(outB.includes('marker-b') && !outB.includes('marker-a'), `B 输出串扰：${outB.slice(0, 160)}`);
    },
  },
  {
    id: 'B11',
    name: 'sudo 无 NOPASSWD 时给出可读结果',
    priority: 'P2',
    timeout: 90000,
    skip: (ctx) => (keyHost(ctx) ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = keyHost(ctx);
      await ensureHostTarget(ctx, host);
      const { run, results } = await runScript(ctx, {
        title: uniqueTitle('E2E-B11'),
        steps: [
          {
            type: 'tool_call',
            name: 'run_shell',
            arguments: { host, command: 'sudo -n true && echo sudo-ok || echo sudo-denied' },
          },
        ],
      });
      assert.equal(run.status, 'succeeded', run.error || '运行未成功');
      const content = results[0]?.content || '';
      assert.ok(/sudo-ok|sudo-denied/.test(content), `sudo 结果不可读：${content.slice(0, 160)}`);
    },
  },
  {
    id: 'B12',
    name: '二进制输出不破坏协议',
    priority: 'P2',
    timeout: 90000,
    skip: (ctx) => (keyHost(ctx) ? null : '未配置 E2E_HOST_KEY'),
    async run(ctx) {
      const host = keyHost(ctx);
      await ensureHostTarget(ctx, host);
      const { run, results } = await runScript(ctx, {
        title: uniqueTitle('E2E-B12'),
        steps: [
          { type: 'tool_call', name: 'run_shell', arguments: { host, command: 'head -c 300 /bin/ls' } },
        ],
      });
      assert.equal(run.status, 'succeeded', run.error || '运行未成功');
      assert.ok((results[0]?.content || '').length > 0, '二进制命令没有输出');
    },
  },
  {
    id: 'B2',
    name: '密码认证主机持久会话',
    priority: 'P1',
    skip: () => '未配置密码测试主机（避免在测试配置里保存口令）',
    run: async () => {},
  },
  {
    id: 'B3',
    name: '跳板链持久会话',
    priority: 'P1',
    skip: () => '未配置 E2E_HOST_JUMP',
    run: async () => {},
  },
  {
    id: 'B4',
    name: 'tssh 堡垒机持久会话',
    priority: 'P1',
    skip: () => '未配置 E2E_HOST_TSSH（开州账号当前锁定）',
    run: async () => {},
  },
  {
    id: 'B5',
    name: '常驻 Agent 端点执行',
    priority: 'P2',
    skip: () => '未注册 Agent 端点',
    run: async () => {},
  },
  {
    id: 'B7',
    name: '错误凭据给出明确提示',
    priority: 'P1',
    skip: () => '需要专用错误凭据主机',
    run: async () => {},
  },
  {
    id: 'B8',
    name: '主机密钥变化被拒绝',
    priority: 'P1',
    skip: () => '需要专用主机密钥变更测试环境',
    run: async () => {},
  },
];
