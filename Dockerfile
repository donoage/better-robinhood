# Multi-stage production container for 24/7 self-hosted Better Robinhood BFF + Web UI
# Keeps SQLite ledger, armed price triggers/OCO brackets, and AES-256-GCM encrypted
# OAuth tokens strictly on YOUR mounted /data volume.

FROM node:22-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy workspace manifests first for layer caching (skip Electron desktop package)
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/fake-robinhood-mcp/package.json packages/fake-robinhood-mcp/tsconfig.json ./packages/fake-robinhood-mcp/
COPY packages/server/package.json packages/server/tsconfig.json ./packages/server/
COPY packages/web/package.json packages/web/tsconfig.json ./packages/web/

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci --ignore-scripts \
  && npm rebuild better-sqlite3

COPY packages/shared ./packages/shared
COPY packages/fake-robinhood-mcp ./packages/fake-robinhood-mcp
COPY packages/server ./packages/server
COPY packages/web ./packages/web

RUN npm run build -w @better-robinhood/shared \
  && npm run build -w @better-robinhood/fake-mcp \
  && npm run build -w @better-robinhood/server \
  && npm run build -w @better-robinhood/web

# Prune devDependencies for a lean production image
RUN npm prune --omit=dev --ignore-scripts

FROM node:22-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV RH_HOST=0.0.0.0
ENV RH_DATA_DIR=/data

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/fake-robinhood-mcp/package.json ./packages/fake-robinhood-mcp/package.json
COPY --from=builder /app/packages/fake-robinhood-mcp/dist ./packages/fake-robinhood-mcp/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/web/package.json ./packages/web/package.json
COPY --from=builder /app/packages/web/dist ./packages/web/dist

RUN mkdir -p /data && chown -R node:node /app /data \
  && printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'DATA_DIR="${RH_DATA_DIR:-/data}"' \
    'if [ "$(id -u)" = "0" ]; then' \
    '  mkdir -p "$DATA_DIR"' \
    '  chown -R node:node "$DATA_DIR"' \
    '  if command -v setpriv >/dev/null 2>&1; then' \
    '    HOME=/home/node exec setpriv --reuid=node --regid=node --init-groups -- "$@"' \
    '  fi' \
    '  HOME=/home/node exec su -s /bin/sh node -c '\''exec "$@"'\'' -- sh "$@"' \
    'fi' \
    'mkdir -p "$DATA_DIR" 2>/dev/null || true' \
    'exec "$@"' \
    > /usr/local/bin/docker-entrypoint.sh \
  && chmod 755 /usr/local/bin/docker-entrypoint.sh

VOLUME ["/data"]
EXPOSE 41973

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.RH_PORT||process.env.PORT||41973;fetch('http://127.0.0.1:'+p+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "packages/server/dist/index.js"]
