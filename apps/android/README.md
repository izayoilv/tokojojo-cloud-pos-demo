# Android stock app

Kotlin/JVM Android app for monitoring and barcode stock receiving.

## Scope

- Dashboard monitoring, stock-only for every role: low stock, stock status,
  stock value (cost-gated), and pending stock work. No sales totals, payables,
  recent sales, COGS, profit, or margin.
- Stock list/search and product detail.
- Barcode scanning for receiving/adding stock.
- Supplier picker reads the direct GraphQL `suppliers` query (`supplier` for one
  record); supplier writes are denied.
- `receiveStock` and `adjustStock` mutations.
- Transfer and opname mutations: `createTransfer`/`completeTransfer`/
  `cancelTransfer` and `createOpname`/`submitOpname`. `updateOpname`, approval,
  and rejection are web-only.

Cost visibility: WAREHOUSE/ADMIN/OWNER may see product and receive cost; the
dashboard never exposes COGS, profit, or margin. Nullable cost fields render a
permission/empty state, never `0` as if it were real cost.

The Android `DashboardSummary` operation selects only `asOf`, `stockStatus`,
`lowStock`, `pendingTransfers`, and `pendingOpnames`; sales totals, sales
series, payables, and recent sales are not requested.

This app does **not** sell, does not create offline sales, and does not receive an
offline token. It is online-only. A stock draft may be kept locally and retried, but
that is not an authorization to sell offline. Android cannot call
`upgradeOfflineSession`.

## Stack

| Layer       | Choice                                                      |
| ----------- | ----------------------------------------------------------- |
| Language    | Kotlin 2.4.x                                                |
| Build       | AGP 9.5.3, Gradle 9.9.3, JDK 25 toolchain, Java 17 bytecode |
| SDK         | compileSdk 37.2, targetSdk 37, minSdk 26                    |
| UI          | Compose + Material 3 + Navigation 3                         |
| HTTP        | Apollo Kotlin 5.2 (GraphQL)                                 |
| DI          | Metro 1.6                                                   |
| Local cache | Room 2.8.5                                                  |
| Barcode     | ML Kit 17.3 bundled + CameraX                               |
| Auth        | PASETO v4.public + opaque refresh                           |

The app wires Apollo codegen, native auth/device enrollment, stock reads
(list, detail, and dashboard), and stock mutations through the GraphQL API.
Stock commands are persisted as Room drafts with a client request ID before
sending; the outbox supports explicit resend and current-state replay. #21 owns
platform work.

## Full-UI #21

- CameraX preview with bundled ML Kit barcode scanning, runtime CAMERA
  permission, torch, tap-to-focus, pinch zoom, a centered scan frame with
  dimmed surroundings, duplicate-scan latching, pause-on-success, and manual
  entry fallback. A unit barcode selects that unit for the receive line.
- Scanner sound and vibration honor the persisted settings.
- BiometricPrompt unlock with password fallback; the toggle and last user are
  persisted in local preferences.
- Metro dependency graph provides preferences and the stock ViewModel.
- Local preferences persist theme, text size, scanner feedback, default
  location, and biometric opt-in. Biometric availability is checked before
  enabling.
- Dashboard is stock-only; nullable cost renders `—`, and receiving requires an
  explicit unit cost before submit.
- Stock changes are applied by the server only. Drafts persist in Room and are
  resent only by explicit user action; the app never runs a background sync
  loop.
- Receive, adjust, transfer, and opname commands use frozen payloads, UUID
  request keys, and server-returned state. Transfer completion waits for
  connectivity and rechecks stock on the server.
- Release builds are R8-minified; `verifyReleaseDemoStrings` checks the APK for
  demo credentials/UI strings. No demo/mock data or demo approval controls ship
  in `src/main`; test doubles live only under `src/test` and `src/androidTest`.
- Every release task path, including `:app:build`, `:app:assembleRelease`,
  `:app:bundleRelease`, and `:app:lintRelease`, requires
  `-PTOKOJOJO_API_BASE_URL=https://<host>`. The build checks the task graph and
  fails with a clear error when the property is missing, not HTTPS, contains
  credentials or a query/fragment, or still points at `api.tokojojo.example`.
  Debug builds default to `http://10.0.2.2:3000` and can override it with
  `-PTOKOJOJO_DEBUG_API_BASE_URL=http://127.0.0.1:3000` (plain HTTP or HTTPS URL
  without credentials, query, or fragment).
