# syntax=docker/dockerfile:1

FROM node:20-alpine AS builder
WORKDIR /build

COPY package.json package-lock.json tsconfig.json ./
COPY scripts/build.mjs ./scripts/build.mjs
COPY src ./src

RUN npm ci && npm run build

FROM node:20-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json LICENSE ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=builder /build/dist/cli.mjs ./dist/cli.mjs

USER node

ENTRYPOINT ["node", "/app/dist/cli.mjs"]
