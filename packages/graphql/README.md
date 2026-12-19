# Shared GraphQL contract

One schema and one set of operations for every client.

## Status

**Pothos is the source; the SDL is generated.** `schema.graphql` is generated
from the Pothos schema in `apps/api` and committed for clients and codegen. Do
not edit it by hand. CI runs `pnpm --filter @tokojojo/api schema:check` and fails
if the committed file is stale.

Validate the committed SDL with:

```bash
pnpm --filter @tokojojo/graphql check
```

The checker parses and validates the SDL with `graphql@16.14.2`, rejects any
`tenant` name, requires both roots, every operation in the contract, the Phase 2
types/enums/fields, `{ items, pageInfo }` list payloads, and bans `Float`. It
does not compare the SDL to Pothos; `schema:check` owns that gate.

## Layout

```
packages/graphql/
  schema.graphql          # generated from Pothos; do not edit by hand
  scripts/check-schema.mjs
  operations/             # client operation documents (web/, android/)
```

Operation documents live under `operations/web/` and `operations/android/` and
are generated into each client from this SDL. This package owns the shared SDL,
the client operation documents, and their validation.

## Schema authorship

Pothos (`apps/api/src/graphql`) is the authoring source. To change the schema:

1. Add or change the Pothos type/resolver in `apps/api`.
2. Run `pnpm --filter @tokojojo/api schema:export`.
3. Commit the regenerated `packages/graphql/schema.graphql`.
4. Update operations and run client codegen.

CI renders the SDL in memory and fails if the committed file differs. Do not
maintain two hand-edited schemas.

Inline SDL documentation comes from Pothos `.description()`; the generator does
not carry `#` comments. Add descriptions for non-obvious fields instead of
editing the generated file.

## Conventions

- **Single store.** One database is one store. Authorization comes from the
  auth context; there is no `tenant`/`tenantId` field anywhere.
- **IDs** are UUIDv7 strings exposed as `ID`; never parse them as numbers.
- **Money** is a decimal rupiah string (`String`); never GraphQL `Float`.
- **Quantities** are decimal strings (`numeric(12,3)` on the server).
- **Dates** are ISO-8601 UTC via the `DateTime` scalar; clients display WIB.
  Calendar-date columns (`dueDate`, report day buckets) are `YYYY-MM-DD`
  strings because the database stores `date`, not `timestamptz`.
- **Pagination** is offset-based: `PageInput { page, pageSize }` with
  `pageSize` max 100 (default 20); `PageInfo { page, pageSize, total,
totalPages }`; every list payload is `{ items, pageInfo }`.
- **Sorting** is `SortInput { field, direction }`; allowed fields are defined
  per query by the API implementation.
- **Filters** are explicit input types; no arbitrary JSON blobs in inputs.
- **Roles** are `OWNER`, `ADMIN`, `CASHIER`, `WAREHOUSE`.
- **Offline idempotency** is device + client-generated IDs:
  `(deviceId, clientOrderId)` for orders, `(deviceId, clientBatchId)` for
  batches; client-generated shift ids are accepted idempotently. Shifts sync
  before their sales; `sales.shiftId` stays required.
- **Stock mutation idempotency:** receive/adjust/transfer/opname require
  `clientRequestId`. Replay returns the same entity only for the same principal,
  device when present, operation, and payload fingerprint; a changed payload is
  `CONFLICT`. Do not reuse `clientOrderId` outside sales.
- **Non-stock and create write idempotency:** `createPurchase`,
  `addPurchasePayment`, `createCashFlow`, `createCategory`, `createCustomer`,
  `createProduct`, `createSupplier`, and `createUser` accept an optional
  `clientRequestId`. Returns use `clientReturnId` (store-wide per sale), not
  `clientRequestId`. Replay applies only when the retry uses the same actor and
  the same device (or both requests have no device), plus the same operation,
  key, and canonical payload. The same key + payload returns the existing entity
  and writes nothing; the same key + changed payload is `CONFLICT`; a different
  principal or device with the same key creates a new record; an invalid UUID
  is `VALIDATION_FAILED`. For `createUser`, the password is excluded from the
  fingerprint and ledger; replay verifies the supplied password against the
  stored Argon2 hash and returns `CONFLICT` when it differs. Omitting the key
  preserves the old non-replay-safe behavior, and clients must not auto-retry
  without a key. Ledger rows are purged after 90 days; after purge the same key
  is a new request. Do not reuse `clientOrderId` as a write key.
