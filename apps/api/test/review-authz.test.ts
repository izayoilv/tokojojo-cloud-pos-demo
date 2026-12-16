import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign as cryptoSign,
} from "node:crypto";
import { createServer } from "node:http";
import { after, test } from "node:test";

import { createApp } from "../src/app.ts";
import {
  getPepper,
  hashPassword,
  loadPepperConfigFromEnv,
} from "../src/auth/passwords.ts";
import { CSRF_COOKIE } from "../src/auth/tokens.ts";
import { canonicalJson, sha256Hex } from "../src/sync/canonical.ts";
import { randomSuffix, testSql } from "./db.ts";

const sharedSql = await import("../src/db/client.ts").then(
  (module) => module.sql,
);

after(async () => {
  await Promise.all([testSql.end(), sharedSql.end({ timeout: 5 })]);
});

type Role = "OWNER" | "ADMIN" | "CASHIER" | "WAREHOUSE";
type Platform = "ANDROID" | "TAURI";

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

interface TestUser {
  id: string;
  username: string;
  password: string;
  role: Role;
}

interface WebAuth {
  headers: Record<string, string>;
  user: TestUser;
}

interface NativeSession {
  accessToken: string;
  refreshToken: string;
  offlineToken: string | null;
  platform: Platform;
  deviceId: string;
  keyId: string;
  privateKey: KeyObject;
}

interface Body {
  data?: Record<string, unknown>;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

async function startServer(): Promise<TestServer> {
  const app = createApp({ checkDatabase: async () => {} });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function graphql(
  server: TestServer,
  query: string,
  options: {
    variables?: Record<string, unknown>;
    headers?: Record<string, string>;
  } = {},
): Promise<{ response: Response; body: Body }> {
  const response = await fetch(`${server.baseUrl}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify({ query, variables: options.variables }),
  });
  return { response, body: (await response.json()) as Body };
}

function errorCode(body: Body): string | undefined {
  return body.errors?.[0]?.extensions?.code;
}

async function createUser(role: Role): Promise<TestUser> {
  const suffix = randomSuffix();
  const username = `review-${role.toLowerCase()}-${suffix}`;
  const password = `review-password-${suffix}`;
  const config = loadPepperConfigFromEnv();
  const passwordHash = await hashPassword(
    password,
    getPepper(config, config.currentVersion),
  );
  const [row] = await testSql`
    insert into users (
      name, username, password_hash, password_pepper_version, role
    )
    values (
      ${`Review ${role}`}, ${username}, ${passwordHash},
      ${config.currentVersion}, ${role}
    )
    returning id`;
  return { id: row.id, username, password, role };
}

async function webLogin(server: TestServer, user: TestUser): Promise<WebAuth> {
  const result = await graphql(
    server,
    `
      mutation ($input: LoginInput!) {
        login(input: $input) {
          user {
            id
            role
          }
        }
      }
    `,
    {
      variables: {
        input: { username: user.username, password: user.password },
      },
      headers: { "x-client-platform": "WEB" },
    },
  );
  assert.equal(
    result.body.errors,
    undefined,
    JSON.stringify(result.body.errors),
  );
  const cookies = result.response.headers.getSetCookie();
  const cookie = cookies
    .filter((value) => !value.includes("Max-Age=0"))
    .map((value) => value.split(";")[0])
    .join("; ");
  const csrf = decodeURIComponent(
    cookies
      .find((value) => value.startsWith(`${CSRF_COOKIE}=`))!
      .slice(CSRF_COOKIE.length + 1)
      .split(";")[0] ?? "",
  );
  return { user, headers: { cookie, "x-csrf-token": csrf } };
}

function newDeviceKey() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = (pair.publicKey.export({ format: "jwk" }) as { x?: string })
    .x;
  assert.ok(publicKey);
  return {
    keyId: `kid-review-${randomSuffix()}`,
    publicKey,
    privateKey: pair.privateKey,
  };
}

function signedDeviceHeaders(input: {
  deviceId: string;
  keyId: string;
  privateKey: KeyObject;
  operation: "login" | "refresh" | "upgradeOfflineSession" | "syncOfflineBatch";
  payload: string;
  nonce: string;
}) {
  const clientTime = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const hash = createHash("sha256").update(input.payload, "utf8").digest("hex");
  const canonical = [
    "v1",
    input.operation,
    input.deviceId,
    input.keyId,
    input.nonce,
    clientTime,
    hash,
  ].join("\n");
  return {
    "x-nonce": input.nonce,
    "x-client-time": clientTime,
    "x-device-signature": `v1:${cryptoSign(
      null,
      Buffer.from(canonical, "utf8"),
      input.privateKey,
    ).toString("base64url")}`,
  };
}

async function nonceFor(
  server: TestServer,
  deviceId: string,
  keyId: string,
): Promise<string> {
  const response = await fetch(`${server.baseUrl}/auth/nonce`, {
    headers: { "x-device-id": deviceId, "x-device-key-id": keyId },
  });
  assert.equal(response.status, 200);
  return ((await response.json()) as { nonce: string }).nonce;
}

async function realNativeSession(
  server: TestServer,
  user: TestUser,
  platform: Platform,
  approver: WebAuth,
): Promise<NativeSession> {
  const key = newDeviceKey();
  const enrollment = await graphql(
    server,
    `
      mutation ($input: EnrollDeviceInput!) {
        enrollDevice(input: $input) {
          device {
            id
            status
          }
        }
      }
    `,
    {
      variables: {
        input: {
          username: user.username,
          password: user.password,
          name: `Review ${platform} ${randomSuffix()}`,
          platform,
          keyId: key.keyId,
          publicKey: key.publicKey,
        },
      },
    },
  );
  assert.equal(
    enrollment.body.errors,
    undefined,
    JSON.stringify(enrollment.body.errors),
  );
  const enrolled = enrollment.body.data!.enrollDevice as {
    device: { id: string };
  };
  const deviceId = enrolled.device.id;
  const approval = await graphql(
    server,
    `
      mutation ($deviceId: ID!) {
        approveDevice(deviceId: $deviceId) {
          id
          status
        }
      }
    `,
    { variables: { deviceId }, headers: approver.headers },
  );
  assert.equal(
    approval.body.errors,
    undefined,
    JSON.stringify(approval.body.errors),
  );
  const approved = approval.body.data!.approveDevice as { status: string };
  assert.equal(approved.status, "ACTIVE");

  const nonce = await nonceFor(server, deviceId, key.keyId);
  const login = await graphql(
    server,
    `
      mutation ($input: LoginInput!) {
        login(input: $input) {
          accessToken
          refreshToken
          offlineToken
          device {
            id
            status
          }
        }
      }
    `,
    {
      variables: {
        input: { username: user.username, password: user.password },
      },
      headers: {
        "x-client-platform": platform,
        "x-device-id": deviceId,
        "x-device-key-id": key.keyId,
        ...signedDeviceHeaders({
          deviceId,
          keyId: key.keyId,
          privateKey: key.privateKey,
          operation: "login",
          payload: user.username,
          nonce,
        }),
      },
    },
  );
  assert.equal(login.body.errors, undefined, JSON.stringify(login.body.errors));
  const payload = login.body.data!.login as {
    accessToken: string;
    refreshToken: string;
    offlineToken: string | null;
  };
  return {
    accessToken: payload.accessToken,
    refreshToken: payload.refreshToken,
    offlineToken: payload.offlineToken,
    platform,
    deviceId,
    keyId: key.keyId,
    privateKey: key.privateKey,
  };
}

async function rawTauriSession(
  server: TestServer,
  user: TestUser,
): Promise<NativeSession> {
  const key = newDeviceKey();
  const [device] = await testSql`
    insert into devices (
      name, platform, enrolled_by_user_id, status, enrolled_at
    )
    values (
      ${`Review raw TAURI ${randomSuffix()}`}, 'TAURI', ${user.id},
      'ACTIVE', now()
    )
    returning id`;
  await testSql`
    insert into device_keys (
      device_id, key_id, public_key, key_alg, status, activated_at
    )
    values (
      ${device.id}, ${key.keyId}, ${key.publicKey}, 'Ed25519', 'ACTIVE', now()
    )`;
  const seed: NativeSession = {
    accessToken: "",
    refreshToken: "",
    offlineToken: null,
    platform: "TAURI",
    deviceId: device.id,
    keyId: key.keyId,
    privateKey: key.privateKey,
  };
  const login = await nativeLoginAttempt(server, seed, user, "TAURI");
  assert.equal(login.body.errors, undefined, JSON.stringify(login.body));
  const payload = login.body.data!.login as {
    accessToken: string;
    refreshToken: string;
  };
  return {
    ...seed,
    accessToken: payload.accessToken,
    refreshToken: payload.refreshToken,
  };
}

async function nativeLoginAttempt(
  server: TestServer,
  session: NativeSession,
  user: TestUser,
  platform: Platform,
): Promise<{ response: Response; body: Body }> {
  const nonce = await nonceFor(server, session.deviceId, session.keyId);
  return graphql(
    server,
    `
      mutation ($input: LoginInput!) {
        login(input: $input) {
          accessToken
          refreshToken
          user {
            id
            role
          }
        }
      }
    `,
    {
      variables: {
        input: { username: user.username, password: user.password },
      },
      headers: {
        "x-client-platform": platform,
        "x-device-id": session.deviceId,
        "x-device-key-id": session.keyId,
        ...signedDeviceHeaders({
          deviceId: session.deviceId,
          keyId: session.keyId,
          privateKey: session.privateKey,
          operation: "login",
          payload: user.username,
          nonce,
        }),
      },
    },
  );
}

async function nativeRefreshAttempt(
  server: TestServer,
  session: NativeSession,
  refreshToken: string,
): Promise<{ response: Response; body: Body }> {
  const nonce = await nonceFor(server, session.deviceId, session.keyId);
  return graphql(
    server,
    `
      mutation ($input: RefreshInput!) {
        refresh(input: $input) {
          accessToken
          refreshToken
        }
      }
    `,
    {
      variables: { input: { refreshToken } },
      headers: {
        "x-client-platform": session.platform ?? "TAURI",
        "x-device-id": session.deviceId,
        "x-device-key-id": session.keyId,
        ...signedDeviceHeaders({
          deviceId: session.deviceId,
          keyId: session.keyId,
          privateKey: session.privateKey,
          operation: "refresh",
          payload: refreshToken,
          nonce,
        }),
      },
    },
  );
}

async function offlineUpgradeAttempt(
  server: TestServer,
  session: NativeSession,
  offlineToken: string,
  username: string,
  password: string,
): Promise<{ response: Response; body: Body }> {
  const nonce = await nonceFor(server, session.deviceId, session.keyId);
  return graphql(
    server,
    `
      mutation ($input: UpgradeOfflineSessionInput!) {
        upgradeOfflineSession(input: $input) {
          accessToken
          refreshToken
        }
      }
    `,
    {
      variables: { input: { username, password } },
      headers: {
        "x-client-platform": "TAURI",
        "x-offline-token": offlineToken,
        "x-device-id": session.deviceId,
        "x-device-key-id": session.keyId,
        ...signedDeviceHeaders({
          deviceId: session.deviceId,
          keyId: session.keyId,
          privateKey: session.privateKey,
          operation: "upgradeOfflineSession",
          payload: offlineToken,
          nonce,
        }),
      },
    },
  );
}

function nativeHeaders(
  session: NativeSession,
  platform: Platform,
  actingUserId?: string,
): Record<string, string> {
  return {
    authorization: `Bearer ${session.accessToken}`,
    "x-client-platform": platform,
    ...(actingUserId ? { "x-acting-user-id": actingUserId } : {}),
  };
}

async function createStockFixture(
  server: TestServer,
  auth: WebAuth,
): Promise<{ productId: string; productUnitId: string; supplierId: string }> {
  const suffix = randomSuffix();
  const category = await graphql(
    server,
    `
      mutation ($input: CategoryInput!) {
        createCategory(input: $input) {
          id
        }
      }
    `,
    {
      variables: { input: { name: `Review category ${suffix}` } },
      headers: auth.headers,
    },
  );
  assert.equal(category.body.errors, undefined, JSON.stringify(category.body));
  const categoryId = (category.body.data!.createCategory as { id: string }).id;

  const product = await graphql(
    server,
    `
      mutation ($input: CreateProductInput!) {
        createProduct(input: $input) {
          id
          units {
            id
            unitName
          }
        }
      }
    `,
    {
      variables: {
        input: {
          sku: `REVIEW-${suffix}`,
          name: `Review product ${suffix}`,
          categoryId,
          baseUnit: "pcs",
          units: [
            {
              unitName: "pcs",
              conversionQty: "1",
              sellingPrice: "10000",
            },
          ],
        },
      },
      headers: auth.headers,
    },
  );
  assert.equal(product.body.errors, undefined, JSON.stringify(product.body));
  const productData = product.body.data!.createProduct as {
    id: string;
    units: Array<{ id: string; unitName: string }>;
  };
  const unit = productData.units.find((item) => item.unitName === "pcs");
  assert.ok(unit);

  const supplier = await graphql(
    server,
    `
      mutation ($input: SupplierInput!) {
        createSupplier(input: $input) {
          id
        }
      }
    `,
    {
      variables: { input: { name: `Review supplier ${suffix}` } },
      headers: auth.headers,
    },
  );
  assert.equal(supplier.body.errors, undefined, JSON.stringify(supplier.body));
  const supplierId = (supplier.body.data!.createSupplier as { id: string }).id;

  return { productId: productData.id, productUnitId: unit.id, supplierId };
}

test("TAURI user-scoped operations require an acting user", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const session = await realNativeSession(server, owner, "TAURI", ownerWeb);
    const headers = nativeHeaders(session, "TAURI");

    const denied = [
      await graphql(
        server,
        `
          mutation ($input: CreateSaleInput!) {
            createSale(input: $input) {
              sale {
                id
              }
            }
          }
        `,
        {
          variables: {
            input: {
              shiftId: randomUUID(),
              items: [],
              payments: [],
            },
          },
          headers,
        },
      ),
      await graphql(
        server,
        `
          mutation ($input: CreateSaleReturnInput!) {
            createSaleReturn(input: $input) {
              id
            }
          }
        `,
        {
          variables: {
            input: { saleId: randomUUID(), reason: "review", items: [] },
          },
          headers,
        },
      ),
      await graphql(
        server,
        `
          mutation ($id: ID!) {
            voidSale(id: $id, reason: "review") {
              id
            }
          }
        `,
        { variables: { id: randomUUID() }, headers },
      ),
      await graphql(
        server,
        `
          mutation ($input: CustomerInput!) {
            createCustomer(input: $input) {
              id
            }
          }
        `,
        {
          variables: { input: { name: `No acting ${randomSuffix()}` } },
          headers,
        },
      ),
    ];
    for (const result of denied) {
      assert.equal(
        errorCode(result.body),
        "FORBIDDEN",
        JSON.stringify(result.body),
      );
    }

    const deviceMe = await graphql(
      server,
      `
        {
          me {
            id
            role
          }
        }
      `,
      { headers },
    );
    assert.equal(
      deviceMe.body.errors,
      undefined,
      JSON.stringify(deviceMe.body.errors),
    );
    assert.deepEqual(deviceMe.body.data?.me as unknown, {
      id: owner.id,
      role: "OWNER",
    });

    await testSql`
      insert into cashier_shifts (
        user_id, device_id, status, opening_cash
      )
      values (${cashier.id}, ${session.deviceId}, 'OPEN', 0)`;
    const actingHeaders = nativeHeaders(session, "TAURI", cashier.id);
    const me = await graphql(
      server,
      `
        {
          me {
            id
            role
          }
        }
      `,
      {
        headers: actingHeaders,
      },
    );
    assert.equal(me.body.errors, undefined, JSON.stringify(me.body.errors));
    assert.deepEqual(me.body.data?.me as unknown, {
      id: cashier.id,
      role: "CASHIER",
    });

    const customer = await graphql(
      server,
      `
        mutation ($input: CustomerInput!) {
          createCustomer(input: $input) {
            id
            name
          }
        }
      `,
      {
        variables: { input: { name: `Acting ${randomSuffix()}` } },
        headers: actingHeaders,
      },
    );
    assert.equal(
      customer.body.errors,
      undefined,
      JSON.stringify(customer.body.errors),
    );
  } finally {
    await server.close();
  }
});

test("TAURI terminal reads work without an acting user or shift", async () => {
  const owner = await createUser("OWNER");
  const otherOwner = await createUser("OWNER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const session = await realNativeSession(server, owner, "TAURI", ownerWeb);
    const otherSession = await realNativeSession(
      server,
      otherOwner,
      "TAURI",
      ownerWeb,
    );
    const headers = nativeHeaders(session, "TAURI");

    const terminalQuery = `
      query ($deviceId: ID!, $productId: ID!) {
        catalogSync {
          serverTime
          products { id }
          categories { id }
          suppliers { id }
        }
        products { items { id } }
        product(id: $productId) { id }
        categories { id }
        storeSettings { storeName }
        receiptSettings { paperSize }
        device(deviceId: $deviceId) { id }
      }
    `;
    const terminal = await graphql(server, terminalQuery, {
      variables: {
        deviceId: session.deviceId,
        productId: randomUUID(),
      },
      headers,
    });
    assert.equal(
      terminal.body.errors,
      undefined,
      JSON.stringify(terminal.body.errors),
    );
    const terminalDevice = terminal.body.data!.device as { id: string };
    assert.equal(terminalDevice.id, session.deviceId);

    const crossDevice = await graphql(
      server,
      `
        query ($deviceId: ID!) {
          device(deviceId: $deviceId) {
            id
          }
        }
      `,
      { variables: { deviceId: otherSession.deviceId }, headers },
    );
    assert.equal(errorCode(crossDevice.body), "FORBIDDEN");

    const pendingSession = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );
    const pendingHeaders = nativeHeaders(pendingSession, "TAURI");
    await testSql`
      update devices set status = 'PENDING' where id = ${pendingSession.deviceId}`;
    const pending = await graphql(server, terminalQuery, {
      variables: {
        deviceId: pendingSession.deviceId,
        productId: randomUUID(),
      },
      headers: pendingHeaders,
    });
    assert.equal(errorCode(pending.body), "DEVICE_PENDING");

    await testSql`
      update devices set status = 'REVOKED', revoked_at = now()
      where id = ${pendingSession.deviceId}`;
    const revoked = await graphql(server, terminalQuery, {
      variables: {
        deviceId: pendingSession.deviceId,
        productId: randomUUID(),
      },
      headers: pendingHeaders,
    });
    assert.equal(errorCode(revoked.body), "DEVICE_REVOKED");
  } finally {
    await server.close();
  }
});

test("Android tokens are limited to stock and read scopes", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const ownerSession = await realNativeSession(
      server,
      owner,
      "ANDROID",
      ownerWeb,
    );
    const warehouseSession = await realNativeSession(
      server,
      warehouse,
      "ANDROID",
      ownerWeb,
    );
    const ownerHeaders = nativeHeaders(ownerSession, "ANDROID");
    const warehouseHeaders = nativeHeaders(warehouseSession, "ANDROID");

    const denied = [
      await graphql(
        server,
        `
          mutation ($input: CreateSaleInput!) {
            createSale(input: $input) {
              sale {
                id
              }
            }
          }
        `,
        {
          variables: {
            input: { shiftId: randomUUID(), items: [], payments: [] },
          },
          headers: ownerHeaders,
        },
      ),
      await graphql(
        server,
        `
          mutation ($id: ID!) {
            voidSale(id: $id, reason: "review") {
              id
            }
          }
        `,
        { variables: { id: randomUUID() }, headers: ownerHeaders },
      ),
      await graphql(
        server,
        `
          mutation ($input: CustomerInput!) {
            createCustomer(input: $input) {
              id
            }
          }
        `,
        {
          variables: { input: { name: `Android ${randomSuffix()}` } },
          headers: ownerHeaders,
        },
      ),
      await graphql(
        server,
        `
          mutation ($input: CreatePurchaseInput!) {
            createPurchase(input: $input) {
              id
            }
          }
        `,
        {
          variables: {
            input: {
              supplierId: randomUUID(),
              items: [
                {
                  productId: randomUUID(),
                  productUnitId: randomUUID(),
                  qty: "1",
                  unitCost: "1000",
                },
              ],
            },
          },
          headers: warehouseHeaders,
        },
      ),
      await graphql(
        server,
        `
          mutation ($input: OpenShiftInput!) {
            openShift(input: $input) {
              id
            }
          }
        `,
        {
          variables: { input: { openingCash: "0" } },
          headers: warehouseHeaders,
        },
      ),
      await graphql(
        server,
        `
          mutation ($input: SyncOfflineBatchInput!) {
            syncOfflineBatch(input: $input) {
              batchId
            }
          }
        `,
        {
          variables: {
            input: {
              clientBatchId: randomUUID(),
              batchHash: "0".repeat(64),
              shifts: [],
              orders: [],
            },
          },
          headers: ownerHeaders,
        },
      ),
    ];
    for (const result of denied) {
      assert.equal(
        errorCode(result.body),
        "FORBIDDEN",
        JSON.stringify(result.body),
      );
    }

    const fixture = await createStockFixture(server, ownerWeb);
    const receive = await graphql(
      server,
      `
        mutation ($input: ReceiveStockInput!) {
          receiveStock(input: $input) {
            purchase {
              id
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            supplierId: fixture.supplierId,
            location: "WAREHOUSE",
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "10",
                unitCost: "1000",
              },
            ],
          },
        },
        headers: warehouseHeaders,
      },
    );
    assert.equal(receive.body.errors, undefined, JSON.stringify(receive.body));

