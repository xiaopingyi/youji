/* UI 助手：只依赖稳定的 class 选择器。 */

export async function openApp(ctx, { query = '' } = {}) {
  const page = ctx.page;
  await page.goto(`${ctx.uiUrl}${query}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.messages-scroll', { timeout: 30000 });
  await page.waitForTimeout(900);
  return page;
}

export async function reloadApp(ctx) {
  await ctx.page.reload({ waitUntil: 'domcontentloaded' });
  await ctx.page.waitForSelector('.messages-scroll', { timeout: 30000 });
  await ctx.page.waitForTimeout(1200);
}

export async function waitVisibleList(ctx, timeout = 20000) {
  await ctx.page.waitForFunction(() => {
    const visible = [...document.querySelectorAll('.session-view')].find(
      (node) => getComputedStyle(node).visibility !== 'hidden',
    );
    if (!visible) return false;
    const list = visible.querySelector('.messages-list');
    return (!!list && getComputedStyle(list).visibility !== 'hidden') || !!visible.querySelector('.welcome');
  }, null, { timeout });
}

/* 侧栏默认只显示 5 条，创建较多会话的用例需要先展开 */
export async function expandSessionList(ctx) {
  for (let index = 0; index < 10; index += 1) {
    const more = ctx.page.locator('.session-show-more', { hasText: '查看更多' }).first();
    if (!(await more.count())) return;
    if (!(await more.isVisible().catch(() => false))) return;
    await more.click().catch(() => {});
    await ctx.page.waitForTimeout(120);
  }
}

export async function openSessionByTitle(ctx, title) {
  await expandSessionList(ctx);
  const item = ctx.page.locator('.session-scroll .session-item', { hasText: title }).first();
  await item.waitFor({ state: 'visible', timeout: 20000 });
  await item.click();
  // 等侧栏高亮切到目标会话，确认 activeSessionId 已更新（避免视图还没切就输入）
  await ctx.page
    .locator('.session-scroll .session-item.active', { hasText: title })
    .first()
    .waitFor({ state: 'visible', timeout: 15000 });
  await waitVisibleList(ctx);
  await ctx.page.waitForTimeout(120);
}

export async function newSessionViaUi(ctx) {
  await ctx.page.locator('.side-section-add').first().click();
  await waitVisibleList(ctx);
}

export async function sendMessage(ctx, text) {
  const textarea = ctx.page.locator('.composer-area textarea').first();
  await textarea.waitFor({ state: 'visible', timeout: 15000 });
  await textarea.fill(text);
  await textarea.press('Enter');
}

export async function waitText(ctx, text, timeout = 40000) {
  await ctx.page.locator('.messages-scroll').getByText(text, { exact: false }).first()
    .waitFor({ state: 'visible', timeout });
}

export async function waitApprovalCard(ctx, timeout = 40000) {
  await ctx.page.locator('.approval-approve').first().waitFor({ state: 'visible', timeout });
}

export async function approveOnce(ctx) {
  await waitApprovalCard(ctx);
  await ctx.page.locator('.approval-approve').first().click();
}

export async function clickStop(ctx, timeout = 20000) {
  const button = ctx.page.locator('.stop-button').first();
  await button.waitFor({ state: 'visible', timeout });
  const startedAt = Date.now();
  await button.click();
  return startedAt;
}

export async function composerDraft(ctx) {
  return ctx.page.locator('.composer-area textarea').first().inputValue();
}

export async function typeDraft(ctx, text) {
  const textarea = ctx.page.locator('.composer-area textarea').first();
  await textarea.fill(text);
}

export async function sessionTitles(ctx) {
  return ctx.page.locator('.session-scroll .session-item .session-title').allTextContents();
}

export async function runBlockOpenCount(ctx) {
  return ctx.page.locator('.session-view:not(.is-hidden) .inline-run-block.is-open').count();
}

export async function waitDraftValue(ctx, expected, timeout = 4000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await composerDraft(ctx);
    if (last === expected) return last;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return last;
}

export async function maybeApprove(ctx, timeout = 3000) {
  const button = ctx.page.locator('.approval-approve').first();
  try {
    await button.waitFor({ state: 'visible', timeout });
    await button.click();
    return true;
  } catch {
    return false;
  }
}
