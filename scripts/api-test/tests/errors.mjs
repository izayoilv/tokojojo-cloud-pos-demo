import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeClient, errorCode } from "../lib/graphql.mjs";
import { classifyNotFoundProductResult } from "../lib/validation.mjs";

export function buildErrorCodeRows({
  documented,
  reached,
  failed,
  reasons,
  notReachable,
}) {
  return documented.map((code) => {
    const passed = reached.has(code);
    const didFail = !passed && failed.has(code);
    return {
      code,
      testId: passed || didFail ? `errors.${code}` : null,
      status: passed ? "PASS" : didFail ? "FAIL" : "NOT REACHABLE",
      reason: passed
        ? ""
        : didFail
          ? "error probe failed"
          : (reasons[code] ?? notReachable[code] ?? "not exercised"),
    };
  });
}

export async function runErrorChecks(ctx) {
  const { baseUrl, rec, clients, root, runId, mutationsEnabled } = ctx;
  const canMutate = mutationsEnabled === true;
  const readOnlyAuthReason =
    "read-only mode: authenticated error check skipped (no seed login)";
  const source = readFileSync(
    join(root, "apps/api/src/graphql/errors.ts"),
    "utf8",
  );
  const documented = [
    ...source
      .slice(
        source.indexOf("DOCUMENTED_ERROR_CODES"),
        source.indexOf("] as const"),
      )
      .matchAll(/"([A-Z_]+)"/g),
  ].map((m) => m[1]);
  const reasons = {};
  const failed = (ctx.errorFailed ??= new Set());
  const test = async (code, id, fn) => {
    const start = Date.now();
    try {
      const detail = await fn();
      rec.pass(id, "errors", detail, start);
      ctx.errorReached.add(code);
    } catch (error) {
      failed.add(code);
      rec.fail(
        id,
        "errors",
        `expected ${code}: ${error.message}`,
        error.result?.body ?? { message: error.message },
        start,
      );
    }
  };

  await test("UNAUTHENTICATED", "errors.UNAUTHENTICATED", async () => {
    const result = await makeClient(baseUrl).request("{ me { id } }");
    if (errorCode(result) !== "UNAUTHENTICATED")
      throw new Error(`got ${errorCode(result)}`);
    return "anonymous me";
  });

  if (!clients) {
    rec.na("errors.FORBIDDEN", "errors", readOnlyAuthReason, "web");
    reasons.FORBIDDEN = readOnlyAuthReason;
  } else {
    await test("FORBIDDEN", "errors.FORBIDDEN", async () => {
      const result = await clients.cashier.request(
        "{ payables { items { purchaseNo } } }",
      );
      if (errorCode(result) !== "FORBIDDEN")
        throw new Error(`got ${errorCode(result)}`);
      return "CASHIER payables";
    });
  }

  if (!clients) {
    rec.na("errors.VALIDATION_FAILED", "errors", readOnlyAuthReason, "web");
    reasons.VALIDATION_FAILED = readOnlyAuthReason;
  } else {
    await test("VALIDATION_FAILED", "errors.VALIDATION_FAILED", async () => {
      const result = await clients.owner.request(
        "mutation($input:CategoryInput!){createCategory(input:$input){id}}",
        { input: { name: "" } },
      );
      if (errorCode(result) !== "VALIDATION_FAILED")
        throw new Error(`got ${errorCode(result)}`);
      return "empty category name";
    });
  }

  if (!clients) {
    rec.na("errors.NOT_FOUND", "errors", readOnlyAuthReason, "web");
    reasons.NOT_FOUND = readOnlyAuthReason;
  } else {
    const start = Date.now();
    try {
      const result = await clients.owner.request(
        "query($id:ID!){product(id:$id){id}}",
        { id: crypto.randomUUID() },
      );
      const check = classifyNotFoundProductResult(result);
      if (check.outcome === "pass") {
        rec.pass("errors.NOT_FOUND", "errors", check.detail, start);
        ctx.errorReached.add("NOT_FOUND");
      } else if (check.outcome === "na") {
        rec.na("errors.NOT_FOUND", "errors", check.detail, "web");
        reasons.NOT_FOUND = check.detail;
      } else {
        throw Object.assign(new Error(check.detail), { result });
      }
    } catch (error) {
      failed.add("NOT_FOUND");
      rec.fail(
        "errors.NOT_FOUND",
        "errors",
        `expected NOT_FOUND: ${error.message}`,
        error.result?.body ?? { message: error.message },
        start,
      );
    }
  }

  if (!clients) {
    rec.na("errors.CONFLICT", "errors", readOnlyAuthReason, "web");
    reasons.CONFLICT = readOnlyAuthReason;
  } else if (
    ctx.ids.createdProductId &&
    ctx.ids.supplierId &&
    ctx.ids.createdUnitId
  ) {
    await test("CONFLICT", "errors.CONFLICT", async () => {
      const key = crypto.randomUUID();
      const input = {
        clientRequestId: key,
        supplierId: ctx.ids.supplierId,
        location: "WAREHOUSE",
        items: [
          {
            productId: ctx.ids.createdProductId,
            productUnitId: ctx.ids.createdUnitId,
            qty: "1",
            unitCost: "1000",
          },
        ],
      };
      await clients.owner.gql(
        "mutation($input:ReceiveStockInput!){receiveStock(input:$input){purchase{id}}}",
        { input },
      );
      const result = await clients.owner.request(
        "mutation($input:ReceiveStockInput!){receiveStock(input:$input){purchase{id}}}",
        {
          input: { ...input, items: [{ ...input.items[0], qty: "2" }] },
        },
      );
      if (errorCode(result) !== "CONFLICT")
        throw new Error(`got ${errorCode(result)}`);
      return "same key, different payload";
    });
  } else {
    rec.na("errors.CONFLICT", "errors", "requires prior stock setup", "web");
    reasons.CONFLICT = "stock setup unavailable";
  }

  if (!clients) {
    rec.na(
      "errors.INVALID_SIGNATURE",
      "errors",
      "read-only mode: authentication error probe skipped (no seed login)",
      "web",
    );
    reasons.INVALID_SIGNATURE =
      "read-only mode: authentication error probe skipped (no seed login)";
  } else {
    await test("INVALID_SIGNATURE", "errors.INVALID_SIGNATURE", async () => {
      const result = await makeClient(baseUrl, {
        "x-client-platform": "ANDROID",
      }).request(
        "mutation($input:LoginInput!){login(input:$input){user{id}}}",
        { input: { username: "owner", password: "tokojojo_dev" } },
        {
          headers: {
            "x-device-id": crypto.randomUUID(),
            "x-device-key-id": "nope",
            "x-nonce": "n",
            "x-client-time": new Date().toISOString(),
            "x-device-signature": "v1:AAAA",
          },
        },
      );
      const code = errorCode(result);
      if (code !== "INVALID_SIGNATURE") throw new Error(`got ${code}`);
      return `native proof rejected (${code})`;
    });
  }

  if (!clients) {
    rec.na("errors.SHIFT_CLOSED", "errors", readOnlyAuthReason, "web");
    reasons.SHIFT_CLOSED = readOnlyAuthReason;
  } else if (ctx.ids.shiftId && ctx.ids.productId && ctx.ids.productUnitId) {
    await test("SHIFT_CLOSED", "errors.SHIFT_CLOSED", async () => {
      const result = await clients.cashier.request(
        "mutation($input:CreateSaleInput!){createSale(input:$input){sale{id}}}",
        {
          input: {
            shiftId: ctx.ids.shiftId,
            items: [
              {
                productId: ctx.ids.productId,
                productUnitId: ctx.ids.productUnitId,
                qty: "1",
                unitPrice: "1000",
              },
            ],
            payments: [
              { method: "CASH", amount: "1000", cashReceived: "1000" },
            ],
          },
        },
      );
      if (errorCode(result) !== "SHIFT_CLOSED")
        throw new Error(`got ${errorCode(result)}`);
      return "sale on closed shift";
    });
  } else {
    rec.na("errors.SHIFT_CLOSED", "errors", "shift setup unavailable", "web");
    reasons.SHIFT_CLOSED = "shift setup unavailable";
  }

  if (!clients) {
    rec.na("errors.SHIFT_NOT_FOUND", "errors", readOnlyAuthReason, "web");
    reasons.SHIFT_NOT_FOUND = readOnlyAuthReason;
  } else {
    await test("SHIFT_NOT_FOUND", "errors.SHIFT_NOT_FOUND", async () => {
      const result = await clients.cashier.request(
        "mutation($input:CreateSaleInput!){createSale(input:$input){sale{id}}}",
        { input: { shiftId: crypto.randomUUID(), items: [], payments: [] } },
      );
      if (errorCode(result) !== "SHIFT_NOT_FOUND")
        throw new Error(`got ${errorCode(result)}`);
      return "unknown shift";
    });
  }

  if (!canMutate) {
    rec.na(
      "errors.USER_DISABLED",
      "errors",
      "read-only mode: authenticated user create/disable check skipped (no seed login)",
      "web",
    );
    reasons.USER_DISABLED =
      "read-only mode: authenticated user create/disable check skipped (no seed login)";
  } else {
    await test("USER_DISABLED", "errors.USER_DISABLED", async () => {
      const username = `disabled-${runId}`;
      const created = await clients.owner.gql(
        "mutation($input:CreateUserInput!){createUser(input:$input){id}}",
        {
          input: {
            name: "Showcase disabled",
            username,
            password: "tokojojo_dev",
            role: "CASHIER",
          },
        },
      );
      await clients.owner.gql(
        "mutation($id:ID!,$active:Boolean!){setUserActive(id:$id,active:$active){id}}",
        { id: created.createUser.id, active: false },
      );
      const result = await makeClient(baseUrl, {
        "x-client-platform": "WEB",
      }).request(
        "mutation($input:LoginInput!){login(input:$input){user{id}}}",
        {
          input: { username, password: "tokojojo_dev" },
        },
      );
      const code = errorCode(result);
      if (code !== "USER_DISABLED") {
        throw Object.assign(new Error(`expected USER_DISABLED, got ${code}`), {
          result,
        });
      }
      return `disabled login -> ${code}`;
    });
  }

  if (!canMutate) {
    rec.na(
      "errors.RATE_LIMITED",
      "errors",
      "read-only mode: failed-login probes skipped (no seed login)",
      "web",
    );
    reasons.RATE_LIMITED =
      "read-only mode: failed-login probes skipped (no seed login)";
  } else {
    await test("RATE_LIMITED", "errors.RATE_LIMITED", async () => {
      const username = `rate-${runId}`;
      let last = null;
      for (let i = 0; i < 7; i += 1) {
        last = await makeClient(baseUrl, {
          "x-client-platform": "WEB",
        }).request(
          "mutation($input:LoginInput!){login(input:$input){user{id}}}",
          { input: { username, password: "wrong" } },
        );
        if (errorCode(last) === "RATE_LIMITED") return "6th failed login";
      }
      throw new Error(`rate limit not reached: ${errorCode(last)}`);
    });
  }

  const notReachable = {
    OFFLINE_TOKEN_EXPIRED: "requires time travel/Tauri offline token",
    GRACE_EXPIRED: "requires time travel/Tauri grace window",
    INVALID_NONCE: "covered by signed native flow; not deterministic here",
    CLOCK_SKEW: "covered by signed native flow; not deterministic here",
    DUPLICATE_ORDER: "Tauri offline sync only",
    ORDER_FLAGGED: "Tauri offline sync only",
    QUEUE_LIMIT: "Tauri offline sync only",
    PENDING_APPROVAL: "PENDING device returns null tokens; no bearer to probe",
    DEVICE_PENDING: "PENDING device returns null tokens; no bearer to probe",
    SHIFT_SYNC_REQUIRED: "Tauri offline sync only",
    INVALID_SHIFT: "requires shift user role race",
    CUSTOMER_INACTIVE:
      "requires inactive customer fixture in an active shift; not exercised here",
    STALE_CATALOG: "Tauri offline sync only",
    SYNC_REJECTED: "Tauri offline sync only",
  };
  ctx.errorCodes = buildErrorCodeRows({
    documented,
    reached: ctx.errorReached,
    failed,
    reasons,
    notReachable,
  });
}
