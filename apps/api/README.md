# API server

Express GraphQL API for TokoJojo.

## Status

The core PostgreSQL schema, Phase 2 auth/device/offline schema, migrations, seed,
and schema tests are implemented. The Express/Yoga/Pothos foundation, `/healthz`,
request context, error mapping, schema export guard, web auth, native PASETO
auth/refresh, device enrollment/approval/revocation, nonce proof, key rotation,
device/session management, auth audit, catalog, stock receiving/adjustment/
transfer/opname, purchasing/payables, POS shifts, sales, returns, voids, cash flow,
offline tokens/grace, `upgradeOfflineSession`, `syncOfflineBatch`, `syncStatus`,
reports, audit, user administration, settings, audit retention, and the
generated-SDL gate are implemented. All SDL operations now have a resolver.

| Area                                 | State                                                      |
| ------------------------------------ | ---------------------------------------------------------- |
| Core schema + migrations             | Implemented                                                |
| Phase 2 auth/device/offline schema   | Implemented (`0005`)                                       |
| Store/receipt settings + auth nonces | Implemented (`0006`)                                       |
| GraphQL contract                     | Generated from Pothos in `packages/graphql/schema.graphql` |
| Views + append-only ledger guard     | Implemented                                                |
| Development seed                     | Implemented                                                |
| GraphQL / Pothos server              | Implemented (Pothos is the authoring source)               |
| Web auth: login/logout/me            | Implemented                                                |
| Native auth, devices, key rotation   | Implemented                                                |
| Catalog, stock, purchasing           | Implemented                                                |
| Sales, shifts, returns, voids        | Implemented                                                |
| Reports, users, audit, settings      | Implemented                                                |
| Offline token/upgrade/sync           | Implemented                                                |

## Stack

| Layer     | Choice                                        |
| --------- | --------------------------------------------- |
| Runtime   | Node 26 + pnpm                                |
| HTTP      | Express 5                                     |
| GraphQL   | GraphQL Yoga 6                                |
| Schema    | Pothos 4.x                                    |
| ORM       | Drizzle 0.45.x                                |
| Database  | PostgreSQL 19                                 |
| Passwords | Argon2id + versioned server pepper (web auth) |

PostgreSQL is the only service in `compose.dev.yaml` right now. The
production-shaped Caddy/API/PostgreSQL example is
[`../../infra/compose.prod.example.yaml`](../../infra/compose.prod.example.yaml).

## Local database

Start PostgreSQL, copy the environment file, then migrate and seed:

```bash
cp .env.example .env
podman-compose -f compose.dev.yaml up -d

pnpm db:migrate
pnpm db:seed
```

Defaults come from `.env.example`: database `tokojojo`, user `tokojojo`,
password `tokojojo_dev`, exposed only on `127.0.0.1:5432`. Every command reads
`DATABASE_URL`; export it if you do not use the repo-root `.env`.

PostgreSQL 19 does not upgrade an existing 18 cluster; it initializes a fresh
cluster in the same volume. Dump/restore the old data, or delete the
`postgres-data` volume if it is disposable.

### Runtime and deployment

`APP_ENV` is required and must be exactly `development`, `test`, or `production`
(`NODE_ENV` is accepted as a fallback). The API refuses to start when it is unset
or unknown. Introspection and GraphiQL are enabled only for explicit
`development`/`test`; production disables both.

Web and native auth read the versioned server pepper from `PASSWORD_PEPPER` and
`PASSWORD_PEPPER_VERSION`; keep old values as `PASSWORD_PEPPER_V<n>` during a
rotation. Outside `development`, a missing current pepper refuses startup. The
development fallback in `.env.example` is not a production secret.

PASETO v4.public access tokens use `PASETO_ACTIVE_PRIVATE_KEY` (base64url raw
32-byte Ed25519 seed), `PASETO_ACTIVE_PUBLIC_KEY`, and `PASETO_ACTIVE_KID`.
Keep a previous public key as `PASETO_PREVIOUS_PUBLIC_KEY` /
`PASETO_PREVIOUS_KID` during signing-key rotation. Signing keys stay in
podman secrets/environment, never PostgreSQL. Only explicit `development` may
generate an ephemeral key; `test`/`production` refuse startup without configured
keys.

`TRUSTED_PROXIES` is an optional comma-separated list of trusted proxy addresses.
It is empty by default, so `CF-Connecting-IP` and `X-Forwarded-For` are ignored and
the socket address is authoritative. Only configure proxies you control, and only
if each proxy overwrites or strips both headers on every request; otherwise a
client can spoof its rate-limit IP. When the direct peer is trusted,
`CF-Connecting-IP` wins, then the first valid `X-Forwarded-For` entry. The resolver
feeds GraphQL context, `/auth/nonce`, and every rate limiter.

Trusted entries can be exact addresses, IPv4 CIDRs, or the literal `loopback`.
IPv6 CIDRs are not implemented and never match (they fail closed to the direct
peer address). Use `loopback` for `127.0.0.0/8`/`::1` rather than an IPv6 CIDR.

`CORS_ORIGINS` is an optional comma-separated list of browser origins allowed to
call the API with credentials. Each entry must be an exact origin
(`scheme://host[:port]`); whitespace around entries is ignored. When it is unset,
`development` and `test` allow the built-in local web/TAURI origins
(`http://localhost:5173`, `http://127.0.0.1:5173`, `http://localhost:1420`,
`http://127.0.0.1:1420`, `http://tauri.localhost`, `https://tauri.localhost`, and
`tauri://localhost`), while `production` allows no cross-origin browser origin.
Same-origin requests are always accepted by comparing the `Origin` host with the
request `Host`, even when `CORS_ORIGINS` is unset.

