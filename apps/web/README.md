# Web admin dashboard

SolidJS single-page admin dashboard.

## Stack

| Layer        | Choice                                     |
| ------------ | ------------------------------------------ |
| Framework    | SolidJS 1.9.x                              |
| Build        | Vite 8                                     |
| Language     | TypeScript 6.0.x                           |
| Router       | `@solidjs/router` 1.x                      |
| Server state | TanStack Query Solid                       |
| GraphQL      | `graphql-request` + GraphQL Code Generator |
| UI           | Kobalte + Tailwind CSS 4                   |
| Auth         | HttpOnly cookie + CSRF token               |

No SSR. In production, Caddy serves the static build and proxies `/graphql` on
the same origin; see [`../../infra/README.md`](../../infra/README.md).

## Commands

```bash
pnpm --filter @tokojojo/web dev
pnpm --filter @tokojojo/web typecheck
pnpm --filter @tokojojo/web lint
pnpm --filter @tokojojo/web test
pnpm --filter @tokojojo/web build
pnpm --filter @tokojojo/web check:demo-bundle
```

The Vite dev server proxies `/graphql` to `http://localhost:3000`. The API is
implemented; this dashboard still uses its local mock repository until API wiring
lands in #12.

## Deployment

The production topology serves the web build and `/graphql` from one dashboard
origin through Caddy, with the API on a private network. This is required by the
host-only `__Host-tokojojo_csrf` cookie: the browser must not call a separate API
hostname. The edge configuration, environment variables, and Cloudflare
Tunnel/Access notes live in [`../../infra/README.md`](../../infra/README.md).

The Caddy CSP pins the hash of the inline theme bootstrap in `index.html`. If
that script changes, run `node infra/check-csp-hash.mjs` and update
`infra/Caddyfile`; otherwise the bootstrap is blocked in production without an
obvious application error.

## Current mock boundary

- The dashboard uses the in-memory mock repository; it does not call GraphQL or
  real auth until #12.
- Login accepts demo accounts only in dev builds. Production builds fail mock
  login closed and show the #12 integration notice.
- The demo account panel is DEV-only; demo credentials and copy are compile-time
  stripped from production assets. `check:demo-bundle` verifies the built files.
- Release builds are therefore not production-authenticated yet; do not treat
  mock login as a security boundary.
- Finance receivables remain seeded mock data. Sales returns/voids adjust sale
  and stock state, but receivable balances are refreshed by #12 integration.

## Auth flow (target behavior after #12)

- Login uses the API's HttpOnly session cookie.
- The browser never stores access tokens in JavaScript or `localStorage`.
- Mutations send the CSRF token required by the API.
- GraphQL auth failures stay HTTP 200 and carry `extensions.code`, not an HTTP 401. On `UNAUTHENTICATED` or `USER_DISABLED`, clear local query state and route
  to login; show `FORBIDDEN` as an access error instead.
- The dashboard and `/graphql` share one origin through Caddy; do not call the
  native API hostname from the browser. See
  [`../../infra/README.md`](../../infra/README.md).

## Feature flow

1. Add or update the operation in `packages/graphql/operations`.
2. Run GraphQL Code Generator (wired during client integration in #12).
3. Use the generated document with `graphql-request`.
4. Wrap reads/mutations with TanStack Query and invalidate affected keys.
5. Keep ACL checks server-side; UI hiding is convenience only.
6. Add a Vitest test for non-trivial state or formatting logic.
7. Run typecheck, lint, format check, and build before opening a PR.

## UI rules

- Keep the admin shell responsive; tables must handle empty/loading/error states.
- Use Kobalte primitives and Tailwind; avoid a second component system.
- Money is displayed with `Intl.NumberFormat` from decimal strings.
- Do not calculate prices or stock on the client as the source of truth.
- Role-aware navigation and actions are implemented in the UI; the backend remains authoritative for authorization.
- Cost visibility is role-gated: CASHIER never sees HPP, stock value, COGS, profit, margin, or cost CSV columns; WAREHOUSE sees stock/purchase cost but not dashboard profit; null cost renders `—`, never `0`.

## Before PR

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm --filter @tokojojo/web build
```
