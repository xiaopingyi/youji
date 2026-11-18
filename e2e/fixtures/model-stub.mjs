/* OpenAI 兼容的桩模型：按脚本返回文本 / 工具调用 / 错误，保证 E2E 确定性且零成本。
 *
 * 控制接口：
 *   POST /__script   {steps: [...]}            重置默认脚本队列
 *   POST /__scripts  {scripts: {tag: steps}}   按会话标记分流（并发用例）
 *   GET  /__requests                           返回已收到的请求摘要，供断言
 *
 * 标记：用户消息里带 [[tag]] 时使用对应脚本；否则用默认队列。
 *
 * 脚本步骤：
 *   {type:'text', content:'...'}                     最终回答
 *   {thinking:'...'} / {thinking_chunks:[...]}       先流式输出思考（增量片段）
 *   {type:'tool_calls', calls:[{name, arguments}]}   同一轮发起一个或多个工具调用
 *   {type:'tool_call', name, arguments}              单工具调用的简写
 *   {type:'error', status:503, message:'...'}        返回 HTTP 错误
 *   {type:'delay', ms}                               等待后再继续（用于超时类用例）
 *
 * 任意步骤都可带 repeat:N：连续 N 次请求都返回同一步（后端 SDK 会重试一次，
 * 失败类用例必须让重试也失败，否则第二次请求会落到下一条脚本上）。
 */

import http from 'node:http';

function chunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function usageChunk(prompt = 20, completion = 10) {
  return {
    id: 'chatcmpl-e2e',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'e2e-model',
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}

function baseChunk(delta, finishReason = null) {
  return {
    id: 'chatcmpl-e2e',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'e2e-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function findTag(messages, scripts) {
  const tags = Object.keys(scripts || {});
  if (!tags.length) return null;
  for (const message of messages) {
    const content = typeof message.content === 'string' ? message.content : '';
    for (const tag of tags) {
      if (content.includes(`[[${tag}]]`)) return tag;
    }
  }
  return null;
}

export function createModelStub() {
  const state = {
    steps: [],
    requests: [],
    cursor: 0,
    scripts: {},
    cursors: {},
    holds: {},
  };

  const takeStep = (cursorKey, queue) => {
    const hold = state.holds[cursorKey];
    if (hold && hold.left > 0) {
      hold.left -= 1;
      if (hold.left === 0) delete state.holds[cursorKey];
      return hold.step;
    }
    const cursor = state.cursors[cursorKey] || 0;
    const step = queue[cursor] || { type: 'text', content: '（脚本已用完）' };
    state.cursors[cursorKey] = cursor + 1;
    const repeat = Number(step.repeat) || 0;
    if (repeat > 1) state.holds[cursorKey] = { step, left: repeat - 1 };
    return step;
  };

  const server = http.createServer((req, res) => {
    const url = req.url || '/';

    if (req.method === 'POST' && url === '/__script') {
      let body = '';
      req.on('data', (data) => { body += data; });
      req.on('end', () => {
        try {
          state.steps = JSON.parse(body || '{}').steps || [];
          state.cursor = 0;
          state.cursors = {};
          state.holds = {};
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, steps: state.steps.length }));
        } catch (error) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(error) }));
        }
      });
      return;
    }

    if (req.method === 'POST' && url === '/__scripts') {
      let body = '';
      req.on('data', (data) => { body += data; });
      req.on('end', () => {
        try {
          state.scripts = JSON.parse(body || '{}').scripts || {};
          state.cursors = {};
          state.holds = {};
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, tags: Object.keys(state.scripts) }));
        } catch (error) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(error) }));
        }
      });
      return;
    }

    if (req.method === 'GET' && url === '/__requests') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.requests));
      return;
    }

    if (req.method !== 'POST' || !url.startsWith('/v1/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    let raw = '';
    req.on('data', (data) => { raw += data; });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(raw || '{}'); } catch { payload = {}; }
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const tag = findTag(messages, state.scripts);
      const queue = tag ? state.scripts[tag] : state.steps;
      const cursorKey = tag || '__default__';
      const step = takeStep(cursorKey, queue);
      if (!tag) state.cursor = state.cursors[cursorKey] || 0;
      const asText = (value) => {
        if (typeof value === 'string') return value;
        if (Array.isArray(value)) {
          return value.map((part) => (typeof part === 'string' ? part : part?.text || '')).join(' ');
        }
        return '';
      };
      state.requests.push({
        at: Date.now(),
        tag: tag || null,
        step: step.type,
        model: payload.model || null,
        stream: Boolean(payload.stream),
        messageCount: messages.length,
        lastRole: messages.length ? messages[messages.length - 1].role : null,
        tools: asText(messages[messages.length - 1]?.content).slice(0, 80),
        // 用例断言提示词/附件/压缩摘要是否进入上下文
        system: asText(messages[0]?.content).slice(0, 20000),
        systems: messages
          .filter((message) => message.role === 'system')
          .map((message) => asText(message.content))
          .join('\n---\n')
          .slice(0, 24000),
        last: asText(messages[messages.length - 1]?.content).slice(0, 20000),
        // 继续任务时断言上一轮工具结果是否作为结构化 tool 消息进入上下文
        toolMessages: messages
          .filter((message) => message.role === 'tool')
          .map((message) => asText(message.content).slice(0, 200)),
      });

      if (step.type === 'delay') {
        await new Promise((resolve) => setTimeout(resolve, Number(step.ms) || 500));
        const next = takeStep(cursorKey, queue);
        if (!tag) state.cursor = state.cursors[cursorKey] || 0;
        return respond(res, payload, next, state);
      }
      return respond(res, payload, step, state);
    });
  });

  return {
    server,
    state,
    listen: () => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    }),
    close: () => new Promise((resolve) => server.close(resolve)),
    reset: (steps) => {
      state.steps = steps;
      state.cursor = 0;
      state.cursors = {};
      state.holds = {};
    },
    setScripts: (scripts) => {
      state.scripts = scripts || {};
      state.cursors = {};
      state.holds = {};
    },
  };
}