- **Multi-unit:** sale and receive line inputs always carry `productUnitId`
  (even for single-unit products); the server derives `qtyBase`.
- Add fields compatibly; coordinate before removing or renaming fields.

## Operations

The SDL covers these operation groups:

- Auth/devices: `login`, `logout`, `changePassword`, `me`, `refresh`,
  `enrollDevice`, `approveDevice`, `revokeDevice`, `rotateDeviceKey`,
  `upgradeOfflineSession`, `revokeSession`, `sessions`, `device`, `devices`,
  `syncStatus`
- Catalog: `products`, `product`, `createProduct`, `updateProduct`,
  `setProductActive`, `categories`, `createCategory`, `updateCategory`,
  `suppliers`, `supplier`, `createSupplier`, `updateSupplier`,
  `setSupplierActive`, `customers`, `customer`, `createCustomer`,
  `updateCustomer`, `setCustomerActive`, `catalogSync`
- Inventory: `stockBalances`, `stockMovements`, `lowStockProducts`,
  `stockSummary`, `receiveStock`, `adjustStock`, `transfers`, `transfer`,
  `createTransfer`, `completeTransfer`, `cancelTransfer`, `opnames`, `opname`,
  `createOpname`, `updateOpname`, `submitOpname`, `approveOpname`,
  `rejectOpname`
- Purchasing: `purchases`, `purchase`, `createPurchase`, `cancelPurchase`,
  `addPurchasePayment`, `payables`
- Sales: `sales`, `sale`, `createSale`, `createSaleReturn`, `voidSale`,
  `receivables`, `shifts`, `shift`, `currentShift`, `openShift`, `closeShift`,
  `cashFlows`, `createCashFlow`
- Reports: `dashboardSummary`, `salesReport`, `inventoryReport`,
  `financeReport`
- Administration: `users`, `user`, `createUser`, `updateUser`,
  `setUserActive`, `resetUserPassword`, `auditEvents`, `storeSettings`,
  `updateStoreSettings`, `receiptSettings`, `updateReceiptSettings`
- POS: `posUsers`
- Sync: `syncOfflineBatch`

### Contract notes and additions

Decisions made while writing the SDL, beyond the explicit contract fields:

- `voidSale(id, reason)` takes a `reason` argument: the core schema requires
  `void_reason` on every voided sale, and the UI void modal collects it.
- `approveDevice`/`devices` close the Phase 2 contract gap (enrollment existed
  without an admin approval mutation). Approving a `PENDING` device activates
  its key; Android/POS never receive an offline token before approval.
- `StoreSettings.lowStockGuidance` is store-wide guidance. Per-product thresholds
  remain in `product_stock_thresholds`.
- `OpenShiftInput.userId` and `currentShift(userId)` support multiple local POS
  users. The device token identifies the terminal; the shift identifies the cashier.
  `createSale` and `closeShift` derive the cashier from `shiftId`.
- `submitOpname` finalizes a count for review. The core opname enum is
  `PENDING/APPROVED/REJECTED` (no draft state), so submit keeps `PENDING` and
  sets `submittedAt`. While `submittedAt` is set, the service locks item
  updates: `updateOpname` fails with `CONFLICT`. Approval appends `OPNAME`
  movements; rejection changes no stock.
- `Sale.clientSeq` is a string on the wire (DB `bigint`); clients parse it as a
  monotonic per-device counter. `Sale.priceVariance` is a
  decimal rupiah string: the variance between client prices and the server
  catalog at sync time.
- `createSale` returns `SalePayload { sale, duplicate }`; `duplicate = true`
  marks an idempotent replay so stock is never double-decremented. Replay is
  scoped to the sale's cashier: another cashier on the same device gets
  `CONFLICT` without the existing sale, so a known `clientOrderId` cannot read
  another sale. `settlementMethod` is always server-derived, never client input.
