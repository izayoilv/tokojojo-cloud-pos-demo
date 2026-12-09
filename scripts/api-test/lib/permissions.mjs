import { readFileSync } from "node:fs";
import { join } from "node:path";

export function loadPermissions(root) {
  const src = readFileSync(
    join(root, "apps/api/src/auth/permissions.ts"),
    "utf8",
  );
  const body = (name) => {
    const start = src.indexOf(`const ${name}`);
    const end = src.indexOf("]);", start);
    return [...src.slice(start, end).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };
  const all = [
    ...src
      .slice(src.indexOf("export const PERMISSIONS"), src.indexOf("] as const"))
      .matchAll(/"([^"]+)"/g),
  ].map((m) => m[1]);
  const sets = {
    OWNER: new Set(all),
    ADMIN: new Set(all),
    CASHIER: new Set(body("CASHIER_PERMISSIONS")),
    WAREHOUSE: new Set(body("WAREHOUSE_PERMISSIONS")),
  };
  const block = src.slice(
    src.indexOf("export const OPERATION_POLICIES"),
    src.indexOf("} satisfies"),
  );
  const policies = {};
  for (const match of block.matchAll(/^  (\w+): (.*),$/gm)) {
    const [, name, expr] = match;
    if (expr.includes('kind: "public"')) policies[name] = { kind: "public" };
    else if (expr.includes('kind: "authenticated"'))
      policies[name] = { kind: "authenticated" };
    else if (expr.includes('kind: "deviceSelf"'))
      policies[name] = { kind: "deviceSelf" };
    else if (expr.includes('kind: "device"'))
      policies[name] = { kind: "device" };
    else if (expr.includes('kind: "selfOrAdmin"'))
      policies[name] = { kind: "selfOrAdmin" };
    else {
      const permission = expr.match(/permission\("([^"]+)"\)/)?.[1];
      policies[name] = { kind: "permission", permission };
    }
  }
  const android = new Set(
    [
      ...src
        .slice(
          src.indexOf("ANDROID_ALLOWED_OPERATIONS"),
          src.indexOf("]);", src.indexOf("ANDROID_ALLOWED_OPERATIONS")),
        )
        .matchAll(/"([^"]+)"/g),
    ].map((m) => m[1]),
  );
  return { sets, policies, android };
}

export function expectedAllowed(policy, role, sets) {
  if (!policy) return false;
  if (["public", "authenticated", "selfOrAdmin"].includes(policy.kind))
    return true;
  if (policy.kind === "device" || policy.kind === "deviceSelf") return true;
  return sets[role].has(policy.permission);
}
