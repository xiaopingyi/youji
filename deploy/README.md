# 部署说明

面向「有一台常在线机器（NAS / 小主机 / 云服务器），希望多端共用」的场景。

> 只在自己电脑上用？不需要看这里，装桌面客户端即可。

> 想直接复制一个 compose 文件就用？仓库根目录的 [`docker-compose.yml`](../docker-compose.yml) 是面向普通用户的最小单容器配置（镜像 `ghcr.io/xiaopingyi/youji:latest`、端口 `8787:8787`、数据卷 `youji_data`），复制到任意目录执行 `docker compose up -d` 即可。下面这份 `deploy/docker-compose.yml` 面向仓库内进阶部署，额外支持本地构建、Caddy 自动 HTTPS 与 Cloudflare 隧道。

以下命令都在**仓库根目录**执行。`--env-file .env` 让 compose 插值读到根目录的 `.env`（compose 文件在 `deploy/` 下，默认只会读 `deploy/.env`）。

默认镜像为 `ghcr.io/xiaopingyi/youji:latest`（可用 `YOUJI_IMAGE` 覆盖）。镜像 package 公开后可直接 `pull`；需要改代码或离线环境时用本地 `build`。如果 package 仍是私有，先 `docker login ghcr.io`。

## 三种部署方式

| 方式 | 命令 | 适用 |
|---|---|---|
| 仅本机 | `docker compose --env-file .env -f deploy/docker-compose.yml up -d` | 同一台机器浏览器访问 |
| 公网 + 域名 | `docker compose --env-file .env -f deploy/docker-compose.yml --profile public up -d` | 有域名、能开 80/443 |
| 无公网 | `docker compose --env-file .env -f deploy/docker-compose.yml --profile tunnel up -d` | 家宽 NAT 后面，走 Cloudflare 隧道 |

## 快速开始（仅本机）

```bash
cp .env.example .env      # 按需修改，至少填模型配置

# 使用预构建镜像（推荐）
docker compose --env-file .env -f deploy/docker-compose.yml pull
docker compose --env-file .env -f deploy/docker-compose.yml up -d

# 或本地构建
# docker compose --env-file .env -f deploy/docker-compose.yml build
# docker compose --env-file .env -f deploy/docker-compose.yml up -d

docker compose --env-file .env -f deploy/docker-compose.yml logs api   # 首次启动会打印设备绑定令牌
```

日志里会看到：

```
  尚未绑定任何设备。用下面的令牌完成首次绑定：
    MLRyIn_jJlKj4LP0G1ho0PzhXPZ1zuF4yqP-2K89oMQ
    文件位置：/data/bootstrap-token
  绑定后该令牌立即作废。
```

浏览器打开 `http://127.0.0.1:8787`，粘贴令牌完成绑定。**这台设备成为管理员。**

## 让手机 / 其他电脑访问

### A. 局域网（同一 WiFi）

1. 把 `deploy/docker-compose.yml` 里 api 的端口映射改为 `"8787:8787"`
2. 在 `.env` 里设置 `OPS_AGENT_ALLOWED_HOSTS=<这台机器的局域网IP>`
3. `docker compose --env-file .env -f deploy/docker-compose.yml up -d`
4. 手机浏览器打开 `http://<局域网IP>:8787`，走「申请接入」流程

**注意**：局域网内任何拿到地址的人都能看到登录页。绑定第一台设备后，
后续设备都必须由管理员在「设置 → 设备」里批准。

### B. 公网直连（推荐给长期使用）

前提：有一个域名，且这台机器能开 80/443。

1. 域名 A 记录指向这台机器
2. `.env` 里设置：

```ini
YOUJI_DOMAIN=youji.example.com
OPS_AGENT_PUBLIC_URL=https://youji.example.com
OPS_AGENT_ALLOWED_HOSTS=youji.example.com
OPS_AGENT_TRUST_PROXY=1
```

3. `docker compose --env-file .env -f deploy/docker-compose.yml --profile public up -d`

Caddy 读取 `YOUJI_DOMAIN` 作为站点域名并自动申请 Let's Encrypt 证书，无需改 `deploy/Caddyfile`。
启动后访问 `https://youji.example.com`。

**为什么 `OPS_AGENT_TRUST_PROXY=1` 是必须的**：不设时后端不采信 `X-Forwarded-Proto`，
会认为请求是 HTTP，导致 `Secure` cookie 不生效、登录态丢失。

### C. 无公网（Cloudflare 隧道）

前提：有一个 Cloudflare 账号和域名（可托管在 Cloudflare）。

