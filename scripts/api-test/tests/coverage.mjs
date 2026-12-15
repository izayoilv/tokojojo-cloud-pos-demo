import { loadPermissions } from "../lib/permissions.mjs";

export function checkCoverage(ctx) {
  const {
    operations,
    covered,
    failedOps,
    skippedOps,
    rec,
    profile,
    root,
    mutationsEnabled,
  } = ctx;
  const failed = failedOps ?? new Set();
  const skipped = skippedOps ?? new Set();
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

  for (const operation of operations) {
    let status = "FAIL";
    let reason = "no test registered";
    let testId = null;
    if (failed.has(operation.name)) {
      status = "FAIL";
      reason = "happy path failed";
      testId = `op.${operation.name}`;
    } else if (covered.has(operation.name)) {
      status = "PASS";
      reason = "happy path exercised";
      testId = `op.${operation.name}`;
    } else if (tauriOnly.has(operation.name)) {
      status = "NOT APPLICABLE";
      reason = "Tauri-only offline operation; not web/Android";
    } else if (skipped.has(operation.name)) {
      status = "NOT APPLICABLE";
      reason =
        "read-only mode: mutation skipped; use --spawn or --allow-throwaway-mutations";
    } else if (!mutationsEnabled) {
      status = "NOT APPLICABLE";
      reason =
        "read-only mode: authenticated flow skipped (no login); use --spawn or --allow-throwaway-mutations";
    } else if (profile === "web" && nativeOnly.has(operation.name)) {
      status = "NOT APPLICABLE";
      reason = "native-device operation; covered by --client android/all";
    } else if (profile === "android" && !android.has(operation.name)) {
      status = "NOT APPLICABLE";
      reason = "outside Android allowed-operation scope";
    }
    coverage.push({
      operation: operation.name,
      kind: operation.kind,
      status,
      testId,
      reason,
    });
  }

  const failedRows = coverage.filter((row) => row.status === "FAIL");
  if (failedRows.length > 0) {
    rec.fail(
      "coverage.operations",
      "coverage",
      `${failedRows.length} operation(s) missing or failed`,
      { operations: failedRows.map((row) => row.operation) },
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
