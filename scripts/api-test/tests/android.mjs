import { errorCode, errorMessage } from "../lib/graphql.mjs";
import {
  approveDevice,
  enrollAndroid,
  rotateAndroidKey,
  signedAndroidLogin,
  signedRefresh,
  SEED,
} from "../lib/auth.mjs";

export async function runAndroidFlow(ctx) {
  const { rec, clients, runId } = ctx;
  const owner = clients.owner;
  const area = "android";

  async function op(field, fn) {
    const start = Date.now();
    try {
      const value = await fn();
      rec.pass(`op.${field}`, area, "happy path", start, "android");
      ctx.covered.add(field);
      return value;
    } catch (error) {
      rec.fail(
        `op.${field}`,
        area,
        "happy path failed",
        {
          message: error.message,
          code: errorCode(error.result),
        },
        start,
        "android",
      );
      ctx.failedOps?.add(field);
      return null;
    }
  }

  const enrolled = await op("enrollDevice", async () => {
    const value = await enrollAndroid(
      ctx.baseUrl,
      "gudang",
      `Showcase Android ${runId}`,
    );
    ctx.ids.androidDevice = value.device.id;
    ctx.ids.androidKey = value.key;
    return value;
  });
  if (!enrolled) return;

  await op("approveDevice", async () => {
    const result = await approveDevice(owner, ctx.ids.androidDevice);
    return result.approveDevice;
  });

  let android;
  if (ctx.covered.has("login")) {
    android = await signedAndroidLogin(
      ctx.baseUrl,
      ctx.ids.androidDevice,
      ctx.ids.androidKey,
      "gudang",
    );
    ctx.android = android;
  } else {
    android = await op("login", async () => {
      const value = await signedAndroidLogin(
        ctx.baseUrl,
        ctx.ids.androidDevice,
        ctx.ids.androidKey,
        "gudang",
      );
      ctx.android = value;
      return value;
    });
  }
  if (!android) return;

  async function androidOp(field, fn) {
    if (ctx.covered.has(field)) {
      // In --client all the web flow already covers this operation; still run it
      // with the Android token so both profiles exercise the same path.
      return await fn();
    }
    return await op(field, fn);
  }

  async function read(field, query, variables = {}) {
    await androidOp(field, async () => {
      const result = await android.request(query, variables, {
        headers: android.headers,
      });
      if (result.body.errors)
        throw Object.assign(new Error(errorMessage(result)), { result });
      return result.body.data;
    });
  }

  await read("me", "query { me { id username role } }");
  await read(
    "products",
    "query { products(page:{page:1,pageSize:5}) { items { id name avgCost units { id } } } }",
  );
  await read("product", "query($id:ID!){product(id:$id){id name avgCost}}", {
    id: SEED.productId,
  });
  await read("categories", "query { categories { id name } }");
  await read(
    "suppliers",
    "query { suppliers(page:{page:1,pageSize:5}) { items { id name } } }",
  );
  await read("supplier", "query($id:ID!){supplier(id:$id){id name}}", {
    id: SEED.supplierId,
  });
  await read(
    "catalogSync",
    "query { catalogSync { serverTime products { id } } }",
  );
  await read(
    "stockBalances",
    "query { stockBalances(page:{page:1,pageSize:5}) { items { productId location qty status } } }",
  );
  await read(
    "stockMovements",
    "query { stockMovements(page:{page:1,pageSize:5}) { items { id movementType qtyChange } } }",
  );
  await read(
    "lowStockProducts",
    "query { lowStockProducts { productId qty status } }",
  );
  await read(
    "stockSummary",
    "query { stockSummary { totalValue byLocation { location value } } }",
  );
  await read("storeSettings", "query { storeSettings { storeName } }");
  await read(
    "receiptSettings",
    "query { receiptSettings { paperSize showPrice } }",
  );
  await read(
    "dashboardSummary",
    "query { dashboardSummary { salesTotal cogsTotal stockStatus{ok low out} } }",
  );

  await androidOp("receiveStock", async () => {
    const result = await android.request(
      "mutation($input:ReceiveStockInput!){receiveStock(input:$input){purchase{id} opname{id} movements{id}}}",
      {
        input: {
          clientRequestId: crypto.randomUUID(),
          supplierId: SEED.supplierId,
          location: "WAREHOUSE",
          items: [
            {
              productId: SEED.productId,
              productUnitId: SEED.productUnitId,
              qty: "1",
              unitCost: "5000",
            },
          ],
        },
      },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.receiveStock;
  });
  await androidOp("adjustStock", async () => {
    const result = await android.request(
      "mutation($input:AdjustStockInput!){adjustStock(input:$input){opname{id}}}",
      {
        input: {
          clientRequestId: crypto.randomUUID(),
          productId: SEED.productId,
          location: "WAREHOUSE",
          physicalQty: "1",
          reason: "android showcase",
        },
      },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.adjustStock;
  });

  const transfer = await androidOp("createTransfer", async () => {
    const result = await android.request(
      "mutation($input:CreateTransferInput!){createTransfer(input:$input){id status}}",
      {
        input: {
          clientRequestId: crypto.randomUUID(),
          fromLocation: "WAREHOUSE",
          toLocation: "STORE",
          items: [
            {
              productId: SEED.productId,
              productUnitId: SEED.productUnitId,
              qty: "1",
            },
          ],
        },
      },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.createTransfer;
  });
  await androidOp("completeTransfer", async () => {
    const result = await android.request(
      "mutation($id:ID!){completeTransfer(id:$id){id status}}",
      { id: transfer.id },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.completeTransfer;
  });
  await read(
    "transfers",
    "query { transfers(page:{page:1,pageSize:5}) { items { id status } } }",
  );
  await read("transfer", "query($id:ID!){transfer(id:$id){id status}}", {
    id: transfer.id,
  });

  const cancellable = await androidOp("createTransfer", async () => {
    const result = await android.request(
      "mutation($input:CreateTransferInput!){createTransfer(input:$input){id status}}",
      {
        input: {
          clientRequestId: crypto.randomUUID(),
          fromLocation: "WAREHOUSE",
          toLocation: "STORE",
          items: [
            {
              productId: SEED.productId,
              productUnitId: SEED.productUnitId,
              qty: "1",
            },
          ],
        },
      },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.createTransfer;
  });
  await androidOp("cancelTransfer", async () => {
    const result = await android.request(
      "mutation($id:ID!){cancelTransfer(id:$id){id status}}",
      { id: cancellable.id },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.cancelTransfer;
  });

  const opname = await androidOp("createOpname", async () => {
    const result = await android.request(
      "mutation($input:CreateOpnameInput!){createOpname(input:$input){id status submittedAt}}",
      {
        input: {
          clientRequestId: crypto.randomUUID(),
          location: "WAREHOUSE",
          items: [{ productId: SEED.productId, physicalQty: "1" }],
        },
      },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.createOpname;
  });
  await androidOp("submitOpname", async () => {
    const result = await android.request(
      "mutation($id:ID!){submitOpname(id:$id){id status submittedAt}}",
      { id: opname.id },
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.submitOpname;
  });
  await read(
    "opnames",
    "query { opnames(page:{page:1,pageSize:5}) { items { id status submittedAt } } }",
  );
  await read("opname", "query($id:ID!){opname(id:$id){id status}}", {
    id: opname.id,
  });

  await op("device", async () => {
    const result = await owner.request(
      "query($deviceId:ID!){device(deviceId:$deviceId){id status platform}}",
      { deviceId: ctx.ids.androidDevice },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.device;
  });

  await op("devices", async () => {
    const result = await owner.request(
      "query { devices(page:{page:1,pageSize:10}) { items { id status platform } } }",
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.devices;
  });

  await op("syncStatus", async () => {
    const result = await android.request(
      "query { syncStatus { serverTime deviceStatus lastSyncAt } }",
      undefined,
      { headers: android.headers },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.syncStatus;
  });

  await op("rotateDeviceKey", async () => {
    const value = await rotateAndroidKey(android);
    ctx.ids.androidRotatedKey = android.key;
    return value;
  });

  await op("refresh", async () => {
    const value = await signedRefresh(android);
    return value;
  });

  await op("logout", async () => {
    const result = await android.request("mutation { logout }", undefined, {
      headers: android.headers,
    });
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.logout;
  });

  await op("revokeDevice", async () => {
    const result = await owner.request(
      "mutation($deviceId:ID!){revokeDevice(deviceId:$deviceId){id status}}",
      { deviceId: ctx.ids.androidDevice },
    );
    if (result.body.errors)
      throw Object.assign(new Error(errorMessage(result)), { result });
    return result.body.data.revokeDevice;
  });

  // After revocation the bearer must be rejected with DEVICE_REVOKED.
  const start = Date.now();
  const revoked = await android.request(
    "query { syncStatus { serverTime } }",
    undefined,
    { headers: android.headers },
  );
  if (errorCode(revoked) === "DEVICE_REVOKED") {
    rec.pass(
      "errors.DEVICE_REVOKED",
      "errors",
      "revoked bearer rejected",
      start,
      "android",
    );
    ctx.errorReached.add("DEVICE_REVOKED");
  } else {
    rec.fail(
      "errors.DEVICE_REVOKED",
      "errors",
      `expected DEVICE_REVOKED, got ${errorCode(revoked)}`,
      {
        status: revoked.status,
        body: revoked.body,
      },
      start,
      "android",
    );
  }
}
