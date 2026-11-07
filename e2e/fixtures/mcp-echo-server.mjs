#!/usr/bin/env node
/* 最小 MCP stdio Server：initialize / tools.list / tools.call，只提供一个只读回显工具。
 * E4 用它验证 MCP 发现与调用链路，不依赖 npx 或外部网络。
 */

import readline from 'node:readline';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const tools = [
  {
    name: 'echo',
    description: 'E2E 回显工具：原样返回 text，用于验证 MCP 调用链路。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: '要回显的文本' } },
      required: ['text'],
    },
    annotations: { readOnlyHint: true },
  },
];

const handle = (message) => {
  if (message.id === undefined || message.id === null) return; // notification
  const { id, method, params } = message;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'e2e-echo', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }
  if (method === 'tools/call') {
    const text = String(params?.arguments?.text ?? '');
    send({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: `E2E-MCP-ECHO:${text}` }], isError: false },
    });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method: ${method}` } });
};

const reader = readline.createInterface({ input: process.stdin });
reader.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handle(JSON.parse(trimmed));
  } catch (error) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error) } });
  }
});
