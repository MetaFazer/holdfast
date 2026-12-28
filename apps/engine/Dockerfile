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
EXPOSE 4000

CMD ["node", "apps/engine/dist/index.js"]