Allowed origins receive `Access-Control-Allow-Origin` echoing that origin and
`Access-Control-Allow-Credentials: true`, so the browser can send the web session
and CSRF cookies. A rejected preflight or unsafe (`POST`/`PUT`/`PATCH`/`DELETE`)
cross-origin request stops before GraphQL with HTTP 403 and the JSON body
`{ "error": { "code": "FORBIDDEN", "message": "..." }, "requestId": "..." }`.
The CSRF cookie `__Host-tokojojo_csrf` is host-only (it has no `Domain`
attribute), so the dashboard and the API must share one host, or the dashboard
must proxy `/graphql` under its own host, for the documented CSRF scheme to work.

`/healthz` returns HTTP 200 with `{ "status": "ok", "time", "version" }` when the
database check passes, and HTTP 503 with
`{ "status": "unavailable", "time", "version" }` when it fails or times out.

The production edge is in [`../../infra/`](../../infra/README.md). Caddy serves
the web build and proxies `/graphql` plus the native `/auth/nonce` endpoint on
the dashboard host, preserving the browser-facing `Host` and overwriting
`CF-Connecting-IP` and `X-Forwarded-For` before forwarding to the API. Set
`TRUSTED_PROXIES` to Caddy's private app-network CIDR (IPv4) and keep
`CORS_ORIGINS` empty. Native clients use the same dashboard origin for
`/graphql` and `/auth/nonce` with PASETO bearer tokens and device signatures,
not the web cookies.

| Command                                     | Purpose                                       |
| ------------------------------------------- | --------------------------------------------- |
| `pnpm dev:api`                              | Run the API with file watching and restart    |
| `pnpm start:api`                            | Run the API without the watcher               |
| `pnpm db:generate`                          | Generate a Drizzle migration                  |
| `pnpm db:check`                             | Check migration consistency                   |
| `pnpm db:migrate`                           | Apply pending migrations                      |
| `pnpm db:seed`                              | Seed the development store (idempotent)       |
| `pnpm db:studio`                            | Open Drizzle Studio                           |
| `pnpm --filter @tokojojo/api test`          | Run the API test suite against `DATABASE_URL` |
| `pnpm --filter @tokojojo/api schema:check`  | Fail if the committed SDL is stale            |
| `pnpm --filter @tokojojo/api schema:export` | Regenerate `packages/graphql/schema.graphql`  |
| `pnpm --filter @tokojojo/graphql check`     | Validate the shared GraphQL contract          |

The API package exposes the same scripts through
`pnpm --filter @tokojojo/api <command>`.

### Manual GraphQL testing

Development and test builds serve the bundled Altair client at
`http://localhost:3000/altair/` (mounted from `altair-static`). It targets
`/graphql` on the same origin; production does not mount it. `altair-static` is
a devDependency and is imported lazily, so production installs do not need it.

- Use Altair to run login, catalog, and dashboard queries with the same cookies
  the web app uses. Altair is preconfigured with `X-Client-Platform: WEB`; in
  GraphiQL, add that header manually before `login` or it returns
  `VALIDATION_FAILED`.
- Mutations need the CSRF token: read the CSRF cookie set by login and send it as
  `X-CSRF-Token`.
- GraphiQL remains available at `/graphql` in development for a zero-setup
  explorer.
- Automated tests use `yoga.fetch` for in-process HTTP injection; see
  `test/yoga-fetch.test.ts`.

Schema reference:
[`SCHEMA.md`](SCHEMA.md) contains generated tables, columns, enums, and a Mermaid
ER diagram; [`schema.dbml`](schema.dbml) is the DBML version for dbdiagram.io or
VS Code DBML. Regenerate both with
`pnpm --filter @tokojojo/api db:docs`. Views and the append-only
guard are documented below.

### Seed

The seed creates one store's development data:

- four staff accounts: `owner`, `admin`, `kasir`, `gudang`
- the development password `tokojojo_dev`, hashed with Argon2id
- four categories, twelve products with units, costs, and per-location
  thresholds
- three suppliers
- opening stock at `WAREHOUSE` and `STORE` via `ADJUSTMENT` movements

It uses fixed UUIDs and upserts, so running it twice does not duplicate rows.
Seeding is refused when `APP_ENV=production` (with `NODE_ENV` as a fallback)
unless `SEED_ALLOW=1` is set.

### Fresh database

The core schema ships as migrations `0000`–`0004`. Phase 2 auth/device/offline
adds `0005_phase2_auth_offline`, store/receipt settings and auth nonces add
`0006_store_settings_auth_nonces`, credential-version token columns add
`0007_credential_version_tokens`, stock request idempotency adds
`0008_stock_request_idempotency`, stock metadata adds `0009_stock_metadata`,
the sale replay fingerprint adds `0010_sale_replay_fingerprint`, sale return
replay keys add `0011_typical_paper_doll`, non-stock write request idempotency
adds `0012_write_request_idempotency`, and create idempotency keys for
category/customer/product/supplier/user add `0013_create_idempotency`.
Migration `0013` only replaces the ledger CHECK constraints and upgrades a
database that already contains `0012` ledger rows in place; a pre-merge dev
database that skipped the earlier incremental chain must still be reset with
the compose `down -v` flow before `pnpm db:migrate`.