- `receiveStock`/`adjustStock` return `StockPayload { purchase, opname,
movements }`. Receiving creates a purchase + `PURCHASE` movements in one
  transaction (supplier required in v1); adjustment creates a `PENDING`
  opname and appends movements only after approval.
- `adjustStock.reason` is exposed as `StockOpname.reason`; `receiveStock.notes`
  is exposed as `Purchase.notes`. `createOpname`/`createPurchase` leave those
  fields null.
- `catalogSync(since)` returns changed products (with units/barcodes/prices/
  thresholds), categories, and suppliers plus `tombstones`; archived masters
  arrive with `isActive = false`. Null `since` means a full snapshot.
- `resetUserPassword` returns `{ user, temporaryPassword }` shown once; there
  is no email service in the course stack. `changePassword(input: { currentPassword,
newPassword })` is the self-service web-session mutation: it verifies the
  current password, enforces the 12-character/new-password policy, keeps the
  current web session, and revokes other sessions plus device refresh/offline
  tokens.
- `User.lastLoginAt` and `Customer.outstandingReceivable` are derived reads
  (sessions / `v_sale_balances`), not stored columns.
- `Sale.paid/outstanding/paymentStatus` come from `v_sale_balances` and are
  null for `VOIDED` sales; `Payable`/`Receivable` expose the
  `v_purchase_balances`/`v_sale_balances` shapes with filters and pagination.
- `Purchase.paid/outstanding/paymentStatus` are derived from
  `v_purchase_balances`, which covers `OPEN` purchases. CANCELLED purchases
  resolve to zero/`UNPAID` in the service.
- `SyncItemResult.code` carries one of the error codes below; rejected items
  go to client quarantine, never silently dropped.
- `createSale` must persist the authenticated device's `deviceId` whenever
  `clientOrderId` is present. The partial unique index is NULL-distinct, so a
  client order without a device would escape idempotency.
- A `device_keys` row can be ACTIVE while its device is still PENDING; the
  service must not issue tokens or accept writes until the device is ACTIVE.
- `stock_opnames.submitted_at` is exposed as `StockOpname.submittedAt`; it is
  set by `submitOpname` and locks item updates while non-null.
- `StoreSettings`/`ReceiptSettings` persistence ships in
  `0006_store_settings_auth_nonces.sql`, with the settings service implemented in
  `apps/api`.
- Prettier formats `.graphql` natively, so the schema is checked by
  `pnpm format:check` like every other file (no `.prettierignore` entry).

### Cost and profitability fields

Cost is not ordinary catalog data. The contract uses nullable fields for
mixed-role types and leaves permission enforcement to the API:

- `Product.avgCost` is nullable and requires `cost:read` in the API.
- `SaleItem.unitCost` is removed from the public contract. The server keeps the
  `sale_items.unit_cost` snapshot for COGS reporting.
- `StockSummary.totalValue` and `StockLocationSummary.value` are nullable and
  require `cost:read`.
- `DashboardSummary.cogsTotal`, `grossProfit`, and `marginPercent` are nullable
  and require `finance:read`.
- `PurchaseItem.unitCost` and the report cost fields remain non-null and stay
  behind `purchases:read` / `reports:read`.
- `cost:read` is `OWNER`/`ADMIN`/`WAREHOUSE`; `CASHIER` does not receive cost.
  `finance:read` remains `OWNER`/`ADMIN`.
- Clients must handle `null` for the nullable fields. Sorting by `avgCost`
  without `cost:read` is rejected by the API; it is not a way to infer cost
  ordering.

No PostgreSQL migration is required: the cost columns remain internal, and the
API is the field-level enforcement point.

## Error codes

Errors are returned in `extensions.code` (never as a schema enum). The UI
maps each code to plain Indonesian copy and a next action:

