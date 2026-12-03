# syntax=docker/dockerfile:1

# --- Stage 1: Install workspace dependencies ---
FROM node:22-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/

RUN pnpm install --frozen-lockfile --filter @naia-adk/server...

COPY packages/core packages/core
COPY packages/server packages/server

# --- Stage 2: Minimal non-root runtime ---
FROM node:22-slim AS runtime

ENV NODE_ENV=production
ENV PORT=3141
ENV HOST=127.0.0.1
ENV NAIA_MESSENGER_ENABLED=1
ENV NAIA_MESSENGER_DB=/data/messenger.db
ENV NAIA_MESSENGER_WAKE_SPOOL_DIR=/data/wake-spool

WORKDIR /app

RUN mkdir -p /data /data/wake-spool /data/attachments \
  && chown -R node:node /data /app

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder --chown=node:node /app/packages/core ./packages/core
COPY --from=builder --chown=node:node /app/packages/server ./packages/server

VOLUME ["/data"]

EXPOSE 3141

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3141') + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--import", "tsx", "packages/server/src/cli.ts", "serve", "--host", "127.0.0.1", "--port", "3141", "--root", "/data"]
