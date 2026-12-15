import { createRequire } from "node:module";
import { join } from "node:path";

const POLICY_KINDS = new Set([
  "public",
  "authenticated",
  "permission",
  "device",
  "deviceSelf",
  "selfOrAdmin",
]);

function validatePolicy(name, policy, permissions) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error(`Policy ${name} is unparsed or empty`);
  }
  if (!POLICY_KINDS.has(policy.kind)) {
    throw new Error(`Policy ${name} has unknown kind ${String(policy.kind)}`);
  }
  if (policy.kind === "permission") {
    if (
      typeof policy.permission !== "string" ||
      !permissions.has(policy.permission)
    ) {
      throw new Error(
        `Policy ${name} references unknown permission ${String(policy.permission)}`,
      );
    }
  }
}

export function loadPermissions(root) {
  const require = createRequire(join(root, "package.json"));
  let module;
  try {
    module = require(join(root, "apps/api/src/auth/permissions.ts"));
  } catch (error) {
    throw new Error(
      `Could not import compiled permissions module: ${error.message}`,
    );
  }
  if (!module || typeof module !== "object") {
    throw new Error("Permissions module export is missing");
  }

  const permissions = new Set(module.PERMISSIONS ?? []);
  if (permissions.size === 0) {
    throw new Error("PERMISSIONS is empty or unparsed");
  }
  const policies = module.OPERATION_POLICIES ?? {};
  const policyNames = Object.keys(policies);
  if (policyNames.length === 0) {
    throw new Error("OPERATION_POLICIES is empty or unparsed");
  }
  for (const name of policyNames) {
    validatePolicy(name, policies[name], permissions);
  }

  const rolePermissions = module.ROLE_PERMISSIONS;
  if (!rolePermissions || typeof rolePermissions !== "object") {
    throw new Error("ROLE_PERMISSIONS is missing or unparsed");
  }
  const sets = {};
  for (const role of ["OWNER", "ADMIN", "CASHIER", "WAREHOUSE"]) {
    const values = new Set(rolePermissions[role] ?? []);
    if (values.size === 0) {
      throw new Error(`ROLE_PERMISSIONS.${role} is empty or unparsed`);
    }
    for (const value of values) {
      if (!permissions.has(value)) {
        throw new Error(
          `ROLE_PERMISSIONS.${role} references unknown permission ${value}`,
        );
      }
    }
    sets[role] = values;
  }

  const android = new Set(module.ANDROID_ALLOWED_OPERATIONS ?? []);
  if (android.size === 0) {
    throw new Error("ANDROID_ALLOWED_OPERATIONS is empty or unparsed");
  }
  for (const operation of android) {
    if (!(operation in policies)) {
      throw new Error(
        `ANDROID_ALLOWED_OPERATIONS references unknown operation ${operation}`,
      );
    }
  }

  return { sets, policies, android };
}

export function expectedAllowed(policy, role, sets) {
  if (!policy) return false;
  if (["public", "authenticated", "selfOrAdmin"].includes(policy.kind))
    return true;
  if (policy.kind === "device" || policy.kind === "deviceSelf") return true;
  return sets[role].has(policy.permission);
}
