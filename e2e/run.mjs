#!/usr/bin/env node
/* E2E 入口：node e2e/run.mjs --suite a|q [--batch P0] [--case A1] [--real-model] [--keep-data] */

import fs from 'node:fs';
import path from 'node:path';

import { startHarness, ROOT } from './lib/harness.mjs';
import { cleanupStaleE2EListeners } from './lib/port-cleanup.mjs';
import { runCases } from './lib/report.mjs';

const SUITES = {
  a: () => import('./suites/a-journey.mjs'),
  b: () => import('./suites/b-hosts.mjs'),
  c: () => import('./suites/c-failures.mjs'),
  d: () => import('./suites/d-scale.mjs'),
  e: () => import('./suites/e-features.mjs'),
  f: () => import('./suites/f-packaging.mjs'),
  q: () => import('./suites/q-qoder-compare.mjs'),
};

function parseArgs(argv) {
  const args = {
    suite: 'a',
    batch: null,
    caseId: null,
    realModel: false,
    hosts: path.join(ROOT, 'e2e/config/hosts.env'),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--suite') args.suite = argv[++index];
    else if (item === '--batch') args.batch = argv[++index];
    else if (item === '--case') args.caseId = argv[++index];
    else if (item === '--real-model') args.realModel = true;
    else if (item === '--hosts') args.hosts = argv[++index];
    else if (item === '--keep-data') process.env.E2E_KEEP_DATA = '1';
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

function loadHosts(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const index = trimmed.indexOf('=');
      if (index <= 0) continue;
      const key = trimmed.slice(0, index).trim();
      const value = trimmed.slice(index + 1).trim();
      if (key && value && !process.env[key]) process.env[key] = value;
    }
  } catch {
    // 没有主机配置时 B 套件会自行跳过
  }
}

loadHosts(args.hosts);
const loader = SUITES[args.suite];
if (!loader) {
  console.error(`未知套件：${args.suite}（可选：${Object.keys(SUITES).join(', ')}）`);
  process.exit(2);
}

let ctx;
let exitCode = 0;
try {
  console.log(
    `[e2e] 启动隔离环境（suite=${args.suite} batch=${args.batch || 'all'}${
      args.caseId ? ` case=${args.caseId}` : ''
    }）`,
  );
  if (args.suite === 'f') {
    await cleanupStaleE2EListeners(8787);
  }
  ctx = await startHarness({ realModel: args.realModel });
  console.log(`[e2e] 后端 ${ctx.api.base}，前端 ${ctx.uiUrl}，数据目录 ${ctx.dataDir}`);
  const { cases } = await loader();
  const selected = args.caseId
    ? cases.filter((item) => item.id === args.caseId)
    : cases;
  if (args.caseId && !selected.length) {
    throw new Error(`套件 ${args.suite} 里没有用例 ${args.caseId}`);
  }
  const report = await runCases(ctx, selected, { batch: args.batch });
  exitCode = report.summary.failed > 0 ? 1 : 0;
} catch (error) {
  console.error('[e2e] 执行出错：', error);
  exitCode = 2;
} finally {
  if (ctx) await ctx.cleanup();
}
process.exit(exitCode);