Tests expect the migrations to be applied. To replay from scratch on the
disposable local compose database:

```bash
podman-compose -f compose.dev.yaml down -v
podman-compose -f compose.dev.yaml up -d

pnpm db:migrate
pnpm db:seed
pnpm --filter @tokojojo/api test
```

`down -v` deletes the local database volume. Do not run destructive commands
against a shared or production database.

## Run the server

Start the API from the repository root:

```bash
pnpm dev:api
```

`pnpm dev:api` runs `src/server.ts` with Node's watcher and restarts on file
changes. `pnpm start:api` runs the same server without the watcher. Inside the
package these are `pnpm --filter @tokojojo/api dev` and
`pnpm --filter @tokojojo/api start`.

`src/server.ts` loads the repo-root `.env` automatically, so `APP_ENV`,
`DATABASE_URL`, `PASSWORD_PEPPER`, and the PASETO keys come from that file
without exporting them first. `PORT` defaults to `3000` and `HOST` defaults to
`0.0.0.0`; override either in the environment, for example
`PORT=3100 pnpm start:api`.

`GET /healthz` returns `200` with `{ "status": "ok", ... }` when the database
check passes, and `503` with `"status": "unavailable"` when it fails:

```bash
curl -fsS http://localhost:3000/healthz
```

## Core schema

One database represents one store. There is **no `tenant_id`**; a second store
is a separate database/deployment.

| Group              | Tables                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Identity / masters | `users`, `customers`, `categories`, `products`, `product_units`, `product_stock_thresholds`, `suppliers`                    |
| Purchasing         | `purchases`, `purchase_items`, `purchase_payments`                                                                          |
| Stock              | `stock_movements`, `stock_transfers`, `stock_transfer_items`, `stock_opnames`, `stock_opname_items`, `stock_request_ledger` |
| POS / finance      | `cashier_shifts`, `sales`, `sale_items`, `sale_payments`, `sale_returns`, `sale_return_items`, `cash_flows`                 |

Conventions:

- `uuid` primary keys default to PostgreSQL `uuidv7()`.
- Money is `bigint` rupiah; quantities are `numeric(12,3)`.
- Stock has no mutable quantity columns. `stock_movements` is the source of
  truth; corrections are new movements, never edits.
- Business documents are the source of truth for why a movement exists.

## Views and guards

- `v_stock_balances(product_id, location, qty, is_negative)` sums signed
  movements per product and location. Negative stock is allowed and visible.
- `v_sale_balances` exposes `total_amount`, `total_refund`, `paid`,
  `cash_refunded`, `outstanding`, `refund_due`, and `payment_status`
  (`PAID` / `PARTIAL` / `UNPAID`). It applies these formulas:

  ```text
  net_total   = total_amount - total_refund
  net_paid    = paid - cash_refunded
  outstanding = GREATEST(net_total - net_paid, 0)
  refund_due  = GREATEST(net_paid - net_total, 0)
  ```

  `VOIDED` sales are excluded from receivables.

- `v_purchase_balances` exposes `total_amount`, `paid`, `outstanding`, and
  `payment_status` for `OPEN` purchases. Cancelled purchases are excluded.
- A `BEFORE UPDATE OR DELETE` trigger rejects changes to `stock_movements`.
  Inserts remain allowed; append a corrective movement instead.

Document transactions (row locks, stock validation, void/return eligibility,
cash-flow generation) belong in the service layer. The schema enforces the
per-row invariants, not cross-table workflow rules.

## Phase 2

The Phase 2 schema is implemented in `0005_phase2_auth_offline.sql` and the
`apps/api/src/db/schema/` files. It adds sessions, devices/device keys,
refresh/offline tokens, sync batches/events, audit events, user credential
fields, offline shift/sale fields, and `stock_opnames.submitted_at`.
`0006_store_settings_auth_nonces.sql` adds store/receipt settings and the
single-use auth nonce table.