1. Cloudflare Zero Trust → Networks → Tunnels → 创建隧道，拿到 token
2. `.env` 里设置 `TUNNEL_TOKEN=<token>`
3. 隧道配置里把 Public Hostname 指向 `http://api:8787`
4. `docker compose --env-file .env -f deploy/docker-compose.yml --profile tunnel up -d`

cloudflared 直接读取容器环境变量 `TUNNEL_TOKEN`（由 compose 从 `.env` 注入），
token 不会出现在命令行参数里。

**代价**：流量经过 Cloudflare，它能看到明文内容（TLS 在它那里终结）。
如果这点不能接受，请不要用这条路。

## 运维

### 健康检查

| 端点 | 用途 | 说明 |
|---|---|---|
| `/api/health` | liveness | 进程活着即 200，不查依赖 |
| `/api/ready` | readiness | 关闭中返回 503，供编排层摘流量 |
| `/api/doctor` | 人工诊断 | 逐项检查 + 修复建议；认证后才返回配置摘要 |

```bash
curl -s localhost:8787/api/doctor | jq
```

`/api/doctor` 会检查：数据库、数据目录、存储路径、设备绑定、HTTPS 配置、环境变量问题。
未认证时只返回基础检查，且不暴露绝对路径。

### 优雅关闭

`docker stop` 会：
1. 先停止接收新任务（`/api/ready` 返回 503）
2. 把在途 run 标记为 `cancelled`（不是 `failed`，用户回看能区分「我停的」和「它崩的」）
3. 清理定时器、连接池、SQLite WAL
4. 8 秒内完成；超时则强退（`stop_grace_period: 10s` 留了余量）

### 升级

```bash
# 使用预构建镜像
docker compose --env-file .env -f deploy/docker-compose.yml pull
docker compose --env-file .env -f deploy/docker-compose.yml up -d

# 本地构建
git pull
docker compose --env-file .env -f deploy/docker-compose.yml build
docker compose --env-file .env -f deploy/docker-compose.yml up -d
```

数据在 `ops_agent_data` 卷（默认实际名称 `deploy_ops_agent_data`）里，升级不丢。

### 备份

```bash
docker run --rm -v deploy_ops_agent_data:/data -v $(pwd):/backup \
  alpine tar czf /backup/youji-$(date +%F).tar.gz -C /data .
```

**备份 = 备份这一个卷**。包含数据库、密钥、设备凭证、附件。

## 安全清单（暴露到公网前逐项确认）

- [ ] 已完成设备绑定，并在「设置 → 设备」里确认只有自己的设备
- [ ] 反向代理已配置，`OPS_AGENT_PUBLIC_URL` 是 `https://`
- [ ] `OPS_AGENT_TRUST_PROXY=1` 且只有反代会连到后端
- [ ] `OPS_AGENT_ALLOWED_HOSTS` 填了域名
- [ ] `docker compose --env-file .env -f deploy/docker-compose.yml ps` 里 api 的端口只绑 `127.0.0.1`（公网流量走 Caddy）
- [ ] 手机端设备权限是「只读」，需要时再提升
- [ ] 已试过 `docker compose --env-file .env -f deploy/docker-compose.yml logs api`，确认没有凭证被打印

## 常见问题

**登录后一直跳回登录页**
→ `OPS_AGENT_TRUST_PROXY` 没开，`Secure` cookie 没被写入。检查反代是否透传 `X-Forwarded-Proto`。

**SSE 不动，界面卡在「运行中」**
→ 反向代理在缓冲响应。Caddy 用 `flush_interval -1`（已写在模板里）；
nginx 需 `proxy_buffering off;` 和 `proxy_read_timeout 3600s;`。

**容器起不来，提示配置被拒绝**
→ 大概率是 `.env` 里留了 `OPS_AGENT_DISABLE_API_AUTH=1`。容器内该开关被硬拒绝。

**忘记 bootstrap 令牌了**
→ `docker compose --env-file .env -f deploy/docker-compose.yml exec api cat /data/bootstrap-token`（仅在尚未绑定设备时存在）。

**所有设备都丢了，进不去**
→ 先备份数据卷，再重置设备授权（清空 `devices` 与 `device_requests`，并生成新的 bootstrap 令牌）：

```bash
docker compose --env-file .env -f deploy/docker-compose.yml exec api \
  node node/dist/ops-agent.mjs device reset
```

命令会打印新的初始化令牌，用它重新绑定第一台设备即可（无需重启）。
**建议提前把管理员设备绑定好，并记住是哪一台。**
