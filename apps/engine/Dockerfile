FROM node:22-alpine AS base
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY apps/engine/package.json ./apps/engine/package.json
COPY apps/web/package.json ./apps/web/package.json

RUN npm ci --workspace=@holdfast/shared --workspace=@holdfast/engine

COPY packages/shared ./packages/shared
COPY apps/engine ./apps/engine

RUN npm run build --workspace=@holdfast/shared && npm run build --workspace=@holdfast/engine

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4000
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Startup runs migrations + idempotent seed (without overwriting edited destinations)
CMD ["node", "apps/engine/dist/index.js"]
