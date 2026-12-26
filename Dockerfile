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

LABEL org.opencontainers.image.title="WarmStash MCP Server" \
      org.opencontainers.image.description="Local MCP server for WarmStash CI forensics, runner comparison, rightsizing, and cache ROI." \
      org.opencontainers.image.url="https://warmstash.com/mcp/" \
      org.opencontainers.image.documentation="https://warmstash.com/mcp/" \
      org.opencontainers.image.source="https://github.com/warmstash/mcp" \
      org.opencontainers.image.vendor="WarmStash" \
      org.opencontainers.image.licenses="Apache-2.0" \
      io.modelcontextprotocol.server.name="io.github.warmstash/mcp"

USER node

ENTRYPOINT ["node", "/app/dist/cli.mjs"]
