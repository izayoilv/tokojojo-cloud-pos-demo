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
pnpm dev:pos
pnpm --filter @tokojojo/pos build
pnpm --filter @tokojojo/pos typecheck
pnpm --filter @tokojojo/pos lint
pnpm --filter @tokojojo/pos test
cargo check --workspace
```

`pnpm dev:pos` provisions the debug credential, data, and runtime directories
before starting Tauri. `node scripts/dev-pos.mjs --dry-run` provisions the same
directories, prints their paths, and exits without starting Tauri. The advanced
form requires all three variables to point at existing writable directories:
`POS_DEV_CREDENTIALS_DIR=<dir> POS_DATA_DIR=<data> POS_RUNTIME_DIR=<run> pnpm --filter @tokojojo/pos tauri dev`.
Alternatively run `pnpm dev:pos:credentials` and create/export the data and
runtime directories yourself. Prefer `pnpm dev:pos`.

`cargo check` must run in an environment with the system dependencies above. Run
the Rust checks and tests from the workspace; the frontend tests run in Vitest
against typed IPC mocks and the calculators.

## Local API and credentials

Start the API with `pnpm dev:api`; the POS defaults to
`http://localhost:3000/graphql`.

`pnpm dev:pos` provisions the debug credential, data, and runtime directories,
exports `POS_DEV_CREDENTIALS_DIR`, `POS_DATA_DIR`, and `POS_RUNTIME_DIR`, and
starts Tauri. `node scripts/dev-pos.mjs --dry-run` provisions the same
directories, prints their paths, and exits without starting Tauri. The bootstrap
is idempotent and never overwrites existing files.

The default credential directory is
`${XDG_CONFIG_HOME:-$HOME/.config}/tokojojo-cloud-pos-demo` on WSL/Linux/macOS,
and `%APPDATA%\tokojojo-cloud-pos-demo` on native Windows. WSL uses the Linux
path. The native Windows POS build is unverified; use WSL for now.

The debug kiosk paths default to:

- `POS_DATA_DIR` — `${XDG_DATA_HOME:-$HOME/.local/share}/tokojojo-cloud-pos-demo`
  on WSL/Linux/macOS, or `%LOCALAPPDATA%\tokojojo-cloud-pos-demo` (falling back
  to `%APPDATA%`) on native Windows.
- `POS_RUNTIME_DIR` — `${XDG_RUNTIME_DIR:-<tmpdir>}/tokojojo-cloud-pos-demo` on
  WSL/Linux/macOS, with a `-<uid>` suffix when it falls back to the system temp
  directory; `<tmpdir>\tokojojo-cloud-pos-demo` on native Windows.

Explicit `POS_DATA_DIR` and `POS_RUNTIME_DIR` values are preserved. The
credential, data, and runtime directories are created or tightened to `0700`
(POSIX). Release builds ignore the debug kiosk overrides and use
`/var/lib/tokojojo` and `/run/tokojojo`.

The credential directory holds two files:

- `tokojojo-device-pepper` — exactly 32 raw bytes.
- `tokojojo-config` — JSON with `api_base_url` and optional `support_phone` and
  `support_qr` fields.

On POSIX the directory mode is `700` and the files are `600`.

`POS_DEV_CREDENTIALS_DIR` overrides the directory, so the existing manual
workaround path keeps working. `POS_DEV_API_BASE_URL` overrides `api_base_url`
only when a new config is created; an existing config is left unchanged. To
change an existing config, edit `tokojojo-config` or delete it and run
`pnpm dev:pos:credentials` (or `pnpm dev:pos`) again.

Plain `http` is accepted only for configs loaded through
`POS_DEV_CREDENTIALS_DIR` in a debug build; release builds require `https` and
reject `http` with `CONFIG_INVALID`. If the API runs on the Windows host and the
POS runs in WSL, create the config with the host address reachable from WSL:

```bash
POS_DEV_API_BASE_URL=http://<windows-host-ip>:3000/graphql pnpm dev:pos
```

If both run in WSL, `localhost` works.

All three path variables must be absolute; `~` is not expanded.

`pnpm dev:pos:credentials` creates the files without starting Tauri.

Release builds read both files from `$CREDENTIALS_DIRECTORY`; the
`POS_DEV_CREDENTIALS_DIR` override is debug-only. Never commit the pepper, a
config file, or a copied credential directory.

### Demo release bundle

CI builds Linux Tauri bundles (`.deb` and AppImage) with
`pnpm --filter @tokojojo/pos tauri build --ci --bundles deb appimage`; the
workspace output is under `target/release/bundle/deb/` and
`target/release/bundle/appimage/`. The workflow uploads them as artifacts on
`main` and attaches them to GitHub Releases for `v*` tags. The POS binary does
not bake the API URL; release runs read a `CREDENTIALS_DIRECTORY` containing
`tokojojo-device-pepper`
(32 raw bytes) and a `0700`-owned `tokojojo-config`, for example:

```json
{
  "api_base_url": "https://tokojojo-demo.hasino.dev/graphql",
  "support_phone": "+62 ..."
}
```

For manual demo runs, point `CREDENTIALS_DIRECTORY` at that directory before
launching; on a kiosk, pass the same two files as systemd credentials under
the names `tokojojo-device-pepper` and `tokojojo-config`.

### WSL smoke test

A fresh WSL run should not need sudo; all files are created under the user's
home, `XDG_RUNTIME_DIR`, or the system temp directory.

1. Start the API with `pnpm dev:api`.
2. Check the directories before launching Tauri:
   - `pnpm dev:pos:credentials` prints the credential directory, and
     `tokojojo-device-pepper` is 32 bytes.
   - `node scripts/dev-pos.mjs --dry-run` provisions and prints the credential,
     data, and runtime paths; all three directories exist and are writable.
3. Run `pnpm dev:pos`; the Tauri window starts without credential, storage, or
   heartbeat errors.
4. Enrollment, admin approval, login, and PIN unlock complete.

Native Windows remains untested for the POS build.

## Enrollment staging, recovery, and quarantine

Fresh enrollment stages its encrypted database, `db-meta.json`, and device key
in `$POS_DATA_DIR/.enrollment-staging/` (mode `0700` on POSIX). The final
directory does not receive `pos.sqlite3`, `db-meta.json`, `enrollment.started`,
or `enrollment.json` until the server accepts `enrollDevice`.

The device name is derived automatically from the host name; the enrollment
form only asks for the admin credentials and PIN. While a device is `PENDING`,
**Cek status** retries the signed device-account login with those credentials:
approval issues tokens, a still-pending result stays on the pending screen, and
a revoked device blocks the terminal.

- Definite enrollment failures (for example validation or authentication
  rejection) discard staging without leaving a keyed database, so a fresh PIN
  and key can be used immediately without reset or quarantine.
- Ambiguous failures (timeout, lost response, server/network failure, or a
  conflicting enrollment) also discard staging and leave no keyed database.
  They persist `enrollment.reconcile` and show guidance to have an
  administrator check/revoke any PENDING device before enrolling again. The
  guidance survives an app restart and is cleared by a successful enrollment.
- On success the staged database is checkpointed, flushed, fsynced, and closed
  before the success marker is written in staging. If a `pos.sqlite3-wal` or
  `pos.sqlite3-shm` sidecar remains after close, it is a non-authoritative
  SQLite sidecar (the main database was already fsynced after the WAL
  checkpoint); the finalize step moves any remaining sidecars with the main
  database. `enrollment.json` is moved last.
- Finalizing moves files into the data directory in an ordered, idempotent
  roll-forward sequence. Startup runs staging recovery before boot state
  detection and after acquiring the single-instance `pos.lock` guard, so a
  second POS process is rejected with `SINGLE_INSTANCE_LOCKED` and cannot
  delete staging owned by an in-progress enrollment. If the app crashes after
  the server succeeds and after the staged success marker is durable, startup
  completes the roll-forward even if it crashes again at any rename step.
- The remaining crash window is after the server succeeds but before the
  success marker is durable. That state is indistinguishable from an
  ambiguous timeout: startup discards staging (no keyed database remains) and
  keeps the persisted reconcile/revoke guidance for the next attempt.

The **Reset local enrollment** action remains only for legacy incomplete data
from older releases (`enrollment.started` without `enrollment.json`) and for
filesystem errors during finalization. Confirming reset moves the database,
WAL/SHM/journal, `db-meta.json`, `db-meta.next.json`, `lock-state.json`,
`enrollment.started`, and any leftover staging directory into
`$POS_DATA_DIR/quarantine/enrollment-reset-<timestamp>/` (mode `0700` on
POSIX). No file is deleted, and the quarantined files remain reopenable with
the old PIN and device pepper. If the server may have created a PENDING device,
revoke that device in the dashboard before enrolling again.

Quarantined directories are retained indefinitely and are never cleaned up
automatically. After confirming the old local data is no longer needed for
recovery, an administrator may delete old `enrollment-reset-*` directories
under `$POS_DATA_DIR/quarantine/`; do not delete them while an enrollment reset
or manual recovery is in progress. If the app crashes mid-reset, inspect both
the data directory and the newest quarantine directory before retrying, since a
process interruption can leave files split between the two locations.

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

Generated TypeScript bindings live in `apps/pos/src/lib/bindings`; regenerate
them with `pnpm --filter @tokojojo/pos bindings:export`.

## UI and IPC

The SolidJS UI is wired to the Rust core through typed Tauri commands and
`pos://` events; the store keeps screen state, cart, and navigation only. Tokens,
the device private key, SQLCipher keys, and the database stay in Rust.

