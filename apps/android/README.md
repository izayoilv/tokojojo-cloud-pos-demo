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

The current app module uses Compose, Navigation 3, Metro, ML Kit, and CameraX
with local mock data. Apollo and Room remain for #13; #13 and #21 own the
integration and platform work.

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
- Receipt and transfer stock changes apply only online; offline receipts queue
  until sync and transfer completion waits for connectivity. Stock movements
  are recorded with the stock change.
- Receive drafts persist in the session, and transfer/opname creation supports
  multiple lines with stock/physical validation.
- Release builds are R8-minified; `verifyReleaseDemoStrings` checks the APK for
  demo credentials/UI strings.

## Commands

```bash
cd apps/android
./gradlew :app:assembleDebug
./gradlew :app:lintDebug
./gradlew :app:testDebugUnitTest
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
5. Save a local draft; submit `receiveStock` when online.
6. Retry on foreground or explicit action. No background WorkManager yet.

## Security

- Refresh token belongs in Android Keystore/StrongBox.
- Before pinning a PASETO library, verify v4.public test vectors on the target
  Android runtime; see #13.
- Biometric unlock is optional via `BiometricPrompt`; PIN/password is the fallback.
- Never store tokens in plain SharedPreferences or logs.
- Server enforces roles; UI hiding is not authorization.
- The server's Android allowlist never authorizes sales, shifts, purchasing,
  finance, supplier writes, or opname approval, even when the token belongs to an
  OWNER/ADMIN. Do not treat a role in the token as Android sales permission.

## Before PR

```bash
cd apps/android
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug --no-daemon
./gradlew :app:assembleRelease :app:verifyReleaseDemoStrings --no-daemon
```

CI runs the same Android gates. Also run the repository pre-commit hooks;
Kotlin formatting is enforced there.
