/* E. 功能矩阵：goal、子 Agent、客户端提问、MCP、附件、压缩、模型切换、
 *    工作区隔离、数据源、监控、Wiki、智能体提示词。
 *
 * 除 E10 起一个本地假 Prometheus 外，全部依赖隔离后端 + 桩模型。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { api } from '../lib/api.mjs';
import { createRequire } from 'node:module';
import { NODE_ROOT, ROOT } from '../lib/harness.mjs';
import { seedSession } from '../lib/seed.mjs';
import { waitFor } from '../lib/util.mjs';
import {
  openApp,
  openSessionByTitle,
  sendMessage,
  waitText,
} from '../lib/ui.mjs';

function uniqueTitle(prefix) {
  return `${prefix}-${Date.now().toString(36)}`;
}

function lastRequest(ctx) {
  const requests = ctx.stub.state.requests;
  return requests.length ? requests[requests.length - 1] : null;
}

function toolOutputs(history) {
  return history
    .filter((item) => item.kind === 'tool_result')
    .map((item) => String(item.payload?.content || ''));
}

async function createPublishedAgent(ctx, name, basePrompt) {
  const agent = await api.createAgent(ctx, {
    name,
    description: 'E2E 测试智能体',
    draft_config: { base_prompt: basePrompt },
  });
  await api.publishAgent(ctx, agent.id);
  return agent;
}

async function ensureServerTarget(ctx, alias) {
  const targets = await ctx.request('/api/settings/servers');
  if (targets.some((item) => item.alias === alias)) return;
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
}

export const cases = [
  {
    id: 'E1',
    name: 'Goal 模式自动续跑并在 complete_goal 后停止',
    priority: 'P1',
    timeout: 150000,
    async run(ctx) {
      const session = await api.createSession(ctx, {
        title: uniqueTitle('E2E-E1'),
        permission_mode: 'full',
        goal_mode: true,
        goal_max_rounds: 5,
      });
      ctx.stub.reset([
        { type: 'text', content: 'E2E-E1-第1轮完成' },
        {
          type: 'tool_call',
          name: 'complete_goal',
          arguments: { summary: 'E2E-E1 目标完成', evidence: 'E2E-E1 证据' },
        },
        { type: 'text', content: 'E2E-E1-已完成' },
      ]);
      const run = await api.sendRun(ctx, session.id, '推进目标');
      await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 60000);
      const first = await api.getRun(ctx, run.id);
      assert.equal(first.status, 'succeeded', first.error || '第一轮失败');

      const continued = await waitFor(
        async () => {
          const history = await api.history(ctx, run.id);
          return history.find((item) => item.kind === 'goal_continue');
        },
        { timeout: 30000, label: 'goal_continue 事件' },
      );
      const childId = continued.payload?.run_id;
      assert.ok(childId, 'goal_continue 缺少 run_id');

      const child = await api.waitRun(ctx, childId, ['succeeded', 'failed'], 90000);
      assert.equal(child.status, 'succeeded', child.error || '续跑失败');
      assert.ok(
        (child.answer || '').includes('E2E-E1-已完成'),
        `续跑回答不符：${child.answer}`,
      );

      const state = await api.taskState(ctx, session.id);
      assert.equal(state.goal_status, 'completed', `goal_status=${state.goal_status}`);
      assert.ok(Number(state.goal_rounds) >= 1, `goal_rounds=${state.goal_rounds}`);

      const runs = await api.listRuns(ctx, session.id);
      assert.equal(runs.length, 2, `目标完成后又续跑了，runs=${runs.length}`);
    },
  },
  {
    id: 'E2',
    name: '子 Agent 后台派发：独立运行并回传结果',
    priority: 'P2',
    timeout: 150000,
    async run(ctx) {
      const agent = await createPublishedAgent(
        ctx,
        uniqueTitle('E2E-E2-Agent'),
        '你是 E2E 子智能体，只回答一句话。',
      );
      const session = await api.createSession(ctx, {
        title: uniqueTitle('E2E-E2'),
        permission_mode: 'full',
      });
      ctx.stub.setScripts({
        e2parent: [
          {
            type: 'tool_call',
            name: 'dispatch_subagent',
            arguments: {
              agent_id: agent.id,
              task: '[[e2child]] 执行 E2 子任务',
              background: true,
            },
          },
          { type: 'text', content: 'E2E-E2-父完成' },
        ],
        e2child: [{ type: 'text', content: 'E2E-E2-子完成' }],
      });
      const run = await api.sendRun(ctx, session.id, '[[e2parent]] 派发子任务');
      await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 90000);
      const parent = await api.getRun(ctx, run.id);
      assert.equal(parent.status, 'succeeded', parent.error || '父运行失败');

      const dispatched = await waitFor(
        async () => {
          const history = await api.history(ctx, run.id);
          return history.find((item) => item.kind === 'subagent_dispatched');
        },
        { timeout: 30000, label: 'subagent_dispatched 事件' },
      );
      const childRunId = dispatched.payload?.child_run_id;
      assert.ok(childRunId, '缺少 child_run_id');
      assert.notEqual(
        dispatched.payload?.child_session_id,
        session.id,
        '子任务没有独立会话',
      );

      const child = await api.waitRun(ctx, childRunId, ['succeeded', 'failed'], 90000);
      assert.equal(child.status, 'succeeded', child.error || '子运行失败');
      assert.ok(
        (child.answer || '').includes('E2E-E2-子完成'),
        `子任务回答不符：${child.answer}`,
      );
    },
  },
  {
    id: 'E3',
    name: '客户端提问：界面选择后答案进入上下文',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const title = uniqueTitle('E2E-E3');
      const session = await api.createSession(ctx, { title, permission_mode: 'full' });
      await ensureServerTarget(ctx, 'e2e');
      await openApp(ctx);
      await openSessionByTitle(ctx, title);

      ctx.stub.reset([
        {
          type: 'tool_call',
          name: 'AskUserQuestion',
          arguments: {
            questions: [
              {
                header: '方案确认',
                question: 'E2E 选择哪个方案？',
                options: [
                  { label: '方案A', description: '先做只读检查' },
                  { label: '方案B', description: '直接执行变更' },
                ],
              },
            ],
          },
        },
        { type: 'text', content: 'E2E-E3-已收到回答' },
      ]);
      // 走真实入口发送，确保运行挂在当前会话的实时流上
      await sendMessage(ctx, '需要用户拍板');
      const run = await waitFor(
        async () => {
          const runs = await api.listRuns(ctx, session.id);
          return runs.length ? runs[runs.length - 1] : null;
        },
        { timeout: 30000, label: '会话运行创建' },
      );
      await api.waitRun(ctx, run.id, ['waiting_client_tool'], 60000);

      const card = ctx.page.locator('.ask-user-question').first();
      await card.waitFor({ state: 'visible', timeout: 30000 });
      await ctx.page.locator('.ask-user-option').first().click();
      await ctx.page
        .locator('.ask-user-question-footer button')
        .filter({ hasText: '提交' })
        .first()
        .click();

      const done = await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 90000);
      assert.equal(done.status, 'succeeded', done.error || '提交后运行失败');

      const submitted = ctx.stub.state.requests.find(
        (item) => item.last.includes('方案A') || item.last.includes('E2E 选择哪个方案'),
      );
      assert.ok(submitted, '用户答案没有进入后续模型请求');
      await waitText(ctx, 'E2E-E3-已收到回答', 30000);
    },
  },
  {
    id: 'E4',
    name: 'MCP 工具发现与调用',
    priority: 'P2',
    timeout: 150000,
    async run(ctx) {
      const fixture = path.join(ROOT, 'e2e/fixtures/mcp-echo-server.mjs');
      const server = await api.createMcpServer(ctx, {
        name: 'e2e',
        description: 'E2E 回显 MCP',
        command: process.execPath,
        args: [fixture],
        enabled: true,
        approval_mode: 'auto',
        // 审核过的只读工具才免审批：annotations 由 Server 自报，不能单凭它放行
        allowed_tools: ['echo'],
        trust_readonly_annotations: true,
        timeout_seconds: 20,
      });
      assert.ok(server.id, 'MCP Server 创建失败');

      const session = await api.createSession(ctx, {
        title: uniqueTitle('E2E-E4'),
        permission_mode: 'full',
      });
      ctx.stub.reset([
        {
          type: 'tool_call',
          name: 'mcp__e2e__echo',
          arguments: { text: 'E2E-MCP' },
        },
        { type: 'text', content: 'E2E-E4-完成' },
      ]);
      const run = await api.sendRun(ctx, session.id, '调用 MCP 工具');
      await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 90000);
      const detail = await api.getRun(ctx, run.id);
      assert.equal(detail.status, 'succeeded', detail.error || 'MCP 运行失败');

      const history = await api.history(ctx, run.id);
      const outputs = toolOutputs(history);
      assert.ok(
        outputs.some((item) => item.includes('E2E-MCP-ECHO:E2E-MCP')),
        `MCP 返回缺失：${outputs.join('\n').slice(0, 300)}`,
      );
    },
  },
  {
    id: 'E5',
    name: '附件上传、下载与模型读取',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const title = uniqueTitle('E2E-E5');
      const session = await api.createSession(ctx, { title, permission_mode: 'full' });
      const marker = 'E2E-E5-ATTACHMENT-MARKER';
      const filename = 'e2e-notes.md';
      const attachment = await api.uploadAttachment(ctx, session.id, {
        filename,
        contentType: 'text/markdown',
        data: `# E2E 附件\n\n${marker}\n`,
      });
      assert.ok(attachment.id, '附件上传失败');
      const downloaded = await ctx.request(`/api/attachments/${attachment.id}/download`);
      assert.ok(String(downloaded).includes(marker), '附件下载内容不符');

      ctx.stub.reset([{ type: 'text', content: 'E2E-E5-已读取附件' }]);
      const run = await api.sendRun(ctx, session.id, '阅读附件并回答', {
        attachment_ids: [attachment.id],
      });
      const done = await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 60000);
      assert.equal(done.status, 'succeeded', done.error || '附件运行失败');
      const request = lastRequest(ctx);
      assert.ok(request, '模型请求为空');
      assert.ok(
        request.last.includes(marker) || request.system.includes(marker),
        '附件内容没有进入模型上下文',
      );

      await openApp(ctx);
      await openSessionByTitle(ctx, title);
      const chip = ctx.page.locator('.message-attachments').first();
      await chip.waitFor({ state: 'visible', timeout: 20000 });
      assert.ok(
        (await chip.textContent()).includes(filename),
        '界面没有显示附件名',
      );
    },
  },
  {
    id: 'E6',
    name: '上下文压缩：生成摘要并注入后续请求',
    priority: 'P1',
    timeout: 150000,
    async run(ctx) {
      // 用足够长的会话验证压缩确实变小；短对话的摘要可能比原文还长
      const seeded = await seedSession(ctx, {
        title: uniqueTitle('E2E-E6'),
        messages: 60,
      });
      const sessionId = seeded.session_id;
      const before = await api.sessionContext(ctx, sessionId);
      assert.equal(before.has_compaction, false, '压缩前不应有摘要');

      const summaryMarker = 'E2E-E6-COMPACT-SUMMARY';
      ctx.stub.reset([{ type: 'text', content: `${summaryMarker}：用户确认了第一轮结果。` }]);
      const compacted = await api.compactContext(ctx, sessionId);
      assert.equal(compacted.method, 'llm', `压缩方式 ${compacted.method}`);
      assert.ok(compacted.summary.includes(summaryMarker), '压缩摘要内容不符');

      const after = await api.sessionContext(ctx, sessionId);
      assert.equal(after.has_compaction, true, '压缩后缺少摘要');
      assert.ok(
        String(after.last_compaction?.summary || '').includes(summaryMarker),
        '最近一次压缩摘要不符',
      );
      assert.ok(
        after.projected_tokens <= before.projected_tokens,
        `压缩后 token 反而增加：${before.projected_tokens} -> ${after.projected_tokens}`,
      );

      ctx.stub.reset([{ type: 'text', content: 'E2E-E6-后续回答' }]);
      const run2 = await api.sendRun(ctx, sessionId, '压缩后继续');
      const done = await api.waitRun(ctx, run2.id, ['succeeded', 'failed'], 60000);
      assert.equal(done.status, 'succeeded', done.error || '压缩后续跑失败');
      const request = lastRequest(ctx);
      const merged = `${request?.system || ''}\n${request?.last || ''}`;
      assert.ok(merged.includes(summaryMarker), '压缩摘要没有进入后续模型请求');
    },
  },
  {
    id: 'E7',
    name: '会话级模型切换不影响其他会话',
    priority: 'P1',
    timeout: 120000,
    async run(ctx) {
      const providers = await api.modelProviders(ctx);
      const provider = providers.find((item) => item.enabled);
      assert.ok(provider, '没有可用模型服务');
      const beta = `e2e-model-beta-${Date.now().toString(36)}`;
      const added = await api.addProviderModels(ctx, provider.id, [
        { model_id: beta, display_name: 'E2E Beta' },
      ]);
      const entry = added.added?.[0];
      assert.ok(entry?.id, `添加模型失败：${JSON.stringify(added.skipped)}`);

      const switched = await api.createSession(ctx, {
        title: uniqueTitle('E2E-E7-beta'),
        permission_mode: 'full',
        model_provider_id: provider.id,
        model_entry_id: entry.id,
      });
      const normal = await api.createSession(ctx, {
        title: uniqueTitle('E2E-E7-default'),
        permission_mode: 'full',
      });
      ctx.stub.reset([{ type: 'text', content: 'E2E-E7-BETA' }]);
      const betaRun = await api.sendRun(ctx, switched.id, '用 beta 模型回答');
      await api.waitRun(ctx, betaRun.id, ['succeeded', 'failed'], 60000);
      const betaRequest = lastRequest(ctx);
      assert.equal(betaRequest.model, beta, `会话模型未切换：${betaRequest.model}`);

      ctx.stub.reset([{ type: 'text', content: 'E2E-E7-DEFAULT' }]);
      const normalRun = await api.sendRun(ctx, normal.id, '用默认模型回答');
      await api.waitRun(ctx, normalRun.id, ['succeeded', 'failed'], 60000);
      const normalRequest = lastRequest(ctx);
      assert.notEqual(normalRequest.model, beta, '其他会话被连带切换了模型');
    },
  },
  {
    id: 'E8',
    name: '工作区隔离：越界读取被拒绝',
    priority: 'P1',
    timeout: 120000,
    async run(ctx) {
      const fs = await import('node:fs');
      const pathMod = await import('node:path');
      const root = pathMod.join(ctx.baseDir, 'workspace');
      const folderA = pathMod.join(root, 'e2e-ws-a');
      const folderB = pathMod.join(root, 'e2e-ws-b');
      fs.mkdirSync(folderA, { recursive: true });
      fs.mkdirSync(folderB, { recursive: true });
      fs.writeFileSync(pathMod.join(folderA, 'own.txt'), 'E2E-WS-OWN');
      fs.writeFileSync(pathMod.join(folderB, 'secret.txt'), 'E2E-WS-SECRET');

      const wsA = await api.createWorkspace(ctx, uniqueTitle('E2E-WS-A'), [folderA]);
      await api.createWorkspace(ctx, uniqueTitle('E2E-WS-B'), [folderB]);
      const session = await api.createSession(ctx, {
        title: uniqueTitle('E2E-E8'),
        permission_mode: 'full',
        workspace_id: wsA.id,
      });
      ctx.stub.reset([
        {
          type: 'tool_calls',
          calls: [
            { name: 'workspace_read', arguments: { path: pathMod.join(folderA, 'own.txt') } },
            { name: 'workspace_read', arguments: { path: pathMod.join(folderB, 'secret.txt') } },
          ],
        },
        { type: 'text', content: 'E2E-E8-完成' },
      ]);
      const run = await api.sendRun(ctx, session.id, '读取两个文件');
      const done = await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 90000);
      assert.equal(done.status, 'succeeded', done.error || '运行失败');

      const outputs = toolOutputs(await api.history(ctx, run.id));
      const joined = outputs.join('\n');
      assert.ok(joined.includes('E2E-WS-OWN'), `本工作区文件未读到：${joined.slice(0, 300)}`);
      assert.ok(
        joined.includes('路径不在当前工作区内'),
        `越界读取没有被拒绝：${joined.slice(0, 300)}`,
      );
      assert.ok(!joined.includes('E2E-WS-SECRET'), '越界文件内容泄露');
    },
  },
  {
    id: 'E9',
    name: 'SQLite 数据源：连接、只读查询与写拒绝',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const fs = await import('node:fs');
      const pathMod = await import('node:path');
      const workspace = await api.createWorkspace(
        ctx,
        uniqueTitle('E2E-E9'),
        [],
      );
      const dbPath = pathMod.join(ctx.baseDir, 'e2e-data-source.db');
      const Database = createRequire(`${NODE_ROOT}/package.json`)('better-sqlite3');
      const seedDb = new Database(dbPath);
      seedDb.exec('CREATE TABLE e2e_hosts (name TEXT, port INTEGER)');
      seedDb.prepare('INSERT INTO e2e_hosts VALUES (?, ?)').run('e2e-host', 22022);
      seedDb.close();

      const source = await api.createDataSource(ctx, {
        name: 'E2E SQLite',
        workspace_id: workspace.id,
        kind: 'sqlite',
        endpoint: dbPath,
      });
      const tested = await api.testDataSource(ctx, source.id);
      assert.equal(tested.ok, true, `连接测试失败：${JSON.stringify(tested)}`);

      const result = await api.queryDataSource(
        ctx,
        source.id,
        'SELECT name, port FROM e2e_hosts',
      );
      assert.equal(result.row_count, 1, `行数 ${result.row_count}`);
      assert.deepEqual(result.rows?.[0], ['e2e-host', 22022], '查询结果不符');

      await assert.rejects(
        () => api.queryDataSource(ctx, source.id, "INSERT INTO e2e_hosts VALUES ('x', 1)"),
        (error) => error.status === 400,
      );
      const readDb = new Database(dbPath, { readonly: true });
      const rowCount = readDb.prepare('SELECT COUNT(*) AS n FROM e2e_hosts').get().n;
      readDb.close();
      assert.equal(rowCount, 1, '写语句真的落库了');
      fs.rmSync(dbPath, { force: true });
    },
  },
  {
    id: 'E10',
    name: 'Prometheus 监控源：测试、同步与样本落库',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const prometheus = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'success',
            data: {
              resultType: 'vector',
              result: [
                {
                  metric: { instance: 'e2e-mon-host:9100', job: 'node' },
                  value: [Math.floor(Date.now() / 1000), '42.5'],
                },
              ],
            },
          }),
        );
      });
      await new Promise((resolve) => prometheus.listen(0, '127.0.0.1', resolve));
      const port = prometheus.address().port;
      try {
        await ensureServerTarget(ctx, 'e2e-mon');
        const workspace = await api.createWorkspace(ctx, uniqueTitle('E2E-E10'), []);
        const source = await api.createMonitorSource(ctx, {
          name: 'E2E Prometheus',
          workspace_id: workspace.id,
          kind: 'prometheus',
          base_url: `http://127.0.0.1:${port}`,
          queries: { 'cpu.percent': 'up' },
          instance_map: { 'e2e-mon-host:9100': 'e2e-mon' },
        });
        const tested = await api.testMonitorSource(ctx, source.id);
        assert.equal(tested.ok, true, `监控测试失败：${JSON.stringify(tested)}`);
        assert.ok(tested.checks?.[0]?.sample?.length > 0, '测试没有返回样本');

        const synced = await api.syncMonitorSource(ctx, source.id);
        assert.equal(synced.sample_count, 1, `同步样本数 ${synced.sample_count}`);
        assert.deepEqual(synced.servers, ['e2e-mon'], '样本没有映射到服务器');
        assert.deepEqual(synced.errors, [], `同步有错误：${JSON.stringify(synced.errors)}`);
      } finally {
        await new Promise((resolve) => prometheus.close(resolve));
      }
    },
  },
  {
    id: 'E11',
    name: 'Wiki 检索：命中页面并返回内容',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const workspace = await api.createWorkspace(ctx, uniqueTitle('E2E-E11'), []);
      const title = uniqueTitle('E2E-E11');
      const marker = 'E2E-WIKI-KEY';
      const seeded = await seedSession(ctx, {
        title,
        workspaceId: workspace.id,
        wikiTitle: 'E2E 服务手册',
        wikiContent: `nginx 监听 18080。检索标记 ${marker}。`,
      });
      assert.ok(seeded.wiki_page_id, 'Wiki 页面播种失败');

      const session = await api.createSession(ctx, {
        title,
        permission_mode: 'full',
        workspace_id: workspace.id,
      });
      ctx.stub.reset([
        { type: 'tool_call', name: 'search_wiki', arguments: { query: marker } },
        { type: 'text', content: 'E2E-E11-完成' },
      ]);
      const run = await api.sendRun(ctx, session.id, '查一下 E2E 服务端口');
      const done = await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 90000);
      assert.equal(done.status, 'succeeded', done.error || 'Wiki 检索运行失败');

      const outputs = toolOutputs(await api.history(ctx, run.id));
      const joined = outputs.join('\n');
      assert.ok(joined.includes('E2E 服务手册'), `没有命中 Wiki 页面：${joined.slice(0, 300)}`);
      assert.ok(joined.includes('18080'), 'Wiki 页面内容缺失');
    },
  },
  {
    id: 'E12',
    name: '智能体提示词生效',
    priority: 'P2',
    timeout: 120000,
    async run(ctx) {
      const marker = 'E2E-EXPERT-MARKER';
      const agent = await createPublishedAgent(
        ctx,
        uniqueTitle('E2E-E12-Agent'),
        `你是 E2E 专家。回复中必须包含 ${marker}。`,
      );
      const session = await api.createSession(ctx, {
        title: uniqueTitle('E2E-E12'),
        permission_mode: 'full',
      });
      ctx.stub.reset([{ type: 'text', content: 'E2E-E12-完成' }]);
      const run = await api.sendRun(ctx, session.id, '执行专家任务', {
        agent_id: agent.id,
      });
      const done = await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 60000);
      assert.equal(done.status, 'succeeded', done.error || '专家运行失败');
      const request = lastRequest(ctx);
      assert.ok(
        request.system.includes(marker),
        '智能体提示词没有进入系统提示',
      );
    },
  },
  {
    id: 'E13',
    name: '客户端提问：字符串/损坏 JSON 容错与自由输入',
    priority: 'P2',
    timeout: 240000,
    async run(ctx) {
      const title = uniqueTitle('E2E-E13');
      const session = await api.createSession(ctx, { title, permission_mode: 'full' });
      await ensureServerTarget(ctx, 'e2e');
      await openApp(ctx);
      await openSessionByTitle(ctx, title);

      const malformed =
        '[{"header": "堡垒机菜单", "question": "堡垒机交互的真实步骤是哪一套？", "options": [{"label": "0 → 0 → 0 → 1 → 是", "description": "按你刚才描述的，连续三次选 0、再选 1、确认"], "options_note": "", "label2": null}, {"label": "0 → 输IP → 0 → 1 → 回车", "description": "用已存在的「残联设备网关」流程（第2步直接输入设备IP）"}]}, {"header": "认证方式", "question": "用的是什么认证？", "options": [{"label": "密码", "description": "需要重新保存密码"}, {"label": "密钥/免密", "description": "直接放行"}]}]';
      ctx.stub.reset([
        { type: 'tool_call', name: 'AskUserQuestion', arguments: { questions: malformed } },
        { type: 'text', content: 'E2E-E13-已收到选项回答' },
      ]);
      await sendMessage(ctx, '需要你拍板');
      const run = await waitFor(
        async () => {
          const runs = await api.listRuns(ctx, session.id);
          return runs.find((item) => item.question === '需要你拍板') ?? null;
        },
        { timeout: 30000, label: '会话运行创建' },
      );
      await api.waitRun(ctx, run.id, ['waiting_client_tool'], 60000);

      const card = ctx.page.locator('.ask-user-question').first();
      await card.waitFor({ state: 'visible', timeout: 30000 });
      const options = card.locator('.ask-user-option');
      await options.first().waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await options.count(), 2, '损坏 JSON 的问题没有恢复出选项');
      await card
        .locator('.ask-user-option-label', { hasText: '0 → 0 → 0 → 1 → 是' })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 });
      await options.first().click();
      await card
        .getByText('用的是什么认证？')
        .first()
        .waitFor({ state: 'visible', timeout: 15000 });
      await card.locator('.ask-user-option').first().click();
      await card
        .locator('.ask-user-question-footer button')
        .filter({ hasText: '提交' })
        .first()
        .click();

      const done = await api.waitRun(ctx, run.id, ['succeeded', 'failed'], 90000);
      assert.equal(done.status, 'succeeded', done.error || '提交后运行失败');
      const submitted = ctx.stub.state.requests.find((item) =>
        item.last.includes('0 → 0 → 0 → 1 → 是'),
      );
      assert.ok(submitted, '选项答案没有进入后续模型请求');
      await waitText(ctx, 'E2E-E13-已收到选项回答', 30000);

      ctx.stub.reset([
        {
          type: 'tool_call',
          name: 'AskUserQuestion',
          arguments: { questions: '请告诉我你想用哪个端口？' },
        },
        { type: 'text', content: 'E2E-E13-已收到自由回答' },
      ]);
      await sendMessage(ctx, '再问一次');
      const run2 = await waitFor(
        async () => {
          const runs = await api.listRuns(ctx, session.id);
          return runs.find((item) => item.question === '再问一次') ?? null;
        },
        { timeout: 30000, label: '第二次运行创建' },
      );
      await api.waitRun(ctx, run2.id, ['waiting_client_tool'], 60000);

      const card2 = ctx.page.locator('.ask-user-question').last();
      await card2.waitFor({ state: 'visible', timeout: 30000 });
      await card2
        .getByText('请告诉我你想用哪个端口？')
        .first()
        .waitFor({ state: 'visible', timeout: 10000 });
      const input = card2.locator('input.ask-user-question-custom').first();
      await input.fill('8080');
      await card2
        .locator('.ask-user-question-footer button')
        .filter({ hasText: '提交' })
        .first()
        .click();

      const done2 = await api.waitRun(ctx, run2.id, ['succeeded', 'failed'], 90000);
      assert.equal(done2.status, 'succeeded', done2.error || '自由回答提交后运行失败');
      const submitted2 = ctx.stub.state.requests.find((item) => item.last.includes('8080'));
      assert.ok(submitted2, '自由输入答案没有进入后续模型请求');
      await waitText(ctx, 'E2E-E13-已收到自由回答', 30000);
    },
  },
];