function respond(res, payload, step, state) {
  if (step.type === 'error') {
    const status = Number(step.status) || 503;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: { message: step.message || 'stub error', type: 'server_error', code: step.code || 'stub_error' },
    }));
    return;
  }

  const stream = Boolean(payload.stream);
  const calls = step.calls || (step.type === 'tool_call' ? [{ name: step.name, arguments: step.arguments }] : []);
  const thinkingChunks = Array.isArray(step.thinking_chunks)
    ? step.thinking_chunks.map((item) => String(item))
    : step.thinking
      ? String(step.thinking).match(/[\s\S]{1,12}/g) || []
      : [];
  const thinkingFull = thinkingChunks.join('');

  if (!stream) {
    const message = { role: 'assistant', content: calls.length ? null : String(step.content || '') };
    if (thinkingFull) message.reasoning_content = thinkingFull;
    if (calls.length) {
      message.tool_calls = calls.map((call, index) => ({
        id: `call_e2e_${state.cursor}_${index}`,
        type: 'function',
        function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}) },
      }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-e2e',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'e2e-model',
      choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  chunk(res, baseChunk({ role: 'assistant', content: '' }));
  for (const piece of thinkingChunks) {
    chunk(res, baseChunk({ reasoning_content: piece }));
  }

  if (calls.length) {
    calls.forEach((call, index) => {
      chunk(res, baseChunk({
        tool_calls: [{
          index,
          id: `call_e2e_${state.cursor}_${index}`,
          type: 'function',
          function: {
            name: call.name,
            arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}),
          },
        }],
      }));
    });
    chunk(res, baseChunk({}, 'tool_calls'));
  } else {
    const content = String(step.content || '');
    // 分片输出，模拟真实流式
    for (const piece of content.match(/[\s\S]{1,12}/g) || ['']) {
      chunk(res, baseChunk({ content: piece }));
    }
    chunk(res, baseChunk({}, 'stop'));
  }

  if (payload.stream_options?.include_usage) {
    chunk(res, usageChunk());
  }
  res.write('data: [DONE]\n\n');
  res.end();
}