    const adjust = await graphql(
      server,
      `
        mutation ($input: AdjustStockInput!) {
          adjustStock(input: $input) {
            movements {
              id
              product {
                id
              }
              location
              qtyChange
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "WAREHOUSE",
            productId: fixture.productId,
            physicalQty: "8",
            systemQty: "10",
            reason: "Review adjustment",
          },
        },
        headers: warehouseHeaders,
      },
    );
    assert.equal(adjust.body.errors, undefined, JSON.stringify(adjust.body));

    const transfer = await graphql(
      server,
      `
        mutation ($input: CreateTransferInput!) {
          createTransfer(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            fromLocation: "WAREHOUSE",
            toLocation: "STORE",
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "2",
              },
            ],
          },
        },
        headers: warehouseHeaders,
      },
    );
    assert.equal(
      transfer.body.errors,
      undefined,
      JSON.stringify(transfer.body),
    );

    const opname = await graphql(
      server,
      `
        mutation ($input: CreateOpnameInput!) {
          createOpname(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "WAREHOUSE",
            items: [{ productId: fixture.productId, physicalQty: "6" }],
          },
        },
        headers: warehouseHeaders,
      },
    );
    assert.equal(opname.body.errors, undefined, JSON.stringify(opname.body));

    const reads = await graphql(
      server,
      `
        {
          products {
            items {
              id
            }
          }
          stockBalances {
            items {
              productId
            }
          }
          storeSettings {
            storeName
          }
          dashboardSummary {
            stockStatus {
              ok
            }
          }
        }
      `,
      { headers: warehouseHeaders },
    );
    assert.equal(reads.body.errors, undefined, JSON.stringify(reads.body));
  } finally {
    await server.close();
  }
});

test("shift operations authorize the shift user", async () => {
  const owner = await createUser("OWNER");
  const cashierA = await createUser("CASHIER");
  const cashierB = await createUser("CASHIER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const cashierAWeb = await webLogin(server, cashierA);
    const cashierBWeb = await webLogin(server, cashierB);
    const fixture = await createStockFixture(server, ownerWeb);
    const ownerDevice = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );
    const ownerHeaders = nativeHeaders(ownerDevice, "TAURI", owner.id);
    const actingCashierHeaders = nativeHeaders(
      ownerDevice,
      "TAURI",
      cashierB.id,
    );

    const crossOpen = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: { userId: cashierB.id, openingCash: "0" },
        },
        headers: cashierAWeb.headers,
      },
    );
    assert.equal(errorCode(crossOpen.body), "FORBIDDEN");

    const shiftOpen = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { openingCash: "0" } },
        headers: cashierBWeb.headers,
      },
    );
    assert.equal(
      shiftOpen.body.errors,
      undefined,
      JSON.stringify(shiftOpen.body),
    );
    const shiftId = (shiftOpen.body.data!.openShift as { id: string }).id;

    const ownSale = await graphql(
      server,
      `
        mutation ($input: CreateSaleInput!) {
          createSale(input: $input) {
            sale {
              id
              user {
                id
              }
            }
          }
        }
      `,
      {
        variables: {
          input: {
            shiftId,
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "1",
                unitPrice: "10000",
              },
            ],
            payments: [
              { method: "CASH", amount: "10000", cashReceived: "10000" },
            ],
          },
        },
        headers: cashierBWeb.headers,
      },
    );
    assert.equal(ownSale.body.errors, undefined, JSON.stringify(ownSale.body));

    const crossCurrent = await graphql(
      server,
      `
        query ($userId: ID) {
          currentShift(userId: $userId) {
            id
          }
        }
      `,
      {
        variables: { userId: cashierB.id },
        headers: cashierAWeb.headers,
      },
    );
    assert.equal(errorCode(crossCurrent.body), "FORBIDDEN");

    const peerClose = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { shiftId, actualCash: "10000" } },
        headers: cashierAWeb.headers,
      },
    );
    assert.equal(errorCode(peerClose.body), "FORBIDDEN");

    const ownClose = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
            status
          }
        }
      `,
      {
        variables: { input: { shiftId, actualCash: "10000" } },
        headers: cashierBWeb.headers,
      },
    );
    assert.equal(
      ownClose.body.errors,
      undefined,
      JSON.stringify(ownClose.body),
    );

    const secondOpen = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { openingCash: "0" } },
        headers: cashierBWeb.headers,
      },
    );
    assert.equal(
      secondOpen.body.errors,
      undefined,
      JSON.stringify(secondOpen.body),
    );
    const secondShiftId = (secondOpen.body.data!.openShift as { id: string })
      .id;

    const webAdminClose = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { shiftId: secondShiftId, actualCash: "0" } },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(errorCode(webAdminClose.body), "FORBIDDEN");

    const adminClose = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
            status
          }
        }
      `,
      {
        variables: { input: { shiftId: secondShiftId, actualCash: "0" } },
        headers: ownerHeaders,
      },
    );
    assert.equal(
      adminClose.body.errors,
      undefined,
      JSON.stringify(adminClose.body),
    );
    const closed = adminClose.body.data!.closeShift as { status: string };
    assert.equal(closed.status, "CLOSED");

    const [warehouseShift] = await testSql`
      insert into cashier_shifts (
        user_id, device_id, status, opening_cash
      )
      values (${warehouse.id}, ${ownerDevice.deviceId}, 'OPEN', 0)
      returning id`;
    const warehouseSale = await graphql(
      server,
      `
        mutation ($input: CreateSaleInput!) {
          createSale(input: $input) {
            sale {
              id
            }
          }
        }
      `,
      {
        variables: {
          input: {
            shiftId: warehouseShift.id,
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "1",
                unitPrice: "10000",
              },
            ],
            payments: [
              { method: "CASH", amount: "10000", cashReceived: "10000" },
            ],
          },
        },
        headers: ownerHeaders,
      },
    );
    assert.equal(errorCode(warehouseSale.body), "FORBIDDEN");

    const [discountShift] = await testSql`
      insert into cashier_shifts (
        user_id, device_id, status, opening_cash
      )
      values (${cashierB.id}, ${ownerDevice.deviceId}, 'OPEN', 0)
      returning id`;
    const actingDiscount = await graphql(
      server,
      `
        mutation ($input: CreateSaleInput!) {
          createSale(input: $input) {
            sale {
              id
            }
          }
        }
      `,
      {
        variables: {
          input: {
            shiftId: discountShift.id,
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "1",
                unitPrice: "10000",
                discount: "1000",
              },
            ],
            payments: [
              { method: "CASH", amount: "9000", cashReceived: "9000" },
            ],
          },
        },
        headers: actingCashierHeaders,
      },
    );
    assert.equal(errorCode(actingDiscount.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});

test("sale shift cash is scoped to the effective shift owner", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const cashierA = await createUser("CASHIER");
  const cashierB = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const cashierAWeb = await webLogin(server, cashierA);
    const cashierBWeb = await webLogin(server, cashierB);
    const fixture = await createStockFixture(server, ownerWeb);
    const deviceA = await realNativeSession(server, owner, "TAURI", ownerWeb);
    const deviceB = await realNativeSession(server, owner, "TAURI", ownerWeb);
    const adminDevice = await realNativeSession(
      server,
      admin,
      "TAURI",
      ownerWeb,
    );
    const aHeaders = nativeHeaders(deviceA, "TAURI", cashierA.id);
    const bHeaders = nativeHeaders(deviceB, "TAURI", cashierB.id);
    const adminHeaders = nativeHeaders(adminDevice, "TAURI", admin.id);

    const open = async (
      headers: Record<string, string>,
      openingCash: string,
    ): Promise<string> => {
      const result = await graphql(
        server,
        `
          mutation ($input: OpenShiftInput!) {
            openShift(input: $input) {
              id
            }
          }
        `,
        { variables: { input: { openingCash } }, headers },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data!.openShift as { id: string }).id;
    };
    const aShift = await open(aHeaders, "123000");
    const bShift = await open(bHeaders, "456000");

    const customer = await graphql(
      server,
      `
        mutation ($input: CustomerInput!) {
          createCustomer(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { name: `Debt customer ${randomSuffix()}` } },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(
      customer.body.errors,
      undefined,
      JSON.stringify(customer.body),
    );
    const customerId = (customer.body.data!.createCustomer as { id: string })
      .id;

    const create = async (
      headers: Record<string, string>,
      input: Record<string, unknown>,
    ): Promise<string> => {
      const result = await graphql(
        server,
        `
          mutation ($input: CreateSaleInput!) {
            createSale(input: $input) {
              sale {
                id
              }
            }
          }
        `,
        { variables: { input }, headers },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data!.createSale as { sale: { id: string } }).sale.id;
    };
    const saleInput = (
      shiftId: string,
      unitPrice: string,
      extra: Record<string, unknown> = {},
    ) => ({
      shiftId,
      items: [
        {
          productId: fixture.productId,
          productUnitId: fixture.productUnitId,
          qty: "1",
          unitPrice,
        },
      ],
      payments: [
        { method: "CASH", amount: unitPrice, cashReceived: unitPrice },
      ],
      ...extra,
    });
    const aSale1 = await create(aHeaders, saleInput(aShift, "10000"));
    const aSale2 = await create(aHeaders, saleInput(aShift, "20000"));
    const bSale = await create(bHeaders, saleInput(bShift, "20000"));
    const bDebt = await create(
      bHeaders,
      saleInput(bShift, "30000", { customerId, payments: [] }),
    );

    const salesQuery = `
      query ($filter: SaleFilter, $page: PageInput) {
        sales(filter: $filter, page: $page) {
          items {
            id
            shiftId
            shift {
              openingCash
              expectedCash
              actualCash
              user {
                id
                username
              }
              device {
                id
                name
              }
            }
          }
          pageInfo {
            page
            pageSize
            total
            totalPages
          }
        }
      }
    `;
    const dashboardQuery = `
      {
        dashboardSummary {
          recentSales {
            id
            shift {
              openingCash
              expectedCash
              actualCash
              user { id username }
              device { id name }
            }
          }
        }
      }
    `;
    const receivablesQuery = `
      query ($filter: ReceivableFilter) {
        receivables(filter: $filter) {
          items {
            invoiceNo
            sale {
              id
              shift {
                openingCash
                expectedCash
                actualCash
                user { id username }
                device { id name }
              }
            }
          }
          pageInfo {
            total
          }
        }
      }
    `;

    const aTauriSales = await graphql(server, salesQuery, {
      variables: { page: { page: 1, pageSize: 20 } },
      headers: aHeaders,
    });
    assert.equal(
      aTauriSales.body.errors,
      undefined,
      JSON.stringify(aTauriSales.body),
    );
    const aTauriPage = aTauriSales.body.data!.sales as {
      items: Array<{ id: string; shift: { user: { id: string } } }>;
      pageInfo: { total: number };
    };
    assert.equal(aTauriPage.pageInfo.total, 2);
    assert.deepEqual(
      aTauriPage.items.map((item) => item.id).sort(),
      [aSale1, aSale2].sort(),
    );
    assert.ok(
      aTauriPage.items.every((item) => item.shift.user.id === cashierA.id),
    );

    const bTauriSales = await graphql(server, salesQuery, {
      variables: { page: { page: 1, pageSize: 20 } },
      headers: bHeaders,
    });
    assert.equal(
      bTauriSales.body.errors,
      undefined,
      JSON.stringify(bTauriSales.body),
    );
    const bTauriPage = bTauriSales.body.data!.sales as {
      items: Array<{ id: string; shift: { user: { id: string } } }>;
      pageInfo: { total: number };
    };
    assert.equal(bTauriPage.pageInfo.total, 2);
    assert.deepEqual(
      bTauriPage.items.map((item) => item.id).sort(),
      [bSale, bDebt].sort(),
    );
    assert.ok(
      bTauriPage.items.every((item) => item.shift.user.id === cashierB.id),
    );

    const closeB = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
            status
          }
        }
      `,
      {
        variables: { input: { shiftId: bShift, actualCash: "460000" } },
        headers: bHeaders,
      },
    );
    assert.equal(closeB.body.errors, undefined, JSON.stringify(closeB.body));

    const aPageOne = await graphql(server, salesQuery, {
      variables: { page: { page: 1, pageSize: 1 } },
      headers: cashierAWeb.headers,
    });
    assert.equal(
      aPageOne.body.errors,
      undefined,
      JSON.stringify(aPageOne.body),
    );
    const aFirst = aPageOne.body.data!.sales as {
      items: Array<{ id: string; shift: { openingCash: string } }>;
      pageInfo: { page: number; total: number; totalPages: number };
    };
    assert.equal(aFirst.pageInfo.total, 2);
    assert.equal(aFirst.pageInfo.totalPages, 2);
    assert.equal(aFirst.items[0]!.shift.openingCash, "123000");
    const aPageTwo = await graphql(server, salesQuery, {
      variables: { page: { page: 2, pageSize: 1 } },
      headers: cashierAWeb.headers,
    });
    assert.equal(
      aPageTwo.body.errors,
      undefined,
      JSON.stringify(aPageTwo.body),
    );
    const aSecond = aPageTwo.body.data!.sales as {
      items: Array<{ id: string }>;
    };
    assert.notEqual(aFirst.items[0]!.id, aSecond.items[0]!.id);

    const aAllSales = await graphql(server, salesQuery, {
      variables: { page: { page: 1, pageSize: 20 } },
      headers: cashierAWeb.headers,
    });
    assert.equal(
      aAllSales.body.errors,
      undefined,
      JSON.stringify(aAllSales.body),
    );
    const aAll = JSON.stringify(aAllSales.body.data!.sales);
    assert.ok(!aAll.includes(bSale));
    assert.ok(!aAll.includes(bDebt));
    assert.ok(!aAll.includes(cashierB.username));
    assert.ok(!aAll.includes(deviceB.deviceId));
    assert.ok(!aAll.includes("456000"));
    assert.ok(!aAll.includes("476000"));
    assert.ok(!aAll.includes("460000"));

    const aFiltered = await graphql(server, salesQuery, {
      variables: {
        filter: { userId: cashierB.id },
        page: { page: 1, pageSize: 20 },
      },
      headers: cashierAWeb.headers,
    });
    assert.equal(
      aFiltered.body.errors,
      undefined,
      JSON.stringify(aFiltered.body),
    );
    const aFilteredPage = aFiltered.body.data!.sales as {
      items: unknown[];
      pageInfo: { total: number };
    };
    assert.equal(aFilteredPage.pageInfo.total, 0);
    assert.deepEqual(aFilteredPage.items, []);

    const aSale = await graphql(
      server,
      `
        query ($id: ID!) {
          sale(id: $id) {
            id
            shift {
              openingCash
              expectedCash
              actualCash
              user {
                id
                username
              }
              device {
                id
                name
              }
            }
          }
        }
      `,
      { variables: { id: bSale }, headers: cashierAWeb.headers },
    );
    assert.equal(errorCode(aSale.body), "NOT_FOUND");
    assert.equal(aSale.body.data?.sale, null);

    const aDashboard = await graphql(server, dashboardQuery, {
      headers: cashierAWeb.headers,
    });
    assert.equal(
      aDashboard.body.errors,
      undefined,
      JSON.stringify(aDashboard.body),
    );
    const aRecent = aDashboard.body.data!.dashboardSummary as {
      recentSales: Array<{ id: string; shift: { openingCash: string } }>;
    };
    assert.equal(aRecent.recentSales.length, 2);
    assert.ok(
      aRecent.recentSales.every((sale) => [aSale1, aSale2].includes(sale.id)),
    );
    const aDashboardJson = JSON.stringify(aRecent.recentSales);
    assert.ok(!aDashboardJson.includes(bSale));
    assert.ok(!aDashboardJson.includes(bDebt));
    assert.ok(!aDashboardJson.includes(cashierB.username));
    assert.ok(!aDashboardJson.includes(deviceB.deviceId));

    const aReceivables = await graphql(server, receivablesQuery, {
      headers: cashierAWeb.headers,
    });
    assert.equal(
      aReceivables.body.errors,
      undefined,
      JSON.stringify(aReceivables.body),
    );
    const aReceivablePage = aReceivables.body.data!.receivables as {
      items: unknown[];
      pageInfo: { total: number };
    };
    assert.equal(aReceivablePage.pageInfo.total, 0);
    assert.deepEqual(aReceivablePage.items, []);

    const bReceivables = await graphql(server, receivablesQuery, {
      headers: cashierBWeb.headers,
    });
    assert.equal(
      bReceivables.body.errors,
      undefined,
      JSON.stringify(bReceivables.body),
    );
    const bReceivablePage = bReceivables.body.data!.receivables as {
      items: Array<{ sale: { id: string } }>;
      pageInfo: { total: number };
    };
    assert.equal(bReceivablePage.pageInfo.total, 1);
    assert.equal(bReceivablePage.items[0]!.sale.id, bDebt);

    const ownerB = await graphql(server, salesQuery, {
      variables: {
        filter: { userId: cashierB.id },
        page: { page: 1, pageSize: 20 },
      },
      headers: ownerWeb.headers,
    });
    assert.equal(ownerB.body.errors, undefined, JSON.stringify(ownerB.body));
    assert.equal(
      (ownerB.body.data!.sales as { pageInfo: { total: number } }).pageInfo
        .total,
      2,
    );
    const ownerSale = await graphql(
      server,
      `
        query ($id: ID!) {
          sale(id: $id) {
            id
            shift {
              openingCash
              expectedCash
              actualCash
            }
          }
        }
      `,
      { variables: { id: bSale }, headers: ownerWeb.headers },
    );
    assert.equal(
      ownerSale.body.errors,
      undefined,
      JSON.stringify(ownerSale.body),
    );
    assert.deepEqual(ownerSale.body.data!.sale, {
      id: bSale,
      shift: {
        openingCash: "456000",
        expectedCash: "476000",
        actualCash: "460000",
      },
    });
    const ownerReceivables = await graphql(server, receivablesQuery, {
      variables: { filter: { customerId } },
      headers: ownerWeb.headers,
    });
    assert.equal(
      ownerReceivables.body.errors,
      undefined,
      JSON.stringify(ownerReceivables.body),
    );
    assert.equal(
      (
        ownerReceivables.body.data!.receivables as {
          pageInfo: { total: number };
        }
      ).pageInfo.total,
      1,
    );

    const adminB = await graphql(server, salesQuery, {
      variables: {
        filter: { userId: cashierB.id },
        page: { page: 1, pageSize: 20 },
      },
      headers: adminHeaders,
    });
    assert.equal(adminB.body.errors, undefined, JSON.stringify(adminB.body));
    assert.equal(
      (adminB.body.data!.sales as { pageInfo: { total: number } }).pageInfo
        .total,
      2,
    );
    const adminSale = await graphql(
      server,
      `
        query ($id: ID!) {
          sale(id: $id) {
            id
          }
        }
      `,
      { variables: { id: bSale }, headers: adminHeaders },
    );
    assert.equal(
      adminSale.body.errors,
      undefined,
      JSON.stringify(adminSale.body),
    );
    assert.deepEqual(adminSale.body.data!.sale, { id: bSale });

    const adminWebB = await graphql(server, salesQuery, {
      variables: {
        filter: { userId: cashierB.id },
        page: { page: 1, pageSize: 20 },
      },
      headers: adminWeb.headers,
    });
    assert.equal(
      adminWebB.body.errors,
      undefined,
      JSON.stringify(adminWebB.body),
    );
    assert.equal(
      (adminWebB.body.data!.sales as { pageInfo: { total: number } }).pageInfo
        .total,
      2,
    );
  } finally {
    await server.close();
  }
});

test("createSale duplicate replay is scoped to the viewer", async () => {
  const owner = await createUser("OWNER");
  const cashierA = await createUser("CASHIER");
  const cashierB = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const fixture = await createStockFixture(server, ownerWeb);
    const ownerDevice = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );

    const [shiftA] = await testSql`
      insert into cashier_shifts (
        user_id, device_id, status, opening_cash
      )
      values (${cashierA.id}, ${ownerDevice.deviceId}, 'OPEN', 0)
      returning id`;
    const [shiftB] = await testSql`
      insert into cashier_shifts (
        user_id, device_id, status, opening_cash
      )
      values (${cashierB.id}, ${ownerDevice.deviceId}, 'OPEN', 0)
      returning id`;

    const aHeaders = nativeHeaders(ownerDevice, "TAURI", cashierA.id);
    const bHeaders = nativeHeaders(ownerDevice, "TAURI", cashierB.id);
    const create = (
      headers: Record<string, string>,
      input: Record<string, unknown>,
    ) =>
      graphql(
        server,
        `
          mutation ($input: CreateSaleInput!) {
            createSale(input: $input) {
              duplicate
              sale {
                id
                invoiceNo
                clientOrderId
                totalAmount
              }
            }
          }
        `,
        { variables: { input }, headers },
      );
    const saleInput = (
      shiftId: string,
      extra: Record<string, unknown> = {},
    ) => ({
      shiftId,
      items: [
        {
          productId: fixture.productId,
          productUnitId: fixture.productUnitId,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
      ...extra,
    });

    const clientOrderId = randomUUID();
    const first = await create(
      aHeaders,
      saleInput(shiftA.id, { clientOrderId }),
    );
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstPayload = first.body.data!.createSale as {
      duplicate: boolean;
      sale: {
        id: string;
        invoiceNo: string;
        clientOrderId: string;
        totalAmount: string;
      };
    };
    assert.equal(firstPayload.duplicate, false);
    assert.equal(firstPayload.sale.clientOrderId, clientOrderId);
    assert.equal(firstPayload.sale.totalAmount, "10000");

    const replay = await create(
      aHeaders,
      saleInput(shiftA.id, { clientOrderId }),
    );
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body));
    const replayPayload = replay.body.data!.createSale as {
      duplicate: boolean;
      sale: { id: string; invoiceNo: string; totalAmount: string };
    };
    assert.equal(replayPayload.duplicate, true);
    assert.equal(replayPayload.sale.id, firstPayload.sale.id);
    assert.equal(replayPayload.sale.invoiceNo, firstPayload.sale.invoiceNo);
    assert.equal(replayPayload.sale.totalAmount, "10000");

    const crossCashier = await create(
      bHeaders,
      saleInput(shiftB.id, { clientOrderId }),
    );
    assert.equal(errorCode(crossCashier.body), "CONFLICT");
    assert.equal(crossCashier.body.data, null);
    assert.equal(
      crossCashier.body.errors?.[0]?.message,
      "Client order sudah dipakai.",
    );

    const [count] = await testSql`
      select count(*)::int as total from sales
      where device_id = ${ownerDevice.deviceId}
        and client_order_id = ${clientOrderId}`;
    assert.equal(count.total, 1);
  } finally {
    await server.close();
  }
});

test("device admin can close a disabled or demoted user's shift", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const disabledCashier = await createUser("CASHIER");
  const demotedCashier = await createUser("CASHIER");
  const peerCashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const disabledWeb = await webLogin(server, disabledCashier);
    const demotedWeb = await webLogin(server, demotedCashier);
    const peerWeb = await webLogin(server, peerCashier);
    const ownerDevice = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );
    const adminDevice = await realNativeSession(
      server,
      admin,
      "TAURI",
      ownerWeb,
    );
    const ownerHeaders = nativeHeaders(ownerDevice, "TAURI", owner.id);
    const adminHeaders = nativeHeaders(adminDevice, "TAURI", admin.id);

    const open = async (web: WebAuth): Promise<string> => {
      const result = await graphql(
        server,
        `
          mutation ($input: OpenShiftInput!) {
            openShift(input: $input) {
              id
            }
          }
        `,
        {
          variables: { input: { openingCash: "100000" } },
          headers: web.headers,
        },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data!.openShift as { id: string }).id;
    };
    const close = (
      headers: Record<string, string>,
      shiftId: string,
      actualCash = "100000",
    ) =>
      graphql(
        server,
        `
          mutation ($input: CloseShiftInput!) {
            closeShift(input: $input) {
              id
              status
              openingCash
              expectedCash
              actualCash
            }
          }
        `,
        {
          variables: { input: { shiftId, actualCash } },
          headers,
        },
      );

    const disabledShift = await open(disabledWeb);
    const deactivate = await graphql(
      server,
      `
        mutation ($id: ID!, $active: Boolean!) {
          setUserActive(id: $id, active: $active) {
            id
            isActive
          }
        }
      `,
      {
        variables: { id: disabledCashier.id, active: false },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(
      deactivate.body.errors,
      undefined,
      JSON.stringify(deactivate.body),
    );

    const disabledSelf = await close(disabledWeb.headers, disabledShift);
    assert.equal(errorCode(disabledSelf.body), "UNAUTHENTICATED");
    const webCloseDisabled = await close(ownerWeb.headers, disabledShift);
    assert.equal(errorCode(webCloseDisabled.body), "FORBIDDEN");
    const deviceCloseDisabled = await close(ownerHeaders, disabledShift);
    assert.equal(
      deviceCloseDisabled.body.errors,
      undefined,
      JSON.stringify(deviceCloseDisabled.body),
    );
    assert.deepEqual(deviceCloseDisabled.body.data!.closeShift, {
      id: disabledShift,
      status: "CLOSED",
      openingCash: "100000",
      expectedCash: "100000",
      actualCash: "100000",
    });
    const [disabledAudit] = await testSql`
      select metadata from audit_events
      where event_type = 'SHIFT_CLOSED' and entity_id = ${disabledShift}
      order by created_at desc limit 1`;
    assert.ok(disabledAudit);
    const disabledMetadata = disabledAudit.metadata as Record<string, unknown>;
    assert.equal(disabledMetadata.shiftUserInactive, true);
    assert.equal(disabledMetadata.shiftUserRoleChanged, false);
    assert.equal(disabledMetadata.shiftUserRole, "CASHIER");
    assert.equal(disabledMetadata.previousRole ?? null, null);

    const demotedShift = await open(demotedWeb);
    const peerClose = await close(peerWeb.headers, demotedShift);
    assert.equal(errorCode(peerClose.body), "FORBIDDEN");
    const demote = await graphql(
      server,
      `
        mutation ($id: ID!, $input: UpdateUserInput!) {
          updateUser(id: $id, input: $input) {
            id
            role
          }
        }
      `,
      {
        variables: {
          id: demotedCashier.id,
          input: { role: "WAREHOUSE" },
        },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(demote.body.errors, undefined, JSON.stringify(demote.body));

    const webCloseDemoted = await close(adminWeb.headers, demotedShift);
    assert.equal(errorCode(webCloseDemoted.body), "FORBIDDEN");
    const negativeActual = await close(adminHeaders, demotedShift, "-1");
    assert.equal(errorCode(negativeActual.body), "VALIDATION_FAILED");
    const deviceCloseDemoted = await close(adminHeaders, demotedShift);
    assert.equal(
      deviceCloseDemoted.body.errors,
      undefined,
      JSON.stringify(deviceCloseDemoted.body),
    );
    assert.deepEqual(deviceCloseDemoted.body.data!.closeShift, {
      id: demotedShift,
      status: "CLOSED",
      openingCash: "100000",
      expectedCash: "100000",
      actualCash: "100000",
    });
    const [demotedAudit] = await testSql`
      select metadata from audit_events
      where event_type = 'SHIFT_CLOSED' and entity_id = ${demotedShift}
      order by created_at desc limit 1`;
    assert.ok(demotedAudit);
    const demotedMetadata = demotedAudit.metadata as Record<string, unknown>;
    assert.equal(demotedMetadata.shiftUserInactive, false);
    assert.equal(demotedMetadata.shiftUserRoleChanged, true);
    assert.equal(demotedMetadata.shiftUserRole, "WAREHOUSE");
    assert.equal(demotedMetadata.previousRole, "CASHIER");

    const peerShift = await open(peerWeb);
    const normalClose = await close(peerWeb.headers, peerShift);
    assert.equal(
      normalClose.body.errors,
      undefined,
      JSON.stringify(normalClose.body),
    );
    assert.equal(
      (normalClose.body.data!.closeShift as { status: string }).status,
      "CLOSED",
    );
    const [normalAudit] = await testSql`
      select metadata from audit_events
      where event_type = 'SHIFT_CLOSED' and entity_id = ${peerShift}
      order by created_at desc limit 1`;
    assert.ok(normalAudit);
    const normalMetadata = normalAudit.metadata as Record<string, unknown>;
    assert.equal(normalMetadata.shiftUserInactive, undefined);
    assert.equal(normalMetadata.shiftUserRoleChanged, undefined);
  } finally {
    await server.close();
  }
});

test("TAURI acting user can bootstrap the first shift", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const unrelated = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const ownerDevice = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );
    const cashierHeaders = nativeHeaders(ownerDevice, "TAURI", cashier.id);
    const unrelatedHeaders = nativeHeaders(ownerDevice, "TAURI", unrelated.id);

    const me = await graphql(
      server,
      `
        {
          me {
            id
            role
          }
        }
      `,
      {
        headers: cashierHeaders,
      },
    );
    assert.equal(me.body.errors, undefined, JSON.stringify(me.body));
    assert.deepEqual(me.body.data?.me as unknown, {
      id: cashier.id,
      role: "CASHIER",
    });

    const before = await graphql(
      server,
      `
        query ($userId: ID) {
          currentShift(userId: $userId) {
            id
          }
        }
      `,
      { variables: { userId: cashier.id }, headers: cashierHeaders },
    );
    assert.equal(before.body.errors, undefined, JSON.stringify(before.body));
    assert.equal(before.body.data?.currentShift, null);

    const crossOpen = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: { userId: unrelated.id, openingCash: "0" },
        },
        headers: cashierHeaders,
      },
    );
    assert.equal(errorCode(crossOpen.body), "FORBIDDEN");

    const opened = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
            userId
            status
          }
        }
      `,
      {
        variables: { input: { userId: cashier.id, openingCash: "0" } },
        headers: cashierHeaders,
      },
    );
    assert.equal(opened.body.errors, undefined, JSON.stringify(opened.body));
    const shift = opened.body.data!.openShift as {
      id: string;
      userId: string;
      status: string;
    };
    assert.equal(shift.userId, cashier.id);
    assert.equal(shift.status, "OPEN");

    const after = await graphql(
      server,
      `
        query ($userId: ID) {
          currentShift(userId: $userId) {
            id
          }
        }
      `,
      { variables: { userId: cashier.id }, headers: cashierHeaders },
    );
    assert.equal(after.body.errors, undefined, JSON.stringify(after.body));
    assert.deepEqual(after.body.data?.currentShift, { id: shift.id });

    const unrelatedProducts = await graphql(
      server,
      `
        {
          products {
            items {
              id
            }
          }
        }
      `,
      { headers: unrelatedHeaders },
    );
    assert.equal(
      unrelatedProducts.body.errors,
      undefined,
      JSON.stringify(unrelatedProducts.body.errors),
    );

    const unrelatedCustomers = await graphql(
      server,
      `
        {
          customers {
            items {
              id
            }
          }
        }
      `,
      { headers: unrelatedHeaders },
    );
    assert.equal(errorCode(unrelatedCustomers.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});

