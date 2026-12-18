FROM docker.io/library/node:26.13.1-trixie-slim AS deps

WORKDIR /app

RUN npm install -g pnpm@12.23.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/pos/package.json apps/pos/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY packages/graphql/package.json packages/graphql/package.json

RUN pnpm install --frozen-lockfile --filter @tokojojo/api...

FROM docker.io/library/node:26.13.1-trixie-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

COPY --from=deps /app /app
COPY apps/api /app/apps/api
COPY --chmod=755 apps/api/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

RUN chown -R node:node /app
WORKDIR /app/apps/api
USER node

EXPOSE 3000

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "--import", "tsx", "src/server.ts"]