Issue #7 API slices are complete; POS #8 is complete and returns/voids #69 is
closed. Client integration is tracked separately (#12 Web, #13 Android); ACL UI
beyond the server role enum is also client work.

## Contract implementation notes

The API foundation and web auth are implemented. These rules apply to every
server and client implementation.

### Roles and permissions

The static matrix is `apps/api/src/auth/permissions.ts`. A test asserts that every
SDL operation has exactly one policy. Summary:

| Role        | Access                                                                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OWNER`     | All operations                                                                                                                                                  |
| `ADMIN`     | All operations except creating, modifying, deactivating, or resetting an `OWNER`                                                                                |
| `CASHIER`   | Catalog read, customer read/write, stock balance/movement/low-stock/summary read, sales read/create, shifts read/write, dashboard read, settings read           |
| `WAREHOUSE` | Catalog/cost read, supplier read/write, stock read, stock document read, receive/adjust/transfer/opname, purchase read/write/pay, dashboard read, settings read |

OWNER/ADMIN only: discounts, returns, voids, opname approval, finance, reports,
user management, audit, device/session management, and server settings writes.

`stock:read` covers balances, movements, low stock, and summary.
`stock:documents:read` covers the `transfers`/`transfer`/`opnames`/`opname`
documents and is granted to OWNER/ADMIN/WAREHOUSE only; CASHIER does not receive
it.

Android is restricted by a separate server-side allowlist:
`ANDROID_ALLOWED_OPERATIONS` in `apps/api/src/auth/permissions.ts`. It allows
auth/session operations, product/category catalog reads, supplier reads for the
receive picker, stock reads (`stock:read` and `stock:documents:read`),
receive/adjust/transfer/opname writes
(createOpname/submitOpname only; update/review are web-only), store and receipt
settings reads, and `dashboardSummary`. It does not allow supplier or customer
writes, customer reads, opname update/approval/rejection, shifts,
sales/returns/voids, purchases/payables, finance or report queries,
administration, settings writes, offline sync, or `upgradeOfflineSession`. Every
operation outside the allowlist returns `FORBIDDEN` even for an Android
OWNER/ADMIN token. Android never receives an offline token.

`catalogSync.suppliers` is filtered by `suppliers:read` on the effective
principal. CASHIER and TAURI terminal reads without an acting user receive an
empty supplier list; products, categories, and tombstones are unchanged.

### Cost visibility

`cost:read` is granted to OWNER, ADMIN, and WAREHOUSE; CASHIER does not have it.
Cost/profit fields are nullable and return `null` when the effective principal
lacks access, never `0` or the real value.

- `Product.avgCost`, `StockSummary.totalValue`, and
  `StockLocationSummary.value` require `cost:read`.
- `DashboardSummary.cogsTotal`, `grossProfit`, and `marginPercent` require
  `finance:read` (OWNER/ADMIN). CASHIER, WAREHOUSE, and every Android role receive
  `null`.
- `Product.avgCost` sorting requires `cost:read`; otherwise the sort returns
  `FORBIDDEN`. There is no cost filter in the current SDL.
- Sales/inventory report cost fields stay behind `reports:read`.
  `PurchaseItem.unitCost` stays non-null behind `purchases:read`.
- `SaleItem.unitCost` is not exposed. The sale still snapshots the real cost in
  `sale_items.unit_cost`, so stored COGS and report totals are unchanged.
- Web and TAURI user-scoped reads evaluate the effective acting user. TAURI
  terminal reads (`me`, `catalogSync`, `products`, `product`, `categories`,
  `storeSettings`, `receiptSettings`, and own `device`) run as the token subject
  without an acting user, so their cost fields stay `null` even for an
  OWNER-enrolled token.
- Android uses the effective role for `cost:read` (WAREHOUSE sees `avgCost`), but
  Android `dashboardSummary` remains stock-only and its cost/profit fields are
  always `null`.

### Web authentication

- Session cookie: `__Host-tokojojo_session`, HttpOnly, Secure, SameSite=Lax, Path=/.
- CSRF cookie: `__Host-tokojojo_csrf`, readable by JavaScript, Secure, SameSite=Lax.
- Web mutations send `X-CSRF-Token`; the server compares its SHA-256 to
  `sessions.csrf_token_hash` and checks the request origin.
- Web login sends `X-Client-Platform: WEB`.
- GraphQL auth failures return HTTP 200 with `extensions.code`:
  `UNAUTHENTICATED`, `USER_DISABLED`, `FORBIDDEN`, `RATE_LIMITED`, or
  `VALIDATION_FAILED`; device codes arrive with the native/device slice.

### Native authentication

```text
Authorization: Bearer <PASETO access token>
X-Offline-Token: <PASETO offline token>       # upgrade/sync fallback
X-Client-Platform: ANDROID | TAURI
X-Device-Id: <uuid>
X-Device-Key-Id: <string>
X-Nonce: <base64url, 32 bytes>
X-Client-Time: <YYYY-MM-DDTHH:MM:SSZ>
X-Device-Signature: v1:<base64url Ed25519 signature>
X-Acting-User-Id: <uuid>                      # TAURI user-scoped operations
```

`X-Device-Signature` is required for native `login`, `refresh`,
`upgradeOfflineSession`, `syncOfflineBatch`, and `rotateDeviceKey`.

Device enrollment is limited by platform and enrolling role:

| Platform  | Allowed enrolling roles       |
| --------- | ----------------------------- |
| `TAURI`   | `OWNER`, `ADMIN`              |
| `ANDROID` | `OWNER`, `ADMIN`, `WAREHOUSE` |

`CASHIER` cannot enroll a device on either platform. A PENDING device receives
null tokens and no writes until an admin approves it.

Android native login rejects CASHIER with `FORBIDDEN` even if a legacy device
already exists. The error message is generic, an `AUTH_LOGIN_FAILED` audit event
is written with reason `PLATFORM_ROLE_FORBIDDEN`, and no tokens are issued.
TAURI CASHIER login is unaffected by this rule.

Android refresh applies the same CASHIER rejection after device proof, revokes
the refresh family, writes `AUTH_REFRESH_REJECTED`, and issues no tokens. TAURI
CASHIER refresh is unaffected.

TAURI login, refresh, and upgrade are bound to the enrolling account
(`users.id = devices.enrolled_by_user_id`). A different OWNER/ADMIN cannot take
over the terminal: login and upgrade return `FORBIDDEN`, refresh returns
`UNAUTHENTICATED` and revokes the refresh family, each with an
`AUTH_LOGIN_FAILED`/`AUTH_REFRESH_REJECTED` reason `DEVICE_OWNER_MISMATCH`.
Recovery requires revoke plus explicit re-enrollment, never a token takeover.

Native access tokens carry the user's `credential_version`; offline PASETO tokens
carry it in claims and stored metadata, and opaque refresh tokens encode it.
Request context, refresh, offline upgrade, and sync compare it to the current
user row. Mismatches fail with `UNAUTHENTICATED` on access/refresh/upgrade, while a
revoked offline row reports `OFFLINE_TOKEN_EXPIRED`; sync order rejection reports
the same codes in the item result. Access, refresh, and offline tokens issued
before this change lack the version and are rejected, forcing one re-login. The
default native access-token TTL is 20 minutes (`PASETO_ACCESS_TTL_MS`).

The effective platform is the authenticated device platform. `X-Client-Platform`
is only a fallback when there is no device (web login), so an Android token
sending `WEB` or no platform header still gets the Android allowlist and Android
dashboard behavior.

### Nonce endpoint

`GET /auth/nonce` accepts `X-Device-Id` and `X-Device-Key-Id` and returns:

```json
{
  "nonce": "base64url",
  "serverTime": "2026-11-26T10:00:00Z",
  "expiresAt": "2026-11-26T10:02:00Z"
}
```

Nonces are random 32-byte values, stored only as SHA-256, single-use, and valid for
two minutes. The endpoint is rate-limited and allows PENDING devices so they can
receive `DEVICE_PENDING`; it rejects REVOKED devices.

### Device signature

The canonical string is UTF-8 with LF separators and no trailing LF:

```text
v1
<operation>
<device_id>
<key_id>
<nonce>
<client_time>
<payload_hash>
```

`operation` is `login`, `refresh`, `upgradeOfflineSession`, `syncOfflineBatch`, or
`rotateDeviceKey`. `payload_hash` is lowercase hex SHA-256 of:

| Operation               | Payload                         |
| ----------------------- | ------------------------------- |
| `login`                 | username                        |
| `refresh`               | refresh token                   |
| `upgradeOfflineSession` | offline token                   |
| `syncOfflineBatch`      | `batchHash`                     |
| `rotateDeviceKey`       | `newKeyId + ":" + newPublicKey` |

Sign the exact `X-Client-Time` and `X-Nonce` header values. A client time outside
±5 minutes returns `CLOCK_SKEW`; a reused or expired nonce returns `INVALID_NONCE`;
a bad signature returns `INVALID_SIGNATURE`. Retired keys are accepted only until
`accepted_until`.

Ed25519 public keys are base64url-encoded raw 32 bytes, no padding. Per-order
signatures use `v1:<keyId>:<base64url signature>`.

### Offline tokens, grace, and sync

Only an ACTIVE TAURI device receives an offline token; Android and web never do.
The token is PASETO v4.public with `typ=offline`, `sub`, `device_id`,
`device_key_id`, `scope`, `iat`, `exp`, `grace_until`, `jti`, and `kid`. Validity is
7 days plus a 7-day grace window. Only the `jti` and metadata are stored; the raw
token is never persisted or logged.

`login` and `upgradeOfflineSession` issue a new token and mark the previous active
one `rotated_at`. TAURI `refresh` revokes every active offline row for the device
inside the same transaction and then issues exactly one new token; the response
returns `offlineToken`, `offlineExpiresAt`, and `graceUntil`, and the transaction
records `OFFLINE_TOKENS_REVOKED` with reason `REFRESH_ROTATION`. Android never
receives an offline token. An expired token inside grace upgrades to an
access/refresh session without issuing another offline token; past `grace_until`,
the user must log in again. Sync resolves the offline token that covered each
order's `clientCreatedAt`, so orders made during grace stay `source=GRACE` even
if they sync after a re-auth. Grace orders are flagged and audited.

Login, upgrade, refresh, and native logout take the device-row `FOR UPDATE` lock
before touching refresh or offline rows. Every token writer therefore follows
the same device → refresh → offline lock order, so concurrent login/upgrade
cannot deadlock with logout.

Sync validates the offline row against the device account
(`issued_to_user_id`, active user, and current credential version), not the shift
cashier. A cashier password reset therefore does not invalidate queued orders;
resetting the device account still does, because its offline tokens are revoked.

Native `logout` takes the device-row lock, then revokes the current device's
refresh tokens and active offline tokens in one transaction and writes
`AUTH_LOGOUT` plus `OFFLINE_TOKENS_REVOKED` with reason `LOGOUT`. An in-flight
refresh therefore cannot commit new tokens after logout returns, and another
device on the same account is untouched.

### Batch integrity

The batch canonical object is `SyncOfflineBatchInput` without `batchHash`. It uses
RFC 8785 JCS and includes the uploaded shifts and orders, including each order's
signature. `batchHash` is SHA-256 of that object. The batch signature signs
`batchHash`; a mismatch is `INVALID_SIGNATURE`. Malformed input is
`VALIDATION_FAILED`.

Per-order canonical bytes use the GraphQL wire shape without `signature`, plus the
cashier `userId` derived from `shiftId`. Omit absent optional fields; preserve array
order; keep money, quantity, and sequence values as strings.

### Principal and multi-user POS

- Web uses the session user.
- Android uses the native token subject.
- TAURI uses the device token for the terminal and `X-Acting-User-Id` from the Rust
  core for user-scoped operations. Acting identity is validated once in request
  context for every operation, including terminal reads and the first-shift
  bootstrap. A different acting user is allowed only when the token subject is the
  device's enrolling user and currently has role OWNER or ADMIN; the decision is
  never made from the acting role. An ADMIN-enrolled terminal cannot act as OWNER.
  A failing TAURI header returns `FORBIDDEN`; WEB and ANDROID ignore the header.
  Acting as the token subject counts as device-bound without a shift. Acting as a
  different user additionally requires an open shift on that device, except the
  first-shift bootstrap where the acting user opens or reads their own shift.
  Every user-scoped operation requires the acting header. Device-level `login`,
  `logout`, `refresh`, `rotateDeviceKey`, `upgradeOfflineSession`,
  `syncOfflineBatch`, and `syncStatus` are header-free. Terminal reads (`me` as the
  device identity probe, `catalogSync`, `products`, `product`, `categories`,
  `storeSettings`, `receiptSettings`, and own `device`) may omit the header and run
  as the token subject with no acting user: cost stays `null` and
  `catalogSync.suppliers` is empty. `suppliers`/`supplier` and `stockSummary` are
  not terminal-scoped.
  The `openShift` bootstrap applies only when the target equals the validated
  acting user. Cross-user `openShift`/`currentShift` require the effective
  principal to be the target or OWNER/ADMIN, plus a TAURI device. CASHIER shift
  lists contain only their own shifts; `shift(id)` returns `NOT_FOUND` for
  another user's shift. WAREHOUSE has no `shifts:read`, so it cannot call
  `shifts`, `shift`, or `currentShift`. OWNER/ADMIN have full shift read access.
  Cross-user shift close is terminal-only: a web OWNER/ADMIN session cannot
  close another user's shift, while an OWNER/ADMIN TAURI device principal can.
  That device principal may also close a stranded open shift when the shift
  user is inactive or no longer has `shifts:write`; `SHIFT_CLOSED` metadata
  records `override: "DEVICE_ADMIN"`, `shiftUserInactive`,
  `shiftUserRoleChanged`, `shiftUserRole`, and `previousRole` when available.
  `Sale.shift` is non-null, so sale visibility is scoped at the parent query:
  CASHIER `sales`, `sale(id)`, `receivables`, `dashboardSummary.salesTotal`,
  `dashboardSummary.salesSeries`, and `dashboardSummary.recentSales` only
  include sales on their own shifts, and `sale(id)` returns `NOT_FOUND` for
  another user's sale. WAREHOUSE lacks `sales:read`. OWNER/ADMIN see all sales.
  Hidden sales do not load their nested shift user or device, and list pageInfo
  totals use the scoped count with `createdAt` plus `id` as the stable order.
- `syncOfflineBatch` verifies each shift user is active and authorized; it does not
  compare that user to the token subject.
- Admin modules (users, audit, reports, finance, settings writes, device management)
  require a web session.

### Stock mutation request idempotency

`receiveStock`, `adjustStock`, `createTransfer`, and `createOpname` require a
client-generated `clientRequestId` UUID. The server records the effective
principal, the device when present, the operation, the request ID, and a
canonical payload fingerprint in `stock_request_ledger` inside the same
transaction as the domain write. The unique key covers actor, device (with a
sentinel for web requests), operation, and request ID. An invalid UUID returns
`VALIDATION_FAILED` before any database work.

A replay with the same key and fingerprint returns the same entity in its current
state; a key reused with a different payload returns `CONFLICT` and writes
nothing. `completeTransfer` and `cancelTransfer` are status-idempotent and do not
take a request ID.

Clients generate one ID per logical stock command and persist it with the draft
until the outcome is known. Do not reuse `clientOrderId`; that key belongs to
sales. Ledger rows are kept for 90 days by default; `purgeExpiredStockRequests`
is the cleanup hook.

`adjustStock` stores its reason on `StockOpname.reason`; `receiveStock` stores
`notes` on `Purchase.notes` and on the stock movements. `createOpname` and
`createPurchase` leave those fields null.

### Sale replay fingerprint

`createSale` keeps `(device_id, client_order_id)` as the race guard and stores a
canonical fingerprint of the validated sale payload on
`sales.replay_fingerprint`. The fingerprint covers the shift, customer, items,
payments, `clientSeq`, and `clientCreatedAt`; it excludes the request key and the
device signature. A replay with the same key and fingerprint returns
`{ sale, duplicate: true }`. A key reused with a different payload returns
`CONFLICT` and creates nothing.

`syncOfflineBatch` applies the same rule to per-order and batch replay: a change
under an existing `clientOrderId` is `REJECTED` with code `CONFLICT`. A duplicate
outside the viewer's shift scope still returns the generic `CONFLICT` and does not
disclose the sale. A sale with a client order key but no stored fingerprint is
treated as a mismatch; there is no legacy compatibility or backfill.

### Non-stock and create write replay keys

`createPurchase`, `addPurchasePayment`, `createCashFlow`, `createCategory`,
`createCustomer`, `createProduct`, `createSupplier`, and `createUser` accept an
optional `clientRequestId` UUID. Sale returns do not use this key: they use
`clientReturnId`, which is store-wide per sale (`(sale_id, client_return_id)`).
The non-stock key is scoped to the effective actor, the device when present,
the operation, the request ID, and a canonical payload fingerprint stored in
`write_request_ledger` in the same transaction as the domain write. The unique
key covers actor, device (with a sentinel for web requests), operation, and
request ID. An invalid UUID returns `VALIDATION_FAILED` before any database
work.

Replay applies only when the retry uses the same actor and the same device (or
both requests have no device), plus the same operation, `clientRequestId`, and
payload. The same key and payload returns the existing entity and writes
nothing; the same key with a different payload is `CONFLICT`; a different
principal or device with the same key creates a new record. Omitting
`clientRequestId` preserves the previous non-replay-safe behavior exactly: the
write is accepted every time. `createCashFlow` now reads the open shift and
writes the cash flow in one transaction; the business behavior is unchanged.

`createUser` never puts the password (plaintext or hash) into the payload
fingerprint, so the ledger cannot be used to test password guesses offline.
The fingerprint covers name, username, and role only. On replay, the server
verifies the supplied password against the stored Argon2 `password_hash` using
the user's recorded pepper version; a matching password returns the existing
user, while a different password returns `CONFLICT` without changing the user.

Ledger rows are deleted after 90 days (a constant, not an environment
variable) by the daily cleanup job. After a row is purged, the same key is
treated as a new request. Clients must generate one ID per logical command and
persist it with the draft until the outcome is known; the ledger row is written
inside the domain transaction, so a failed write leaves no key behind.

### Product unit updates

`updateProduct` treats a supplied `units` list as the complete replacement set.
Every supplied `productUnitId` must exist on that product; invalid or foreign IDs
return `NOT_FOUND`. Units omitted from the list are deleted when unreferenced. If
an omitted unit is referenced by `purchase_items`, `sale_items`, or
`stock_transfer_items`, the update returns `CONFLICT` and the transaction rolls
back all product, unit, and threshold changes. The list must contain exactly one
base unit with `conversionQty = 1`, and duplicate unit IDs are rejected.

### Purchase and receive unit cost

Purchase and receive lines (`CreatePurchaseInput`/`PurchaseItemInput` and
`ReceiveStockInput`/`ReceiveStockItemInput`) require a whole-rupiah `unitCost`
greater than zero. Zero, negative, or non-integer values return
`VALIDATION_FAILED` (`unitCost harus rupiah bulat lebih dari 0.`) before any
purchase, stock movement, payable, or request-ledger row is written.

### Inactive customers

`createSale` requires the customer to exist whenever `customerId` is supplied.
The active-state check applies only when the settlement is `DEBT`: a DEBT sale
with an inactive customer returns `CUSTOMER_INACTIVE` and writes nothing, while
a paid sale carrying the same customer is still accepted. The customer row is
locked on the sale transaction, so a concurrent deactivation serializes against
the sale. Sync rejects and quarantines the order with the same code.

### Store and receipt settings

`store_settings` and `receipt_settings` are singleton tables. The server provides
the defaults; POS may override `paperSize` and `autoPrint` locally. `showPrice` and
`footerText` remain server-authoritative. Local preferences (theme, text size,
scanner feedback, biometrics, printer selection) are device-only.

`storeSettings` and `receiptSettings` are readable by authenticated roles;
`updateStoreSettings` and `updateReceiptSettings` require OWNER/ADMIN. Receipt
`showPrice` and `footerText` are persisted server-side and are not client
preferences.

### Reports

Report ranges accept `YYYY-MM-DD` dates or ISO-8601 timestamps. Date-only `from`
is inclusive from 00:00:00Z and date-only `to` is inclusive through 23:59:59.999Z.
Sales day buckets use `Asia/Jakarta` and are returned as `YYYY-MM-DD`.

- `dashboardSummary` is available to every role with `dashboard:read`
  (OWNER/ADMIN/CASHIER/WAREHOUSE). It aggregates completed sales only, excludes
  `VOIDED` sales, and uses `v_stock_balances` for stock counts.
- Web/TAURI sales sections (`salesTotal`, `salesSeries`, `recentSales`) require
  `sales:read` and follow the same viewer scope as `sales`/`receivables`:
  OWNER/ADMIN see every completed sale store-wide; CASHIER sees only completed
  sales on its own shifts; WAREHOUSE receives `salesTotal: "0"` and empty
  `salesSeries`/`recentSales`. Android receives zero/empty sales sections and
  never runs those sales queries.
- `cogsTotal`, `grossProfit`, and `marginPercent` require `finance:read`
  (OWNER/ADMIN) and are `null` for CASHIER, WAREHOUSE, and every Android role.
  Restricted queries are not executed.
- `payablesDue` is store-wide and OWNER/ADMIN only: it includes every open
  purchase with `outstanding > 0` and `due_date <= today`; it is not capped at
  one page and pages use `due_date ASC, id ASC` as a total order. Today is
  evaluated in `Asia/Jakarta`; purchases without a due date are excluded.
  CASHIER/WAREHOUSE and every Android role receive an empty list.
- Stock sections (`stockStatus`, `lowStock`, `pendingTransfers`,
  `pendingOpnames`) are store-wide for the requested location. Android always
  receives these stock-only sections regardless of role.
- `salesReport`, `inventoryReport`, and `financeReport` require `reports:read`
  (OWNER/ADMIN). Sales reports exclude `VOIDED` sales; finance uses
  `v_sale_balances` and `v_purchase_balances`, which exclude `VOIDED` sales and
  `CANCELLED` purchases.
- Inventory reconciles opening stock plus received, sold, and adjusted movements
  from the append-only `stock_movements` ledger.

### Administration, audit, and retention

- `users`, `user`, `createUser`, `updateUser`, `setUserActive`, and
  `resetUserPassword` require a web session with `users:manage`.
- ADMIN cannot create, modify, deactivate, or reset an OWNER, and cannot grant the
  OWNER role. OWNER can manage every account.
- `changePassword` requires a web session and works for every role. It requires
  the current password, verifies it against the stored Argon2 hash and recorded
  pepper version, and rejects an empty password, a new password shorter than 12
  characters, or the demo password `tokojojo_dev` with `VALIDATION_FAILED`.
  On success it updates the hash and `password_changed_at`, bumps the credential
  version, revokes other web sessions plus all refresh and offline tokens, and
  keeps the current session active. Audit events record
  `USER_PASSWORD_CHANGED`, `AUTH_TOKENS_REVOKED`, and each revoked session.
  Current-password guesses use a failure-only per-user/IP rate limit; failures
  write `AUTH_LOGIN_FAILED` audit events with `CURRENT_PASSWORD_MISMATCH` or
  `RATE_LIMITED` reasons, and success resets the budget. The update is
  conditional on the credential version loaded for verification, so a
  concurrent password reset/change returns `CONFLICT` instead of overwriting
  the newer password.
- `resetUserPassword` returns a one-time temporary password, bumps the credential
  version, and in one transaction revokes active web sessions, refresh-token
  families, and offline tokens. The audit event `AUTH_TOKENS_REVOKED` records
  counts only. Deactivation performs the same native-token revocation and bumps
  the credential version, so reactivation does not revive old tokens. A role
  change also bumps the version and revokes refresh/offline tokens with reason
  `ROLE_CHANGED`.
- `auditEvents` requires `audit:read` and supports event, actor, device, entity,
  and date filters plus pagination/sort. `metadata` is JSON text and never contains
  password, token, nonce, or signature material.
- Audit rows carry `retention_until = created_at + 180 days`. The server runs an
  audit retention job daily and exports `purgeExpiredAuditEvents()` for tests.
- The auth cleanup job runs daily. It removes used/expired nonces (1h retention),
  expired/revoked sessions (7d), expired refresh tokens (7d) and offline tokens
  after grace (7d). Refresh-token families are left intact while any member is
  still inside the reuse-detection window. Configure with
  `AUTH_CLEANUP_INTERVAL_MS`, `AUTH_CLEANUP_NONCE_RETENTION_MS`,
  `AUTH_CLEANUP_SESSION_RETENTION_MS`, `AUTH_CLEANUP_REFRESH_RETENTION_MS`, and
  `AUTH_CLEANUP_OFFLINE_RETENTION_MS`.

### Hardening and generated-SDL gate

- Login uses a fixed-window attempt budget: both budgets are checked before
  credentials are verified, only failures consume them, and a successful login
  clears both. Buckets are keyed by client IP and lowercased username.
- Login limiter settings:

  | Variable                         | Default  | Meaning                                                |
  | -------------------------------- | -------- | ------------------------------------------------------ |
  | `AUTH_LOGIN_RATE_LIMIT_IP`       | `20`     | Failed attempts allowed per client IP per window       |
  | `AUTH_LOGIN_RATE_LIMIT_USERNAME` | `5`      | Failed attempts allowed per username per window        |
  | `AUTH_LOGIN_RATE_WINDOW_MS`      | `900000` | Fixed window in milliseconds (15 minutes)              |
  | `AUTH_RATE_LIMIT_MAX_KEYS`       | `10000`  | Maximum live bucket keys; least-recently-used eviction |
  | `AUTH_RATE_LIMIT_SWEEP_MS`       | `60000`  | Expired-bucket sweep interval in milliseconds          |

  Values must be positive integers; otherwise the defaults apply.

- GraphQL requests are limited by depth (default 15) and complexity (default
  1000), configurable with `GRAPHQL_MAX_DEPTH` / `GRAPHQL_MAX_COMPLEXITY`.
- Introspection and GraphiQL are disabled in production; unknown/internal errors
  are masked, while documented `extensions.code` errors pass through.
- Request/error logs contain request metadata only, never bodies, headers, tokens,
  passwords, nonces, or signatures.
- Login, refresh, nonce, upgrade, and sync use in-process rate limiters with a
  bounded LRU bucket store.
- Refresh uses a **failure-only** budget: the device proof is verified first,
  failed refreshes count against IP and device limits, and a successful refresh
  resets both buckets. Defaults are 60 failures/IP and 30/device per 15 minutes.
- Nonce and sync use **attempt** budgets (every verified attempt counts): nonce
  and sync default to 60 attempts/IP and 30/device per minute; upgrade defaults
  to 30/IP and 10/device per 15 minutes.
- `schema:check` renders the SDL from Pothos in memory and compares it
  byte-for-byte with `packages/graphql/schema.graphql`, so CI fails if the
  committed artifact is stale. Regenerate it with `schema:export`; never
  hand-edit it.

## Rules

- Single store: do not add `tenant_id` or multi-store columns.
- Never update or delete `stock_movements`; insert a new movement.
- Money is `bigint`; quantities are `numeric(12,3)`.
- Pothos is authoritative; keep the generated `packages/graphql/schema.graphql`
  in sync after schema changes.
- Do not commit `.env`, secrets, peppers, or local database files.
- Add integration tests against PostgreSQL for every schema change.
