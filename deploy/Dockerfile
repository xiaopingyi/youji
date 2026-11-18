FROM node:22-bookworm-slim AS build

WORKDIR /app
# better-sqlite3 需要本机编译工具链
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY node/package.json node/package-lock.json ./node/
COPY node/tsconfig.json ./node/
COPY node/packages ./node/packages
COPY node/scripts ./node/scripts
COPY contracts ./contracts

WORKDIR /app/node
RUN npm ci \
  && npm run build:backend \
  && npm prune --omit=dev

FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    OPS_AGENT_STORAGE=local \
    OPS_AGENT_DATA_DIR=/data \
    OPS_AGENT_SCHEMA=/app/node/dist/schema.sql

COPY --from=build /app/node/node_modules ./node/node_modules
COPY --from=build /app/node/dist ./node/dist
COPY --from=build /app/contracts ./contracts

VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "node/dist/server.mjs"]
