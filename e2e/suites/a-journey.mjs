/* A. 用户旅程（P0 子集）：单轮问答、审批同意、停止打断、重启恢复。 */

import assert from 'node:assert/strict';
import fs from 'node:fs';

import { api } from '../lib/api.mjs';
import {
  approveOnce,
  waitApprovalCard,
  clickStop,
  composerDraft,
  openApp,
  openSessionByTitle,
  reloadApp,
  sendMessage,
  sessionTitles,
  typeDraft,
  waitText,
  waitVisibleList,
  waitDraftValue,
  maybeApprove,
} from '../lib/ui.mjs';

function uniqueTitle(prefix) {
  return `${prefix}-${Date.now().toString(36)}`;
}

async function ensureWorkspace(ctx) {
  if (!ctx.workspace) {
    ctx.workspace = await api.createWorkspace(ctx, 'E2E 工作区', [ctx.workspaceDir]);
  }
  return ctx.workspace;
}

async function prepareSession(ctx, title, options = {}) {
  const workspace = options.workspace ? await ensureWorkspace(ctx) : null;
  const session = await api.createSession(ctx, {
    title,
    permission_mode: options.mode || 'full',
    ...(workspace ? { workspace_id: workspace.id } : {}),
  });
  await openApp(ctx);
  await openSessionByTitle(ctx, title);
  return session;
}

async function latestRun(ctx, sessionId) {
  const runs = await ctx.request(`/api/sessions/${sessionId}/runs`);
  assert.ok(runs.length > 0, '会话没有运行');
  return runs[0];
}