- Optional release signing reads `TOKOJOJO_ANDROID_KEYSTORE_PATH`,
  `TOKOJOJO_ANDROID_KEYSTORE_PASSWORD`, `TOKOJOJO_ANDROID_KEY_ALIAS`, and
  `TOKOJOJO_ANDROID_KEY_PASSWORD` from Gradle properties or environment
  variables; all four are required together. CI's `android-artifact` job builds
  the signed demo APK with
  `-PTOKOJOJO_API_BASE_URL=https://tokojojo-demo.hasino.dev` when the repository
  secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD` are configured. The APK is
  uploaded as a workflow artifact on `main` and attached to GitHub Releases for
  `v*` tags. Device enrollment still requires an OWNER/ADMIN approval in the web
  dashboard.

## Auth flow

1. The app enrolls the device key with `enrollDevice`, then signs the login
   request with the device key and nonce. A first login returns `PENDING` with
   null tokens and no write access.
2. An OWNER/ADMIN approves the device from the web UI. The app does not poll or
   retry in the background; “Kembali ke login” returns to the login screen with
   the username prefilled and no stored password.
3. A successful login stores the PASETO access token and opaque refresh token in
   Keystore-encrypted files. Refresh is single-flight and rotates the opaque
   token. `UNAUTHENTICATED` triggers a refresh; failures return to login.
4. Drafts are retained across a failed refresh/session expiry for the same user
   and device; `USER_DISABLED` wipes them with a warning, and `DEVICE_REVOKED`
   wipes them. User switch wipes other users’ drafts.

Client-side PASETO verification checks only the signature and format.
`PasetoAccessTokenVerifier` deliberately disables the `issuedInPast` and
`notExpired` rules; the server is authoritative for expiry, and an expired token
is rejected by the API and triggers the normal refresh/login flow.

## Device key decision

The author selected a hybrid device-key strategy for #13. `minSdk` stays 26 and
must not be raised for this slice.

- On API 33+, the app probes Android Keystore Ed25519 (StrongBox first, then
  TEE) by generating a key, signing a probe message, and verifying with
  BouncyCastle. API level alone is not treated as support.
- If the probe fails, API 26+ uses a 32-byte SecureRandom seed signed with
  BouncyCastle. The seed is encrypted with AES-256-GCM under an Android Keystore
  key (StrongBox when available, otherwise TEE). Only ciphertext and IV live in
  an app-private file.
- Key files live under `filesDir/auth/`, are excluded from backup/device
  transfer, and are never stored in Room or plaintext preferences. Access and
  refresh tokens use a separate Keystore-encrypted token file.
- An enrolled identity whose key cannot be loaded surfaces `DeviceKeyLost`,
  wipes tokens, and requires explicit re-enrollment. The app never silently
  generates a replacement key.
- Keystore aliases are per key id so a second key can later coexist for
  `rotateDeviceKey`; rotation is not implemented in this slice.
- Both `KEYSTORE_SOFTWARE` and `KEYSTORE_UNVERIFIED` are accepted. The app
  attempts StrongBox first, then TEE, before falling back to the software-wrapped
  seed; hardware preference is client behavior, not a server-side rejection rule.
  The key security level is not sent to the server: `EnrollDeviceInput` carries
  only `publicKey`, `keyId`, and `platform`.
- `KEYSTORE_UNVERIFIED` means the Keystore `KeyInfo` read failed, so the app
  cannot classify the key as hardware or software. Residual risk: a
  software-level Keystore key may be extractable on a rooted device. Mitigation:
  tokens are revocable through `DEVICE_REVOKED`/`USER_DISABLED`, and the app has
  no offline token, so revocation takes effect on the next online request.

Device evidence so far:

- Infinix X6731B (Android 14, SDK 34): StrongBox rejects EC `ed25519`
  (`Unsupported StrongBox EC: ed25519`), and the `Ed25519` KeyPairGenerator name
  is absent. The TEE path works with `EC` + `ECGenParameterSpec("ed25519")`,
  loading the private key and certificate separately, extracting the raw public
  key by Ed25519 OID, signing with `Signature("Ed25519")`, and verifying with
  BouncyCastle.
- Ed25519 KeyInfo is readable through `KeyFactory("EC")` and reports
  `securityLevel=SOFTWARE`, `secure=false`, `strongBox=false`. The probe labels
  this `KEYSTORE_SOFTWARE`; `KEYSTORE_UNVERIFIED` is reserved for KeyInfo read
  failures. Both are accepted as described in the policy above.
- The AES wrapping key for `SOFTWARE_WRAPPED` is in the TEE, not StrongBox:
  `isInsideSecureHardware=true`, `securityLevel=TEE`, `strongBox=false`.
- StrongBox does not support EC `ed25519` on this device.
- I2407 (Android 16, SDK 36): PR #25 verified the PASETO v4.public library only.
  It did not exercise this app's device-key probe or signer selection.
- The seven-test instrumented package passed on the Infinix X6731B at
  `197a4ce` (full log). At `0a39f0d`, the owner-run Gradle task was
  BUILD SUCCESSFUL; the instrumented count line was not captured.
- At `e6ed5d2`, the owner-verified device matrix covered signed login with
  `KEYSTORE_SOFTWARE`, receive with notes, lost-response replay, kill during
  SENDING, migration v2→v3 with an old draft, adjust/opname lost-request and
  lost-response, logout during send, and instrumented suite isolation.
- At `8c704f5`, the full instrumented suite passed on the Infinix X6731B:
  12 tests, 0 failures, including the Room replay and v2→v3 migration tests.
  It was run with `adb shell am instrument` after `adb install -r`, so existing
  app data was preserved.
- Still unverified: anything on hardware other than the Infinix.
  TRANSFER_CREATE with a lost response is JVM only (the same send/replay path is
  used).

## Local API testing

The app is online-only. For local development:

1. Start the disposable compose PostgreSQL, apply migrations, and seed twice:
   `podman-compose -f compose.dev.yaml up -d`, then `pnpm db:migrate` and
   `pnpm db:seed` twice.
2. Start the API with `APP_ENV=development`; see `apps/api/README.md` Runtime for
   `PASSWORD_PEPPER`/version and PASETO key requirements. Development may
   generate an ephemeral PASETO key, but restarts invalidate issued tokens.
3. Run the debug app on an emulator. The debug build uses
   `http://10.0.2.2:3000` and permits cleartext HTTP only in the debug manifest;
   release uses HTTPS and keeps cleartext disabled. For a physical phone, run
   `adb reverse tcp:3000 tcp:3000` and rebuild with
   `-PTOKOJOJO_DEBUG_API_BASE_URL=http://127.0.0.1:3000`.
