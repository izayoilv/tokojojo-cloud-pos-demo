# Tauri + Rust POS

The only client that sells. Tauri shell, SolidJS UI, Rust core.

## Stack

| Layer          | Choice                                         |
| -------------- | ---------------------------------------------- |
| Shell          | Tauri 2.13.x                                   |
| UI             | SolidJS 1.9.x + Vite 8                         |
| Core           | Rust 1.100.1                                   |
| Local database | SQLite + SQLCipher                             |
| Crypto         | Ed25519 device key, PASETO v4.public, Argon2id |
| IDs            | UUIDv7                                         |
| Money          | `rust_decimal`                                 |

## Development

Linux system dependencies:

```
webkit2gtk4.1-devel
librsvg2-devel
glib2-devel
gtk3-devel
openssl-devel
libappindicator-gtk3-devel
patchelf
rpm-build
```

```bash
pnpm --filter @tokojojo/pos tauri dev
pnpm --filter @tokojojo/pos build
pnpm --filter @tokojojo/pos typecheck
pnpm --filter @tokojojo/pos lint
pnpm --filter @tokojojo/pos test
cargo check --workspace
```

`cargo check` must run in an environment with the system dependencies above. The
current Rust command is `app_info`; it proves the IPC path. The frontend tests run
in Vitest against the mock store and calculators.

## Architecture

The Rust core owns security and sync:

- login/refresh and PASETO handling;
- device key generation and signing;
- SQLCipher database key and local encrypted storage;
- catalog cache, sales, sale lines, stock movements, outbox;
- health checks and the offline/online state machine.

The webview only calls typed Tauri commands and listens to events. Tokens, refresh
tokens, the device private key, and SQLCipher keys must never enter JavaScript or
plain SQLite.

Planned commands include `login`, `unlock_pin`, `search_products`, `create_sale`,
`sync_now`, `get_sync_status`, and `enroll_device`.

## UI mock and demo controls

The current POS UI is a UI mock backed by the in-memory store in
`apps/pos/src/app/store.ts`. UI PRs do not add Tauri commands, Rust core, auth,
SQLite, or sync; integration remains #8, and the API (#7) is complete.

Demo users, demo PIN/password copy, the connection/device state switcher, and
role escalation are development-only behind the `demo.build` flag in
`apps/pos/src/app/demo.ts`. Demo copy is defined through build-time constants in
`demoCopy.ts` so production builds strip it; `check:demo-bundle` verifies the
built assets contain no demo credentials or demo PIN/password copy. The flag is
removed during #8 integration. Production builds refuse the mock PIN/password and
show a clear integration-pending message instead. Tests use fixtures and the mock
store, not visible demo credentials.

Issue #26 completes the mock flow:

- enrollment and idle/hard-lock UI; demo builds also cover PIN lock with
  5-minute lockout, 10-failure admin recovery, and user switching;
- catalog search/scan, multi-unit picker, hold/recall, stock limits, low-stock
  badges, split tender, and Hutang with outstanding;
- receipt preview with 58/80 mm paper, auto-print, and printer status;
- history with search, date/method/status filters, reprint, reason-captured
  returns/voids, and full-return labeling;
- shift open/close with expected/actual cash, printable shift summary, and
  sync queue/quarantine retry or dismissal;
- settings, printer, security, device diagnostics, loading/empty/error states,
  keyboard shortcuts, and 44px targets.

The Vitest suite covers the store, calculators, history filters, and app-level
flows (`pnpm --filter @tokojojo/pos test`).

## Offline flow

1. Online-first; every sale is written to local SQLite before the network call.
2. Health checks: 3 failures → OFFLINE; 2 successes → reconnect/sync.
3. Offline token: 7 days, plus 7 days grace; device-scoped.
4. Offline sales are signed and queued; sync is idempotent per order.
5. Grace sales are accepted but flagged.
6. After grace, hard lock; online re-auth is required.
7. Clock checks use last server time + monotonic elapsed; a clock rollback cannot
   extend the offline window.

PIN/password unlocks the local session only. It is not a server credential.
Biometrics are optional; the current target laptop has no biometric sensor.

## Feature flow

1. Add or change the SQLite table and migration.
2. Add the Rust service/command and a typed serializable result.
3. Emit a Tauri event when the UI needs to react to a background change.
4. Call the command from SolidJS and keep the UI free of token/DB logic.
5. Add Rust tests for transactions, signing, expiry, and idempotency.
6. Run the Tauri frontend build and the Rust checks before opening a PR.

## Packaging

`tauri.conf.json` currently uses `"targets": "all"`. That may require `rpm-build`,
`dpkg`, and AppImage tooling. For local Fedora builds, narrow it to `["rpm"]`; add
other targets when the release pipeline needs them.

## Local database

Planned tables: `products`, `product_barcodes`, `sales`, `sale_items`,
`stock_movements`, `outbox`, `users_local`, `settings`, `sync_state`, `audit_log`.

Use WAL, `busy_timeout`, migrations, and `synchronous=FULL` for sale commits. The
SQLCipher key comes from the OS keychain, not from the PIN.

## Before PR

```bash
pnpm --filter @tokojojo/pos typecheck
pnpm --filter @tokojojo/pos lint
pnpm --filter @tokojojo/pos test
pnpm --filter @tokojojo/pos build
pnpm --filter @tokojojo/pos check:demo-bundle
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo check --workspace
```

Run the Rust commands in an environment with the system dependencies above. Do not
commit tokens, keys, SQLite files, or local databases.