test("Android dashboardSummary returns stock sections only", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const cashierWeb = await webLogin(server, cashier);
    const fixture = await createStockFixture(server, ownerWeb);

    const shiftOpen = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { openingCash: "0" } },
        headers: cashierWeb.headers,
      },
    );
    assert.equal(
      shiftOpen.body.errors,
      undefined,
      JSON.stringify(shiftOpen.body),
    );
    const shiftId = (shiftOpen.body.data!.openShift as { id: string }).id;

    const baselineQuery = `{ dashboardSummary { salesTotal grossProfit } }`;
    const ownerBaseline = await graphql(server, baselineQuery, {
      headers: ownerWeb.headers,
    });
    assert.equal(
      ownerBaseline.body.errors,
      undefined,
      JSON.stringify(ownerBaseline.body),
    );
    const cashierBaseline = await graphql(server, baselineQuery, {
      headers: cashierWeb.headers,
    });
    assert.equal(
      cashierBaseline.body.errors,
      undefined,
      JSON.stringify(cashierBaseline.body),
    );
    const ownerBefore = ownerBaseline.body.data!.dashboardSummary as {
      salesTotal: string;
      grossProfit: string;
    };
    const cashierBefore = cashierBaseline.body.data!.dashboardSummary as {
      salesTotal: string;
      grossProfit: string;
    };

    const sale = await graphql(
      server,
      `
        mutation ($input: CreateSaleInput!) {
          createSale(input: $input) {
            sale {
              id
            }
          }
        }
      `,
      {
        variables: {
          input: {
            shiftId,
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "1",
                unitPrice: "10000",
              },
            ],
            payments: [
              { method: "CASH", amount: "10000", cashReceived: "10000" },
            ],
          },
        },
        headers: cashierWeb.headers,
      },
    );
    assert.equal(sale.body.errors, undefined, JSON.stringify(sale.body));
    const saleId = (sale.body.data!.createSale as { sale: { id: string } }).sale
      .id;

    const dashboardQuery = `
      {
        dashboardSummary {
          salesTotal
          cogsTotal
          grossProfit
          marginPercent
          salesSeries { date saleCount total }
          stockStatus { ok low out }
          lowStock { productId }
          payablesDue { purchaseNo }
          recentSales { id }
          pendingTransfers { id }
          pendingOpnames { id }
        }
      }
    `;

    const androidSessions = await Promise.all([
      realNativeSession(server, owner, "ANDROID", ownerWeb),
      realNativeSession(server, admin, "ANDROID", ownerWeb),
      realNativeSession(server, warehouse, "ANDROID", ownerWeb),
    ]);
    for (const session of androidSessions) {
      const result = await graphql(server, dashboardQuery, {
        headers: nativeHeaders(session, "ANDROID"),
      });
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      const dashboard = result.body.data!.dashboardSummary as {
        salesTotal: string;
        cogsTotal: string | null;
        grossProfit: string | null;
        marginPercent: string | null;
        salesSeries: unknown[];
        stockStatus: { ok: number; low: number; out: number };
        lowStock: unknown[];
        payablesDue: unknown[];
        recentSales: unknown[];
        pendingTransfers: unknown[];
        pendingOpnames: unknown[];
      };
      assert.equal(dashboard.salesTotal, "0");
      assert.equal(dashboard.cogsTotal, null);
      assert.equal(dashboard.grossProfit, null);
      assert.equal(dashboard.marginPercent, null);
      assert.deepEqual(dashboard.salesSeries, []);
      assert.deepEqual(dashboard.payablesDue, []);
      assert.deepEqual(dashboard.recentSales, []);
      assert.ok(
        dashboard.stockStatus.ok +
          dashboard.stockStatus.low +
          dashboard.stockStatus.out >
          0,
      );
      assert.ok(Array.isArray(dashboard.lowStock));
      assert.ok(Array.isArray(dashboard.pendingTransfers));
      assert.ok(Array.isArray(dashboard.pendingOpnames));
    }

    const webOwner = await graphql(server, dashboardQuery, {
      headers: ownerWeb.headers,
    });
    assert.equal(
      webOwner.body.errors,
      undefined,
      JSON.stringify(webOwner.body),
    );
    const ownerDashboard = webOwner.body.data!.dashboardSummary as {
      salesTotal: string;
      grossProfit: string | null;
      marginPercent: string | null;
      salesSeries: unknown[];
      payablesDue: unknown[];
      recentSales: Array<{ id: string }>;
    };
    assert.equal(
      BigInt(ownerDashboard.salesTotal) - BigInt(ownerBefore.salesTotal),
      10000n,
    );
    assert.ok(ownerBefore.grossProfit !== null);
    assert.ok(ownerDashboard.grossProfit !== null);
    assert.equal(
      BigInt(ownerDashboard.grossProfit) - BigInt(ownerBefore.grossProfit),
      10000n,
    );
    assert.ok(ownerDashboard.marginPercent !== null);
    assert.notEqual(ownerDashboard.marginPercent, "0.00");
    assert.ok(ownerDashboard.salesSeries.length > 0);
    assert.ok(ownerDashboard.recentSales.some((item) => item.id === saleId));
    assert.ok(Array.isArray(ownerDashboard.payablesDue));

    const webCashier = await graphql(server, dashboardQuery, {
      headers: cashierWeb.headers,
    });
    assert.equal(
      webCashier.body.errors,
      undefined,
      JSON.stringify(webCashier.body),
    );
    const cashierDashboard = webCashier.body.data!.dashboardSummary as {
      salesTotal: string;
      cogsTotal: string | null;
      grossProfit: string | null;
      marginPercent: string | null;
      salesSeries: unknown[];
      payablesDue: unknown[];
      recentSales: Array<{ id: string }>;
    };
    assert.equal(
      BigInt(cashierDashboard.salesTotal) - BigInt(cashierBefore.salesTotal),
      10000n,
    );
    assert.equal(cashierDashboard.cogsTotal, null);
    assert.equal(cashierDashboard.grossProfit, null);
    assert.equal(cashierDashboard.marginPercent, null);
    assert.ok(cashierDashboard.salesSeries.length > 0);
    assert.ok(cashierDashboard.recentSales.some((item) => item.id === saleId));
    assert.deepEqual(cashierDashboard.payablesDue, []);
  } finally {
    await server.close();
  }
});