4. The first login enrolls the device and returns `PENDING` with no tokens. An
   OWNER/ADMIN web login is required to approve it. Open GraphiQL at `/graphql`
   or Altair at `/altair/` (both available only in explicit development/test),
   sign in through the web login mutation, send the
   `__Host-tokojojo_csrf` cookie value as `X-CSRF-Token`, and run
   `mutation { approveDevice(deviceId: "<id>") { id status } }`.
5. Retry login explicitly in the app after approval. Pending retries are never
   background loops.

## Drafts, replay, and stock

- Stock is server-authoritative and the app is online-only. No sale, shift,
  purchase/payment, finance, supplier write, offline token, or opname approval
  mutation exists in the Android client.
- Every receive/adjust/transfer/opname create command generates a UUID
  `clientRequestId`, normalizes quantities to three decimals and money to the
  wire format, and writes a frozen Room outbox row before sending. A replay uses
  the same key and payload.
- Duplicate guard scope is user + device + operation. An `UNKNOWN_OUTCOME` blocks
  a new key; identical normalized content reuses the frozen draft, different
  content is rejected until the user resends or discards it. `RESEND` is explicit
  only; there is no background loop.
- `ADJUST` and `OPNAME_CREATE` are step-aware: `CREATE` persists `SUBMIT` and the
  result id/number before calling `submitOpname`; `SUBMIT` calls `submitOpname`
  only. A draft becomes `SENT` only when the server opname has `submittedAt`.
- `receiveStock`/`createTransfer` `SENT` drafts store `resultId` and
  `resultNumber`. Transport failures (IOException/timeouts/network) become
  `UNKNOWN_OUTCOME` with the current step preserved; only server `AppError`
  responses become `REJECTED`.
- Cost fields are nullable: null renders “Tidak tersedia”/“—”, never zero.
  Stock list loads the first 100 products from the server and displays
  “Menampilkan 100 dari N produk”; search/status/location filters operate on that
  loaded page.

## Test coverage

