import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildSchema } from "graphql";

import {
  ANDROID_ALLOWED_OPERATIONS,
  canManageUser,
  hasPermission,
  isOperationAllowedOnPlatform,
  isWebSessionOnly,
  OPERATION_POLICIES,
  policyForOperation,
  ROLE_PERMISSIONS,
  TAURI_DEVICE_LEVEL_OPERATIONS,
  TAURI_TERMINAL_OPERATIONS,
  tauriScopeForOperation,
  WEB_SESSION_ONLY_OPERATIONS,
} from "../src/auth/permissions.ts";

const schemaUrl = new URL(
  "../../../packages/graphql/schema.graphql",
  import.meta.url,
);
const schema = buildSchema(readFileSync(schemaUrl, "utf8"));

const queryFields = Object.keys(schema.getQueryType()?.getFields() ?? {});
const mutationFields = Object.keys(schema.getMutationType()?.getFields() ?? {});
const operations = [...queryFields, ...mutationFields].sort();
const policies = Object.keys(OPERATION_POLICIES).sort();

test("every SDL operation has exactly one RBAC policy", () => {
  assert.equal(queryFields.length, 41);
  assert.equal(mutationFields.length, 47);
  assert.equal(operations.length, 88);
  assert.deepEqual(policies, operations);

  for (const operation of ANDROID_ALLOWED_OPERATIONS) {
    assert.ok(operations.includes(operation), operation);
  }
  for (const operation of operations) {
    assert.equal(
      isOperationAllowedOnPlatform("ANDROID", operation),
      ANDROID_ALLOWED_OPERATIONS.has(operation),
      operation,
    );
    assert.equal(isOperationAllowedOnPlatform("TAURI", operation), true);
    assert.equal(isOperationAllowedOnPlatform("WEB", operation), true);
  }
  for (const operation of [
    "createSale",
    "voidSale",
    "createSaleReturn",
    "createPurchase",
    "openShift",
    "purchases",
    "sales",
    "cashFlows",
    "syncOfflineBatch",
    "upgradeOfflineSession",
    "updateOpname",
    "approveOpname",
    "rejectOpname",
    "posUsers",
  ]) {
    assert.equal(isOperationAllowedOnPlatform("ANDROID", operation), false);
  }
  for (const operation of [
    "receiveStock",
    "adjustStock",
    "createTransfer",
    "createOpname",
    "submitOpname",
    "transfers",
    "transfer",
    "opnames",
    "opname",
    "stockBalances",
    "products",
    "suppliers",
    "supplier",
    "storeSettings",
    "dashboardSummary",
  ]) {
    assert.equal(isOperationAllowedOnPlatform("ANDROID", operation), true);
  }

  assert.deepEqual([...TAURI_TERMINAL_OPERATIONS].sort(), [
    "catalogSync",
    "categories",
    "device",
    "me",
    "product",
    "products",
    "receiptSettings",
    "storeSettings",
  ]);
  assert.equal(tauriScopeForOperation("me"), "terminal");
  assert.equal(tauriScopeForOperation("suppliers"), "acting-user");
  assert.equal(tauriScopeForOperation("supplier"), "acting-user");
  assert.equal(tauriScopeForOperation("stockSummary"), "acting-user");
  assert.equal(TAURI_TERMINAL_OPERATIONS.has("suppliers"), false);
  assert.equal(TAURI_TERMINAL_OPERATIONS.has("supplier"), false);
  assert.equal(TAURI_TERMINAL_OPERATIONS.has("stockSummary"), false);
  assert.deepEqual([...TAURI_DEVICE_LEVEL_OPERATIONS].sort(), [
    "enrollDevice",
    "login",
    "logout",
    "refresh",
    "rotateDeviceKey",
    "syncOfflineBatch",
    "syncStatus",
    "upgradeOfflineSession",
  ]);
  for (const operation of operations) {
    const scope = tauriScopeForOperation(operation);
    assert.ok(
      scope === "terminal" ||
        scope === "acting-user" ||
        scope === "device-level",
      operation,
    );
    if (TAURI_TERMINAL_OPERATIONS.has(operation)) {
      assert.equal(scope, "terminal", operation);
    } else if (TAURI_DEVICE_LEVEL_OPERATIONS.has(operation)) {
      assert.equal(scope, "device-level", operation);
    } else {
      assert.equal(scope, "acting-user", operation);
    }
  }
});