test("CASHIER dashboard sales metrics are scoped to own shifts", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const cashierA = await createUser("CASHIER");
  const cashierB = await createUser("CASHIER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const cashierAWeb = await webLogin(server, cashierA);
    const cashierBWeb = await webLogin(server, cashierB);
    const warehouseWeb = await webLogin(server, warehouse);
    const fixture = await createStockFixture(server, ownerWeb);

    const openShift = async (auth: WebAuth): Promise<string> => {
      const result = await graphql(
        server,
        `
          mutation ($input: OpenShiftInput!) {
            openShift(input: $input) {
              id
            }
          }
        `,
        {
          variables: { input: { openingCash: "0" } },
          headers: auth.headers,
        },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data!.openShift as { id: string }).id;
    };
    const ownerShift = await openShift(ownerWeb);
    const cashierAShift = await openShift(cashierAWeb);
    const cashierBShift = await openShift(cashierBWeb);

    const customer = await graphql(
      server,
      `
        mutation ($input: CustomerInput!) {
          createCustomer(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { name: `Dashboard customer ${randomSuffix()}` } },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(
      customer.body.errors,
      undefined,
      JSON.stringify(customer.body),
    );
    const customerId = (customer.body.data!.createCustomer as { id: string })
      .id;

    const createSale = async (
      auth: WebAuth,
      shiftId: string,
      unitPrice: string,
      extra: Record<string, unknown> = {},
    ): Promise<string> => {
      const result = await graphql(
        server,
        `
          mutation ($input: CreateSaleInput!) {
            createSale(input: $input) {
              sale {
                id
              }
            }
          }
        `,
        {
          variables: {
            input: {
              shiftId,
              items: [
                {
                  productId: fixture.productId,
                  productUnitId: fixture.productUnitId,
                  qty: "1",
                  unitPrice,
                },
              ],
              payments: [
                { method: "CASH", amount: unitPrice, cashReceived: unitPrice },
              ],
              ...extra,
            },
          },
          headers: auth.headers,
        },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data!.createSale as { sale: { id: string } }).sale.id;
    };

    const cashierASale1 = await createSale(cashierAWeb, cashierAShift, "10000");
    const cashierASale2 = await createSale(cashierAWeb, cashierAShift, "20000");
    const cashierAVoided = await createSale(
      cashierAWeb,
      cashierAShift,
      "30000",
      { customerId, payments: [] },
    );
    const cashierBSale = await createSale(cashierBWeb, cashierBShift, "40000");
    const ownerSale = await createSale(ownerWeb, ownerShift, "50000");

    const voided = await graphql(
      server,
      `
        mutation ($id: ID!) {
          voidSale(id: $id, reason: "dashboard scope review") {
            id
            status
          }
        }
      `,
      { variables: { id: cashierAVoided }, headers: ownerWeb.headers },
    );
    assert.equal(voided.body.errors, undefined, JSON.stringify(voided.body));
    assert.equal(
      (voided.body.data!.voidSale as { status: string }).status,
      "VOIDED",
    );

    const dateSeed = Number.parseInt(randomSuffix().slice(0, 8), 16);
    const baseTime =
      Date.UTC(1970, 0, 1) + (dateSeed % 15000) * 24 * 60 * 60 * 1000;
    const saleDates = Array.from({ length: 5 }, (_, index) =>
      new Date(baseTime + index * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10),
    );
    const [cashierADate1, cashierADate2, cashierBDate, ownerDate, voidedDate] =
      saleDates;

    const stampSale = async (id: string, date: string): Promise<void> => {
      const soldAt = `${date}T03:00:00.000Z`;
      await testSql`
        update sales
        set created_at = ${soldAt}::timestamptz,
            updated_at = ${soldAt}::timestamptz
        where id = ${id}`;
    };
    await Promise.all([
      stampSale(cashierASale1, cashierADate1),
      stampSale(cashierASale2, cashierADate2),
      stampSale(cashierBSale, cashierBDate),
      stampSale(ownerSale, ownerDate),
      stampSale(cashierAVoided, voidedDate),
    ]);

    const range = { from: saleDates[0], to: saleDates[4] };
    const dashboardQuery = `
      query ($range: DateRangeInput!) {
        dashboardSummary(range: $range) {
          salesTotal
          cogsTotal
          grossProfit
          marginPercent
          salesSeries { date saleCount total }
          recentSales { id }
          payablesDue { purchaseNo }
        }
      }
    `;
    const dashboardFor = async (auth: WebAuth) => {
      const result = await graphql(server, dashboardQuery, {
        variables: { range },
        headers: auth.headers,
      });
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return result.body.data!.dashboardSummary as {
        salesTotal: string;
        cogsTotal: string | null;
        grossProfit: string | null;
        marginPercent: string | null;
        salesSeries: Array<{ date: string; saleCount: number; total: string }>;
        recentSales: Array<{ id: string }>;
        payablesDue: Array<{ purchaseNo: string }>;
      };
    };

    const cashierADashboard = await dashboardFor(cashierAWeb);
    assert.equal(cashierADashboard.salesTotal, "30000");
    assert.deepEqual(cashierADashboard.salesSeries, [
      { date: cashierADate1, saleCount: 1, total: "10000" },
      { date: cashierADate2, saleCount: 1, total: "20000" },
    ]);
    assert.ok(
      !cashierADashboard.recentSales.some(
        (sale) =>
          sale.id === cashierBSale ||
          sale.id === ownerSale ||
          sale.id === cashierAVoided,
      ),
    );
    assert.equal(cashierADashboard.cogsTotal, null);
    assert.equal(cashierADashboard.grossProfit, null);
    assert.equal(cashierADashboard.marginPercent, null);
    assert.deepEqual(cashierADashboard.payablesDue, []);

    const cashierBDashboard = await dashboardFor(cashierBWeb);
    assert.equal(cashierBDashboard.salesTotal, "40000");
    assert.deepEqual(cashierBDashboard.salesSeries, [
      { date: cashierBDate, saleCount: 1, total: "40000" },
    ]);
    assert.ok(
      !cashierBDashboard.recentSales.some(
        (sale) =>
          sale.id === cashierASale1 ||
          sale.id === cashierASale2 ||
          sale.id === ownerSale ||
          sale.id === cashierAVoided,
      ),
    );

    const allSeries = [
      { date: cashierADate1, saleCount: 1, total: "10000" },
      { date: cashierADate2, saleCount: 1, total: "20000" },
      { date: cashierBDate, saleCount: 1, total: "40000" },
      { date: ownerDate, saleCount: 1, total: "50000" },
    ];
    const ownerDashboard = await dashboardFor(ownerWeb);
    const adminDashboard = await dashboardFor(adminWeb);
    for (const [role, payload] of [
      ["OWNER", ownerDashboard],
      ["ADMIN", adminDashboard],
    ] as const) {
      assert.equal(payload.salesTotal, "120000", `${role} sales total`);
      assert.deepEqual(payload.salesSeries, allSeries, `${role} sales series`);
    }

    const warehouseDashboard = await dashboardFor(warehouseWeb);
    assert.equal(warehouseDashboard.salesTotal, "0");
    assert.deepEqual(warehouseDashboard.salesSeries, []);
    assert.deepEqual(warehouseDashboard.recentSales, []);
    assert.deepEqual(warehouseDashboard.payablesDue, []);

    const salesListFor = async (auth: WebAuth) => {
      const result = await graphql(
        server,
        `
          query ($filter: SaleFilter) {
            sales(filter: $filter, page: { page: 1, pageSize: 50 }) {
              items {
                id
                status
                totalAmount
              }
              pageInfo {
                total
              }
            }
          }
        `,
        {
          variables: {
            filter: { status: "COMPLETED", range },
          },
          headers: auth.headers,
        },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return result.body.data!.sales as {
        items: Array<{ id: string; status: string; totalAmount: string }>;
        pageInfo: { total: number };
      };
    };
    const cashierASales = await salesListFor(cashierAWeb);
    assert.deepEqual(
      cashierASales.items.map((sale) => sale.id).sort(),
      [cashierASale1, cashierASale2].sort(),
    );
    assert.equal(cashierASales.pageInfo.total, 2);
    assert.equal(
      BigInt(cashierADashboard.salesTotal),
      cashierASales.items.reduce(
        (total, sale) => total + BigInt(sale.totalAmount),
        0n,
      ),
    );

    const cashierBSales = await salesListFor(cashierBWeb);
    assert.deepEqual(
      cashierBSales.items.map((sale) => sale.id),
      [cashierBSale],
    );
    assert.equal(
      BigInt(cashierBDashboard.salesTotal),
      cashierBSales.items.reduce(
        (total, sale) => total + BigInt(sale.totalAmount),
        0n,
      ),
    );

    const allCashierASales = await graphql(
      server,
      `
        {
          sales(page: { page: 1, pageSize: 50 }) {
            items {
              id
              status
            }
          }
        }
      `,
      { headers: cashierAWeb.headers },
    );
    assert.equal(
      allCashierASales.body.errors,
      undefined,
      JSON.stringify(allCashierASales.body),
    );
    assert.ok(
      (
        allCashierASales.body.data!.sales as {
          items: Array<{ id: string; status: string }>;
        }
      ).items.some(
        (sale) => sale.id === cashierAVoided && sale.status === "VOIDED",
      ),
    );
  } finally {
    await server.close();
  }
});

test("Android supplier reads are allowed but writes stay denied", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const session = await realNativeSession(
      server,
      warehouse,
      "ANDROID",
      ownerWeb,
    );
    const headers = nativeHeaders(session, "ANDROID");

    const suppliers = await graphql(
      server,
      `
        {
          suppliers {
            items {
              id
              name
            }
          }
        }
      `,
      { headers },
    );
    assert.equal(
      suppliers.body.errors,
      undefined,
      JSON.stringify(suppliers.body),
    );

    const createSupplier = await graphql(
      server,
      `
        mutation ($input: SupplierInput!) {
          createSupplier(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { name: `Android supplier ${randomSuffix()}` } },
        headers,
      },
    );
    assert.equal(errorCode(createSupplier.body), "FORBIDDEN");

    const updateSupplier = await graphql(
      server,
      `
        mutation ($id: ID!, $input: SupplierInput!) {
          updateSupplier(id: $id, input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          id: randomUUID(),
          input: { name: `Android supplier ${randomSuffix()}` },
        },
        headers,
      },
    );
    assert.equal(errorCode(updateSupplier.body), "FORBIDDEN");

    const createPurchase = await graphql(
      server,
      `
        mutation ($input: CreatePurchaseInput!) {
          createPurchase(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: {
            supplierId: randomUUID(),
            items: [
              {
                productId: randomUUID(),
                productUnitId: randomUUID(),
                qty: "1",
                unitCost: "1000",
              },
            ],
          },
        },
        headers,
      },
    );
    assert.equal(errorCode(createPurchase.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});

test("Android opnames can be created and submitted but not reviewed", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const fixture = await createStockFixture(server, ownerWeb);
    const ownerSession = await realNativeSession(
      server,
      owner,
      "ANDROID",
      ownerWeb,
    );
    const adminSession = await realNativeSession(
      server,
      admin,
      "ANDROID",
      ownerWeb,
    );
    const warehouseSession = await realNativeSession(
      server,
      warehouse,
      "ANDROID",
      ownerWeb,
    );
    const warehouseHeaders = nativeHeaders(warehouseSession, "ANDROID");

    const createSubmittedOpname = async (): Promise<string> => {
      const created = await graphql(
        server,
        `
          mutation ($input: CreateOpnameInput!) {
            createOpname(input: $input) {
              id
            }
          }
        `,
        {
          variables: {
            input: {
              clientRequestId: crypto.randomUUID(),
              location: "WAREHOUSE",
              items: [{ productId: fixture.productId, physicalQty: "1" }],
            },
          },
          headers: warehouseHeaders,
        },
      );
      assert.equal(
        created.body.errors,
        undefined,
        JSON.stringify(created.body),
      );
      const id = (created.body.data!.createOpname as { id: string }).id;
      const submitted = await graphql(
        server,
        `
          mutation ($id: ID!) {
            submitOpname(id: $id) {
              id
              status
            }
          }
        `,
        { variables: { id }, headers: warehouseHeaders },
      );
      assert.equal(
        submitted.body.errors,
        undefined,
        JSON.stringify(submitted.body),
      );
      return id;
    };

    for (const session of [ownerSession, adminSession, warehouseSession]) {
      for (const action of ["approveOpname", "rejectOpname"] as const) {
        const id = await createSubmittedOpname();
        const denied = await graphql(
          server,
          `mutation($id:ID!){${action}(id:$id){id}}`,
          {
            variables: { id },
            headers: nativeHeaders(session, "ANDROID"),
          },
        );
        assert.equal(
          errorCode(denied.body),
          "FORBIDDEN",
          `${action}: ${JSON.stringify(denied.body)}`,
        );
      }
    }

    const ownerApproveId = await createSubmittedOpname();
    const approved = await graphql(
      server,
      `
        mutation ($id: ID!) {
          approveOpname(id: $id) {
            id
            status
          }
        }
      `,
      { variables: { id: ownerApproveId }, headers: ownerWeb.headers },
    );
    assert.equal(
      approved.body.errors,
      undefined,
      JSON.stringify(approved.body),
    );
    assert.equal(
      (approved.body.data!.approveOpname as { status: string }).status,
      "APPROVED",
    );

    const adminRejectId = await createSubmittedOpname();
    const rejected = await graphql(
      server,
      `
        mutation ($id: ID!) {
          rejectOpname(id: $id) {
            id
            status
          }
        }
      `,
      { variables: { id: adminRejectId }, headers: adminWeb.headers },
    );
    assert.equal(
      rejected.body.errors,
      undefined,
      JSON.stringify(rejected.body),
    );
    assert.equal(
      (rejected.body.data!.rejectOpname as { status: string }).status,
      "REJECTED",
    );
  } finally {
    await server.close();
  }
});

