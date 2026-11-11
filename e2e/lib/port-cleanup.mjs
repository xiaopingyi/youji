/**
 * 清理 E2E 自身残留的桌面端口占用。
 *
 * 只处理命令行里带 `ops-e2e-` 临时目录标记的进程（harness 启动的 Electron /
 * 内置后端），绝不杀用户正在使用的客户端。端口被用户实例占用时，F 套件仍按
 * 原有逻辑跳过。
 */

import { execFileSync } from 'node:child_process';

const E2E_MARKER = 'ops-e2e-';

function listenerPids(port) {
  try {
    const output = execFileSync(
      'lsof',
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return output
      .split('\n')
      .map((item) => Number(item.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function processCommand(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function processParent(pid) {
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'ppid='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const parent = Number(output);
    return Number.isInteger(parent) && parent > 1 ? parent : null;
  } catch {
    return null;
  }
}

/* 命令行不带临时目录，但 E2E 实例打开的数据文件在 ops-e2e-* 下。 */
function processTouchesE2ETemp(pid) {
  try {
    const output = execFileSync('lsof', ['-p', String(pid), '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output.includes(E2E_MARKER);
  } catch {
    return false;
  }
}

function isE2EProcess(pid) {
  /* 只认打开的文件路径：命令行可能被外层 shell 的说明文字误伤。 */
  return processTouchesE2ETemp(pid);
}

export function staleE2EListeners(port) {
  return listenerPids(port).filter(isE2EProcess);
}

function markedAncestors(pid) {
  const result = [];
  let current = processParent(pid);
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (isE2EProcess(current)) result.push(current);
    current = processParent(current);
  }
  return result;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitGone(pids, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!pids.some(alive)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !pids.some(alive);
}

export async function cleanupStaleE2EListeners(port, { timeout = 4000 } = {}) {
  const listeners = staleE2EListeners(port);
  if (!listeners.length) return [];
  const parents = [...new Set(listeners.flatMap(markedAncestors))];
  const pids = [...new Set([...listeners, ...parents])];
  console.log(
    `[e2e] 清理 ${port} 上的 E2E 残留进程：${pids.join(', ')}`,
  );
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // 进程可能已退出
    }
  }
  if (await waitGone(pids, timeout)) return pids;
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 进程可能已退出
    }
  }
  await waitGone(pids, 2000);
  return pids;
}
