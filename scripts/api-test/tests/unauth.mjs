import { buildProbe, errorCode, makeClient } from "../lib/graphql.mjs";

export async function runUnauthenticatedProbes(ctx) {
  const { baseUrl, schema, operations, rec } = ctx;
  const client = makeClient(baseUrl);
  const skip = new Set([
    "login",
    "enrollDevice",
    "refresh",
    "upgradeOfflineSession",
    "syncOfflineBatch",
  ]);
  for (const operation of operations) {
    if (skip.has(operation.name)) continue;
    const start = Date.now();
    const probe = buildProbe(schema, operation.name, operation.kind);
    try {
      const result = await client.request(probe.query, probe.variables);
      const code = errorCode(result);
      if (code !== "UNAUTHENTICATED") {
        rec.fail(
          `unauth.${operation.name}`,
          "auth",
          `expected UNAUTHENTICATED, got ${code ?? "success"}`,
          { code },
          start,
          "web",
        );
      } else {
        rec.pass(
          `unauth.${operation.name}`,
          "auth",
          "UNAUTHENTICATED",
          start,
          "web",
        );
      }
    } catch (error) {
      rec.fail(
        `unauth.${operation.name}`,
        "auth",
        error.message,
        { message: error.message },
        start,
        "web",
      );
    }
  }
}
