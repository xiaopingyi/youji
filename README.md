# YOUJI

本地优先的 AI 运维 Agent：用自然语言完成服务器巡检、排障与变更。读写分级、命令策略、人工审批、执行过程可回放，数据保存在本机。

[产品站](https://youji.iagents.cloud/) · [功能全景](https://youji.iagents.cloud/features.html) · [架构设计](https://youji.iagents.cloud/docs.html#intro) · [安全与权限](https://youji.iagents.cloud/security.html) · [快速开始](https://youji.iagents.cloud/docs.html#quickstart)

![YOUJI 会话界面：磁盘巡检、并行工具调用与结论表格](docs/assets/chat-inspection.png)

> 截图使用虚构主机（10.20.0.x）与示例模型服务，不含真实基础设施信息。

## 这是什么

普通终端把模型输出直接交给 shell，缺少分级与审计。YOUJI 把每次工具调用写入运行事件：只读命令走白名单，写操作默认需要人工审批，执行过程和结果都能在会话中回放。

- **本地优先**：会话、事件、服务器配置与 Wiki 保存在本机 SQLite 单文件，凭据加密存储。
- **可审批**：权限三档、tree-sitter 命令策略、运行时审批三层约束，拒绝会回传给模型。
- **可回放**：思考、工具调用、参数、输出与状态按序号落库，SSE 可从任意序号续传。
- **可替换模型**：支持 OpenAI Chat Completions 与 Anthropic Messages 两条协议，多服务、多模型与内网网关；思考强度/预算、额外请求参数与工具能力可按模型配置。

## 核心能力

| 能力 | 说明 |
|---|---|
| 自然语言排障 | 先只读探查，再决定是否提出变更；互不依赖的命令同轮并行调用 |
| 读写分级 | 只读 / 自动 / 完全三种模式；交互式 Shell 仅在完全模式暴露 |
| 命令策略 | 基于 tree-sitter 解析 Bash，支持 allow / ask / deny 与强制、观察模式 |
| 变更审批 | 仅本次批准、重复此命令 30 分钟、拒绝；命令原文与风险标签进入事件 |
| 过程回放 | 运行事件按序号持久化，历史快照过滤瞬态增量，断线可续传 |
| 中断与恢复 | 停止会终止在途进程并写入 cancelled；重启时未完成运行标记为中断 |
| 主机接入 | SSH 密钥、密码、ssh-agent、ProxyJump 跳板、兼容 tssh 的堡垒机、Agent 端点 |
| 项目知识 | 工作区服务器清单、项目 Wiki、MCP 工具目录、专家与技能 |
| 记忆内核 | 独立 `memory.db`；短期/长期记忆、trigram FTS、向量、来源准入、Markdown 镜像、租户/ACL 字段 |
| 桌面端 | Electron 桌面壳，内嵌后端进程；提供 macOS 与 Windows 打包脚本 |

## 架构

五层结构：界面层（React / Electron）→ 接入层（Fastify / REST + RPC / SSE）→ 运行时（Agent 循环 / 策略 / 审批）→ 工具层（SSH / Shell / MCP）→ 存储层（SQLite WAL / SecretBox）。

一次运行的时序、事件类型与回放细节见 [架构设计](https://youji.iagents.cloud/docs.html#intro)；权限模型与威胁边界见 [安全与权限](https://youji.iagents.cloud/security.html)。

```text
webui/    React + Vite + Electron 界面与桌面壳
node/     Fastify 接入、RPC manifest、Agent 运行时、工具与 SQLite 仓储
e2e/      Playwright 端到端、真实模型验收、官网 SEO 检查
docs/site/ 静态产品站（线上地址 https://youji.iagents.cloud/）
deploy/   部署说明与进阶 compose（仅 SQLite 单进程）
docker-compose.yml  可直接复制的单容器部署配置
```

### 记忆内核（Memory Core）

记忆已从业务库拆到独立 `memory.db`：短期任务总结只存摘要与 transcript 指针，长期记忆按 revision 追加，支持 trigram 中文检索、向量召回、来源等级准入、质量/时效、操作日志、人工冲突队列与 Markdown 镜像。运行时先召回新内核，未命中再回退旧记忆表；旧接口返回原字段并附加质量/来源/时效字段。

- Schema：`docs/memory-schema-v1.sql`（测试校验用）
- 迁移命令：`cd node && tsx scripts/memory-migrate.mjs --source .data/ops-agent.db --target .data/memory.db --dry-run`
- 性能基线：`cd node && tsx scripts/memory-bench.mjs --count 10000 --queries 100`
- 备份/校验/恢复：`tsx scripts/memory-backup.mjs ...`
- 基线/双读差异/召回对比/健康快照：`memory-baseline.mjs`、`memory-diff.mjs`、`memory-recall-diff.mjs`、`memory-health.mjs`

## 快速开始

前置：Node.js 22+（better-sqlite3 原生模块）、一个 OpenAI 兼容或 Anthropic Messages 模型服务；E2E 另需系统 Chrome。

```bash
git clone https://github.com/xiaopingyi/youji.git
cd youji

cd node && npm install
cd ../webui && npm install

# 复制根目录 .env.example 为 .env，填写模型 Base URL / API Key / 模型名
cd .. && cp .env.example .env

# 启动隔离的 dev 后端 + Vite（默认 8899 / 5174，数据目录 ~/.ops-agent-dev）
cd webui && npm run dev:web
```

打开 `http://127.0.0.1:5174/`，在「设置 → 模型服务」与「设置 → 连接管理」中完成配置，然后新建会话发起第一次只读巡检。完整步骤、桌面端打包与常见问题见 [快速开始](https://youji.iagents.cloud/docs.html#quickstart)。

## Docker 部署（NAS / 服务器）

有一台常在线的 NAS、小主机或云服务器，希望手机、平板与其他电脑共用同一份数据？把下面的 `docker-compose.yml` 复制到任意目录（例如 NAS 的 `/volume1/docker/youji/`），按需修改环境变量后执行 `docker compose up -d` 即可。镜像为公开的 `ghcr.io/xiaopingyi/youji:latest`（linux/amd64 + linux/arm64）。

```yaml
# YOUJI 单实例自托管部署（可直接复制使用）。
#
# 用法：
#   1. 把本文件保存为 docker-compose.yml（放在任意目录，
#      例如 NAS 的 /volume1/docker/youji/）
#   2. 按需修改下面的环境变量：至少把 OPS_AGENT_ALLOWED_HOSTS 改成
#      NAS 的局域网 IP 或域名；模型服务可以现在填写，也可以先留空，
#      启动后在界面「设置 → 模型服务」里配置
#   3. 启动：docker compose up -d
#   4. 查看首次绑定令牌：docker compose logs api
#   5. 浏览器打开：http://<这台机器的IP>:8787
#
# 升级：docker compose pull && docker compose up -d
# 数据：全部保存在 youji_data 卷（容器内 /data），升级、重建容器都不会丢。
# 备份：docker run --rm -v youji_data:/data -v "$PWD":/backup alpine \
#   tar czf /backup/youji-$(date +%F).tar.gz -C /data .
#
# 敏感项（OPS_AGENT_API_KEY、OPS_AGENT_API_TOKEN）建议写在同目录 .env 文件里，
# compose 会自动读取 .env 做变量替换；也可以直接修改本文件，但不要提交到 Git。

services:
  api:
    image: ghcr.io/xiaopingyi/youji:latest
    # 宿主机 8787 → 容器 8787。如端口被占用，改左边端口，例如 "18787:8787"。
    # 该映射监听所有网卡，局域网内可直接访问；公网访问请配合反向代理与 HTTPS。
    ports:
      - "8787:8787"
    environment:
      # ---- 运行参数（一般不需要改）----
      OPS_AGENT_HOST: "0.0.0.0"
      OPS_AGENT_PORT: "8787"
      OPS_AGENT_DATA_DIR: /data
      OPS_AGENT_DB: /data/ops-agent.db
      OPS_AGENT_SCHEMA: /app/node/dist/schema.sql
      # 声明运行在容器内：容器内会拒绝 OPS_AGENT_DISABLE_API_AUTH=1 等危险开关。
      OPS_AGENT_CONTAINER: "1"
      # ---- 模型服务（可选；留空则启动后在界面里配置）----
      # 敏感项：API Key 建议写在同目录 .env 文件里，不要提交到 Git。
      OPS_AGENT_BASE_URL: ${OPS_AGENT_BASE_URL:-}
      OPS_AGENT_API_KEY: ${OPS_AGENT_API_KEY:-}
      OPS_AGENT_MODEL: ${OPS_AGENT_MODEL:-}
      # ---- 访问与反向代理（可选）----
      # 用局域网 IP 或域名访问时必填：填 NAS 的局域网 IP 或域名（多个用逗号分隔），
      # 例如 192.168.1.10 或 youji.example.com；否则会返回 403 forbidden host。
      OPS_AGENT_ALLOWED_HOSTS: ${OPS_AGENT_ALLOWED_HOSTS:-}
      # 对外访问地址，例如 https://youji.example.com；用于生成回调与展示链接。
      OPS_AGENT_PUBLIC_URL: ${OPS_AGENT_PUBLIC_URL:-}
      # 仅当服务位于反向代理之后时设为 1，后端才会采信 X-Forwarded-* 头。
      OPS_AGENT_TRUST_PROXY: ${OPS_AGENT_TRUST_PROXY:-0}
      # 程序化访问用的固定 API Token；留空则自动生成到 /data/api-token。
      OPS_AGENT_API_TOKEN: ${OPS_AGENT_API_TOKEN:-}
    volumes:
      # 所有状态（SQLite 数据库、密钥、设备凭证、附件、设置）都在这个卷里。
      - youji_data:/data
    # docker stop 后给 Node 10 秒优雅关闭：在途任务标记 cancelled 再退出。
    stop_grace_period: 10s
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:8787/api/health"]
      interval: 30s
      timeout: 5s
      start_period: 30s
      retries: 3

volumes:
  # 固定卷名，便于备份与迁移；删除这个卷会丢失全部数据。
  youji_data:
    name: youji_data
```

启动与访问：

```bash
docker compose up -d          # 启动（首次会自动拉取镜像）
docker compose logs api       # 查看日志，首次启动会打印一次性绑定令牌
docker compose ps             # 确认状态为 healthy
curl http://127.0.0.1:8787/api/health   # 健康检查
```

浏览器打开 `http://<这台机器的IP>:8787`（本机为 `http://127.0.0.1:8787`），粘贴启动日志或 `/data/bootstrap-token` 中的令牌完成首次绑定；这台设备成为管理员，令牌立即作废。后续设备在「设置 → 连接与设备」申请接入，由管理员批准。

**环境变量**：`OPS_AGENT_BASE_URL` / `OPS_AGENT_API_KEY` / `OPS_AGENT_MODEL` 用于首次启动时初始化模型服务（留空也可以，启动后在「设置 → 模型服务」里配置）；`OPS_AGENT_ALLOWED_HOSTS` 填访问用的局域网 IP 或域名（多个用逗号分隔，用 `localhost` / `127.0.0.1` 访问可留空）；`OPS_AGENT_PUBLIC_URL` 填对外地址（如 `https://youji.example.com`）；`OPS_AGENT_TRUST_PROXY=1` 仅在反向代理之后使用；`OPS_AGENT_API_TOKEN` 是程序化访问用的固定 Token（留空自动生成到 `/data/api-token`）。敏感项建议写在同目录 `.env` 文件里（compose 会自动读取做变量替换），不要提交到 Git。

**数据持久化**：所有状态（SQLite 数据库、密钥、设备凭证、附件、设置）都在 `youji_data` 卷（容器内 `/data`）里，升级或重建容器不会丢失。备份：

```bash
docker run --rm -v youji_data:/data -v "$PWD":/backup alpine tar czf /backup/youji-$(date +%F).tar.gz -C /data .
```

**升级**：

```bash
docker compose pull && docker compose up -d
```

**反向代理 / HTTPS**：不要把 8787 直接暴露到公网。建议用 Caddy / Nginx 终结 TLS 后反代到 `http://127.0.0.1:8787`，并设置 `OPS_AGENT_PUBLIC_URL=https://你的域名`、`OPS_AGENT_ALLOWED_HOSTS=你的域名`、`OPS_AGENT_TRUST_PROXY=1`；SSE 需要关闭响应缓冲（Nginx 加 `proxy_buffering off;` 与 `proxy_read_timeout 3600s;`）。仓库内 `deploy/docker-compose.yml` 另提供 `--profile public`（Caddy 自动申请证书）与 `--profile tunnel`（Cloudflare 隧道）两种进阶部署方式，详见 [deploy/README.md](deploy/README.md)。

## 测试与验收

```bash
# 后端门禁：typecheck + 全量用例 + 路由契约覆盖
cd node && npm run typecheck && npm test
cd node && npm run coverage:routes

# 浏览器端到端：A 用户旅程 / B 主机 / C 失败注入 / D 容量 / E 功能 / F 打包
node e2e/run.mjs --suite a
node e2e/run.mjs --suite b   # 需要 e2e/config/hosts.env 中的测试主机

# 真实模型验收（密钥只放在环境变量，不要提交）
E2E_BASE_URL=... E2E_API_KEY=... E2E_MODEL=... node e2e/real-acceptance.mjs

# 官网渲染与 SEO 检查（先启动静态服务）
npx serve docs/site -l 5180
node e2e/site-check.mjs
```

2026-11 的基线：A 套件 13 项全部通过（含审批过期重新发起、停止后继续保留已执行步骤、长消息折叠、长命令摘要对齐、记忆自动召回与记忆面板）；A–F 历史基线为 41 项通过、12 项因外部环境缺失显式跳过；真实模型验收 4/4（流式、审批写入、停止打断、重启恢复）。

## 文档站与收录

`docs/site/` 是可直接静态托管的站点，包含 6 个可索引页面：

- 语义化 HTML，正文不依赖 JavaScript 渲染；禁用 JS 仍可完整阅读。
- 每页独立 `title` / `description` / 绝对 canonical，Open Graph 与 Twitter 卡片。
- 结构化数据：WebSite、SoftwareApplication、FAQPage、TechArticle、BreadcrumbList、HowTo。
- `sitemap.xml`、`robots.txt`、`llms.txt`、`.nojekyll`、1200×630 OG 封面。
- 图片带 `alt` 与固有尺寸，首屏纯文本，无外部字体与 CDN 依赖。

当前线上站点为 `https://youji.iagents.cloud/`，源目录为 `docs/site/`。如果更换域名，需要同步替换：

- `docs/site/*.html` 中的 canonical、`og:url`、`og:image`、Twitter 图片地址与 JSON-LD URL
- `docs/site/sitemap.xml`、`docs/site/robots.txt`、`docs/site/llms.txt`、`docs/site/index.html` 的 `hreflang`
- `docs/site/download.html` 中指向 `https://youji.iagents.cloud/releases/...` 的下载链接

上线后建议在 Google Search Console、Bing Webmaster Tools 与百度搜索资源平台提交 sitemap，并按各平台给出的验证方式补充站点验证 meta。

### 官网发布

线上站点由新加坡服务器 `oracle2`（`140.245.55.195`，SSH 别名 `oracle2`）上的 Docker 容器 `youji-site`（`nginx:1.27-alpine`）提供：容器只读挂载 `/srv/youji-site` → `/usr/share/nginx/html`，监听 `8090`。阿里云 ESA 站点 `iagents.cloud` 将 `youji.iagents.cloud` 反代到该服务器，证书由服务器上的 Lucky 使用 Let's Encrypt 管理。

发布步骤（先在本地确认预览无误，再执行）：

1. 将 `docs/site/` 的文件同步到 `oracle2:/srv/youji-site`。
2. 保留服务器上的 `/srv/youji-site/releases/v0.1.0/` 桌面安装包目录（它不在仓库里，下载页的 `https://youji.iagents.cloud/releases/v0.1.0/...` 链接依赖它）。
3. 如 CDN 仍返回旧内容，刷新阿里云 ESA 缓存。

## 配置与数据存放

- **`settings.json`（数据目录下，0600）**：模型服务与模型目录、MCP、命令/工具策略、审批与运行时默认值。可手工编辑，改动在启动时或下次设置操作时校验并同步；密钥只写 `secret://` 引用。
- **`ops-agent.db`（SQLite WAL）**：会话、运行、审批、Wiki/知识、服务器资产、监控、审计与用量等运营数据，同时保存 `settings.json` 的投影，供运行时查询。
- **`settings.key`**：密文主密钥，必须与数据库一起备份；丢失后已保存的密钥无法恢复。
- **本机 UI 状态**：Electron 的 `window-state.json` 与渲染层 localStorage（主题、侧栏宽度、显示偏好），不参与配置同步。

备份时同时复制 `settings.json`、数据库文件和 `settings.key`。配置文件损坏时保留上一次可用投影继续运行，并在设置页提示错误。

会话附件默认保留 90 天（`OPS_AGENT_ATTACHMENT_RETENTION_DAYS`，0 关闭），已结束的 Agent 任务保留 30 天（`OPS_AGENT_AGENT_JOB_RETENTION_DAYS`，0 关闭）；到期由后台维护任务删除记录与附件文件，不影响消息正文。

## 桌面更新

桌面端使用 `electron-updater` + generic 静态更新源，下载与安装都由用户触发：

- **检查时机**：启动 15 秒后检查一次，之后每 6 小时一次；也可以在「设置 → 关于与诊断 → 软件更新」或菜单「配置 → 检查更新…」手动检查。`OPS_AGENT_DISABLE_UPDATE_CHECK=1` 可关闭自动检查。
- **更新源**：打包时由 electron-builder 的 `publish` 配置生成 `app-update.yml`；本地联调可用 `OPS_AGENT_UPDATE_URL=https://…` 覆盖（只允许 HTTPS，localhost 例外）。`OPS_AGENT_UPDATE_CHANNEL=beta` 可切换预发布渠道。
- **发布产物**：macOS 需要 zip + `.blockmap` + `latest-mac.yml`；Windows 为 NSIS 安装器 + `latest.yml`。先上传版本产物，最后原子替换清单文件。
- **签名要求**：macOS 的 Squirrel 更新会校验签名，正式发布必须完成 Developer ID 签名与公证；未签名包只能手动安装新版本。

生成 macOS 更新产物（把 URL 换成语义版本目录）：

```bash
OPS_AGENT_UPDATE_URL=https://updates.example.com/youji \
npx electron-builder --mac zip --arm64 \
  -c.publish.provider=generic -c.publish.url=$OPS_AGENT_UPDATE_URL
```

## 安全模型

- 权限模式决定工具暴露，交互式 Shell 只在完全模式注册。
- 命令策略在执行前解析 Bash 语法树，高风险模式要求审批或直接拒绝。
- 写工具带 `always_ask` 元数据，批准范围与命令原文一同落库。
- MCP 工具启用后直接进入模型工具列表；开启「信任只读注解」后，自称只读的工具免审批，写工具仍需审批。注解由 Server 自报，只对可信 Server 开启。
- 本机文件访问默认无授权目录；访问未授权目录会先弹审批：可选“本次任务”或“始终允许”；始终允许会把目录写回设置页授权列表，可随时撤销。会话绑定工作区时，工作区文件夹自动作为读+写根目录；上传仍需单独授权。授权目录可细分读/写/上传，敏感目录始终拒绝，写与上传需审批，上传校验大小并返回 sha256。
- 只读网页访问使用 `web_fetch` / `web_search` / `web_images`，默认自动放行；只允许 http/https，禁止本机、内网和云元数据地址，并限制重定向、响应大小与超时。访问网页不要用 `workspace_shell` 执行 curl/wget，避免误触发 Shell 审批。
- 审批过期不要求停止任务：过期卡片可“重新发起审批”，沿用原调用与参数；继续任务时会把已完成的工具调用和结果作为真实 tool 消息注入上下文，避免重复执行已经完成的步骤。
- 停止会话会同时作废仍在等待的审批（`system:stop`），避免批准一个不会恢复运行的操作；运行已停止后，审批接口会直接拒绝决策。
- 运行结束（含失败/取消）自动沉淀任务总结、环境、坑与决策；运行开始及每 6 次工具调用自动召回最相关记忆与历史片段，审批恢复优先沿用中断前的完整消息。
- 失败或中断的上传任务默认保留 7 天用于续传，到期后清理远端临时文件与任务记录（`OPS_AGENT_UPLOAD_JOB_RETENTION_DAYS`）；主机不可达时保留记录，下一轮维护重试。
- 凭据加密存储、界面掩码、不写日志；主机密钥变化明确拒绝；认证失败不自动重试。
- 单实例自托管、多设备访问：Mac、手机等获批设备共享同一份数据与会话；没有用户账号和数据隔离。设备角色只限制操作能力，审计粒度到会话与运行。

它不是堡垒机，也不是沙箱。生产使用仍需主机侧最小权限、审计日志与变更流程。

## 边界

- 应用自身只支持 **SQLite 单进程**；PostgreSQL 模式已冻结并移除，部署时不要同时启动 API 与 worker 两个容器。
- 不提供多实例集群、多用户数据隔离或多人协作；多设备通过同一自托管实例访问，不共享数据库文件。事件模型为未来同步能力预留空间。
- 桌面端提供手动触发的在线更新（检查→下载→重启安装）；macOS 自动替换要求 Developer ID 签名与公证，未签名包仍需手动安装。Windows 产物尚无持续集成运行验证，也不提供沙箱隔离。
- 桌面端与端到端测试需要本机 Chrome；部分主机场景需要真实 SSH 环境，缺失时会显式跳过而不是伪造通过。

## 演示

5 分钟演示动线与每步对应的架构卖点见 [docs/DEMO.md](docs/DEMO.md)。

## 许可证

本项目采用 GNU Affero General Public License v3.0（AGPL-3.0-only），详见 [LICENSE](LICENSE)。