test("cost fields follow the effective principal", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const warehouseWeb = await webLogin(server, warehouse);
    const cashierWeb = await webLogin(server, cashier);
    const fixture = await createStockFixture(server, ownerWeb);
    await testSql`
      update products set avg_cost = 1234 where id = ${fixture.productId}`;
    await testSql`
      insert into stock_movements (
        product_id, location, qty_change, movement_type, reference_type,
        created_by
      )
      values (
        ${fixture.productId}, 'WAREHOUSE', 5, 'ADJUSTMENT', 'MANUAL',
        ${owner.id}
      )`;

    const costQuery = `
      query ($productId: ID!) {
        products { items { id avgCost } }
        product(id: $productId) { id avgCost }
        catalogSync { products { id avgCost } }
        stockSummary {
          totalValue
          byLocation { value }
        }
      }
    `;
    const sortQuery = `
      {
        products(sort: { field: "avgCost", direction: ASC }) {
          items { id }
        }
      }
    `;

    const webCases = [
      ["OWNER", ownerWeb, true],
      ["ADMIN", adminWeb, true],
      ["WAREHOUSE", warehouseWeb, true],
      ["CASHIER", cashierWeb, false],
    ] as const;
    for (const [role, auth, canReadCost] of webCases) {
      const result = await graphql(server, costQuery, {
        variables: { productId: fixture.productId },
        headers: auth.headers,
      });
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      const data = result.body.data as {
        products: { items: Array<{ id: string; avgCost: string | null }> };
        product: { id: string; avgCost: string | null };
        catalogSync: {
          products: Array<{ id: string; avgCost: string | null }>;
        };
        stockSummary: {
          totalValue: string | null;
          byLocation: Array<{ value: string | null }>;
        };
      };
      const expected = canReadCost ? "1234" : null;
      assert.equal(data.product.avgCost, expected, `${role} product`);
      assert.equal(
        data.products.items.find((item) => item.id === fixture.productId)
          ?.avgCost,
        expected,
        `${role} products`,
      );
      assert.equal(
        data.catalogSync.products.find((item) => item.id === fixture.productId)
          ?.avgCost,
        expected,
        `${role} catalogSync`,
      );
      if (canReadCost) {
        assert.notEqual(
          data.stockSummary.totalValue,
          null,
          `${role} stock value`,
        );
        assert.ok(
          data.stockSummary.byLocation.every(
            (location) => location.value !== null,
          ),
          `${role} location value`,
        );
      } else {
        assert.equal(data.stockSummary.totalValue, null, `${role} stock value`);
        assert.ok(
          data.stockSummary.byLocation.every(
            (location) => location.value === null,
          ),
          `${role} location value`,
        );
      }

      const sorted = await graphql(server, sortQuery, {
        headers: auth.headers,
      });
      if (canReadCost) {
        assert.equal(
          sorted.body.errors,
          undefined,
          `${role}: ${JSON.stringify(sorted.body.errors)}`,
        );
      } else {
        assert.equal(errorCode(sorted.body), "FORBIDDEN", role);
      }
    }

    const tauriSession = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );
    const terminalCostQuery = `
      query ($productId: ID!) {
        products { items { id avgCost } }
        product(id: $productId) { id avgCost }
        catalogSync { products { id avgCost } }
      }
    `;
    const tauriTerminal = await graphql(server, terminalCostQuery, {
      variables: { productId: fixture.productId },
      headers: nativeHeaders(tauriSession, "TAURI"),
    });
    assert.equal(
      tauriTerminal.body.errors,
      undefined,
      JSON.stringify(tauriTerminal.body),
    );
    const terminalData = tauriTerminal.body.data as {
      product: { avgCost: string | null };
      products: { items: Array<{ id: string; avgCost: string | null }> };
      catalogSync: { products: Array<{ id: string; avgCost: string | null }> };
    };
    assert.equal(terminalData.product.avgCost, null);
    assert.equal(
      terminalData.products.items.find((item) => item.id === fixture.productId)
        ?.avgCost,
      null,
    );
    assert.equal(
      terminalData.catalogSync.products.find(
        (item) => item.id === fixture.productId,
      )?.avgCost,
      null,
    );

    const tauriActing = await graphql(server, costQuery, {
      variables: { productId: fixture.productId },
      headers: nativeHeaders(tauriSession, "TAURI", owner.id),
    });
    assert.equal(
      tauriActing.body.errors,
      undefined,
      JSON.stringify(tauriActing.body),
    );
    const actingData = tauriActing.body.data as {
      product: { avgCost: string | null };
      stockSummary: { totalValue: string | null };
    };
    assert.equal(actingData.product.avgCost, "1234");
    assert.notEqual(actingData.stockSummary.totalValue, null);

    const androidSessions = await Promise.all([
      realNativeSession(server, owner, "ANDROID", ownerWeb),
      realNativeSession(server, admin, "ANDROID", ownerWeb),
      realNativeSession(server, warehouse, "ANDROID", ownerWeb),
    ]);
    for (const session of androidSessions) {
      const result = await graphql(server, costQuery, {
        variables: { productId: fixture.productId },
        headers: nativeHeaders(session, "ANDROID"),
      });
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      const data = result.body.data as {
        product: { avgCost: string | null };
        stockSummary: { totalValue: string | null };
      };
      assert.equal(data.product.avgCost, "1234");
      assert.notEqual(data.stockSummary.totalValue, null);
    }
  } finally {
    await server.close();
  }
});

