import assert from "node:assert/strict";
import { test } from "node:test";

import { buildErrorCodeRows } from "./errors.mjs";

test("failed error probes show FAIL in the error table", () => {
  const rows = buildErrorCodeRows({
    documented: ["SHIFT_NOT_FOUND", "USER_DISABLED", "INVALID_SIGNATURE"],
    reached: new Set(["INVALID_SIGNATURE"]),
    failed: new Set(["SHIFT_NOT_FOUND"]),
    reasons: {},
    notReachable: { USER_DISABLED: "not reachable here" },
  });

  assert.deepEqual(
    rows.map((row) => [row.code, row.status, row.testId, row.reason]),
    [
      [
        "SHIFT_NOT_FOUND",
        "FAIL",
        "errors.SHIFT_NOT_FOUND",
        "error probe failed",
      ],
      ["USER_DISABLED", "NOT REACHABLE", null, "not reachable here"],
      ["INVALID_SIGNATURE", "PASS", "errors.INVALID_SIGNATURE", ""],
    ],
  );
});
