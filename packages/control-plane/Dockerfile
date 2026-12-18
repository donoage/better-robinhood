# syntax=docker/dockerfile:1.7
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/control-plane/package.json ./packages/control-plane/

RUN npm ci --workspace=@better-robinhood/shared --workspace=@better-robinhood/control-plane --include-workspace-root=true

COPY packages/shared ./packages/shared
COPY packages/control-plane ./packages/control-plane

RUN npm run build -w @better-robinhood/shared \
 && npm run build -w @better-robinhood/control-plane \
 && npm prune --omit=dev --workspace=@better-robinhood/shared --workspace=@better-robinhood/control-plane --include-workspace-root=false

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --home-dir /app --shell /usr/sbin/nologin app

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/control-plane/package.json ./packages/control-plane/package.json
COPY --from=builder /app/packages/control-plane/dist ./packages/control-plane/dist
COPY --from=builder /app/packages/control-plane/migrations ./packages/control-plane/migrations

USER app
EXPOSE 13601

CMD ["node", "packages/control-plane/dist/index.js"]
