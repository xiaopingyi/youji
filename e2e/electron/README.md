# Electron RPC 冒烟（真机）

验证 desktop Node 后端的 MessagePort RPC 通路，覆盖请求、错误码映射与订阅错误契约。

## 前置

1. 构建后端与前端：
   ```bash
   cd node && node scripts/build.mjs
   cd ../webui && npm run build
   ```
2. 安装 Playwright（只需 core，不下载浏览器）：
   ```bash
   npm i -D playwright-core
   ```
3. 需要图形会话（脚本会启动应用窗口）。

## 运行

```bash
node e2e/electron/rpc-smoke.mjs
```

- 默认走 RPC（`OPS_AGENT_TRANSPORT` 未设置等价 rpc）。
- HTTP 回退验证：`OPS_AGENT_TRANSPORT=http node e2e/electron/rpc-smoke.mjs`。
- 退出码：0 成功；1 断言失败（并输出 `e2e/electron/failure.png`）；2 缺少 playwright-core。

## 覆盖

- `sessions.list` 返回 `{ ok: true, result: [] }`。
- `rpcSubscribe('runs.events', { run_id: 'missing-run' })` 返回 `not_found`，不挂起。
- `settings.local.pick-folder.create` 返回 `unavailable` 且 HTTP 语义为 503。

协议定义见 `webui/src/api/rpcClient.ts` 与 `node/packages/server/src/rpc-subscriptions.ts`。
