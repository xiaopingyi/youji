/* 大会话播种：直接写隔离库，避免用真实模型跑几百轮。 */

import { spawn } from 'node:child_process';
import path from 'node:path';

import { NODE_BIN, NODE_ROOT, ROOT, TSX } from './harness.mjs';

function runSeed(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE_BIN, [TSX, path.join(ROOT, 'e2e/lib/seed-db.ts'), ...args], {
      cwd: NODE_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`播种超时\n${stderr}`));
    }, 120_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`播种失败（exit ${code}）\n${stderr || stdout}`));
        return;
      }
      const line = stdout.trim().split('\n').pop() || '{}';
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        reject(new Error(`无法解析播种输出：${line}\n${error}`));
      }
    });
  });
}

export async function seedSession(
  ctx,
  { title, messages = 0, events = 0, workspaceId = null, wikiTitle = null, wikiContent = '' },
) {
  const args = ['--data-dir', ctx.dataDir, '--title', title];
  if (messages) args.push('--messages', String(messages));
  if (events) args.push('--events', String(events));
  if (workspaceId) args.push('--workspace-id', workspaceId);
  if (wikiTitle) args.push('--wiki-title', wikiTitle, '--wiki-content', wikiContent);
  return runSeed(args);
}
