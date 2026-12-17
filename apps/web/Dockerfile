FROM docker.io/library/node:26.13.1-trixie-slim AS builder

WORKDIR /app

RUN npm install -g pnpm@12.23.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/pos/package.json apps/pos/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY packages/graphql/package.json packages/graphql/package.json

RUN pnpm install --frozen-lockfile --filter @tokojojo/web...

COPY packages/ui packages/ui
COPY packages/graphql packages/graphql
COPY apps/web apps/web
COPY infra/Caddyfile infra/Caddyfile

RUN pnpm --filter @tokojojo/web build \
  && pnpm --filter @tokojojo/web check:demo-bundle

FROM docker.io/library/caddy:2.11.9-alpine AS runtime

COPY --from=builder /app/apps/web/dist /srv/web
COPY --from=builder /app/infra/Caddyfile /etc/caddy/Caddyfile

EXPOSE 80