`pnpm --filter @tokojojo/pos test` covers the store, calculators, and app flows.
`check:demo-bundle` fails the production build if demo credentials or demo-only
controls survive in `dist/assets`.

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

## Online returns and voids

Returns and voids are online-only and start from a synced sale in History. They
require an active local OWNER/ADMIN and an open shift. Return items map to
server `SaleItem.id`; cash refunds use the acting admin's open shift and are
idempotent via `clientReturnId` (unique per sale), while `voidSale` takes a
reason. Before submitting, Rust persists the pending return payload in
`pending_returns` with a payload fingerprint so retries and restarts reuse the
same key; editing the payload returns `PENDING_RETURN_CONFLICT`. Ambiguous
post-send errors keep the key, and History exposes retry, refresh, and a
confirmed abandon action. Voided or already-mirrored returns refresh the mirror
without reusing a completed key.

## Feature flow

1. Add or change the SQLite table and migration.
2. Add the Rust service/command and a typed serializable result.
3. Emit a Tauri event when the UI needs to react to a background change.
4. Call the command from SolidJS and keep the UI free of token/DB logic.
5. Add Rust tests for transactions, signing, expiry, and idempotency.
6. Run the Tauri frontend build and the Rust checks before opening a PR.

## Nix package and kiosk deployment

The flake exposes the production desktop package. This repository owns the app,
the Nix package, and its CI. It exposes only the package; the NixOS kiosk
repository owns the systemd unit, Cage, `kiosk-runner`, the support UI, NetBird,
and the deploy-rs node.

```bash
nix build .#tokojojo-pos
./result/bin/tokojojo-pos
```

- Output: `packages.x86_64-linux.tokojojo-pos`, binary `bin/tokojojo-pos`,
  `meta.mainProgram = "tokojojo-pos"`.
- The build runs `pnpm --filter @tokojojo/pos build` and `check:demo-bundle`
  before `buildRustPackage` compiles the Tauri binary, with the app's
  `custom-protocol` feature (`tauri/custom-protocol`) enabled so embedded
  production assets load without a dev server.
- The package has no keyring/Secret Service integration and no in-app updater.
  NixOS owns the app version; update the OS flake input instead of updating in
  place.

The systemd unit supplies the runtime contract:

| Item        | Contract                                                                                                                                                                                                                                            |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data        | `StateDirectory=tokojojo` (`0700`) provides `/var/lib/tokojojo`; the unit sets `HOME`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, and `XDG_CACHE_HOME` under it.                                                                                           |
| Credentials | `tokojojo-device-pepper` is the 32-byte device pepper; `tokojojo-config` is JSON with `api_base_url` and optional `support_phone`/`support_qr`. Release builds read both from `$CREDENTIALS_DIRECTORY`; debug builds use `POS_DEV_CREDENTIALS_DIR`. |
| Heartbeat   | `/run/tokojojo/heartbeat`, rewritten every 10 seconds; `RuntimeDirectory=tokojojo`.                                                                                                                                                                 |
| Shutdown    | SIGTERM checkpoints and closes the database, removes the heartbeat, then exits 0. `kiosk-runner` restarts the POS or opens the support UI after repeated failures.                                                                                  |

### Kiosk acceptance

Manual on the target laptop; CI and `nix build` do not run this. Status: pending.

| Check                                                                 | Status  |
| --------------------------------------------------------------------- | ------- |
| Enrollment, admin approval, login, PIN unlock                         | Pending |
| Online CASH/DEBT sale and receipt                                     | Pending |
| Offline CASH/DEBT sale, restart, local sale survives                  | Pending |
| Reconnect and sync drain without duplicates                           | Pending |
| GRACE then HARD_LOCK; online device login recovers                    | Pending |
| Revoked device blocks writes and shows support contact                | Pending |
| deploy-rs deploy, health check, and rollback keep `/var/lib/tokojojo` | Pending |
| Layout at 1366×768 without clipped actions or dialogs                 | Pending |
| Cold start, idle RSS, PIN unlock, sale commit, queue drain recorded   | Pending |

## Local database

Tables: `meta`, `local_users`, `device_keys`, `auth_state`,
`catalog_categories`, `catalog_products`, `catalog_product_units`,
`stock_balances`, `customers`, `settings`, `shifts`, `sales`, `sale_items`,
`sale_payments`, `stock_movements`, `pending_returns`, `sync_batches`,
`sync_queue`, `sync_batch_items`, and `audit_log`.

Use WAL, `busy_timeout`, migrations, and `synchronous=FULL` for sale commits. The
SQLCipher key is derived from the local PIN and the 32-byte device pepper, not a
keyring/Secret Service; the pepper arrives as a systemd credential.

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
