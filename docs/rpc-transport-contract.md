# RPC Transport 契约（冻结版 v1）

状态：**FROZEN**（2026-11-12）。实现状态（同日）：

- utilityProcess + parentPort 已实现；`rpc-subscriptions.ts` 负责 end/cancel 幂等与端口释放。
- renderer 通过 `webui/src/api/rpcClient.ts` 封装；`authFetch` 自动映射并在传输失败时回退 REST。
- 订阅绑定 webContents，窗口销毁自动 cancel；后端退出时所有 pending 以 `unavailable` 结束。
- 真机脚本：`e2e/electron/rpc-smoke.mjs`（需 GUI，当前环境未执行）。
变更需主 Agent 评审并升 v2；各并行 Agent 不得自行修改本文件定义的消息形状。

## 1. 进程与初始化顺序

```
Electron main
  1. app.whenReady
  2. startBackend:
     - Node 模式且存在 dist/server.mjs → utilityProcess.fork(server.mjs)
       · backendUtility.on('message') → setupRpcPort
       · 失败/不存在 → spawn + 本地 HTTP（同一进程模型，单写 SQLite）
     - Python 模式 → spawn sidecar
  3. waitForBackend（HTTP 健康检查；两条路径都监听 127.0.0.1:8787）
  4. createWindow → loadApp
renderer
  5. window.opsDesktop.rpcInvoke / rpcSubscribe / rpcCancel / onRpcEvent
```

初始化约束：
- 先建立 port 再创建窗口；窗口创建前允许 RPC 尚未 ready，main 侧排队/回退。
- 同一时刻只允许一个 utilityProcess 写同一个 `OPS_AGENT_DB`（禁止双写）。
- utilityProcess 退出时：`rpcPort=null`，所有 pending 请求以 `unavailable` 结束，renderer 自动回退 HTTP。

## 2. 消息格式（parentPort ↔ main）

请求（main → utilityProcess）：

```ts
{ type: 'rpc', id: string, method: string, payload: object }
```

响应（utilityProcess → main）：

```ts
{ type: 'rpc-result', id: string, ok: true, result?: unknown }
{ type: 'rpc-result', id: string, ok: true, binary: ArrayBuffer } // 附件等二进制，转移所有权
{ type: 'rpc-result', id: string, ok: false, error: RpcErrorPayload }
```

订阅：

```ts
{ type: 'rpc-subscribe', id: string, method: string, payload: object }
{ type: 'rpc-result', id, ok: true, subscription_id: string }
{ type: 'rpc-event', id: string, event: unknown }   // 0..N
{ type: 'rpc-end', id: string }                     // 终态，之后该 id 失效
{ type: 'rpc-cancel', id: string }
{ type: 'rpc-result', id, ok: true, cancelled: boolean }
```

错误载荷：

```ts
interface RpcErrorPayload {
  code: 'invalid_argument' | 'not_found' | 'conflict' | 'unauthenticated'
      | 'permission_denied' | 'unavailable' | 'internal'
  message: string
  status: 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503
  details?: unknown
}
```

状态码映射（冻结）：invalid_argument→422、not_found→404、conflict→409、unauthenticated→401、permission_denied→403、unavailable→503、internal→500。

## 3. 订阅生命周期（冻结）

```
subscribe → result(subscription_id) → event* → end
                │
                └─ cancel → cancelled=true（幂等；end 之后 cancel 返回 false）
```

- 一个订阅只属于一个窗口（webContents）；窗口关闭/刷新必须 cancel 并释放。
- `end` 之后不再发送任何 event；重复 end/cancel 幂等。
- 主进程维护 `id → subscription` 与 `id → webContents` 两张表；订阅 id 全局唯一（`stream-<n>`）。
- 后端在 port 关闭时释放该 port 上全部订阅。

## 4. Renderer 公共 API（冻结）

```ts
window.opsDesktop.transport: 'rpc' | 'http'
window.opsDesktop.rpcInvoke(method, payload?) => Promise<ResultEnvelope>
window.opsDesktop.rpcSubscribe(method, payload?) => Promise<{ ok, id?, subscription_id?, error? }>
window.opsDesktop.rpcCancel(id) => Promise<unknown>
window.opsDesktop.onRpcEvent(cb: (id, event) => void) => () => void
```

- `authFetch` 仅在桌面且 `rpcInvoke` 存在、`transport !== 'http'` 时尝试 RPC；任何传输异常回退 REST，不向调用方暴露传输错误。
- `OPS_AGENT_TRANSPORT=http` 强制关闭 RPC 路径（回退验证用）。

## 5. 二进制通道（冻结）

- 附件读取返回 `Uint8Array/Buffer` → parentPort 以 `binary: ArrayBuffer` 发送并放入 transfer list。
- 禁止 Base64 包装大文件；上限沿用附件 10MB 约束。
- REST `/api/rpc` 对 Buffer 结果仍返回 `application/octet-stream`（服务端/浏览器兼容）。

## 6. 文件所有权（并行期）

| 角色 | 独占文件 | 约束 |
|---|---|---|
| 主 Agent | `node/packages/rpc/src/gateway.ts`、`core-app/src/index.ts`、`server/src/rpc-registry.ts`、`contracts/*`、`docs/*`、`webui/src/api/client.ts` | 负责集成与最终门禁 |
| A transport | `webui/electron/main.cjs`、`webui/electron/preload.cjs`、`webui/src/api/rpcClient.ts`（新建） | 不改 client.ts、不改后端 |
| B subscription/binary | `node/packages/server/src/rpc-parent-port.ts`、`node/packages/server/src/rpc-subscriptions.ts`（新建）、`core-app/src/services/attachments.ts` | 不改 gateway.ts |
| C parity/tests | `node/packages/server/test/rpc-parity*.test.ts`、`node/packages/core-app/test/rpc-batch*.test.ts` | 只写测试，不改生产代码 |
| E e2e | `e2e/electron/**`（新建） | 只写脚本，不执行 GUI |
| V verifier | 无（只读） | 串行跑全量门禁并报告 |

冲突规则：
- 同文件只允许一个 Agent 写；跨文件改动先报主 Agent。
- 每个 Agent 使用独立临时 DB（`mkdtempSync`）与独立端口（≥8890），不占用 8787。
- 连续两次 token 失败，主 Agent 手写该块并停止该 Agent。
- 不新增 `app.inject` fallback；不跳过 parity/E2E。