test("CASHIER cannot read transfer or opname documents", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const warehouseWeb = await webLogin(server, warehouse);
    const cashierWeb = await webLogin(server, cashier);
    const fixture = await createStockFixture(server, ownerWeb);

    const transfer = await graphql(
      server,
      `
        mutation ($input: CreateTransferInput!) {
          createTransfer(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            fromLocation: "WAREHOUSE",
            toLocation: "STORE",
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "1",
              },
            ],
          },
        },
        headers: warehouseWeb.headers,
      },
    );
    assert.equal(
      transfer.body.errors,
      undefined,
      JSON.stringify(transfer.body),
    );
    const transferId = (transfer.body.data!.createTransfer as { id: string })
      .id;

    const opname = await graphql(
      server,
      `
        mutation ($input: CreateOpnameInput!) {
          createOpname(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "STORE",
            items: [{ productId: fixture.productId, physicalQty: "5" }],
          },
        },
        headers: warehouseWeb.headers,
      },
    );
    assert.equal(opname.body.errors, undefined, JSON.stringify(opname.body));
    const opnameId = (opname.body.data!.createOpname as { id: string }).id;

    const dashboardQuery = `
      {
        dashboardSummary {
          asOf
          salesTotal
          cogsTotal
          grossProfit
          marginPercent
          salesSeries { date saleCount total }
          stockStatus { ok low out }
          lowStock { productId }
          payablesDue { purchaseNo }
          recentSales { id }
          pendingTransfers { id }
          pendingOpnames { id }
        }
      }
    `;
    for (const [role, auth] of [
      ["OWNER", ownerWeb],
      ["ADMIN", adminWeb],
      ["WAREHOUSE", warehouseWeb],
      ["CASHIER", cashierWeb],
    ] as const) {
      const result = await graphql(server, dashboardQuery, {
        headers: auth.headers,
      });
      assert.equal(
        result.body.errors,
        undefined,
        `${role}: ${JSON.stringify(result.body.errors)}`,
      );
      const dashboard = result.body.data!.dashboardSummary as {
        asOf: string;
        salesTotal: string;
        cogsTotal: string | null;
        grossProfit: string | null;
        marginPercent: string | null;
        salesSeries: unknown[];
        stockStatus: { ok: number; low: number; out: number };
        lowStock: unknown[];
        payablesDue: unknown[];
        recentSales: unknown[];
        pendingTransfers: Array<{ id: string }>;
        pendingOpnames: Array<{ id: string }>;
      };
      assert.equal(typeof dashboard.asOf, "string", `${role} asOf`);
      assert.equal(typeof dashboard.salesTotal, "string", `${role} salesTotal`);
      assert.ok(Array.isArray(dashboard.salesSeries), `${role} salesSeries`);
      assert.ok(Array.isArray(dashboard.lowStock), `${role} lowStock`);
      assert.ok(Array.isArray(dashboard.payablesDue), `${role} payablesDue`);
      assert.ok(Array.isArray(dashboard.recentSales), `${role} recentSales`);
      assert.ok(
        Number.isInteger(dashboard.stockStatus.ok) &&
          Number.isInteger(dashboard.stockStatus.low) &&
          Number.isInteger(dashboard.stockStatus.out),
        `${role} stockStatus`,
      );
      if (role === "CASHIER") {
        assert.deepEqual(
          dashboard.pendingTransfers,
          [],
          `${role} pending transfers`,
        );
        assert.deepEqual(
          dashboard.pendingOpnames,
          [],
          `${role} pending opnames`,
        );
      } else {
        assert.ok(
          dashboard.pendingTransfers.some((item) => item.id === transferId),
          `${role} pending transfers`,
        );
        assert.ok(
          dashboard.pendingOpnames.some((item) => item.id === opnameId),
          `${role} pending opnames`,
        );
      }
    }

    const documentsQuery = `
      query ($transferId: ID!, $opnameId: ID!) {
        transfers { items { id } }
        transfer(id: $transferId) { id }
        opnames { items { id } }
        opname(id: $opnameId) { id }
      }
    `;
    const variables = { transferId, opnameId };

    const allowed = [
      ["OWNER", ownerWeb],
      ["ADMIN", adminWeb],
      ["WAREHOUSE", warehouseWeb],
    ] as const;
    for (const [role, auth] of allowed) {
      const result = await graphql(server, documentsQuery, {
        variables,
        headers: auth.headers,
      });
      assert.equal(
        result.body.errors,
        undefined,
        `${role}: ${JSON.stringify(result.body.errors)}`,
      );
      const data = result.body.data as {
        transfers: { items: Array<{ id: string }> };
        transfer: { id: string };
        opnames: { items: Array<{ id: string }> };
        opname: { id: string };
      };
      assert.ok(
        data.transfers.items.some((item) => item.id === transferId),
        role,
      );
      assert.equal(data.transfer.id, transferId, role);
      assert.ok(
        data.opnames.items.some((item) => item.id === opnameId),
        role,
      );
      assert.equal(data.opname.id, opnameId, role);
    }

    const denied = await graphql(server, documentsQuery, {
      variables,
      headers: cashierWeb.headers,
    });
    assert.equal(errorCode(denied.body), "FORBIDDEN");

    const stockReads = await graphql(
      server,
      `
        {
          stockBalances {
            items {
              productId
            }
          }
          stockMovements {
            items {
              id
            }
          }
          lowStockProducts {
            productId
          }
          stockSummary {
            okCount
          }
        }
      `,
      { headers: cashierWeb.headers },
    );
    assert.equal(
      stockReads.body.errors,
      undefined,
      JSON.stringify(stockReads.body),
    );
  } finally {
    await server.close();
  }
});

test("cashier sales keep unit cost snapshots while profit fields stay hidden", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const cashierWeb = await webLogin(server, cashier);
    const fixture = await createStockFixture(server, ownerWeb);
    await testSql`
      update products set avg_cost = 4321 where id = ${fixture.productId}`;
    await testSql`
      insert into stock_movements (
        product_id, location, qty_change, movement_type, reference_type,
        created_by
      )
      values (
        ${fixture.productId}, 'STORE', 10, 'ADJUSTMENT', 'MANUAL',
        ${owner.id}
      )`;

    const shiftOpen = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { openingCash: "0" } },
        headers: cashierWeb.headers,
      },
    );
    assert.equal(
      shiftOpen.body.errors,
      undefined,
      JSON.stringify(shiftOpen.body),
    );
    const shiftId = (shiftOpen.body.data!.openShift as { id: string }).id;
    const sale = await graphql(
      server,
      `
        mutation ($input: CreateSaleInput!) {
          createSale(input: $input) {
            sale {
              id
            }
          }
        }
      `,
      {
        variables: {
          input: {
            shiftId,
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "2",
                unitPrice: "10000",
              },
            ],
            payments: [
              { method: "CASH", amount: "20000", cashReceived: "20000" },
            ],
          },
        },
        headers: cashierWeb.headers,
      },
    );
    assert.equal(sale.body.errors, undefined, JSON.stringify(sale.body));
    const saleId = (sale.body.data!.createSale as { sale: { id: string } }).sale
      .id;
    const [snapshot] = await testSql`
      select unit_cost from sale_items where sale_id = ${saleId}`;
    assert.equal(String(snapshot.unit_cost), "4321");

    const dashboardQuery = `
      {
        dashboardSummary {
          salesTotal
          cogsTotal
          grossProfit
          marginPercent
          salesSeries { saleCount }
          recentSales { id }
        }
      }
    `;
    const cashierDashboard = await graphql(server, dashboardQuery, {
      headers: cashierWeb.headers,
    });
    assert.equal(
      cashierDashboard.body.errors,
      undefined,
      JSON.stringify(cashierDashboard.body),
    );
    const cashierSummary = cashierDashboard.body.data!.dashboardSummary as {
      salesTotal: string;
      cogsTotal: string | null;
      grossProfit: string | null;
      marginPercent: string | null;
      salesSeries: unknown[];
      recentSales: Array<{ id: string }>;
    };
    assert.notEqual(cashierSummary.salesTotal, "0");
    assert.equal(cashierSummary.cogsTotal, null);
    assert.equal(cashierSummary.grossProfit, null);
    assert.equal(cashierSummary.marginPercent, null);
    assert.ok(cashierSummary.salesSeries.length > 0);
    assert.ok(cashierSummary.recentSales.some((item) => item.id === saleId));

    const ownerDashboard = await graphql(server, dashboardQuery, {
      headers: ownerWeb.headers,
    });
    assert.equal(
      ownerDashboard.body.errors,
      undefined,
      JSON.stringify(ownerDashboard.body),
    );
    const ownerSummary = ownerDashboard.body.data!.dashboardSummary as {
      cogsTotal: string | null;
      grossProfit: string | null;
      marginPercent: string | null;
    };
    assert.notEqual(ownerSummary.cogsTotal, null);
    assert.notEqual(ownerSummary.grossProfit, null);
    assert.notEqual(ownerSummary.marginPercent, null);
  } finally {
    await server.close();
  }
});

test("catalogSync filters suppliers by the effective principal", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const warehouseWeb = await webLogin(server, warehouse);
    const cashierWeb = await webLogin(server, cashier);
    const fixture = await createStockFixture(server, ownerWeb);

    const query = `
      {
        catalogSync {
          products { id }
          categories { id }
          suppliers { id name phone address notes }
          tombstones { entityId }
        }
      }
    `;

    for (const auth of [ownerWeb, adminWeb, warehouseWeb]) {
      const result = await graphql(server, query, { headers: auth.headers });
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      const payload = result.body.data!.catalogSync as {
        products: unknown[];
        categories: unknown[];
        suppliers: Array<{ id: string }>;
        tombstones: unknown[];
      };
      assert.ok(payload.products.length > 0);
      assert.ok(payload.categories.length > 0);
      assert.ok(
        payload.suppliers.some(
          (supplier) => supplier.id === fixture.supplierId,
        ),
      );
      assert.deepEqual(payload.tombstones, []);
    }

    const cashierResult = await graphql(server, query, {
      headers: cashierWeb.headers,
    });
    assert.equal(
      cashierResult.body.errors,
      undefined,
      JSON.stringify(cashierResult.body),
    );
    const cashierPayload = cashierResult.body.data!.catalogSync as {
      products: unknown[];
      categories: unknown[];
      suppliers: unknown[];
      tombstones: unknown[];
    };
    assert.ok(cashierPayload.products.length > 0);
    assert.ok(cashierPayload.categories.length > 0);
    assert.deepEqual(cashierPayload.suppliers, []);
    assert.deepEqual(cashierPayload.tombstones, []);

    const tauriSession = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );
    const tauriTerminal = await graphql(server, query, {
      headers: nativeHeaders(tauriSession, "TAURI"),
    });
    assert.equal(
      tauriTerminal.body.errors,
      undefined,
      JSON.stringify(tauriTerminal.body),
    );
    const terminalPayload = tauriTerminal.body.data!.catalogSync as {
      products: unknown[];
      categories: unknown[];
      suppliers: unknown[];
      tombstones: unknown[];
    };
    assert.ok(terminalPayload.products.length > 0);
    assert.ok(terminalPayload.categories.length > 0);
    assert.deepEqual(terminalPayload.suppliers, []);
    assert.deepEqual(terminalPayload.tombstones, []);

    const tauriActing = await graphql(server, query, {
      headers: nativeHeaders(tauriSession, "TAURI", owner.id),
    });
    assert.equal(
      tauriActing.body.errors,
      undefined,
      JSON.stringify(tauriActing.body),
    );
    const actingPayload = tauriActing.body.data!.catalogSync as {
      suppliers: Array<{ id: string }>;
    };
    assert.ok(
      actingPayload.suppliers.some(
        (supplier) => supplier.id === fixture.supplierId,
      ),
    );

    const androidWarehouse = await realNativeSession(
      server,
      warehouse,
      "ANDROID",
      ownerWeb,
    );
    const androidResult = await graphql(server, query, {
      headers: nativeHeaders(androidWarehouse, "ANDROID"),
    });
    assert.equal(
      androidResult.body.errors,
      undefined,
      JSON.stringify(androidResult.body),
    );
    const androidPayload = androidResult.body.data!.catalogSync as {
      suppliers: Array<{ id: string }>;
    };
    assert.ok(
      androidPayload.suppliers.some(
        (supplier) => supplier.id === fixture.supplierId,
      ),
    );
  } finally {
    await server.close();
  }
});

test("Android offline upgrade and opname update are denied", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const sessions = await Promise.all([
      realNativeSession(server, owner, "ANDROID", ownerWeb),
      realNativeSession(server, admin, "ANDROID", ownerWeb),
      realNativeSession(server, warehouse, "ANDROID", ownerWeb),
    ]);

    for (const session of sessions) {
      const upgrade = await graphql(
        server,
        `
          mutation ($input: UpgradeOfflineSessionInput!) {
            upgradeOfflineSession(input: $input) {
              accessToken
            }
          }
        `,
        {
          variables: {
            input: { username: "none", password: "none" },
          },
          headers: nativeHeaders(session, "ANDROID"),
        },
      );
      assert.equal(errorCode(upgrade.body), "FORBIDDEN");

      const update = await graphql(
        server,
        `
          mutation ($id: ID!, $input: UpdateOpnameInput!) {
            updateOpname(id: $id, input: $input) {
              id
            }
          }
        `,
        {
          variables: {
            id: randomUUID(),
            input: {
              items: [{ productId: randomUUID(), physicalQty: "1" }],
            },
          },
          headers: nativeHeaders(session, "ANDROID"),
        },
      );
      assert.equal(errorCode(update.body), "FORBIDDEN");
    }
  } finally {
    await server.close();
  }
});