export const cases = [
  {
    id: 'A1',
    name: '新建会话单轮问答',
    priority: 'P0',
    timeout: 60000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A1');
      const session = await prepareSession(ctx, title);
      ctx.stub.reset([{ type: 'text', content: 'E2E-A1-回答已生成' }]);
      await sendMessage(ctx, '请回答：这是一条自检消息');
      await waitText(ctx, 'E2E-A1-回答已生成');
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);
    },
  },
  {
    id: 'A2',
    name: '工具调用 + 审批同意',
    priority: 'P0',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A2');
      const session = await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      ctx.stub.reset([
        // 写操作才会触发审批（只读命令按策略自动放行）
        { type: 'tool_call', name: 'workspace_shell', arguments: { command: 'touch e2e-approval.txt && echo e2e-approved' } },
        { type: 'text', content: 'E2E-A2-完成' },
      ]);
      await sendMessage(ctx, '执行一次本地自检');
      await approveOnce(ctx);
      await waitText(ctx, 'E2E-A2-完成', 60000);
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);
      const history = await api.history(ctx, run.id);
      const outputs = history
        .filter((item) => item.kind === 'tool_result')
        .map((item) => String(item.payload?.content || ''))
        .join('\n');
      assert.ok(outputs.includes('e2e-approved'), `工具结果缺少标记：${outputs.slice(0, 200)}`);
      const markerPath = `${ctx.workspaceDir}/e2e-approval.txt`;
      assert.ok(
        (await import('node:fs')).existsSync(markerPath),
        `审批通过的命令没有真正执行（缺少 ${markerPath}）`,
      );
    },
  },

  {
    id: 'A11',
    name: '本机目录越界读取：弹审批，始终允许并落盘',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const outsideDir = `${ctx.baseDir}/outside-local`;
      fs.mkdirSync(outsideDir, { recursive: true });
      const target = `${outsideDir}/secret.txt`;
      fs.writeFileSync(target, 'LOCAL-SECRET-OK');
      const current = await ctx.request('/api/settings/local');
      await ctx.request('/api/settings/local', {
        method: 'PUT',
        body: JSON.stringify({
          ...current,
          enabled: true,
          mode: 'ask',
          roots: [
            { path: ctx.workspaceDir, read: true, write: false, upload: false },
          ],
          rules: [],
        }),
      });

      const title = uniqueTitle('E2E-A11');
      const session = await prepareSession(ctx, title, { mode: 'full' });
      ctx.stub.reset([
        { type: 'tool_call', name: 'local_read', arguments: { path: target } },
        { type: 'text', content: 'E2E-A11-完成' },
      ]);
      await sendMessage(ctx, '读取一个未授权目录中的文件');
      await waitApprovalCard(ctx);
      const actions = await ctx.page.locator('.approval-actions').innerText();
      assert.ok(
        actions.includes('允许并授权本任务目录'),
        `审批卡没有任务目录授权入口：${actions.slice(0, 200)}`,
      );
      assert.ok(
        actions.includes('始终允许此目录'),
        `审批卡没有始终允许入口：${actions.slice(0, 200)}`,
      );
      await ctx.page.getByText('始终允许此目录', { exact: true }).click();
      await waitText(ctx, 'E2E-A11-完成', 60000);
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);
      const history = await api.history(ctx, run.id);
      const outputs = history
        .filter((item) => item.kind === 'tool_result')
        .map((item) => String(item.payload?.content || ''))
        .join('\n');
      assert.ok(
        outputs.includes('LOCAL-SECRET-OK'),
        `授权后仍未读到文件：${outputs.slice(0, 200)}`,
      );
      const local = await ctx.request('/api/settings/local');
      const outsideReal = fs.realpathSync(outsideDir);
      const root = (local.roots || []).find(
        (item) => item.path === outsideReal,
      );
      assert.ok(root && root.read, '始终允许没有写入授权目录');
    },
  },

  {
    id: 'A12',
    name: '工作区文件夹自动授权：完全访问直接读取',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const target = `${ctx.workspaceDir}/workspace-note.txt`;
      fs.writeFileSync(target, 'WORKSPACE-OK');
      const title = uniqueTitle('E2E-A12');
      const session = await prepareSession(ctx, title, {
        workspace: true,
        mode: 'full',
      });
      ctx.stub.reset([
        { type: 'tool_call', name: 'local_read', arguments: { path: target } },
        { type: 'text', content: 'E2E-A12-完成' },
      ]);
      await sendMessage(ctx, '读取当前工作区里的文件');
      await waitText(ctx, 'E2E-A12-完成', 60000);
      assert.equal(
        await ctx.page.locator('.approval-approve').count(),
        0,
        '工作区内读取不应触发审批',
      );
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);
      const history = await api.history(ctx, run.id);
      const outputs = history
        .filter((item) => item.kind === 'tool_result')
        .map((item) => String(item.payload?.content || ''))
        .join('\n');
      assert.ok(
        outputs.includes('WORKSPACE-OK'),
        `工作区文件没有直接读取：${outputs.slice(0, 200)}`,
      );
    },
  },
  {
    id: 'A4',
    name: '长命令运行中停止（2 秒内取消）',
    priority: 'P0',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A4');
      const session = await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      ctx.stub.reset([
        { type: 'tool_call', name: 'workspace_shell', arguments: { command: 'sleep 30' } },
        { type: 'text', content: 'E2E-A4-不应出现' },
      ]);
      await sendMessage(ctx, '执行一个 30 秒的自检命令');
      await maybeApprove(ctx, 3000);
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['running'], 20000);
      const startedAt = await clickStop(ctx);
      await api.waitRun(ctx, run.id, ['cancelled'], 5000);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 3000, `停止耗时 ${elapsed}ms，超过 3 秒`);
    },
  },
  {
    id: 'A7',
    name: '草稿随会话切换保持 + 重启后会话恢复',
    priority: 'P0',
    timeout: 120000,
    async run(ctx) {
      const titles = [uniqueTitle('E2E-A7-一'), uniqueTitle('E2E-A7-二'), uniqueTitle('E2E-A7-三')];
      for (const title of titles) {
        await api.createSession(ctx, { title, permission_mode: 'full' });
      }
      await openApp(ctx);
      await openSessionByTitle(ctx, titles[0]);
      await typeDraft(ctx, '草稿一号');
      await openSessionByTitle(ctx, titles[1]);
      await typeDraft(ctx, '草稿二号');
      await openSessionByTitle(ctx, titles[0]);
      assert.equal(await waitDraftValue(ctx, '草稿一号'), '草稿一号', '切回后草稿未恢复');
      await openSessionByTitle(ctx, titles[1]);
      assert.equal(await waitDraftValue(ctx, '草稿二号'), '草稿二号', '第二个会话草稿未恢复');

      // 刷新页面：会话与保活列表仍在
      await reloadApp(ctx);
      const listed = await sessionTitles(ctx);
      for (const title of titles) {
        assert.ok(listed.some((item) => item.includes(title)), `刷新后会话丢失：${title}`);
      }
      const keepAlive = await ctx.page.evaluate(() =>
        JSON.parse(localStorage.getItem('ops-agent.session-keep-alive.v1') || '{"sessions":[]}').sessions.length,
      );
      assert.ok(keepAlive >= 2, `保活列表仅 ${keepAlive} 个`);

      // 重启后端：数据与会话仍可打开
      await ctx.restartBackend();
      await reloadApp(ctx);
      const afterRestart = await sessionTitles(ctx);
      for (const title of titles) {
        assert.ok(afterRestart.some((item) => item.includes(title)), `重启后会话丢失：${title}`);
      }
      await openSessionByTitle(ctx, titles[0]);
      await waitVisibleList(ctx);
    },
  },
];
