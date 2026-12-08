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
pnpm --filter @tokojojo/web codegen
pnpm --filter @tokojojo/web typecheck
pnpm --filter @tokojojo/web lint
pnpm --filter @tokojojo/web test
pnpm --filter @tokojojo/web build
pnpm --filter @tokojojo/web check:demo-bundle
```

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

## Local development

1. Prepare the API database once from the repository root:

   ```bash
   cp .env.example .env
   podman-compose -f compose.dev.yaml up -d
   pnpm db:migrate
   pnpm db:seed
   ```

   The seed creates the development accounts `owner`, `admin`, `kasir`, and
   `gudang`. See [`apps/api/README.md`](../../apps/api/README.md) for the
   development-only password and account rules; never copy a password into web
   source or fixtures.

2. Start the API on `http://localhost:3000` with development behavior enabled:

   ```bash
   APP_ENV=development pnpm --filter @tokojojo/api exec tsx src/server.ts
   ```

3. Start the web app:

   ```bash
   pnpm --filter @tokojojo/web dev
   ```

   Vite proxies `/graphql` to `http://localhost:3000`. Keep the dashboard and
   API on the same origin in development (Vite proxy) and production (Caddy).
   The `__Host-tokojojo_session` cookie is HttpOnly; JavaScript never reads it.
   The `__Host-tokojojo_csrf` cookie is readable, but only on the same host that
   set it. A separate API hostname would break the CSRF header even though login
   succeeded.

   `__Host-` cookies are host-only, `Path=/`, and `Secure`; browsers require a
   secure context (HTTPS, or localhost in modern browsers). Do not set a
   `Domain` attribute or try to read the session cookie from JavaScript.

## Data source flag

`VITE_DATA_SOURCE` defaults to `api`. The mock value is honored only when
`import.meta.env.DEV` is true:

```bash
VITE_DATA_SOURCE=mock pnpm --filter @tokojojo/web dev
```

- `api` mode uses the real `login`, `logout`, and `me` operations. The login
  screen shows only the employee form; API-mode login never falls back to the
  mock repository.
- `mock` mode keeps the in-memory mock repository and demo account panel for
  local UI work and issue #42. It is compile-time disabled in production even if
  the variable is set.
- W2 read screens use the real GraphQL repository in API mode, including
  role-gated dashboard, catalog, stock, purchasing, sales, finance, reports,
  users, and settings reads. Write methods still use the mock seam until W3. The
  flag itself is a proposal pending the owner in issue #57.

## GraphQL code generation

Operations live in `packages/graphql/operations/web/` and are generated from the
exported SDL:

```bash
pnpm --filter @tokojojo/web codegen
pnpm --filter @tokojojo/web codegen && git diff --exit-code
```

The second command is the staleness check; it is intentionally not part of CI,
so generated files are committed with every operation change. The generated
files live in `src/data/gql/` and code only imports generated operation names
and types, never hand-written API strings. `src/data/gql/documents.test.ts`
parses every web document and validates it against `schema.graphql` with
GraphQL.js, so an unknown field fails the test.

## Auth behavior (W1)

- Login is the `login(input: { username, password })` mutation with
  `X-Client-Platform: WEB` on every request. The response sets the HttpOnly
  session cookie and the readable CSRF cookie; no token is stored in
  JavaScript, `localStorage`, `sessionStorage`, IndexedDB, URLs, or logs.
- Mutations except login send a freshly-read `X-CSRF-Token`. A mutation with no
  CSRF cookie is not sent and follows the lost-session path. Logout with no
  cookie only clears local state.
- GraphQL failures stay HTTP 200 and carry `extensions.code`; they are mapped to
  typed UI errors. A pre-GraphQL HTTP 403 JSON body is an origin/CORS rejection,
  not an auth failure. HTTP 401 is never treated as a session signal.
- A mutation `FORBIDDEN` response is re-checked with `me` before showing "no
  access"; if that check is unauthenticated or the user is disabled, the global
  session handler runs instead.
- `UNAUTHENTICATED` or `USER_DISABLED` clears the TanStack Query cache, resets
  the in-memory user, and returns to `/login` with a notice. Login and logout
  also clear the cache so one user never sees another user's data.
- The session lasts 60 minutes absolute with no refresh. An active user therefore
  sees the session-expired notice every hour; forms are never re-submitted
  automatically.
- Queries do not retry auth, forbidden, validation, not-found, conflict, or
  origin-rejection errors. Network and 5xx failures retry at most twice with
  backoff. Mutations never retry automatically.
- Role navigation is a static convenience table aligned with
  `apps/api/src/auth/permissions.ts`; the server remains authoritative. Admin
  modules (users/audit, reports, finance, settings writes, devices/sessions) are
  OWNER/ADMIN only, and CASHIER does not get the stock-document routes.

## Manual GraphQL testing

The API mounts Altair at `http://localhost:3000/altair/` for development/test
only (`apps/api/src/http/altair.ts`), preconfigured with
`X-Client-Platform: WEB`. GraphiQL is available at `/graphql` only when the API
is not production (`apps/api/src/graphql/yoga.ts`). Add the platform header
manually in GraphiQL, and read the CSRF cookie to send `X-CSRF-Token` on
mutations.

## Tests and the mock boundary

Existing mock-backed tests keep running in mock mode: `vitest.config.ts` sets
`VITE_DATA_SOURCE=mock` for the suite, and their assertions are unchanged.
API/auth tests never use the network; they install a small fetch stub under
`src/test/`. `check:demo-bundle` scans the production build for demo credentials
and demo copy.

## Feature flow

1. Add or update the operation in `packages/graphql/operations/web`.
2. Run `pnpm --filter @tokojojo/web codegen` and commit the generated output.
3. Use the generated document with the shared GraphQL client.
4. Wrap reads/mutations with TanStack Query and invalidate affected keys.
5. Keep ACL checks server-side; UI hiding is convenience only.
6. Add a Vitest test for non-trivial state, formatting, or error mapping.
7. Run typecheck, lint, format check, tests, and build before opening a PR.

## UI rules

- Keep the admin shell responsive; tables must handle empty/loading/error states.
- Use Kobalte primitives and Tailwind; avoid a second component system.
- Money and quantities are decimal strings; format them for display, never
  parse them into floats for authoritative calculations.
- Do not calculate prices or stock on the client as the source of truth.
- Role-aware navigation and actions are implemented in the UI; the backend remains authoritative for authorization.
- Cost visibility is role-gated: CASHIER never sees HPP, stock value, COGS, profit, margin, or cost CSV columns; WAREHOUSE sees stock/purchase cost but not dashboard profit; null cost renders `—`, never `0`.

## Before PR

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm --filter @tokojojo/web test
pnpm --filter @tokojojo/web build
pnpm --filter @tokojojo/web check:demo-bundle
```
