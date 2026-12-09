import { loadPermissions } from "../lib/permissions.mjs";

export function checkCoverage(ctx) {
  const { operations, covered, rec, profile, root } = ctx;
  const { android } = loadPermissions(root);
  const tauriOnly = new Set(["upgradeOfflineSession", "syncOfflineBatch"]);
  const nativeOnly = new Set([
    "enrollDevice",
    "refresh",
    "rotateDeviceKey",
    "syncStatus",
    "device",
    "devices",
    "approveDevice",
    "revokeDevice",
  ]);
  const coverage = [];
  let missing = 0;

  for (const operation of operations) {
    let status = "FAIL";
    let reason = "no test registered";
    let testId = null;
    if (covered.has(operation.name)) {
      status = "PASS";
      reason = "happy path exercised";
      testId = `op.${operation.name}`;
    } else if (tauriOnly.has(operation.name)) {
      status = "NOT APPLICABLE";
      reason = "Tauri-only offline operation; not web/Android";
    } else if (profile === "web" && nativeOnly.has(operation.name)) {
      status = "NOT APPLICABLE";
      reason = "native-device operation; covered by --client android/all";
    } else if (profile === "android") {
      status = "NOT APPLICABLE";
      reason =
        "not exercised in the Android auth/device profile; use all/web for business operations";
    } else {
      missing += 1;
    }
    coverage.push({
      operation: operation.name,
      kind: operation.kind,
      status,
      testId,
      reason,
    });
  }

  if (missing > 0) {
    rec.fail(
      "coverage.operations",
      "coverage",
      `${missing} operation(s) missing from report`,
      {
        missing: coverage
          .filter((row) => row.status === "FAIL")
          .map((row) => row.operation),
      },
      Date.now(),
      profile,
    );
  } else {
    rec.pass(
      "coverage.operations",
      "coverage",
      `${operations.length} operations accounted for`,
      Date.now(),
      profile,
    );
  }
  return coverage;
}
