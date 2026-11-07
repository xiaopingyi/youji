import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPORTS = path.resolve(HERE, '../reports');

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`用例超时：${label}（${ms}ms）`)), ms).unref();
    }),
  ]);
}

export async function runCases(ctx, cases, { batch } = {}) {
  const selected = batch ? cases.filter((item) => item.priority === batch) : cases;
  const report = {
    runId: ctx.runId,
    startedAt: new Date().toISOString(),
    batch: batch || 'all',
    cases: [],
  };
  const outDir = path.join(REPORTS, ctx.runId);
  fs.mkdirSync(outDir, { recursive: true });

  for (const item of selected) {
    const started = Date.now();
    ctx.stub.reset([]);
    process.stdout.write(`\n▶ ${item.id} ${item.name} ... `);
    const skipReason = item.skip ? item.skip(ctx) : null;
    if (skipReason) {
      report.cases.push({ id: item.id, name: item.name, priority: item.priority, status: 'skipped', ms: 0, reason: skipReason });
      console.log(`跳过（${skipReason}）`);
      continue;
    }
    try {
      await withTimeout(Promise.resolve(item.run(ctx)), item.timeout || 90000, item.id);
      const elapsed = Date.now() - started;
      report.cases.push({ id: item.id, name: item.name, priority: item.priority, status: 'passed', ms: elapsed });
      console.log(`通过（${elapsed}ms）`);
    } catch (error) {
      const elapsed = Date.now() - started;
      const screenshot = path.join(outDir, `${item.id}.png`);
      try {
        await ctx.page.screenshot({ path: screenshot });
      } catch {
        // 页面可能已关闭
      }
      const detail = String(error?.stack || error);
      report.cases.push({
        id: item.id,
        name: item.name,
        priority: item.priority,
        status: 'failed',
        ms: elapsed,
        error: detail.slice(0, 4000),
        screenshot: path.relative(REPORTS, screenshot),
      });
      console.log(`失败（${elapsed}ms）`);
      console.log(detail.split('\n').slice(0, 6).join('\n'));
    }
  }

  report.finishedAt = new Date().toISOString();
  const passed = report.cases.filter((item) => item.status === 'passed').length;
  const failed = report.cases.filter((item) => item.status === 'failed').length;
  const skipped = report.cases.filter((item) => item.status === 'skipped').length;
  report.summary = { total: report.cases.length, passed, failed, skipped };

  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(report));
  console.log(`\n${passed} passed / ${failed} failed / ${skipped} skipped，报告：${outDir}/report.md`);
  return report;
}

function renderMarkdown(report) {
  const lines = [
    `# E2E 报告 ${report.runId}`,
    '',
    `- 批次：${report.batch}`,
    `- 开始：${report.startedAt}`,
    `- 结果：${report.summary?.passed ?? 0} passed / ${report.summary?.failed ?? 0} failed / ${report.summary?.skipped ?? 0} skipped`,
    '',
    '| 用例 | 名称 | 优先级 | 状态 | 耗时 |',
    '|---|---|---|---|---|',
  ];
  for (const item of report.cases) {
    lines.push(`| ${item.id} | ${item.name} | ${item.priority} | ${item.status} | ${item.ms}ms${item.reason ? `（${item.reason}）` : ''} |`);
  }
  const failures = report.cases.filter((item) => item.status === 'failed');
  if (failures.length) {
    lines.push('', '## 失败详情', '');
    for (const item of failures) {
      lines.push(`### ${item.id} ${item.name}`, '', '```', item.error, '```', '');
      if (item.screenshot) lines.push(`截图：${item.screenshot}`, '');
    }
  }
  return lines.join('\n') + '\n';
}
