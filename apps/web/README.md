# Web admin dashboard

SolidJS single-page admin dashboard.

## Scope

`apps/web` is the browser admin client for TokoJojo. It covers authentication,
the role-gated dashboard shell, catalog/customer/supplier reads and writes,
purchasing/payables, sales/returns/voids, stock documents, cash flow, reports,
users/audit, and store/receipt/device/session settings. GraphQL operations live
in `packages/graphql/operations/web/` and are generated from the exported SDL.

Out of scope here: the API, Android/POS clients, the GraphQL schema, deployment
infrastructure, and CI. They belong to their own apps and PRs.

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

No SSR. In production, Caddy serves the static build and proxies `/graphql`
(and `/auth/nonce` for native clients) on the same origin; see
[`../../infra/README.md`](../../infra/README.md).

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
   pnpm dev:api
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

In development the API also exposes GraphiQL at `/graphql` and Altair at
`/altair/`. Altair is preconfigured with `X-Client-Platform: WEB`; GraphiQL
needs the header added manually. Mutations still need the CSRF cookie copied
into `X-CSRF-Token`. The API provides these tools only outside production.

## Same-origin proxy and CORS

The prerequisite merge order (#58, #61, #62, #80) is complete on `main`. The
CSRF cookie is host-only, so the dashboard and `/graphql` must share a host.
PR #62 provides the production same-origin topology: Caddy serves the web build
and proxies `/graphql` from the dashboard origin to the API on a private network
(`infra/Caddyfile`, `infra/README.md`, `infra/compose.prod.example.yaml`).
Native clients also use that origin for `/auth/nonce` (proxied by
`infra/Caddyfile`). The
browser calls `/graphql` on its own origin, and Caddy preserves the
browser-facing `Host` so the API's same-origin check compares the `Origin` host
with the request `Host`. Host-only session and CSRF cookies stay on that
dashboard origin; do not call a separate API hostname from the browser.

`CORS_ORIGINS` is the optional comma-separated list of exact browser origins
(`scheme://host[:port]`) allowed to call the API with credentials. When unset,
development/test allow the built-in local web/TAURI origins and production
allows no cross-origin browser origin. Same-origin requests always work because
the server compares the `Origin` host with the request `Host`. The `CORS_ORIGINS`
documentation is in [`../../apps/api/README.md`](../../apps/api/README.md)
(merged in PR #58); leave it empty for the same-origin production topology.

## Data source and mock isolation

`VITE_DATA_SOURCE` defaults to `api`. The mock value is honored only when
`import.meta.env.DEV` is true:

```bash
VITE_DATA_SOURCE=mock pnpm --filter @tokojojo/web dev
```

- `api` mode uses the real GraphQL repository for every read and write. Login,
  logout, and `me` are handled by the session client. API-mode login never falls
  back to the mock repository.
- `mock` mode keeps the in-memory repository and demo account panel for local UI
  work, including issue #42. The mock source lives under `src/data/mock/` and is
  reached only through a guarded dynamic import, so production builds contain
  none of its records, credentials, or demo copy. `check:demo-bundle` enforces
  that boundary after a build.

The mock remains until #42 is resolved. Removing it is a separate decision and
is not part of this slice.

## Product unit editing

Product forms edit units as a complete list. The base unit (`conversionQty = 1`)
mirrors the top-level base price and barcode, while added units are non-base by
default with an editable conversion, price, and barcode. Deleting a unit omits
it from the saved payload; the API removes unreferenced omissions and returns a
conflict that the form surfaces when a unit is already referenced by transactions.
The form blocks deleting the only base unit until another unit is explicitly set
to conversion 1.

## Store settings

The Settings Stok tab edits `lowStockGuidance`, the optional guidance text
stored by `updateStoreSettings`. The fake non-persisted `lowStockPercent`
control was removed because the API has no such field.

## Supplier management

The Purchasing Supplier tab shows only API-backed supplier fields: name,
address, phone, notes, payable balance, and active status. Creating or editing
sends name, phone, address, and notes through `createSupplier` or
`updateSupplier`; active status is applied separately through
`setSupplierActive` when it changes, and row actions also call
`setSupplierActive` for the active/inactive toggle. Unsupported code,
contact-name, and payment-term columns are not shown.

## Stock opname drafts

DRAFT stock opname rows can be edited, saved with `updateOpname`, and submitted
explicitly with `submitOpname` from the Opname tab. Cancelling the edit modal
discards local edits; there is no delete-draft API, so the draft row stays until
it is submitted and reviewed. When an inline create-submit fails, the draft row
remains listed with its Edit and Ajukan actions, and keyed create retries keep
the same clientRequestId so a retry replays the existing draft rather than
creating a duplicate. Explicitly updating or submitting that draft releases the
failed-create keyed intent so a later create with the same payload starts a new
opname; failed explicit recovery attempts and approval/rejection also release
it so a stale key cannot replay an old opname. Submit failures refresh the
opname list, keep the draft row actionable, and report conflict/error messages
in the UI.

## List pagination limit

List queries load every page sequentially, capped at 20 pages × 100 = 2,000
rows. `complete()` throws instead of showing partial data when the cap is
reached or a page repeats. This affects products (with stock balances),
customers, suppliers (with payables), purchases, payables, sales, receivables,
movements, transfers, opnames, cash flows, users, audit events, and devices.
Treat this as a pre-production limit: add server-side range filters or paging
UI before production.

## GraphQL code generation

Operations live in `packages/graphql/operations/web/` and are generated from the
exported SDL:

```bash
pnpm --filter @tokojojo/web codegen
pnpm --filter @tokojojo/web codegen && git diff --exit-code
```

The second command is the staleness check. CI runs it in the `web` job, so
generated files must be committed with every operation or SDL change. The generated
files live in `src/data/gql/` and code only imports generated operation names
and types, never hand-written API strings. `src/data/gql/documents.test.ts`
parses every web document and validates it against `schema.graphql` with
GraphQL.js, so an unknown field fails the test.

## Auth behavior

- Login is the `login(input: { username, password })` mutation with
  `X-Client-Platform: WEB` on every request. The response sets the HttpOnly
  session cookie and the readable CSRF cookie; no auth/access token is stored in
  JavaScript, `localStorage`, `sessionStorage`, IndexedDB, URLs, or logs. Only
  non-secret replay-intent state is kept in `sessionStorage`: replay UUIDs plus
  the canonical payload keys/fingerprints used to match retries, return intents,
  and the intent owner user ID. That includes submitted business payload data,
  not just UUIDs; never tokens, passwords, CSRF values, or session secrets.
- `readCsrfToken()` reads `__Host-tokojojo_csrf` fresh for every mutation. No
  other code path reads `document.cookie`. A mutation with no CSRF cookie is not
  sent and follows the lost-session path. Logout with no cookie clears local
  state and skips server revoke; the UI warns that the server session may remain.
- GraphQL failures stay HTTP 200 and carry `extensions.code`; they are mapped to
  typed UI errors. A pre-GraphQL HTTP 403 JSON body is an origin/CORS rejection,
  not an auth failure. HTTP 401 is never treated as a session signal.
- A mutation `FORBIDDEN` response is re-checked with `me` before showing "no
  access"; if that check is unauthenticated or the user is disabled, the global
  session handler runs instead.
- `UNAUTHENTICATED` or `USER_DISABLED` clears the TanStack Query cache, resets
  the in-memory user, and returns to `/login` with a notice. Login and logout
  also clear the cache. Replay intents are cleared on logout, session expiry,
  when expired-session detection runs while loading `/me`, and when a different
  user logs in; same-user reload/login keeps them so one user never sees or
  replays another user's data.
- The session lasts 60 minutes absolute with no refresh. An active user therefore
  sees the session-expired notice every hour; forms are never re-submitted
  automatically.
- Admin password reset on the Users page opens a confirmation dialog first.
  Confirming generates a random temporary password, revokes the target user's
  sessions and tokens, and shows the temporary password once; cancelling makes
  no request. Resetting your own account also signs you out after the reset, so
  the dialog warns first and the temporary password stays visible without
  triggering a session-expiring refresh.
- The Settings Akun tab lets any signed-in user change their own password with
  `changePassword`: it checks the current password, enforces a minimum of 12
  characters (rejecting the demo password), and confirms the new password on the
  client. On success other sessions and device tokens are revoked while the
  current session stays signed in; wrong-current-password and validation errors
  stay in the form without clearing the session.
- Queries do not retry auth, forbidden, validation, not-found, conflict, or
  origin-rejection errors. Network and 5xx failures retry at most twice with
  backoff. Mutations never retry automatically.

## Route guards and roles

The static route table mirrors `apps/api/src/auth/permissions.ts`. It is a
convenience layer; the server remains authoritative and can still return
`FORBIDDEN`.

| Route / module                 | OWNER | ADMIN |   CASHIER    |  WAREHOUSE   |
| ------------------------------ | :---: | :---: | :----------: | :----------: |
| Ringkasan (`/`)                |  yes  |  yes  |     yes      |     yes      |
| Produk (`/produk`)             |  yes  |  yes  |     yes      |     yes      |
| Pelanggan (`/pelanggan`)       |  yes  |  yes  |     yes      |      no      |
| Persediaan (`/persediaan`)     |  yes  |  yes  |     yes      |     yes      |
| Pembelian (`/pembelian`)       |  yes  |  yes  |      no      |     yes      |
| Penjualan (`/penjualan`)       |  yes  |  yes  |     yes      |      no      |
| Gudang (`/gudang`)             |  yes  |  yes  |      no      |     yes      |
| Keuangan (`/keuangan`)         |  yes  |  yes  |      no      |      no      |
| Laporan (`/laporan`)           |  yes  |  yes  |      no      |      no      |
| Pengguna & Audit (`/pengguna`) |  yes  |  yes  |      no      |      no      |
| Pengaturan (`/pengaturan`)     |  yes  |  yes  | read/profile | read/profile |

OWNER/ADMIN can write settings, devices/sessions, users/audit, reports, finance,
discounts, returns, voids, and opname decisions. CASHIER has catalog/customer
reads and writes, stock reads, sales read/create, own shifts, dashboard read,
and settings read. WAREHOUSE has catalog/cost, supplier, stock, receiving,
adjusting, transfer, opname, purchase, and dashboard reads/writes, but no sales
or finance.

Cost visibility is nullable, not zero: CASHIER never sees `Product.avgCost`,
stock value, COGS, profit, margin, or cost CSV columns; WAREHOUSE sees cost but
never dashboard finance fields. The adapters map `null` cost to `null` and the
UI renders `—`.

CASHIER sales visibility is own-shift scoped by the server for `sales`,
`sale(id)`, receivables, `recentSales`, and dashboard `salesTotal`/`salesSeries`
(merged in PR #58). The dashboard labels the sales KPI and sales trend as the
cashier's own shift. CASHIER finance fields stay `null` and WAREHOUSE sales
sections stay zero/empty.

## Error handling

GraphQL errors are HTTP 200 with `extensions.code`. The web client maps these
codes:

| Code                | UI behavior                                                              |
| ------------------- | ------------------------------------------------------------------------ |
| `UNAUTHENTICATED`   | clear the cache, reset the user, show the expired notice, go to `/login` |
| `USER_DISABLED`     | same as above with the disabled-account notice                           |
| `FORBIDDEN`         | show "no access"; a mutation is re-checked with `me` first               |
| `RATE_LIMITED`      | show the retry-later message; never auto-retry                           |
| `VALIDATION_FAILED` | show the form/validation message                                         |
| `NOT_FOUND`         | show "data not found"; mutations ask the user to reload                  |
| `CONFLICT`          | show "data changed"; reload before another attempt                       |
| `SHIFT_NOT_FOUND`   | show open-shift or non-cash refund guidance; refresh shift state         |
| `PENDING_APPROVAL`  | show the pending-approval message                                        |
| unknown code        | treat a mutation as an unknown outcome; reload affected lists            |

A rejected origin/CORS request is a non-GraphQL HTTP 403 with this JSON shape,
not an auth error:

```json
{
  "error": {
    "code": "FORBIDDEN",
    "message": "Origin is not allowed to access this API."
  },
  "requestId": "..."
}
```

HTTP 401 is never used as an auth signal. A 403 without a GraphQL error is a
`RequestRejected`; a 5xx or network failure is retryable only for queries, never
for mutations.

## Query keys and invalidation

Every key starts with `["web", userId]`, so two users never share entries.
`src/data/queryKeys.ts` is the single key factory. Mutations use the central map
in `src/data/mutations.ts`:

| Mutation group                             | Invalidates                                                                                                                                              |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| category create/update                     | categories, products                                                                                                                                     |
| product create/update/active               | products, product detail, low-stock, stock summary, stock balances, dashboard, inventory report                                                          |
| customer create/update/active              | customers, customer detail, receivables                                                                                                                  |
| supplier create/update/active              | suppliers, supplier detail, payables                                                                                                                     |
| purchase create/cancel/payment             | purchases, purchase detail, payables, suppliers, products, stock balances/movements/summary/low-stock, cash flows, dashboard, finance/inventory reports  |
| sale void/return                           | sales, sale detail, receivables, customers, products, stock balances/movements/summary/low-stock, cash flows, dashboard, sales/finance/inventory reports |
| shift open/close                           | shifts, current shift, audit events                                                                                                                      |
| transfer create/complete/cancel            | transfers, products, low-stock, stock balances/movements/summary, dashboard, inventory report                                                            |
| opname create/submit/approve/reject/update | opnames, products, low-stock, stock balances/movements/summary, dashboard, inventory report                                                              |
| cash-flow create                           | cash flows, finance report, dashboard                                                                                                                    |
| user create/update/active/reset            | users, user detail, audit events                                                                                                                         |
| store/receipt settings                     | store settings, receipt settings                                                                                                                         |
| account password change                    | users, user detail, audit events, sessions                                                                                                               |
| device approve/revoke, session revoke      | devices, sessions, audit events                                                                                                                          |

## Mutations, replay, and unknown outcomes

- Keyed stock writes (`createTransfer`, `createOpname`) send one
  `clientRequestId` per canonical payload. An identical retry or reload reuses
  the id; an edited payload gets a new id. The key is released after a
  successful write (for `createOpname`, only after submit succeeds), is kept
  after an error/unknown outcome so a retry can replay, and is cleared on logout,
  session expiry, when an expired session is found on load, or when a different
  user logs in. `completeTransfer` and `cancelTransfer` are
  status-idempotent and carry no key. A `CONFLICT` means the key was reused with
  a different payload; the client does not retry by itself.
- Sale returns send `clientReturnId` once per form intent, persisted in
  `sessionStorage` per user and sale across navigation and reload. An identical
  retry reuses the id even after the form is closed and reopened; editing items,
  quantity, reason, or refund method after a failure creates a new id. The id is
  cleared after success, on logout or session expiry, when an expired session is
  found on load, or when a different user logs in; same-user reload/login keeps
  it, and each sale keeps its own intent.
- `createPurchase`, `addPurchasePayment`, and `createCashFlow` also send
  `clientRequestId` from the persisted keyed-intent store. The store keeps the
  canonical operation-plus-payload key (payload data, not only the UUID) mapped
  to the replay key in `sessionStorage`. An identical retry or reload reuses the
  key; a changed payload gets a new key; the key is released after success, kept
  after error/unknown outcomes, and cleared on logout, session expiry, when an
  expired session is found on load, or when a different user logs in. The server
  replays the same entity for the same key/payload and returns `CONFLICT` for a
  changed payload on the same key.
- `createProduct`, `createCategory`, `createCustomer`, `createSupplier`, and
  `createUser` also send `clientRequestId` from the persisted keyed-intent
  store. The key is canonicalized from the normalized create input (for
  `createUser`, the password is excluded so it is never stored in
  `sessionStorage` or logs). Identical retries after reload reuse the key; the
  key is released after a successful create or a definite failure (such as
  `CONFLICT` or `VALIDATION_FAILED`), and kept after an unknown outcome.
  Logout, session expiry, or a different user clears the store.
- The category manager modal on Products lets OWNER/ADMIN users create
  categories and rename them. Category names can exist before any product uses
  them, and product creation requires a real category instead of a fabricated
  `Lainnya` fallback. Renames refresh both category and product lists, and
  unknown create/rename outcomes also trigger a refresh before retrying.
- Other writes (settings/device/session and sale void) have no key. They never
  auto-retry; an unknown outcome refreshes the owning lists before the user
  decides what to do.
- The Sales page shows the signed-in user's open shift and recent shift
  history. OWNER/ADMIN/CASHIER users can open a shift with integer opening cash
  and close online shifts with integer actual cash; CASHIER history is scoped to
  their own shifts by the API. OFFLINE shifts are shown as read-only with
  guidance to close them from the POS device. Opening a shift that already
  exists refreshes the state instead of creating a second open shift. A cash
  return without an open shift returns `SHIFT_NOT_FOUND` and the return form
  directs the user to open a shift or choose a non-cash refund method. Closing
  an already-closed, missing, or invalid shift refreshes the shift state and
  resets the close dialog. In the development mock, cash refunds use the same
  open-shift rule and closing computes expected cash from opening cash, cash
  sales, cash refunds, and manual cash flows during the shift.
- Network and 5xx mutation failures are reported as unknown outcomes. A
  `CONFLICT`/`NOT_FOUND` is a definite failure and asks for a reload.

### Returns flow

Returns are created from the sale detail. The UI sends `saleItemId` lines and a
normalized quantity (at most three decimals), never a client-computed refund
amount. The reason is required. If the original sale has payments, the refund
method defaults to the single payment method, or the largest payment with the
most recent payment breaking ties; a pure-debt sale sends no refund method. The
server computes and returns the refund. Full vs partial status comes from the
returned quantities; the toast's "net total" is a display preview only.

A retry after a lost response reuses the same `clientReturnId`, including after
closing and reopening the form for the same sale; editing items, quantity,
reason, or refund method after a failure generates a new id. The id is cleared
after success, on logout/session expiry, when an expired session is found on
load, or when a different user logs in, and is kept for the same user. The
server keys the return by `(sale_id, client_return_id)` and returns the existing
record for a known key.

Sale detail and reprints show gross server lines (original quantity and
`SaleItem.subtotal`), then a separate return summary and net total when returns
exist. `received` is the sum of `SalePayment.amount`, not cash tendered; the UI
labels it "Dibayar". Dashboard recent sales include their returns and payments,
so the status badge reflects partial/full returns.

### Session revoke

Revoking a session always opens a confirmation modal that says the session
cannot be used again. The SDL currently has no current-session marker, so
`current` is `null` for API sessions: the UI warns that the server cannot tell
which session is active and that revoking the active one will sign the user out
immediately. Refreshing sessions after revoke lets the global handler expire the
current session if it was the one revoked.

## Fields that cannot be saved

The SDL has no field for these values, so the UI leaves them blank/null or
derives a display value. They are never invented as zero or sent as fake input:

- supplier code, contact person, and payment terms (not exposed by the Supplier
  API or UI; the old blank columns were removed)
- user email and phone (fields are hidden in API mode; mock-only)
- product brand and color (brand field is hidden in API mode; color is mock-only)
- receivable due date
- session current flag and device name
- store receipt size and the removed non-persisted low-stock percent placeholder
- human movement document numbers (movements show a neutral reference)
- `SaleItem` unit cost

## Report grouping

Sales reports group by `DAY`, `PRODUCT`, or `CASHIER` only. Report titles,
descriptions, and columns match those groupings; category and payment-method
grouping are deferred rather than implied by the UI labels.

## Money and quantities

Money and quantities are decimal strings from the server. The single conversion
boundary is `src/lib/decimal.ts`; adapters convert server strings to the existing
UI number types, and every further comparison, subtraction, sum, or percentage
goes back through the decimal helpers. Charts may convert to numbers for
geometry and axis labels only. `moneyRuleGuard.test.ts` scans source text for
`parseFloat`, `Number(`, `toFixed`, `Math.round/floor/ceil`, and money/quantity
arithmetic, with a small documented allowlist for display boundaries. It does
not prove value flow, so review converted values manually: the remaining
round-trips are display aggregations (dashboard HPP percentage, reports stock
totals, return toast net total) and role-gated formatting.

Never recompute server-owned totals. Return refunds, sale totals, margins, report
totals, stock status, and movement quantities come from the server; the client
only groups or formats them for display.

## Manual GraphQL testing

Use Altair at `http://localhost:3000/altair/` or GraphiQL at `/graphql` in
development. Add `X-Client-Platform: WEB` manually in GraphiQL; Altair already
sets it. Read `__Host-tokojojo_csrf` from the browser and send it as
`X-CSRF-Token` on mutations. Keep the dashboard and API on the same origin.

## Tests and the mock boundary

Mock-backed tests keep running in mock mode: `vitest.config.ts` sets
`VITE_DATA_SOURCE=mock` for the suite. API/auth tests never use the network; they
install the fetch stub under `src/test/`. The API-mode completeness test asserts
that every repository method is served by the GraphQL adapter or fails clearly,
never by a silent mock fallback. Live API tests are skipped unless
`TOKOJOJO_API_URL` is set (and require `TOKOJOJO_API_USERNAME` /
`TOKOJOJO_API_PASSWORD`); Node keeps no cookies, so the test maintains its own
in-memory cookie jar and sends the `Origin` header.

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
- Money and quantities are decimal strings; format them for display, never parse
  them into floats for authoritative calculations.
- Role-aware navigation and actions are implemented in the UI; the backend
  remains authoritative for authorization.
- Cost visibility is role-gated: CASHIER never sees HPP, stock value, COGS,
  profit, margin, or cost CSV columns; WAREHOUSE sees stock/purchase cost but not
  dashboard profit; null cost renders `—`, never `0`.

## Before PR

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm --filter @tokojojo/web test
pnpm --filter @tokojojo/web build
pnpm --filter @tokojojo/web check:demo-bundle
```