test("Android device platform wins over the client platform header", async () => {
  const owner = await createUser("OWNER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const session = await realNativeSession(server, owner, "ANDROID", ownerWeb);
    const baseHeaders = nativeHeaders(session, "ANDROID");
    const webSpoofHeaders = {
      ...baseHeaders,
      "x-client-platform": "WEB",
    };
    const noHeaderHeaders: Record<string, string> = { ...baseHeaders };
    delete noHeaderHeaders["x-client-platform"];

    for (const headers of [webSpoofHeaders, noHeaderHeaders]) {
      const dashboard = await graphql(
        server,
        `
          {
            dashboardSummary {
              salesTotal
              cogsTotal
              grossProfit
              marginPercent
              stockStatus {
                ok
                low
                out
              }
            }
          }
        `,
        { headers },
      );
      assert.equal(
        dashboard.body.errors,
        undefined,
        JSON.stringify(dashboard.body),
      );
      const summary = dashboard.body.data!.dashboardSummary as {
        salesTotal: string;
        cogsTotal: string | null;
        grossProfit: string | null;
        marginPercent: string | null;
        stockStatus: { ok: number; low: number; out: number };
      };
      assert.equal(summary.salesTotal, "0");
      assert.equal(summary.cogsTotal, null);
      assert.equal(summary.grossProfit, null);
      assert.equal(summary.marginPercent, null);
      assert.ok(
        summary.stockStatus.ok +
          summary.stockStatus.low +
          summary.stockStatus.out >
          0,
      );

      const sale = await graphql(
        server,
        `
          mutation ($input: CreateSaleInput!) {
            createSale(input: $input) {
              sale {
                id
              }
            }
          }
        `,
        {
          variables: {
            input: { shiftId: randomUUID(), items: [], payments: [] },
          },
          headers,
        },
      );
      assert.equal(errorCode(sale.body), "FORBIDDEN");
    }
  } finally {
    await server.close();
  }
});

test("Android CASHIER native login is rejected without issuing tokens", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const tauriAdmin = await createUser("ADMIN");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const androidOwner = await realNativeSession(
      server,
      owner,
      "ANDROID",
      ownerWeb,
    );
    const androidAdmin = await realNativeSession(
      server,
      admin,
      "ANDROID",
      ownerWeb,
    );
    const androidWarehouse = await realNativeSession(
      server,
      warehouse,
      "ANDROID",
      ownerWeb,
    );
    for (const session of [androidOwner, androidAdmin, androidWarehouse]) {
      assert.ok(session.accessToken.length > 0);
    }

    await testSql`
      update users set role = 'CASHIER' where id = ${warehouse.id}`;
    const [before] = await testSql`
      select count(*)::int as total from refresh_tokens
      where device_id = ${androidWarehouse.deviceId}`;

    const denied = await nativeLoginAttempt(
      server,
      androidWarehouse,
      warehouse,
      "ANDROID",
    );
    assert.equal(errorCode(denied.body), "FORBIDDEN");
    assert.equal(denied.body.data, null);
    assert.equal(denied.body.errors?.[0]?.message, "Login tidak diizinkan.");
    assert.ok(!denied.body.errors?.[0]?.message.includes(warehouse.username));

    const [after] = await testSql`
      select count(*)::int as total from refresh_tokens
      where device_id = ${androidWarehouse.deviceId}`;
    assert.equal(after.total, before.total);

    const [audit] = await testSql`
      select count(*)::int as total from audit_events
      where actor_user_id = ${warehouse.id}
        and event_type = 'AUTH_LOGIN_FAILED'
        and metadata->>'reason' = 'PLATFORM_ROLE_FORBIDDEN'`;
    assert.equal(audit.total, 1);

    const tauriSession = await realNativeSession(
      server,
      tauriAdmin,
      "TAURI",
      ownerWeb,
    );
    await testSql`
      update users set role = 'CASHIER' where id = ${tauriAdmin.id}`;
    const tauriLogin = await nativeLoginAttempt(
      server,
      tauriSession,
      tauriAdmin,
      "TAURI",
    );
    assert.equal(
      tauriLogin.body.errors,
      undefined,
      JSON.stringify(tauriLogin.body),
    );
    const tauriPayload = tauriLogin.body.data!.login as {
      accessToken: string;
      user: { role: string };
    };
    assert.ok(tauriPayload.accessToken.length > 0);
    assert.equal(tauriPayload.user.role, "CASHIER");
  } finally {
    await server.close();
  }
});

