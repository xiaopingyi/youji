/* 大会话播种：直接写隔离库，避免用真实模型跑几百轮。 */

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { BACKEND, PYTHON, ROOT } from './harness.mjs';

const execFileAsync = promisify(execFile);

export async function seedSession(
  ctx,
  { title, messages = 0, events = 0, workspaceId = null, wikiTitle = null, wikiContent = '' },
) {
  const script = path.join(ROOT, 'e2e/lib/seed.py');
  const args = [script, '--data-dir', ctx.dataDir, '--title', title];
  if (messages) args.push('--messages', String(messages));
  if (events) args.push('--events', String(events));
  if (workspaceId) args.push('--workspace-id', workspaceId);
  if (wikiTitle) args.push('--wiki-title', wikiTitle, '--wiki-content', wikiContent);
  const { stdout } = await execFileAsync(PYTHON, args, {
    cwd: BACKEND,
    env: { ...process.env, OPS_AGENT_DATA_DIR: ctx.dataDir, OPS_AGENT_STORAGE: 'local' },
    maxBuffer: 4 * 1024 * 1024,
  });
  const line = stdout.trim().split('\n').pop() || '{}';
  return JSON.parse(line);
}