test("device and admin-only operations use the intended policy shape", () => {
  assert.deepEqual(policyForOperation("device"), { kind: "selfOrAdmin" });
  assert.deepEqual(policyForOperation("rotateDeviceKey"), {
    kind: "deviceSelf",
  });
  assert.deepEqual(policyForOperation("syncOfflineBatch"), { kind: "device" });
  assert.deepEqual(policyForOperation("login"), { kind: "public" });
  assert.deepEqual(policyForOperation("syncStatus"), {
    kind: "authenticated",
  });
  assert.deepEqual(policyForOperation("posUsers"), {
    kind: "permission",
    permission: "users:read",
  });
  assert.equal(isOperationAllowedOnPlatform("ANDROID", "posUsers"), false);
  assert.equal(isWebSessionOnly("users"), true);
  assert.equal(isWebSessionOnly("changePassword"), true);
  assert.equal(isWebSessionOnly("posUsers"), false);
  assert.equal(isWebSessionOnly("dashboardSummary"), false);
  assert.equal(isWebSessionOnly("createSale"), false);
  for (const operation of WEB_SESSION_ONLY_OPERATIONS) {
    assert.ok(operation in OPERATION_POLICIES, operation);
  }
});

test("role matrix matches the approved UI access", () => {
  assert.equal(hasPermission("CASHIER", "sales:create"), true);
  assert.equal(hasPermission("CASHIER", "sales:discount"), false);
  assert.equal(hasPermission("CASHIER", "sales:return"), false);
  assert.equal(hasPermission("CASHIER", "customers:write"), true);
  assert.equal(hasPermission("CASHIER", "dashboard:read"), true);
  assert.equal(hasPermission("CASHIER", "cost:read"), false);
  assert.equal(hasPermission("CASHIER", "stock:read"), true);
  assert.equal(hasPermission("CASHIER", "stock:documents:read"), false);

  assert.equal(hasPermission("WAREHOUSE", "stock:read"), true);
  assert.equal(hasPermission("WAREHOUSE", "stock:documents:read"), true);
  assert.equal(hasPermission("WAREHOUSE", "stock:receive"), true);
  assert.equal(hasPermission("WAREHOUSE", "cost:read"), true);
  assert.equal(hasPermission("WAREHOUSE", "stock:adjust"), true);
  assert.equal(hasPermission("WAREHOUSE", "stock:transfer"), true);
  assert.equal(hasPermission("WAREHOUSE", "stock:opname"), true);
  assert.equal(hasPermission("WAREHOUSE", "stock:opname:review"), false);
  assert.equal(hasPermission("WAREHOUSE", "dashboard:read"), true);
  assert.equal(hasPermission("WAREHOUSE", "sales:read"), false);
  assert.equal(hasPermission("WAREHOUSE", "users:read"), false);

  assert.equal(hasPermission("ADMIN", "settings:write"), true);
  assert.equal(hasPermission("ADMIN", "sales:discount"), true);
  assert.equal(hasPermission("ADMIN", "cost:read"), true);
  assert.equal(hasPermission("ADMIN", "stock:documents:read"), true);
  assert.equal(hasPermission("OWNER", "settings:write"), true);
  assert.equal(hasPermission("OWNER", "cost:read"), true);
  assert.equal(hasPermission("OWNER", "stock:documents:read"), true);
  assert.equal(ROLE_PERMISSIONS.OWNER.size, ROLE_PERMISSIONS.ADMIN.size);
});

test("stock document reads use their own permission", () => {
  for (const operation of ["transfers", "transfer", "opnames", "opname"]) {
    assert.deepEqual(policyForOperation(operation), {
      kind: "permission",
      permission: "stock:documents:read",
    });
  }
  for (const operation of [
    "stockBalances",
    "stockMovements",
    "lowStockProducts",
    "stockSummary",
  ]) {
    assert.deepEqual(policyForOperation(operation), {
      kind: "permission",
      permission: "stock:read",
    });
  }
});

test("ADMIN cannot create, modify, deactivate, or reset an OWNER", () => {
  assert.equal(canManageUser("ADMIN", "OWNER", "create"), false);
  assert.equal(canManageUser("ADMIN", "OWNER", "update"), false);
  assert.equal(canManageUser("ADMIN", "OWNER", "deactivate"), false);
  assert.equal(canManageUser("ADMIN", "OWNER", "resetPassword"), false);
  assert.equal(canManageUser("ADMIN", "CASHIER", "create"), true);
  assert.equal(canManageUser("ADMIN", "CASHIER", "update"), true);
  assert.equal(canManageUser("OWNER", "OWNER", "update"), true);
  assert.equal(canManageUser("CASHIER", "CASHIER", "update"), false);
});