- JVM tests cover auth request signing (including the literal vector from
  `apps/api/src/auth/device-signature.ts`), repository error mapping, draft
  retention, step-aware resend, and replay with the same key and payload.
- `StockIntegrationMockServerTest` runs the real Apollo client against MockServer
  for pending→active login with null first tokens, product pagination, receive
  timeout/503 replay, and transfer lost-response replay.
- `StockDraftRoomReplayTest` (instrumented) persists a draft, closes and reopens
  Room, then resends it and checks the same key and payload reached the server.
- `StockCacheMigrationTest` (instrumented) creates a v2 database and validates
  the v2→v3 migration with an existing draft. The exported v1 schema is missing,
  so v1→v2/v1→v3 stay on the manual upgrade checklist instead of using a
  fabricated schema.

## Commands

```bash
cd apps/android
./gradlew :app:assembleDebug
./gradlew :app:lintDebug
./gradlew :app:testDebugUnitTest
./gradlew :app:assembleDebugAndroidTest
# With a connected device/emulator (uninstalls the app and its data):
./gradlew :app:connectedDebugAndroidTest
```

To keep the app’s data (for the migration/device checklist), run the test APK
directly instead:

```bash
adb shell am instrument -w \
  -e class dev.hasino.tokojojo.stock.data.StockCacheMigrationTest \
  dev.hasino.tokojojo.stock.test/androidx.test.runner.AndroidJUnitRunner
```

SDK 37.2 and JDK 25 are required. The app targets Java 17 bytecode. CI uses the same
combination. SDK versions live in `gradle/libs.versions.toml`;
`android.builder.sdkDownload=true` lets AGP resolve missing platform/build-tools.

## Feature flow

1. Add the GraphQL operation to `packages/graphql/operations`.
2. Generate Apollo Kotlin models from `packages/graphql/schema.graphql`.
3. Add a repository method; keep network DTOs out of Compose.
4. Expose UI state through a ViewModel and `StateFlow`.
5. Use Room only for cache/drafts, not for authorization.
6. Add a unit test for repository/error mapping and a Compose test for the screen.
7. Run assembleDebug and lint before opening a PR.

## Barcode flow

1. CameraX preview + ML Kit bundled scanner.
2. Debounce duplicate scans.
3. Look up product by barcode/SKU.
4. Select a supplier from the `suppliers` read, then enter quantity and reference.
5. Save a local draft; submit `receiveStock` only when online.
6. Resend only by explicit user action. No background WorkManager/sync loop.

## Security

- Refresh token belongs in Android Keystore/StrongBox.
- PASETO v4.public uses `net.aholbrook.paseto:paseto:0.9.0` (atholbro) with
  BouncyCastle 1.87; v4.public test vectors were verified on the target Android
  runtime in #25 and integrated in #43/#60.
- Biometric unlock is optional via `BiometricPrompt`; PIN/password is the fallback.
- Never store tokens in plain SharedPreferences or logs.
- Server enforces roles; UI hiding is not authorization.
- The server's Android allowlist never authorizes sales, shifts, purchasing,
  finance, supplier writes, or opname approval, even when the token belongs to an
  OWNER/ADMIN. Do not treat a role in the token as Android sales permission.

## Manual device checklist

1. Start from an older app database with a draft, upgrade to current, and confirm
   the draft is readable and migration succeeds. Automated migration coverage
   starts at v2 because the v1 schema was never exported.
2. Receive stock with notes, verify one purchase and one `SENT` draft with a
   result id/number.
3. Lose the response after the server commits; confirm `UNKNOWN_OUTCOME`, then
   resend and verify one purchase and the same key.
4. Kill the app during `SENDING`; reopen and confirm `UNKNOWN_OUTCOME`, then
   resend.
5. Drop the `submitOpname` request after `adjustStock`; confirm step `SUBMIT`,
   result id/number, and that resend calls `submitOpname` only.
6. Log out during a send; confirm keep/discard behavior and no `SENDING` row.
7. Run the instrumented suite with `adb shell am instrument` when data must
   survive; `connectedDebugAndroidTest` clears app data.

## Before PR

```bash
cd apps/android
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug --no-daemon
./gradlew :app:assembleRelease :app:verifyReleaseDemoStrings \
  -PTOKOJOJO_API_BASE_URL=https://api.example.test --no-daemon
```

CI runs the same Android gates. Also run the repository pre-commit hooks;
Kotlin formatting is enforced there.
