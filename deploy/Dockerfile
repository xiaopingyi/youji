# YOUJI 服务端镜像。
#
# 关键约束：
# - 最终阶段以非 root 运行（node 用户，uid 1000）
# - 带 HEALTHCHECK，编排层能感知"活但不可用"
# - 通过 tini 转发信号，确保 docker stop 能触发 SIGTERM（Node 直接当 PID 1 时收不到）
# - 数据全部落在 /data，备份 = 备份这一个目录

# 基础镜像可通过 build arg 覆盖：
#   国内网络：docker build --build-arg NODE_IMAGE=docker.m.daocloud.io/library/node:22-bookworm-slim .
ARG NODE_IMAGE=node:22-bookworm-slim
ARG APT_MIRROR=http://deb.debian.org/debian
ARG APT_SECURITY_MIRROR=http://deb.debian.org/debian-security

FROM ${NODE_IMAGE} AS build
ARG APT_MIRROR
ARG APT_SECURITY_MIRROR

WORKDIR /app
# better-sqlite3 需要本机编译工具链；镜像站通过 build arg 配置。
RUN sed -i "s|https\?://deb.debian.org/debian-security|${APT_SECURITY_MIRROR}|g; s|https\?://deb.debian.org/debian|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY node/package.json node/package-lock.json ./node/
COPY node/tsconfig.json ./node/
COPY node/packages ./node/packages
COPY node/assets ./node/assets
COPY node/scripts ./node/scripts
COPY contracts ./contracts

WORKDIR /app/node
RUN npm ci \
  && npm run build:backend \
  && npm prune --omit=dev

# 浏览器端界面：与 API 同源托管，构建产物放进运行时镜像。
FROM ${NODE_IMAGE} AS webui-build
WORKDIR /app
COPY webui/package.json webui/package-lock.json ./webui/
RUN cd webui && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
COPY webui ./webui
RUN cd webui && npm run build


FROM ${NODE_IMAGE} AS runtime
ARG APT_MIRROR
ARG APT_SECURITY_MIRROR

# tini 负责把 SIGTERM 转发给 node；否则 Node 作为 PID 1 不会执行我们的优雅关闭逻辑。
# curl 供 HEALTHCHECK 使用。
RUN sed -i "s|https\?://deb.debian.org/debian-security|${APT_SECURITY_MIRROR}|g; s|https\?://deb.debian.org/debian|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends tini curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    OPS_AGENT_STORAGE=local \
    OPS_AGENT_DATA_DIR=/data \
    OPS_AGENT_HOST=0.0.0.0 \
    OPS_AGENT_PORT=8787 \
    OPS_AGENT_SCHEMA=/app/node/dist/schema.sql \
    OPS_AGENT_WEBUI_DIR=/app/webui/dist \
    OPS_AGENT_CONTAINER=1

COPY --from=build /app/node/node_modules ./node/node_modules
COPY --from=build /app/node/dist ./node/dist
COPY --from=build /app/contracts ./contracts
COPY --from=webui-build /app/webui/dist ./webui/dist

# 数据目录归 node 用户所有；命名卷首次挂载时会继承这里的属主。
RUN mkdir -p /data /app/.data && chown -R node:node /data /app/.data
VOLUME ["/data"]

USER node

EXPOSE 8787

# liveness 探针：进程活着即可，不查依赖。
# 用 /api/health 而非 /api/ready，避免数据库短暂不可用时被误杀重启。
# 端口写死：HEALTHCHECK 的 shell 形式在部分构建器里不会展开 ENV 变量，
# 改端口时请同步修改这一行（compose 里覆盖端口属于不推荐用法）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/api/health || exit 1

# tini 作为 init，保证信号转发与僵尸进程回收。
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "node/dist/server.mjs"]

# 停止给 10 秒：我们的优雅关闭上限是 8 秒，留 2 秒余量。
STOPSIGNAL SIGTERM
