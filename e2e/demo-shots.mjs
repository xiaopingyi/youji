/* 作品集演示截图：隔离环境 + 虚构数据（示例主机 10.20.0.x、示例模型 api.example.com）。
 * 不触碰真实 dev/桌面数据；截图输出到 docs/assets/，临时库用完即删。
 *
 * 运行：node e2e/demo-shots.mjs
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { api } from './lib/api.mjs';
import { BACKEND, PYTHON, startHarness } from './lib/harness.mjs';
import {
  openApp,
  openSessionByTitle,
  sendMessage,
  waitApprovalCard,
  waitText,
} from './lib/ui.mjs';
import { delay } from './lib/util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../docs/assets');
const DEMO_THEME = process.env.DEMO_THEME === 'dark' ? 'dark' : 'light';
const SUFFIX = DEMO_THEME === 'dark' ? '-dark' : '';
fs.mkdirSync(OUT, { recursive: true });


async function shot(ctx, name) {
  await delay(900);
  await ctx.page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log(`[demo] ${name}.png`);
}

const ctx = await startHarness();
try {
  const workspace = await api.createWorkspace(ctx, '生产集群', [ctx.workspaceDir]);

  const servers = [];
  for (const [alias, address, role] of [
    ['web-01', '10.20.0.11', '前端服务'],
    ['web-02', '10.20.0.12', '前端服务'],
    ['db-01', '10.20.0.21', '数据库'],
    ['cache-01', '10.20.0.31', '缓存'],
  ]) {
    await ctx.request('/api/settings/servers', {
      method: 'POST',
      body: JSON.stringify({
        alias,
        name: `${alias} · ${role}`,
        address,
        ssh_user: 'ops',
        auth_method: 'agent',
        group_name: '生产集群',
        enabled: true,
      }),
    });
    servers.push(alias);
  }

  await ctx.request('/api/settings/model-providers', {
    method: 'POST',
    body: JSON.stringify({
      name: '示例模型服务',
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-demo-not-a-real-key',
      model: 'deepseek-v4.1-flash',
      context_window: 131072,
    }),
  });
  const providers = await api.modelProviders(ctx);
  const demoProvider = providers.find((item) => item.name === '示例模型服务');
  if (demoProvider) {
    await api.addProviderModels(ctx, demoProvider.id, [
      { model_id: 'deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash' },
      { model_id: 'qwen3-27b', display_name: 'Qwen3 27B' },
    ]);
  }

  await api.createMcpServer(ctx, {
    name: 'filesystem',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
    approval_mode: 'auto',
    enabled: true,
  });

  const seedOut = execFileSync(PYTHON, [path.join(HERE, 'lib/demo_seed.py'), ctx.dataDir, workspace.id, JSON.stringify(servers)], {
    cwd: BACKEND,
    encoding: 'utf8',
  });
  if (seedOut.trim()) console.log(seedOut.trim());

  await openApp(ctx);
  // 官网截图统一使用「有迹」松绿主题；深色站点走 pine dark
  await ctx.page.evaluate((theme) => {
    localStorage.setItem('ops-agent.palette', 'pine');
    localStorage.setItem('ops-agent.theme', theme);
  }, DEMO_THEME);
  await ctx.page.reload({ waitUntil: 'domcontentloaded' });
  await ctx.page.waitForSelector('.messages-scroll', { timeout: 30000 });
  await delay(900);
  // 加高视口，让「提问 + 执行过程 + 结论」在同一帧内完整呈现
  await ctx.page.setViewportSize({ width: 1440, height: 1120 });

  // 1. 聊天：执行过程展开（思考 + 同轮两个工具调用 + 输出）
  await openSessionByTitle(ctx, 'web-01 磁盘巡检');
  await delay(600);
  // 先把列表滚到顶部，让虚拟化列表把首条用户消息渲染出来，避免截图留下占位块
  await ctx.page
    .locator('.session-view:not(.is-hidden) .messages-scroll')
    .first()
    .evaluate((node) => {
      node.scrollTop = 0
    });
  await delay(500);
  await ctx.page.locator('.session-view:not(.is-hidden) .inline-run-summary').first().click();
  await delay(800);
  await shot(ctx, `chat-inspection${SUFFIX}`);

  // 2. 审批卡片（stub 驱动真实审批流程）
  const session = await api.createSession(ctx, {
    title: '发布前检查',
    permission_mode: 'auto',
    workspace_id: workspace.id,
  });
  await openSessionByTitle(ctx, '发布前检查');
  ctx.stub.reset([
    { type: 'tool_call', name: 'workspace_shell', arguments: { command: 'touch release-check.txt && echo ok' } },
    { type: 'text', content: '发布前检查已完成。' },
  ]);
  await sendMessage(ctx, '执行发布前检查：在工作区创建 release-check.txt 标记文件。');
  await waitApprovalCard(ctx, 30000);
  await shot(ctx, `approval${SUFFIX}`);
  await ctx.page.locator('.approval-approve').first().click();
  await waitText(ctx, '发布前检查已完成', 30000);

  // 3. 运维控制台：服务器
  await ctx.page.locator('.side-nav-item', { hasText: '运维' }).first().click();
  await delay(600);
  await ctx.page.getByText('服务器', { exact: true }).first().click();
  await shot(ctx, `ops-servers${SUFFIX}`);

  // 4. 运维 Wiki
  await ctx.page.getByText('Wiki', { exact: true }).first().click();
  await delay(600);
  const wikiPage = ctx.page.getByText('磁盘巡检手册', { exact: false }).first();
  if (await wikiPage.count()) await wikiPage.click();
  await shot(ctx, `ops-wiki${SUFFIX}`);

  // 5. 设置：模型服务（先移除 harness 的默认桩服务，只展示示例配置）
  for (const provider of await api.modelProviders(ctx)) {
    if (provider.name !== '示例模型服务') {
      await ctx.request(`/api/settings/model-providers/${provider.id}`, { method: 'DELETE' });
    }
  }
  if (demoProvider) {
    await ctx.request(`/api/settings/model-providers/${demoProvider.id}/set-default`, {
      method: 'POST',
    });
  }
  // 齿轮打开的是菜单，需要再点「设置中心」
  await ctx.page.locator('.side-nav-util-gear').first().click();
  await ctx.page.locator('.ant-dropdown-menu-item', { hasText: '设置中心' }).first().click();
  await delay(800);
  await ctx.page.locator('.settings-nav-item', { hasText: '模型服务' }).first().click();
  await shot(ctx, `settings-models${SUFFIX}`);
  await ctx.page.locator('.settings-back').first().click();
  await delay(600);

  // 6. 能力：MCP
  await ctx.page.locator('.side-nav-item', { hasText: '专家·技能·MCP' }).first().click();
  await delay(600);
  await ctx.page.getByText('MCP', { exact: true }).first().click();
  await shot(ctx, `capability-mcp${SUFFIX}`);

  console.log(`[demo] 截图完成（${DEMO_THEME}）：${OUT}`);
} finally {
  await ctx.cleanup();
}