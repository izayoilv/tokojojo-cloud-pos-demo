import { buildProbe, errorCode, errorMessage } from "../lib/graphql.mjs";
import { expectedAllowed, loadPermissions } from "../lib/permissions.mjs";

export async function runRoleMatrix(ctx) {
  const { schema, operations, clients, rec, root } = ctx;
  let sets;
  let policies;
  try {
    ({ sets, policies } = loadPermissions(root));
  } catch (error) {
    rec.fail(
      "role.permissions",
      "matrix",
      "permission policies unavailable",
      { message: error.message },
      Date.now(),
      "web",
    );
    ctx.roleMatrix = [];
    return;
  }
  if (Object.keys(policies).length === 0) {
    rec.fail(
      "role.permissions",
      "matrix",
      "permission policies are empty",
      {},
      Date.now(),
      "web",
    );
    ctx.roleMatrix = [];
    return;
  }
  const roles = ["OWNER", "ADMIN", "CASHIER", "WAREHOUSE"];
  const byRole = {
    OWNER: clients.owner,
    ADMIN: clients.admin,
    CASHIER: clients.cashier,
    WAREHOUSE: clients.warehouse,
  };
  const rows = [];

  for (const operation of operations) {
    const policy = policies[operation.name];
    if (!policy) {
      rec.fail(
        `role.${operation.name}.policy`,
        "matrix",
        "missing or unparsed operation policy",
        { operation: operation.name },
        Date.now(),
        "web",
      );
      rows.push({
        operation: operation.name,
        kind: operation.kind,
        OWNER: "NO POLICY",
        ADMIN: "NO POLICY",
        CASHIER: "NO POLICY",
        WAREHOUSE: "NO POLICY",
      });
      continue;
    }
    const row = { operation: operation.name, kind: operation.kind };
    for (const role of roles) {
      row[role] = expectedAllowed(policy, role, sets) ? "allowed" : "forbidden";
    }
    const skip =
      [
        "login",
        "enrollDevice",
        "refresh",
        "upgradeOfflineSession",
        "syncOfflineBatch",
        "syncStatus",
        "logout",
        "device",
      ].includes(operation.name) ||
      policy.kind === "public" ||
      policy.kind === "device" ||
      policy.kind === "deviceSelf" ||
      policy.kind === "selfOrAdmin" ||
      policy.kind === "authenticated";
    if (!skip) {
      const probe = buildProbe(schema, operation.name, operation.kind);
      for (const role of roles.filter(
        (r) => !expectedAllowed(policy, r, sets),
      )) {
        const start = Date.now();
        try {
          const result = await byRole[role].request(
            probe.query,
            probe.variables,
          );
          const code = errorCode(result);
          if (code === "FORBIDDEN") {
            rec.pass(
              `role.${operation.name}.${role}`,
              "matrix",
              "FORBIDDEN as expected",
              start,
              "web",
            );
            row[role] = "FORBIDDEN ✓";
          } else {
            rec.fail(
              `role.${operation.name}.${role}`,
              "matrix",
              `expected FORBIDDEN, got ${code ?? "success"}`,
              {
                code,
                message: errorMessage(result),
              },
              start,
              "web",
            );
            row[role] = `FAIL(${code ?? "success"})`;
          }
        } catch (error) {
          rec.fail(
            `role.${operation.name}.${role}`,
            "matrix",
            "probe failed",
            { message: error.message },
            start,
            "web",
          );
          row[role] = "FAIL";
        }
      }
    }
    rows.push(row);
  }
  ctx.roleMatrix = rows;
}
