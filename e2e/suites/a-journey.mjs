/* A. 用户旅程（P0 子集）：单轮问答、审批同意、停止打断、重启恢复。 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
        // AI 风险审查可能重试并消耗模型步骤，多备几段同标记文本保持用例确定性。
        { type: 'text', content: 'E2E-A2-完成' },
        { type: 'text', content: 'E2E-A2-完成' },
        { type: 'text', content: 'E2E-A2-完成' },
        { type: 'text', content: 'E2E-A2-完成' },
        { type: 'text', content: 'E2E-A2-完成' },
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
        // AI 风险审查可能重试并消耗模型步骤，多备几段同标记文本保持用例确定性。
        { type: 'text', content: 'E2E-A11-完成' },
        { type: 'text', content: 'E2E-A11-完成' },
        { type: 'text', content: 'E2E-A11-完成' },
        { type: 'text', content: 'E2E-A11-完成' },
        { type: 'text', content: 'E2E-A11-完成' },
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
    id: 'A14',
    name: '只读网页读取：web_fetch 不触发审批',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A14');
      const session = await prepareSession(ctx, title, { mode: 'auto' });
      let outputs = '';
      for (let attempt = 0; attempt < 2; attempt += 1) {
        ctx.stub.reset([
          {
            type: 'tool_call',
            name: 'web_fetch',
            arguments: { url: 'https://example.com/' },
          },
          { type: 'text', content: 'E2E-A14-完成' },
        ]);
        await sendMessage(ctx, attempt === 0 ? '读取一个公开网页' : '再读取一次公开网页');
        await waitText(ctx, 'E2E-A14-完成', 60000);
        assert.equal(
          await ctx.page.locator('.approval-approve').count(),
          0,
          '只读网页读取不应触发审批',
        );
        const run = await latestRun(ctx, session.id);
        await api.waitRun(ctx, run.id, ['succeeded'], 30000);
        const history = await api.history(ctx, run.id);
        outputs = history
          .filter((item) => item.kind === 'tool_result')
          .map((item) => String(item.payload?.content || ''))
          .join('\n');
        if (outputs.includes('Example Domain')) break;
      }
      assert.ok(
        outputs.includes('Example Domain'),
        `web_fetch 没有返回网页正文：${outputs.slice(0, 200)}`,
      );
    },
  },

  {
    id: 'A15',
    name: '审批过期后原地重新发起，不需要停止任务',
    priority: 'P1',
    timeout: 120000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A15');
      const session = await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      ctx.stub.reset([
        {
          type: 'tool_call',
          name: 'workspace_shell',
          arguments: { command: 'touch e2e-reopened.txt && echo e2e-reopened' },
        },
        // AI 风险审查可能重试并消耗模型步骤，多备几段同标记文本保持用例确定性。
        { type: 'text', content: 'E2E-A15-完成' },
        { type: 'text', content: 'E2E-A15-完成' },
        { type: 'text', content: 'E2E-A15-完成' },
        { type: 'text', content: 'E2E-A15-完成' },
        { type: 'text', content: 'E2E-A15-完成' },
        { type: 'text', content: 'E2E-A15-完成' },
      ]);
      await sendMessage(ctx, '执行一次审批过期自检');
      await waitApprovalCard(ctx);
      const run = await latestRun(ctx, session.id);
      const [approval] = await ctx.request(`/api/runs/${run.id}/approvals`);
      assert.ok(approval?.id, '没有拿到待审批记录');

      // 模拟 30 分钟 TTL 到期：审批与事件里的有效期都改成过去时间。
      const dbPath = path.join(ctx.dataDir, 'ops-agent.db');
      execFileSync('sqlite3', [
        dbPath,
        `UPDATE approvals SET status='expired', expires_at='2020-01-01 00:00:00' WHERE id='${approval.id}';`,
      ]);
      execFileSync('sqlite3', [
        dbPath,
        `UPDATE run_events SET payload=json_set(payload, '$.expires_at', '2020-01-01T00:00:00.000Z') WHERE run_id='${run.id}' AND kind='approval_required' AND json_extract(payload, '$.approval_id')='${approval.id}';`,
      ]);

      await reloadApp(ctx);
      await openSessionByTitle(ctx, title);
      const reopen = ctx.page.getByRole('button', { name: '重新发起审批' }).first();
      await reopen.waitFor({ state: 'visible', timeout: 20000 });
      await reopen.click();

      let reopened = null;
      for (let index = 0; index < 40; index += 1) {
        const list = await ctx.request(`/api/runs/${run.id}/approvals`);
        if (list[0]?.status === 'pending' && Date.parse(list[0].expires_at) > Date.now()) {
          reopened = list[0];
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.ok(reopened, '重新发起后审批没有回到 pending');
      assert.equal((await ctx.request(`/api/runs/${run.id}`)).status, 'waiting_approval');

      await ctx.page.locator('.approval-approve').first().waitFor({ state: 'visible', timeout: 20000 });
      await ctx.page.locator('.approval-approve').first().click();
      await waitText(ctx, 'E2E-A15-完成', 60000);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);
      const history = await api.history(ctx, run.id);
      const outputs = history
        .filter((item) => item.kind === 'tool_result')
        .map((item) => String(item.payload?.content || ''))
        .join('\n');
      assert.ok(outputs.includes('e2e-reopened'), `重新发起后的审批没有执行：${outputs.slice(0, 200)}`);
      assert.ok(
        fs.existsSync(path.join(ctx.workspaceDir, 'e2e-reopened.txt')),
        '重新发起后的命令没有真正执行',
      );
    },
  },

  {
    id: 'A16',
    name: '停止后继续：保留已执行步骤与未执行审批',
    priority: 'P1',
    timeout: 120000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A16');
      const session = await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      ctx.stub.reset([
        { type: 'tool_call', name: 'web_fetch', arguments: { url: 'https://example.com/' } },
        {
          type: 'tool_call',
          name: 'workspace_shell',
          arguments: { command: 'touch e2e-a16-gated.txt' },
        },
        { type: 'text', content: 'E2E-A16-REVIEW' },
        { type: 'text', content: 'E2E-A16-REVIEW' },
      ]);
      await sendMessage(ctx, '先读取网页，再写一个文件');
      await waitApprovalCard(ctx);
      const first = await latestRun(ctx, session.id);

      await clickStop(ctx);
      await api.waitRun(ctx, first.id, ['cancelled'], 10000);
      const [stopped] = await ctx.request(`/api/runs/${first.id}/approvals`);
      assert.equal(stopped?.status, 'rejected', '停止后待审批应被作废');
      assert.equal(stopped?.decided_by, 'system:stop');
      await ctx.page
        .locator('.approval-approve')
        .first()
        .waitFor({ state: 'hidden', timeout: 10000 });
      assert.equal(
        await ctx.page.locator('.approval-approve').count(),
        0,
        '停止后不应还能批准',
      );

      ctx.stub.reset([{ type: 'text', content: 'E2E-A16-继续完成' }]);
      const before = ctx.stub.state.requests.length;
      await sendMessage(ctx, '继续完成任务，不要重复已经完成的检查');
      await waitText(ctx, 'E2E-A16-继续完成', 60000);
      const second = await latestRun(ctx, session.id);
      await api.waitRun(ctx, second.id, ['succeeded'], 30000);

      const history = await api.history(ctx, second.id);
      assert.equal(
        history.filter((event) => event.kind === 'tool_call').length,
        0,
        '继续运行不应重复调用工具',
      );
      const continued = ctx.stub.state.requests
        .slice(before)
        .find((item) => item.step === 'text');
      assert.ok(continued, '继续运行没有请求模型');
      const toolContext = (continued.toolMessages || []).join('\n');
      assert.ok(
        toolContext.includes('Example Domain'),
        `继续上下文缺少已完成的工具结果：${toolContext.slice(0, 200)}`,
      );
      assert.ok(
        toolContext.includes('未执行'),
        `继续上下文缺少未执行标记：${toolContext.slice(0, 200)}`,
      );
    },
  },

  {
    id: 'A17',
    name: '过长的用户消息默认折叠，可展开/收起',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A17');
      const session = await prepareSession(ctx, title);
      const longText = Array.from(
        { length: 24 },
        (_, index) => `第 ${index + 1} 行：这是一段用于验证长消息折叠的内容。`,
      ).join('\n');
      ctx.stub.reset([{ type: 'text', content: 'E2E-A17-完成' }]);
      await sendMessage(ctx, longText);
      await waitText(ctx, 'E2E-A17-完成', 60000);
      const scope = ctx.page.locator('.session-view:not(.is-hidden)');
      const bubble = scope.locator('.message-row.user .message-content').last();
      await bubble.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(
        await scope.locator('.message-row.user .message-content.is-clamped').count(),
        1,
        '长消息没有默认折叠',
      );
      const toggle = scope.locator('.message-expand').last();
      await toggle.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await toggle.innerText(), '展开全文');
      const collapsedHeight = await bubble.evaluate(
        (element) => element.getBoundingClientRect().height,
      );
      await toggle.click();
      await ctx.page.waitForTimeout(200);
      assert.equal(await toggle.innerText(), '收起');
      const expandedHeight = await bubble.evaluate(
        (element) => element.getBoundingClientRect().height,
      );
      assert.ok(
        expandedHeight > collapsedHeight + 40,
        `展开后高度没有变化：${collapsedHeight} -> ${expandedHeight}`,
      );
      const [bubbleTop, viewportTop] = await Promise.all([
        bubble.evaluate((element) => element.getBoundingClientRect().top),
        scope
          .locator('.messages-scroll')
          .evaluate((element) => element.getBoundingClientRect().top),
      ]);
      assert.ok(
        bubbleTop >= viewportTop - 8,
        `展开后消息开头被滚出视口：${bubbleTop} < ${viewportTop}`,
      );
      await toggle.click();
      await ctx.page.waitForTimeout(200);
      assert.equal(
        await scope.locator('.message-row.user .message-content.is-clamped').count(),
        1,
        '收起后没有恢复折叠',
      );
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);
    },
  },

  {
    id: 'A18',
    name: '长命令执行中的摘要保持单行对齐',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A18');
      const session = await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      const padding = 'x'.repeat(500);
      ctx.stub.reset([
        {
          type: 'tool_call',
          name: 'workspace_shell',
          arguments: { command: `sleep 20; echo ${padding}` },
        },
        { type: 'text', content: 'E2E-A18-完成' },
      ]);
      await sendMessage(ctx, '执行一个参数很长的命令');
      await maybeApprove(ctx, 5000);
      // 重新载入会话，让运行从接口带回 started_at，摘要才会显示实时时长。
      await reloadApp(ctx);
      await openSessionByTitle(ctx, title);
      const scope = ctx.page.locator('.session-view:not(.is-hidden)');
      const header = scope.locator('.inline-run-header').last();
      await header.waitFor({ state: 'visible', timeout: 20000 });
      if ((await header.getAttribute('aria-expanded')) === 'true') await header.click();
      const detail = scope.locator('.inline-run-active-detail').last();
      await detail.waitFor({ state: 'visible', timeout: 20000 });
      await scope.locator('.inline-run-title small').last().waitFor({ state: 'visible', timeout: 20000 });
      await ctx.page.waitForTimeout(600);

      const metrics = await header.evaluate((element) => {
        const title = element.querySelector('.inline-run-title');
        const detailNode = element.querySelector('.inline-run-active-detail');
        const elapsed = element.querySelector('.inline-run-title small');
        return {
          headerScroll: element.scrollWidth,
          headerClient: element.clientWidth,
          titleScroll: title ? title.scrollWidth : 0,
          titleClient: title ? title.clientWidth : 0,
          detailRight: detailNode ? detailNode.getBoundingClientRect().right : 0,
          elapsedLeft: elapsed ? elapsed.getBoundingClientRect().left : 0,
          elapsedHeight: elapsed ? elapsed.getBoundingClientRect().height : 0,
        };
      });
      assert.ok(
        metrics.headerScroll <= metrics.headerClient + 1,
        `摘要行横向溢出：${metrics.headerScroll} > ${metrics.headerClient}`,
      );
      assert.ok(
        metrics.titleScroll <= metrics.titleClient + 1,
        `标题区横向溢出：${metrics.titleScroll} > ${metrics.titleClient}`,
      );
      assert.ok(
        metrics.elapsedHeight > 0 && metrics.elapsedHeight <= 22,
        `时长换行了：${metrics.elapsedHeight}`,
      );
      assert.ok(
        metrics.elapsedLeft >= metrics.detailRight - 1,
        `时长与命令重叠：${metrics.elapsedLeft} < ${metrics.detailRight}`,
      );

      const run = await latestRun(ctx, session.id);
      await clickStop(ctx);
      await api.waitRun(ctx, run.id, ['cancelled'], 10000);
    },
  },

  {
    id: 'A19',
    name: '项目记忆自动召回：不调工具也能给出答案',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A19');
      const session = await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      const workspaceId = ctx.workspace.id;
      await ctx.request(`/api/workspaces/${workspaceId}/memories`, {
        method: 'POST',
        body: JSON.stringify({
          value: 'MDC 的 FlareSolverr 地址在 设置 → 元数据 → metadata.flaresolverr，填 http://192.168.1.226:8191',
          title: 'MDC FlareSolverr 配置位置',
          entity: 'NAS MDC',
          predicate: 'FlareSolverr 配置',
          kind: 'fact',
          environment_alias: 'nas',
          usage_scenario: ['MDC 刮削 403 或提示未配置 FlareSolverr'],
          keywords: ['mdc', 'flaresolverr', '8191', '刮削'],
          source: 'user',
        }),
      });
      ctx.stub.reset([{ type: 'text', content: 'E2E-A19-按项目记忆回答' }]);
      const before = ctx.stub.state.requests.length;
      await sendMessage(ctx, 'MDC 的 FlareSolverr 在哪里配置？');
      await waitText(ctx, 'E2E-A19-按项目记忆回答', 60000);
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);
      const continued = ctx.stub.state.requests.slice(before)[0];
      assert.ok(continued, '没有请求模型');
      assert.ok(
        String(continued.systems || '').includes('相关记忆（自动召回）'),
        '系统提示里没有自动召回附件',
      );
      assert.ok(
        String(continued.systems || '').includes('FlareSolverr 配置位置') ||
          String(continued.systems || '').includes('metadata.flaresolverr'),
        `自动召回没有带上记忆内容：${String(continued.systems || '').slice(0, 300)}`,
      );
      assert.equal(
        (await api.history(ctx, run.id)).filter((event) => event.kind === 'tool_call').length,
        0,
        '自动召回场景不应依赖模型主动调用检索工具',
      );
      const list = await ctx.request(`/api/workspaces/${workspaceId}/memories?include_global=true`);
      const hit = list.items.find((item) => item.title === 'MDC FlareSolverr 配置位置');
      assert.ok(hit?.last_used_at, '召回后没有记录 last_used_at');
    },
  },

  {
    id: 'A20',
    name: '记忆管理面板：分类、关键词、搜索与编辑',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A20');
      const uniqueKeyword = `a20-${Date.now().toString(36)}`;
      await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      const workspaceId = ctx.workspace.id;
      await ctx.request(`/api/workspaces/${workspaceId}/memories`, {
        method: 'POST',
        body: JSON.stringify({
          value: 'MDC 的 FlareSolverr 地址在 metadata.flaresolverr',
          title: 'MDC FlareSolverr 配置位置',
          entity: 'NAS MDC',
          predicate: 'FlareSolverr',
          kind: 'fact',
          keywords: ['mdc', 'flaresolverr', uniqueKeyword],
          usage_scenario: ['MDC 刮削失败'],
          source: 'user',
        }),
      });
      await ctx.page.keyboard.press('Meta+K');
      const paletteInput = ctx.page.getByPlaceholder('搜索文档、记忆、会话、功能、技能…');
      await paletteInput.waitFor({ state: 'visible', timeout: 10000 });
      await paletteInput.fill('知识库');
      await ctx.page.getByText('知识库', { exact: true }).first().click();
      const drawer = ctx.page.locator('.kb-drawer');
      await drawer.waitFor({ state: 'visible', timeout: 15000 });
      await drawer.getByText('项目记忆', { exact: true }).click();
      await drawer.getByText('MDC FlareSolverr 配置位置').first().waitFor({
        state: 'visible',
        timeout: 15000,
      });
      const card = drawer.locator('.kb-card--memory').first();
      const cardText = await card.innerText();
      assert.ok(cardText.includes(uniqueKeyword), '记忆卡片没有展示关键词');
      assert.ok(cardText.includes('质量'), '记忆卡片没有展示质量分');
      assert.ok(cardText.includes('用户确认'), '记忆卡片没有展示来源等级');

      const longTerm = await ctx.request(
        `/api/workspaces/${workspaceId}/memories/long-term`,
      );
      const coreItem = longTerm.items.find(
        (item) => item.title === 'MDC FlareSolverr 配置位置',
      );
      assert.ok(coreItem, 'memory core 长期记忆接口没有返回条目');
      assert.equal(coreItem.source_level, 'user_confirmed', '来源等级不正确');
      assert.ok(Number(coreItem.quality_score) > 0, '质量分缺失');
      const stats = await ctx.request(`/api/workspaces/${workspaceId}/memories/stats`);
      assert.ok(stats.stats.longTermActive >= 1, 'memory core 统计不正确');
      const search = drawer.getByPlaceholder('搜索标题/对象/正文/关键词');
      await search.fill(uniqueKeyword);
      let filteredCards = 0;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        filteredCards = await drawer.locator('.kb-card--memory').count();
        if (filteredCards === 1) break;
        await ctx.page.waitForTimeout(100);
      }
      assert.equal(
        filteredCards,
        1,
        `关键词搜索没有命中记忆: ${JSON.stringify(await drawer.locator('.kb-card--memory').allInnerTexts())}`,
      );
      await drawer.getByRole('button', { name: '编辑' }).first().click();
      const modal = ctx.page.locator('.ant-modal').filter({ hasText: '编辑项目记忆' });
      await modal.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(
        await modal.getByPlaceholder('例如：NAS 上 MDC 的 FlareSolverr 配置位置').inputValue(),
        'MDC FlareSolverr 配置位置',
      );
      const editor = modal.getByPlaceholder(
        '例如：生产数据库是 PG16，连接串走内网 172.17.0.2:5432',
      );
      await editor.fill('MDC 的 FlareSolverr 地址在 metadata.flaresolverr（E2E 已更新）');
      await modal.getByRole('button', { name: '写入记忆' }).click();
      await modal.waitFor({ state: 'hidden', timeout: 10000 });

      const after = await ctx.request(`/api/workspaces/${workspaceId}/memories`);
      const updated = after.items.find(
        (item) => item.title === 'MDC FlareSolverr 配置位置',
      );
      assert.ok(updated, '编辑后没有找到记忆');
      assert.ok(
        String(updated.content).includes('E2E 已更新'),
        '编辑没有生成新内容',
      );
      assert.ok(Number(updated.revision_no ?? 0) >= 2, '编辑没有生成新版本');
      assert.ok(updated.memory_core_id, '编辑没有同步到 memory core');
      const coreView = await ctx.request(
        `/api/workspaces/${workspaceId}/memories/${updated.id}/core`,
      );
      assert.ok(String(coreView.content).includes('E2E 已更新'), 'core 内容未同步');
      assert.ok(Number(coreView.revision_no ?? 0) >= 2, 'core 未生成新版本');
    },
  },

  {
    id: 'A21',
    name: 'Markdown 镜像冲突：可见并选择以数据库为准',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A21');
      await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      const workspaceId = ctx.workspace.id;
      const created = await ctx.request(`/api/workspaces/${workspaceId}/memories`, {
        method: 'POST',
        body: JSON.stringify({
          value: '原始镜像内容',
          title: 'E2E 镜像冲突',
          entity: 'E2E 镜像',
          predicate: '冲突',
          kind: 'fact',
          source: 'user',
        }),
      });
      const memoryId = created.id;
      await ctx.request(`/api/workspaces/${workspaceId}/memories/mirror/sync`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await ctx.request(`/api/workspaces/${workspaceId}/memories/${memoryId}`, {
        method: 'PUT',
        body: JSON.stringify({ value: '数据库侧新值', title: 'E2E 镜像冲突' }),
      });
      const list = await ctx.request(`/api/workspaces/${workspaceId}/memories?include_global=true`);
      const item = list.items.find((row) => row.id === memoryId);
      const coreId = item?.memory_core_id;
      assert.ok(coreId, '没有 memory core 映射');
      const mirror = await ctx.request(`/api/workspaces/${workspaceId}/memories/mirror`);
      const state = mirror.items.find((row) => row.memory_id === coreId);
      assert.ok(state?.path, '镜像文件路径缺失');
      const original = fs.readFileSync(state.path, 'utf8');
      assert.ok(original.includes('原始镜像内容'), '导出没有包含原始内容');
      fs.writeFileSync(state.path, original.replaceAll('原始镜像内容', '文件侧新值'), 'utf8');
      const imported = await ctx.request(
        `/api/workspaces/${workspaceId}/memories/mirror/import`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      assert.ok(imported.conflicts >= 1, `没有识别镜像冲突：${JSON.stringify(imported)}`);

      await ctx.page.keyboard.press('Meta+K');
      const paletteInput = ctx.page.getByPlaceholder('搜索文档、记忆、会话、功能、技能…');
      await paletteInput.waitFor({ state: 'visible', timeout: 10000 });
      await paletteInput.fill('知识库');
      await ctx.page.getByText('知识库', { exact: true }).first().click();
      const drawer = ctx.page.locator('.kb-drawer');
      await drawer.waitFor({ state: 'visible', timeout: 15000 });
      await drawer.getByText('项目记忆', { exact: true }).click();
      const conflictButton = drawer.getByRole('button', { name: /镜像待处理/ }).first();
      await conflictButton.waitFor({ state: 'visible', timeout: 15000 });
      await conflictButton.click();
      const modal = ctx.page.locator('.ant-modal').filter({ hasText: '镜像冲突' });
      await modal.waitFor({ state: 'visible', timeout: 10000 });
      assert.ok((await modal.innerText()).includes('双方修改'), '冲突类型没有展示');
      await modal.getByRole('button', { name: '以数据库为准' }).first().click();
      await ctx.page.waitForTimeout(800);
      const after = await ctx.request(`/api/workspaces/${workspaceId}/memories/mirror`);
      assert.equal(after.status.conflicts, 0, '冲突没有解决');
      const memories = await ctx.request(
        `/api/workspaces/${workspaceId}/memories?include_global=true`,
      );
      const resolved = memories.items.find((row) => row.id === memoryId);
      assert.ok(String(resolved?.content).includes('数据库侧新值'), '数据库内容被覆盖');
    },
  },

  {
    id: 'A22',
    name: '思考流按累计快照展示，不丢前文',
    priority: 'P1',
    timeout: 90000,
    async run(ctx) {
      const title = uniqueTitle('E2E-A22');
      const session = await prepareSession(ctx, title, { workspace: true, mode: 'auto' });
      ctx.stub.reset([
        {
          type: 'text',
          content: 'E2E-A22-完成',
          thinking: '第一步检查磁盘\n第二步确认服务\n第三步汇总结论',
        },
      ]);
      await sendMessage(ctx, '给出一段完整思考');
      await waitText(ctx, 'E2E-A22-完成', 60000);
      const run = await latestRun(ctx, session.id);
      await api.waitRun(ctx, run.id, ['succeeded'], 30000);

      const history = await ctx.request(`/api/runs/${run.id}/events/history`);
      const thinkingEvents = history.filter((event) => event.kind === 'assistant_thinking');
      assert.ok(thinkingEvents.length > 0, '历史中没有思考事件');
      const historyText = String(thinkingEvents[thinkingEvents.length - 1]?.payload?.content ?? '');
      assert.ok(historyText.includes('第一步检查磁盘'), '历史思考丢了前文');
      assert.ok(historyText.includes('第三步汇总结论'), '历史思考丢了后文');

      const scope = ctx.page.locator('.session-view:not(.is-hidden)');
      const header = scope.locator('.inline-run-header').last();
      await header.waitFor({ state: 'visible', timeout: 15000 });
      if ((await header.getAttribute('aria-expanded')) !== 'true') {
        await header.click();
      }
      const thinkStep = scope.locator('.inline-think-step').last();
      await thinkStep.waitFor({ state: 'visible', timeout: 15000 });
      const preview = await thinkStep.locator('.inline-tool-command').innerText();
      assert.ok(preview.includes('第一步检查磁盘'), `思考预览丢了前文：${preview}`);
      await thinkStep.locator('.inline-tool-row').click();
      const full = await thinkStep.locator('.thinking-content').innerText();
      assert.ok(full.includes('第一步检查磁盘'), '展开后的思考丢了前文');
      assert.ok(full.includes('第二步确认服务'), '展开后的思考丢了中段');
      assert.ok(full.includes('第三步汇总结论'), '展开后的思考丢了结尾');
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