| Code                    | UI copy                                                               | Next action                                   |
| ----------------------- | --------------------------------------------------------------------- | --------------------------------------------- |
| `UNAUTHENTICATED`       | Sesi berakhir. Silakan masuk kembali.                                 | Redirect to login/lock.                       |
| `DEVICE_REVOKED`        | Perangkat dicabut. Hubungi admin.                                     | Wipe tokens, block writes.                    |
| `USER_DISABLED`         | Akun dinonaktifkan. Hubungi admin.                                    | Logout.                                       |
| `OFFLINE_TOKEN_EXPIRED` | Masa offline berakhir.                                                | Sync; request a new offline token.            |
| `GRACE_EXPIRED`         | Masa tenggang berakhir. POS terkunci.                                 | Online re-auth.                               |
| `INVALID_SIGNATURE`     | Tanda tangan transaksi tidak valid.                                   | Quarantine; contact admin.                    |
| `INVALID_NONCE`         | Permintaan tidak valid.                                               | Retry once; then contact admin.               |
| `CLOCK_SKEW`            | Waktu perangkat tidak sinkron.                                        | Show clock warning; use server time.          |
| `RATE_LIMITED`          | Terlalu banyak percobaan. Coba lagi nanti.                            | Backoff.                                      |
| `DUPLICATE_ORDER`       | Transaksi sudah tersinkron.                                           | Mark duplicate; do not double-decrement.      |
| `ORDER_FLAGGED`         | Transaksi ditandai untuk ditinjau.                                    | Show flag reason.                             |
| `QUEUE_LIMIT`           | Antrean offline penuh.                                                | Block new sales; sync.                        |
| `FORBIDDEN`             | Anda tidak punya akses.                                               | 403 / hide action.                            |
| `SHIFT_NOT_FOUND`       | Shift tidak ditemukan.                                                | Open a shift.                                 |
| `SHIFT_CLOSED`          | Shift sudah ditutup.                                                  | Open a new shift.                             |
| `SHIFT_SYNC_REQUIRED`   | Shift harus disinkronkan dulu.                                        | Sync shifts before sales.                     |
| `INVALID_SHIFT`         | Shift tidak valid.                                                    | Re-open/verify.                               |
| `CUSTOMER_INACTIVE`     | Customer dinonaktifkan. Pilih customer aktif.                         | Use another customer; support if it persists. |
| `VALIDATION_FAILED`     | Periksa kembali isian.                                                | Inline field errors.                          |
| `NOT_FOUND`             | Data tidak ditemukan.                                                 | 404/empty state.                              |
| `CONFLICT`              | Data sudah berubah atau kunci permintaan dipakai dengan data berbeda. | Refresh and reconcile; do not blindly resend. |
| `PENDING_APPROVAL`      | Menunggu persetujuan OWNER/ADMIN.                                     | Show pending banner.                          |
| `DEVICE_PENDING`        | Perangkat menunggu persetujuan admin.                                 | Block writes; retry.                          |
| `STALE_CATALOG`         | Katalog perlu diperbarui.                                             | Run `catalogSync`.                            |
| `SYNC_REJECTED`         | Transaksi ditolak saat sinkronisasi.                                  | Quarantine; show reason.                      |

## Change flow

1. Add or change the Pothos type/resolver in `apps/api`.
2. Run `pnpm --filter @tokojojo/api schema:export` and commit the generated
   `schema.graphql`.
3. Update the affected `.graphql` operations in `operations/`.
4. Run codegen for web, Android, and POS.
5. Typecheck each client.
6. Open one PR containing the API, generated SDL, operations, and client changes.

Do not split a schema change and its client updates across unrelated PRs
unless the change is backward-compatible. Do not hand-edit generated models
in the clients.

## Testing

- Automated: Yoga `fetch` exercises the API in-process without a live port; see
  `apps/api/test/yoga-fetch.test.ts`.
- Manual: Altair is served at `/altair/` in development/test, and GraphiQL is
  available at `/graphql`.

## Codegen targets

| Client  | Tool                   | Output                             |
| ------- | ---------------------- | ---------------------------------- |
| Web     | GraphQL Code Generator | TypeScript types + typed documents |
| Android | Apollo Kotlin          | Kotlin models                      |
| POS     | `graphql_client`       | Rust request/response types        |