test("TAURI acting identity cannot escalate beyond the token subject", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const cashier = await createUser("CASHIER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const ownerDevice = await realNativeSession(
      server,
      owner,
      "TAURI",
      ownerWeb,
    );
    const cashierSession = await rawTauriSession(server, cashier);
    const ownerHeader = nativeHeaders(cashierSession, "TAURI", owner.id);
    const [beforeOwnerShifts] = await testSql`
      select count(*)::int as total from cashier_shifts where user_id = ${owner.id}`;

    const createOwnerShift = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
            userId
          }
        }
      `,
      {
        variables: {
          input: { userId: owner.id, openingCash: "0" },
        },
        headers: ownerHeader,
      },
    );
    assert.equal(errorCode(createOwnerShift.body), "FORBIDDEN");

    const bootstrapOwnerShift = await graphql(
      server,
      `
        mutation ($input: OpenShiftInput!) {
          openShift(input: $input) {
            id
            userId
          }
        }
      `,
      {
        variables: { input: { openingCash: "0" } },
        headers: ownerHeader,
      },
    );
    assert.equal(errorCode(bootstrapOwnerShift.body), "FORBIDDEN");

    const payables = await graphql(
      server,
      `
        {
          payables {
            items {
              purchaseNo
            }
          }
        }
      `,
      { headers: ownerHeader },
    );
    assert.equal(errorCode(payables.body), "FORBIDDEN");

    const products = await graphql(
      server,
      `
        {
          products {
            items {
              id
              avgCost
            }
          }
        }
      `,
      { headers: ownerHeader },
    );
    assert.equal(errorCode(products.body), "FORBIDDEN");

    const catalog = await graphql(
      server,
      `
        {
          catalogSync {
            suppliers {
              id
            }
          }
        }
      `,
      { headers: ownerHeader },
    );
    assert.equal(errorCode(catalog.body), "FORBIDDEN");

    const [afterOwnerShifts] = await testSql`
      select count(*)::int as total from cashier_shifts where user_id = ${owner.id}`;
    assert.equal(afterOwnerShifts.total, beforeOwnerShifts.total);

    const secondCashierDevice = await rawTauriSession(server, cashier);
    await testSql`
      insert into cashier_shifts (
        user_id, device_id, status, opening_cash
      )
      values (${owner.id}, ${secondCashierDevice.deviceId}, 'OPEN', 0)`;
    const boundOwnerHeader = nativeHeaders(
      secondCashierDevice,
      "TAURI",
      owner.id,
    );
    const boundPayables = await graphql(
      server,
      `
        {
          payables {
            items {
              purchaseNo
            }
          }
        }
      `,
      { headers: boundOwnerHeader },
    );
    assert.equal(errorCode(boundPayables.body), "FORBIDDEN");
    const boundProducts = await graphql(
      server,
      `
        {
          products {
            items {
              id
              avgCost
            }
          }
        }
      `,
      { headers: boundOwnerHeader },
    );
    assert.equal(errorCode(boundProducts.body), "FORBIDDEN");

    const warehouseSession = await rawTauriSession(server, warehouse);
    const warehouseAsCashier = await graphql(
      server,
      `
        {
          me {
            id
            role
          }
        }
      `,
      {
        headers: nativeHeaders(warehouseSession, "TAURI", cashier.id),
      },
    );
    assert.equal(errorCode(warehouseAsCashier.body), "FORBIDDEN");

    const adminSession = await realNativeSession(
      server,
      admin,
      "TAURI",
      ownerWeb,
    );
    const adminAsOwner = await graphql(
      server,
      `
        {
          me {
            id
            role
          }
        }
      `,
      {
        headers: nativeHeaders(adminSession, "TAURI", owner.id),
      },
    );
    assert.equal(errorCode(adminAsOwner.body), "FORBIDDEN");

    const nonEnrollingOwner = await createUser("OWNER");
    const nonEnrollingLogin = await nativeLoginAttempt(
      server,
      ownerDevice,
      nonEnrollingOwner,
      "TAURI",
    );
    assert.equal(errorCode(nonEnrollingLogin.body), "FORBIDDEN");
    assert.equal(nonEnrollingLogin.body.data, null);

    const ownerAsCashier = await graphql(
      server,
      `
        {
          me {
            id
            role
          }
        }
      `,
      {
        headers: nativeHeaders(ownerDevice, "TAURI", cashier.id),
      },
    );
    assert.equal(
      ownerAsCashier.body.errors,
      undefined,
      JSON.stringify(ownerAsCashier.body),
    );
    assert.deepEqual(ownerAsCashier.body.data?.me as unknown, {
      id: cashier.id,
      role: "CASHIER",
    });

    const adminAsCashier = await graphql(
      server,
      `
        {
          me {
            id
            role
          }
        }
      `,
      {
        headers: nativeHeaders(adminSession, "TAURI", cashier.id),
      },
    );
    assert.equal(
      adminAsCashier.body.errors,
      undefined,
      JSON.stringify(adminAsCashier.body),
    );
    assert.deepEqual(adminAsCashier.body.data?.me as unknown, {
      id: cashier.id,
      role: "CASHIER",
    });

    const cashierWeb = await webLogin(server, cashier);
    const webHeaderIgnored = await graphql(
      server,
      `
        {
          payables {
            items {
              purchaseNo
            }
          }
        }
      `,
      {
        headers: {
          ...cashierWeb.headers,
          "x-acting-user-id": owner.id,
        },
      },
    );
    assert.equal(errorCode(webHeaderIgnored.body), "FORBIDDEN");

    const warehouseAndroid = await realNativeSession(
      server,
      warehouse,
      "ANDROID",
      ownerWeb,
    );
    const androidHeaderIgnored = await graphql(
      server,
      `
        {
          payables {
            items {
              purchaseNo
            }
          }
        }
      `,
      {
        headers: nativeHeaders(warehouseAndroid, "ANDROID", owner.id),
      },
    );
    assert.equal(errorCode(androidHeaderIgnored.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});

test("CASHIER shift queries expose only its own shifts", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const otherCashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const cashierWeb = await webLogin(server, cashier);
    const otherCashierWeb = await webLogin(server, otherCashier);

    const openShift = async (auth: WebAuth): Promise<string> => {
      const result = await graphql(
        server,
        `
          mutation ($input: OpenShiftInput!) {
            openShift(input: $input) {
              id
              userId
            }
          }
        `,
        {
          variables: { input: { openingCash: "12345" } },
          headers: auth.headers,
        },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data!.openShift as { id: string }).id;
    };
    const ownerShiftId = await openShift(ownerWeb);
    const cashierShiftId = await openShift(cashierWeb);
    const otherShiftId = await openShift(otherCashierWeb);

    const list = await graphql(
      server,
      `
        {
          shifts {
            items {
              id
              userId
              openingCash
              expectedCash
              actualCash
            }
          }
        }
      `,
      { headers: cashierWeb.headers },
    );
    assert.equal(list.body.errors, undefined, JSON.stringify(list.body));
    const shifts = (
      list.body.data!.shifts as {
        items: Array<{
          id: string;
          userId: string;
          openingCash: string;
          expectedCash: string | null;
          actualCash: string | null;
        }>;
      }
    ).items;
    assert.ok(shifts.length > 0);
    assert.ok(shifts.every((shift) => shift.userId === cashier.id));
    assert.deepEqual(
      shifts.map((shift) => shift.id),
      [cashierShiftId],
    );

    const own = await graphql(
      server,
      `
        query ($id: ID!) {
          shift(id: $id) {
            id
            userId
            openingCash
          }
        }
      `,
      { variables: { id: cashierShiftId }, headers: cashierWeb.headers },
    );
    assert.equal(own.body.errors, undefined, JSON.stringify(own.body));

    const ownerShift = await graphql(
      server,
      `
        query ($id: ID!) {
          shift(id: $id) {
            id
            userId
            openingCash
          }
        }
      `,
      { variables: { id: ownerShiftId }, headers: cashierWeb.headers },
    );
    assert.equal(errorCode(ownerShift.body), "NOT_FOUND");

    const otherShift = await graphql(
      server,
      `
        query ($id: ID!) {
          shift(id: $id) {
            id
            userId
            openingCash
          }
        }
      `,
      { variables: { id: otherShiftId }, headers: cashierWeb.headers },
    );
    assert.equal(errorCode(otherShift.body), "NOT_FOUND");

    const ownerList = await graphql(
      server,
      `
        {
          shifts {
            items {
              id
              userId
            }
          }
        }
      `,
      { headers: ownerWeb.headers },
    );
    assert.equal(
      ownerList.body.errors,
      undefined,
      JSON.stringify(ownerList.body),
    );
    const ownerShifts = (
      ownerList.body.data!.shifts as {
        items: Array<{ id: string; userId: string }>;
      }
    ).items;
    assert.ok(
      ownerShifts.some((shift) => shift.id === ownerShiftId) &&
        ownerShifts.some((shift) => shift.id === cashierShiftId) &&
        ownerShifts.some((shift) => shift.id === otherShiftId),
    );
  } finally {
    await server.close();
  }
});

test("password reset invalidates native access, refresh, offline, and web tokens", async () => {
  const owner = await createUser("OWNER");
  const target = await createUser("ADMIN");
  const other = await createUser("ADMIN");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const targetWeb = await webLogin(server, target);
    const targetSession = await realNativeSession(
      server,
      target,
      "TAURI",
      ownerWeb,
    );
    const otherSession = await realNativeSession(
      server,
      other,
      "TAURI",
      ownerWeb,
    );
    assert.ok(targetSession.offlineToken);

    const syncShiftId = randomUUID();
    const openedAtClient = new Date();
    await testSql`
      insert into cashier_shifts (
        id, user_id, device_id, status, opening_cash, source, opened_at_client
      )
      values (
        ${syncShiftId}, ${target.id}, ${targetSession.deviceId}, 'OPEN', 0,
        'OFFLINE', ${openedAtClient.toISOString()}::timestamptz
      )`;

    const beforeAccess = await graphql(
      server,
      `
        {
          me {
            id
          }
        }
      `,
      {
        headers: {
          authorization: `Bearer ${targetSession.accessToken}`,
          "x-client-platform": "TAURI",
          "x-acting-user-id": target.id,
        },
      },
    );
    assert.equal(beforeAccess.body.errors, undefined);

    const reset = await graphql(
      server,
      `
        mutation ($id: ID!) {
          resetUserPassword(id: $id) {
            user {
              id
            }
            temporaryPassword
          }
        }
      `,
      { variables: { id: target.id }, headers: ownerWeb.headers },
    );
    assert.equal(reset.body.errors, undefined, JSON.stringify(reset.body));
    const temporaryPassword = (
      reset.body.data!.resetUserPassword as { temporaryPassword: string }
    ).temporaryPassword;

    const oldAccess = await graphql(
      server,
      `
        {
          me {
            id
          }
        }
      `,
      {
        headers: {
          authorization: `Bearer ${targetSession.accessToken}`,
          "x-client-platform": "TAURI",
          "x-acting-user-id": target.id,
        },
      },
    );
    assert.equal(errorCode(oldAccess.body), "UNAUTHENTICATED");

    const oldRefresh = await nativeRefreshAttempt(
      server,
      targetSession,
      targetSession.refreshToken,
    );
    assert.equal(errorCode(oldRefresh.body), "UNAUTHENTICATED");

    const oldOffline = await offlineUpgradeAttempt(
      server,
      targetSession,
      targetSession.offlineToken!,
      target.username,
      temporaryPassword,
    );
    assert.equal(errorCode(oldOffline.body), "OFFLINE_TOKEN_EXPIRED");

    const orderBase: Record<string, unknown> = {
      clientOrderId: randomUUID(),
      clientSeq: "1",
      clientCreatedAt: openedAtClient.toISOString(),
      shiftId: syncShiftId,
      items: [
        {
          productId: randomUUID(),
          productUnitId: randomUUID(),
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
      signature: "",
    };
    const signingObject: Record<string, unknown> = {
      ...orderBase,
      userId: target.id,
    };
    delete signingObject.signature;
    orderBase.signature = `v1:${targetSession.keyId}:${cryptoSign(
      null,
      Buffer.from(canonicalJson(signingObject), "utf8"),
      targetSession.privateKey,
    ).toString("base64url")}`;
    const batchBase = {
      clientBatchId: randomUUID(),
      shifts: [],
      orders: [orderBase],
    };
    const batchHash = sha256Hex(canonicalJson(batchBase));
    const syncNonce = await nonceFor(
      server,
      targetSession.deviceId,
      targetSession.keyId,
    );
    const sync = await graphql(
      server,
      `
        mutation ($input: SyncOfflineBatchInput!) {
          syncOfflineBatch(input: $input) {
            orders {
              clientId
              status
              code
            }
          }
        }
      `,
      {
        variables: { input: { ...batchBase, batchHash } },
        headers: {
          "x-client-platform": "TAURI",
          "x-device-id": targetSession.deviceId,
          "x-device-key-id": targetSession.keyId,
          "x-offline-token": targetSession.offlineToken!,
          ...signedDeviceHeaders({
            deviceId: targetSession.deviceId,
            keyId: targetSession.keyId,
            privateKey: targetSession.privateKey,
            operation: "syncOfflineBatch",
            payload: batchHash,
            nonce: syncNonce,
          }),
        },
      },
    );
    assert.equal(sync.body.errors, undefined, JSON.stringify(sync.body));
    const syncOrder = (
      sync.body.data!.syncOfflineBatch as {
        orders: Array<{ status: string; code: string | null }>;
      }
    ).orders[0];
    assert.equal(syncOrder?.status, "REJECTED");
    assert.equal(syncOrder?.code, "UNAUTHENTICATED");

    const oldWeb = await graphql(
      server,
      `
        {
          me {
            id
          }
        }
      `,
      {
        headers: targetWeb.headers,
      },
    );
    assert.equal(errorCode(oldWeb.body), "UNAUTHENTICATED");

    const otherAccess = await graphql(
      server,
      `
        {
          me {
            id
          }
        }
      `,
      {
        headers: {
          authorization: `Bearer ${otherSession.accessToken}`,
          "x-client-platform": "TAURI",
          "x-acting-user-id": other.id,
        },
      },
    );
    assert.equal(otherAccess.body.errors, undefined);

    const targetAfter = { ...target, password: temporaryPassword };
    const relogin = await nativeLoginAttempt(
      server,
      targetSession,
      targetAfter,
      "TAURI",
    );
    assert.equal(relogin.body.errors, undefined, JSON.stringify(relogin.body));
    const newAccessToken = (relogin.body.data!.login as { accessToken: string })
      .accessToken;
    const newAccess = await graphql(
      server,
      `
        {
          me {
            id
          }
        }
      `,
      {
        headers: {
          authorization: `Bearer ${newAccessToken}`,
          "x-client-platform": "TAURI",
          "x-acting-user-id": target.id,
        },
      },
    );
    assert.equal(newAccess.body.errors, undefined);

    const [refreshRows] = await testSql`
      select count(*)::int as total from refresh_tokens
      where user_id = ${target.id} and revoked_at is null`;
    assert.equal(refreshRows.total, 1);
    const [offlineRows] = await testSql`
      select count(*)::int as total from offline_tokens
      where issued_to_user_id = ${target.id} and revoked_at is null`;
    assert.equal(offlineRows.total, 1);

    const [audit] = await testSql`
      select metadata from audit_events
      where actor_user_id = ${owner.id}
        and event_type = 'AUTH_TOKENS_REVOKED'
        and entity_id = ${target.id}
        and metadata->>'reason' = 'PASSWORD_RESET'
      order by created_at desc limit 1`;
    assert.ok(audit);
    const metadata = audit.metadata as Record<string, unknown>;
    assert.equal(typeof metadata.refreshFamilies, "number");
    assert.equal(typeof metadata.refreshTokens, "number");
    assert.equal(typeof metadata.offlineTokens, "number");
    assert.ok(!JSON.stringify(metadata).includes(targetSession.refreshToken));
    assert.ok(!JSON.stringify(metadata).includes(targetSession.offlineToken!));
  } finally {
    await server.close();
  }
});

test("role changes revoke native access, refresh, and offline tokens", async () => {
  const owner = await createUser("OWNER");
  const target = await createUser("ADMIN");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const targetSession = await realNativeSession(
      server,
      target,
      "TAURI",
      ownerWeb,
    );
    assert.ok(targetSession.offlineToken);

    const update = await graphql(
      server,
      `
        mutation ($id: ID!, $input: UpdateUserInput!) {
          updateUser(id: $id, input: $input) {
            id
            role
          }
        }
      `,
      {
        variables: { id: target.id, input: { role: "CASHIER" } },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(update.body.errors, undefined, JSON.stringify(update.body));

    const oldAccess = await graphql(
      server,
      `
        {
          me {
            id
          }
        }
      `,
      {
        headers: {
          authorization: `Bearer ${targetSession.accessToken}`,
          "x-client-platform": "TAURI",
          "x-acting-user-id": target.id,
        },
      },
    );
    assert.equal(errorCode(oldAccess.body), "UNAUTHENTICATED");

    const oldRefresh = await nativeRefreshAttempt(
      server,
      targetSession,
      targetSession.refreshToken,
    );
    assert.equal(errorCode(oldRefresh.body), "UNAUTHENTICATED");

    const oldOffline = await offlineUpgradeAttempt(
      server,
      targetSession,
      targetSession.offlineToken!,
      target.username,
      target.password,
    );
    assert.equal(errorCode(oldOffline.body), "OFFLINE_TOKEN_EXPIRED");

    const [revokedRefresh] = await testSql`
      select count(*)::int as total from refresh_tokens
      where user_id = ${target.id} and revoked_at is null`;
    assert.equal(revokedRefresh.total, 0);
    const [revokedOffline] = await testSql`
      select count(*)::int as total from offline_tokens
      where issued_to_user_id = ${target.id} and revoked_at is null`;
    assert.equal(revokedOffline.total, 0);

    const [revocationAudit] = await testSql`
      select count(*)::int as total from audit_events
      where actor_user_id = ${owner.id}
        and event_type = 'AUTH_TOKENS_REVOKED'
        and entity_id = ${target.id}
        and metadata->>'reason' = 'ROLE_CHANGED'`;
    assert.equal(revocationAudit.total, 1);
  } finally {
    await server.close();
  }
});

test("Android CASHIER refresh is forbidden", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const legacy = await createUser("WAREHOUSE");
  const androidOwner = await createUser("OWNER");
  const androidAdmin = await createUser("ADMIN");
  const androidWarehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const legacySession = await realNativeSession(
      server,
      legacy,
      "ANDROID",
      ownerWeb,
    );
    await testSql`update users set role = 'CASHIER' where id = ${legacy.id}`;
    const legacyRefresh = await nativeRefreshAttempt(
      server,
      legacySession,
      legacySession.refreshToken,
    );
    assert.equal(errorCode(legacyRefresh.body), "FORBIDDEN");
    const [legacyRevoked] = await testSql`
      select count(*)::int as total from refresh_tokens
      where user_id = ${legacy.id} and revoked_at is null`;
    assert.equal(legacyRevoked.total, 0);
    const [legacyAudit] = await testSql`
      select count(*)::int as total from audit_events
      where actor_user_id = ${legacy.id}
        and event_type = 'AUTH_REFRESH_REJECTED'
        and metadata->>'reason' = 'PLATFORM_ROLE_FORBIDDEN'
        and metadata->>'platform' = 'ANDROID'`;
    assert.equal(legacyAudit.total, 1);

    for (const user of [androidOwner, androidAdmin, androidWarehouse]) {
      const session = await realNativeSession(
        server,
        user,
        "ANDROID",
        ownerWeb,
      );
      const refreshed = await nativeRefreshAttempt(
        server,
        session,
        session.refreshToken,
      );
      assert.equal(
        refreshed.body.errors,
        undefined,
        `${user.role}: ${JSON.stringify(refreshed.body)}`,
      );
    }

    const cashierSession = await rawTauriSession(server, cashier);
    const cashierRefresh = await nativeRefreshAttempt(
      server,
      cashierSession,
      cashierSession.refreshToken,
    );
    assert.equal(
      cashierRefresh.body.errors,
      undefined,
      JSON.stringify(cashierRefresh.body),
    );
  } finally {
    await server.close();
  }
});

test("deactivate then reactivate does not revive native tokens", async () => {
  const owner = await createUser("OWNER");
  const target = await createUser("ADMIN");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const targetSession = await realNativeSession(
      server,
      target,
      "TAURI",
      ownerWeb,
    );
    const deactivate = await graphql(
      server,
      `
        mutation ($id: ID!, $active: Boolean!) {
          setUserActive(id: $id, active: $active) {
            id
            isActive
          }
        }
      `,
      {
        variables: { id: target.id, active: false },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(
      deactivate.body.errors,
      undefined,
      JSON.stringify(deactivate.body),
    );
    const reactivate = await graphql(
      server,
      `
        mutation ($id: ID!, $active: Boolean!) {
          setUserActive(id: $id, active: $active) {
            id
            isActive
          }
        }
      `,
      {
        variables: { id: target.id, active: true },
        headers: ownerWeb.headers,
      },
    );
    assert.equal(
      reactivate.body.errors,
      undefined,
      JSON.stringify(reactivate.body),
    );

    const oldAccess = await graphql(
      server,
      `
        {
          me {
            id
          }
        }
      `,
      {
        headers: {
          authorization: `Bearer ${targetSession.accessToken}`,
          "x-client-platform": "TAURI",
          "x-acting-user-id": target.id,
        },
      },
    );
    assert.equal(errorCode(oldAccess.body), "UNAUTHENTICATED");

    const oldRefresh = await nativeRefreshAttempt(
      server,
      targetSession,
      targetSession.refreshToken,
    );
    assert.equal(errorCode(oldRefresh.body), "UNAUTHENTICATED");

    const [refreshRows] = await testSql`
      select count(*)::int as total from refresh_tokens
      where user_id = ${target.id} and revoked_at is null`;
    assert.equal(refreshRows.total, 0);
    const [offlineRows] = await testSql`
      select count(*)::int as total from offline_tokens
      where issued_to_user_id = ${target.id} and revoked_at is null`;
    assert.equal(offlineRows.total, 0);
  } finally {
    await server.close();
  }
});

test("purchase writes reject non-positive unitCost without side effects", async () => {
  const owner = await createUser("OWNER");
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const fixture = await createStockFixture(server, ownerWeb);
    const createPurchaseMutation = `
      mutation ($input: CreatePurchaseInput!) {
        createPurchase(input: $input) {
          id
          totalAmount
          items {
            unitCost
            subtotal
            qty
          }
        }
      }
    `;
    const receiveStockMutation = `
      mutation ($input: ReceiveStockInput!) {
        receiveStock(input: $input) {
          purchase {
            id
            totalAmount
            items {
              unitCost
              subtotal
              qty
            }
          }
        }
      }
    `;
    const snapshot = async () => {
      const [row] = await testSql`
        select
          (select count(*)::int from purchases
            where supplier_id = ${fixture.supplierId}) as purchases,
          (select count(*)::int from stock_movements
            where product_id = ${fixture.productId}) as movements,
          (select count(*)::int from write_request_ledger
            where actor_user_id = ${owner.id}) as write_ledger,
          (select count(*)::int from stock_request_ledger
            where actor_user_id = ${owner.id}) as stock_ledger,
          (select avg_cost::text from products
            where id = ${fixture.productId}) as avg_cost`;
      return {
        purchases: row.purchases as number,
        movements: row.movements as number,
        writeLedger: row.write_ledger as number,
        stockLedger: row.stock_ledger as number,
        avgCost: row.avg_cost as string | null,
      };
    };
    const before = await snapshot();

    for (const unitCost of ["0", "0.00", "-1", "-1000"]) {
      const result = await graphql(server, createPurchaseMutation, {
        variables: {
          input: {
            clientRequestId: randomUUID(),
            supplierId: fixture.supplierId,
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "1",
                unitCost,
              },
            ],
          },
        },
        headers: ownerWeb.headers,
      });
      assert.equal(
        errorCode(result.body),
        "VALIDATION_FAILED",
        JSON.stringify(result.body),
      );
      assert.match(
        result.body.errors?.[0]?.message ?? "",
        /unitCost harus rupiah bulat lebih dari 0\./,
      );
      assert.deepEqual(await snapshot(), before);
    }

    for (const unitCost of ["0", "0.00", "-1", "-1000"]) {
      const result = await graphql(server, receiveStockMutation, {
        variables: {
          input: {
            clientRequestId: randomUUID(),
            supplierId: fixture.supplierId,
            location: "WAREHOUSE",
            items: [
              {
                productId: fixture.productId,
                productUnitId: fixture.productUnitId,
                qty: "1",
                unitCost,
              },
            ],
          },
        },
        headers: ownerWeb.headers,
      });
      assert.equal(
        errorCode(result.body),
        "VALIDATION_FAILED",
        JSON.stringify(result.body),
      );
      assert.match(
        result.body.errors?.[0]?.message ?? "",
        /unitCost harus rupiah bulat lebih dari 0\./,
      );
      assert.deepEqual(await snapshot(), before);
    }

    const created = await graphql(server, createPurchaseMutation, {
      variables: {
        input: {
          supplierId: fixture.supplierId,
          items: [
            {
              productId: fixture.productId,
              productUnitId: fixture.productUnitId,
              qty: "2",
              unitCost: "1.00",
            },
          ],
        },
      },
      headers: ownerWeb.headers,
    });
    assert.equal(created.body.errors, undefined, JSON.stringify(created.body));
    const purchase = created.body.data!.createPurchase as {
      totalAmount: string;
      items: Array<{ unitCost: string; subtotal: string }>;
    };
    assert.equal(purchase.totalAmount, "2");
    assert.equal(purchase.items[0]?.unitCost, "1");
    assert.equal(purchase.items[0]?.subtotal, "2");

    const received = await graphql(server, receiveStockMutation, {
      variables: {
        input: {
          clientRequestId: randomUUID(),
          supplierId: fixture.supplierId,
          location: "WAREHOUSE",
          items: [
            {
              productId: fixture.productId,
              productUnitId: fixture.productUnitId,
              qty: "2",
              unitCost: "1000",
            },
          ],
        },
      },
      headers: ownerWeb.headers,
    });
    assert.equal(
      received.body.errors,
      undefined,
      JSON.stringify(received.body),
    );
    const receipt = received.body.data!.receiveStock as {
      purchase: { totalAmount: string };
    };
    assert.equal(receipt.purchase.totalAmount, "2000");
  } finally {
    await server.close();
  }
});
