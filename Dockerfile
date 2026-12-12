# syntax=docker/dockerfile:1.7
# Multi-stage build for the Next.js standalone server.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build && npm run build:admin

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
RUN addgroup -S app && adduser -S app -G app
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
COPY --from=build --chown=app:app /app/public ./public
# Admin CLI (create-app, create-key, rotate-token-key, ...): docker compose exec <service> node admin.cjs
COPY --from=build --chown=app:app /app/dist-admin/admin.cjs ./admin.cjs
# SQL migrations are applied on first request by src/server/db/client.ts
COPY --from=build --chown=app:app /app/drizzle ./drizzle
# Committed real-LLM benchmark reports (shown read-only in the Attack Lab)
COPY --from=build --chown=app:app /app/docs/results ./docs/results
USER app
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/ >/dev/null || exit 1
CMD ["node", "server.js"]
