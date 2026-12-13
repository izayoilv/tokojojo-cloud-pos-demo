import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign as cryptoSign,
} from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, test } from "node:test";

import { createApp, type CreateAppOptions } from "../src/app.ts";
import {
  getPepper,
  hashPassword,
  loadPepperConfigFromEnv,
} from "../src/auth/passwords.ts";
import { CSRF_COOKIE } from "../src/auth/tokens.ts";
import { randomSuffix, testSql } from "./db.ts";

const sharedSql = await import("../src/db/client.ts").then(
  (module) => module.sql,
);

after(async () => {
  await Promise.all([testSql.end(), sharedSql.end({ timeout: 5 })]);
});

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

interface TestUser {
  id: string;
  username: string;
  password: string;
  role: "OWNER" | "ADMIN" | "CASHIER" | "WAREHOUSE";
}

interface WebAuth {
  user: TestUser;
  headers: Record<string, string>;
}

interface GraphQLBody {
  data?: Record<string, unknown>;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

async function startServer(
  options: CreateAppOptions = {},
): Promise<TestServer> {
  const app = createApp({ checkDatabase: async () => {}, ...options });
  const server: Server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function graphql(
  server: TestServer,
  query: string,
  options: {
    variables?: Record<string, unknown>;
    headers?: Record<string, string>;
  } = {},
): Promise<{ response: Response; body: GraphQLBody }> {
  const response = await fetch(`${server.baseUrl}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify({ query, variables: options.variables }),
  });
  return { response, body: (await response.json()) as GraphQLBody };
}

function errorCode(body: GraphQLBody): string | undefined {
  return body.errors?.[0]?.extensions?.code;
}

async function waitingLockQuery(): Promise<string | null> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const [row] = await sharedSql`
      select query from pg_stat_activity
      where state = 'active'
        and wait_event_type = 'Lock'
        and pid <> pg_backend_pid()
        and query not ilike '%pg_stat_activity%'
      limit 1`;
    if (row?.query) return String(row.query);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
}

async function createUser(role: TestUser["role"] = "OWNER"): Promise<TestUser> {
  const suffix = randomSuffix();
  const username = `phase4-${suffix}`;
  const password = "phase4-password";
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
      ${`Phase4 ${suffix}`}, ${username}, ${passwordHash},
      ${config.currentVersion}, ${role}
    )
    returning id`;
  return { id: row.id, username, password, role };
}

async function webLogin(server: TestServer, user: TestUser): Promise<WebAuth> {
  const result = await graphql(
    server,
    `
      mutation Login($input: LoginInput!) {
        login(input: $input) {
          user {
            id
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
  assert.equal(result.body.errors, undefined);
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

async function createProduct(auth: WebAuth, server: TestServer) {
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
      variables: { input: { name: `Category ${suffix}` } },
      headers: auth.headers,
    },
  );
  const categoryId = (category.body.data?.createCategory as { id: string }).id;
  const result = await graphql(
    server,
    `
      mutation ($input: CreateProductInput!) {
        createProduct(input: $input) {
          id
          name
          units {
            id
            unitName
            conversionQty
            sellingPrice
          }
        }
      }
    `,
    {
      variables: {
        input: {
          sku: `SKU-${suffix}`,
          name: `Product ${suffix}`,
          categoryId,
          baseUnit: "pcs",
          units: [
            { unitName: "pcs", conversionQty: "1", sellingPrice: "10000" },
            { unitName: "dus", conversionQty: "12", sellingPrice: "120000" },
          ],
        },
      },
      headers: auth.headers,
    },
  );
  assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
  return result.body.data?.createProduct as {
    id: string;
    name: string;
    units: Array<{ id: string; unitName: string }>;
  };
}

function unit(
  product: { units: Array<{ id: string; unitName: string }> },
  name: string,
) {
  const value = product.units.find((item) => item.unitName === name);
  assert.ok(value);
  return value;
}

async function createCustomer(auth: WebAuth, server: TestServer) {
  const result = await graphql(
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
      variables: { input: { name: `Customer ${randomSuffix()}` } },
      headers: auth.headers,
    },
  );
  assert.equal(result.body.errors, undefined);
  return result.body.data?.createCustomer as { id: string; name: string };
}

async function openShift(
  auth: WebAuth,
  server: TestServer,
  options: {
    userId?: string;
    openingCash?: string;
    id?: string;
    openedAtClient?: string;
  } = {},
) {
  const result = await graphql(
    server,
    `
      mutation ($input: OpenShiftInput!) {
        openShift(input: $input) {
          id
          status
          userId
          openingCash
          expectedCash
          actualCash
          source
        }
      }
    `,
    {
      variables: {
        input: {
          userId: options.userId,
          openingCash: options.openingCash ?? "100000",
          id: options.id,
          openedAtClient: options.openedAtClient,
        },
      },
      headers: auth.headers,
    },
  );
  assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
  return result.body.data?.openShift as {
    id: string;
    status: string;
    userId: string;
    expectedCash: string | null;
    actualCash: string | null;
    source: string;
  };
}

const SALE_MUTATION = `
  mutation($input: CreateSaleInput!) {
    createSale(input: $input) {
      duplicate
      sale {
        id invoiceNo shiftId subtotal discount totalAmount
        settlementMethod paid outstanding paymentStatus status
        deviceId clientOrderId source
        user { id }
        customer { id }
        items { id qty qtyBase unitPrice discount subtotal }
        payments { id method amount cashReceived change shiftId }
        returns { id totalRefund cashRefund refundMethod }
      }
    }
  }
`;

async function createSale(
  server: TestServer,
  headers: Record<string, string>,
  input: Record<string, unknown>,
) {
  return graphql(server, SALE_MUTATION, { variables: { input }, headers });
}

function createDeviceKey() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = (pair.publicKey.export({ format: "jwk" }) as { x?: string })
    .x;
  assert.ok(publicKey);
  return {
    keyId: `kid-${randomSuffix()}`,
    publicKey,
    privateKey: pair.privateKey,
  };
}

function signDevice(
  deviceId: string,
  keyId: string,
  privateKey: KeyObject,
  operation: string,
  nonce: string,
  clientTime: Date,
  payload: string,
) {
  const hash = createHash("sha256").update(payload, "utf8").digest("hex");
  const time = clientTime.toISOString().replace(/\.\d{3}Z$/, "Z");
  const canonical = ["v1", operation, deviceId, keyId, nonce, time, hash].join(
    "\n",
  );
  return {
    "x-nonce": nonce,
    "x-client-time": time,
    "x-device-signature": `v1:${cryptoSign(
      null,
      Buffer.from(canonical, "utf8"),
      privateKey,
    ).toString("base64url")}`,
  };
}

async function nativeHeaders(
  server: TestServer,
  user: TestUser,
): Promise<{ headers: Record<string, string>; deviceId: string }> {
  const key = createDeviceKey();
  const enrollment = await graphql(
    server,
    `
      mutation ($input: EnrollDeviceInput!) {
        enrollDevice(input: $input) {
          device {
            id
          }
        }
      }
    `,
    {
      variables: {
        input: {
          username: user.username,
          password: user.password,
          name: `Device ${randomSuffix()}`,
          platform: "TAURI",
          keyId: key.keyId,
          publicKey: key.publicKey,
        },
      },
    },
  );
  const deviceId = (
    enrollment.body.data?.enrollDevice as { device: { id: string } }
  ).device.id;
  await testSql`
    update devices set status = 'ACTIVE', enrolled_at = now()
    where id = ${deviceId}`;
  const nonceResponse = await fetch(`${server.baseUrl}/auth/nonce`, {
    headers: { "x-device-id": deviceId, "x-device-key-id": key.keyId },
  });
  const nonce = ((await nonceResponse.json()) as { nonce: string }).nonce;
  const login = await graphql(
    server,
    `
      mutation ($input: LoginInput!) {
        login(input: $input) {
          accessToken
        }
      }
    `,
    {
      variables: {
        input: { username: user.username, password: user.password },
      },
      headers: {
        "x-client-platform": "TAURI",
        "x-device-id": deviceId,
        "x-device-key-id": key.keyId,
        ...signDevice(
          deviceId,
          key.keyId,
          key.privateKey,
          "login",
          nonce,
          new Date(),
          user.username,
        ),
      },
    },
  );
  const accessToken = (login.body.data?.login as { accessToken: string })
    .accessToken;
  return {
    headers: {
      authorization: `Bearer ${accessToken}`,
      "x-client-platform": "TAURI",
      "x-acting-user-id": user.id,
    },
    deviceId,
  };
}

test("shift lifecycle enforces one open shift, close rules, and cash derivation", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const cashierAuth = await webLogin(server, cashier);
    const product = await createProduct(ownerAuth, server);

    const shift = await openShift(cashierAuth, server, {
      openingCash: "100000",
    });
    assert.equal(shift.status, "OPEN");
    assert.equal(shift.userId, cashier.id);

    const duplicate = await graphql(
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
        headers: cashierAuth.headers,
      },
    );
    assert.equal(errorCode(duplicate.body), "CONFLICT");

    const missingShift = await createSale(server, cashierAuth.headers, {
      shiftId: crypto.randomUUID(),
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    assert.equal(errorCode(missingShift.body), "SHIFT_NOT_FOUND");

    const sale = await createSale(server, cashierAuth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    assert.equal(sale.body.errors, undefined, JSON.stringify(sale.body));

    const badClose = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { shiftId: shift.id, actualCash: "-1" } },
        headers: cashierAuth.headers,
      },
    );
    assert.equal(errorCode(badClose.body), "VALIDATION_FAILED");

    const closed = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
            status
            expectedCash
            actualCash
            closedAt
          }
        }
      `,
      {
        variables: { input: { shiftId: shift.id, actualCash: "110000" } },
        headers: cashierAuth.headers,
      },
    );
    assert.equal(closed.body.errors, undefined, JSON.stringify(closed.body));
    const closedShift = closed.body.data?.closeShift as {
      status: string;
      expectedCash: string;
      actualCash: string;
    };
    assert.equal(closedShift.status, "CLOSED");
    assert.equal(closedShift.expectedCash, "110000");
    assert.equal(closedShift.actualCash, "110000");

    const closeAgain = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { shiftId: shift.id, actualCash: "110000" } },
        headers: cashierAuth.headers,
      },
    );
    assert.equal(errorCode(closeAgain.body), "SHIFT_CLOSED");

    const saleOnClosedShift = await createSale(server, cashierAuth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    assert.equal(errorCode(saleOnClosedShift.body), "SHIFT_CLOSED");

    const current = await graphql(
      server,
      `
        query ($userId: ID) {
          currentShift(userId: $userId) {
            id
          }
        }
      `,
      { variables: { userId: cashier.id }, headers: cashierAuth.headers },
    );
    assert.equal(current.body.data?.currentShift, null);

    const [device] = await testSql`
      insert into devices (
        name, platform, enrolled_by_user_id, status, enrolled_at
      )
      values (
        ${`Offline ${randomSuffix()}`}, 'ANDROID', ${cashier.id},
        'ACTIVE', now()
      )
      returning id`;
    const [offlineShift] = await testSql`
      insert into cashier_shifts (
        user_id, status, opening_cash, device_id, source, opened_at_client
      )
      values (
        ${cashier.id}, 'OPEN', 0, ${device.id}, 'OFFLINE', now()
      )
      returning id`;
    const offlineClose = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            id
          }
        }
      `,
      {
        variables: { input: { shiftId: offlineShift.id, actualCash: "0" } },
        headers: cashierAuth.headers,
      },
    );
    assert.equal(errorCode(offlineClose.body), "INVALID_SHIFT");
  } finally {
    await server.close();
  }
});

test("sales support cash, partial DEBT, idempotency, discounts, and void rules", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const cashierAuth = await webLogin(server, cashier);
    const product = await createProduct(ownerAuth, server);
    const customer = await createCustomer(cashierAuth, server);
    const ownerShift = await openShift(ownerAuth, server, {
      openingCash: "500000",
    });
    const cashierShift = await openShift(cashierAuth, server, {
      openingCash: "0",
    });

    const cashSale = await createSale(server, ownerAuth.headers, {
      shiftId: ownerShift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "dus").id,
          qty: "2",
          unitPrice: "120000",
        },
      ],
      payments: [{ method: "CASH", amount: "240000", cashReceived: "250000" }],
    });
    assert.equal(
      cashSale.body.errors,
      undefined,
      JSON.stringify(cashSale.body),
    );
    const cashPayload = cashSale.body.data?.createSale as {
      duplicate: boolean;
      sale: {
        id: string;
        subtotal: string;
        totalAmount: string;
        settlementMethod: string;
        paid: string;
        outstanding: string;
        paymentStatus: string;
        payments: Array<{ change: string; shiftId: string }>;
        items: Array<{ qtyBase: string }>;
      };
    };
    assert.equal(cashPayload.duplicate, false);
    assert.equal(cashPayload.sale.totalAmount, "240000");
    assert.equal(cashPayload.sale.settlementMethod, "CASH");
    assert.equal(cashPayload.sale.paid, "240000");
    assert.equal(cashPayload.sale.outstanding, "0");
    assert.equal(cashPayload.sale.paymentStatus, "PAID");
    assert.equal(cashPayload.sale.items[0]?.qtyBase, "24.000");
    assert.equal(cashPayload.sale.payments[0]?.change, "10000");
    assert.equal(cashPayload.sale.payments[0]?.shiftId, ownerShift.id);

    const partialDebt = await createSale(server, cashierAuth.headers, {
      shiftId: cashierShift.id,
      customerId: customer.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "3",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    const partial = (
      partialDebt.body.data?.createSale as {
        sale: {
          settlementMethod: string;
          paid: string;
          outstanding: string;
          paymentStatus: string;
          customer: { id: string };
        };
      }
    ).sale;
    assert.equal(partial.settlementMethod, "DEBT");
    assert.equal(partial.paid, "10000");
    assert.equal(partial.outstanding, "20000");
    assert.equal(partial.paymentStatus, "PARTIAL");
    assert.equal(partial.customer.id, customer.id);

    const unpaidDebt = await createSale(server, cashierAuth.headers, {
      shiftId: cashierShift.id,
      customerId: customer.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [],
    });
    const unpaidSaleId = (
      unpaidDebt.body.data?.createSale as {
        sale: { id: string; settlementMethod: string; paymentStatus: string };
      }
    ).sale;
    assert.equal(unpaidSaleId.settlementMethod, "DEBT");
    assert.equal(unpaidSaleId.paymentStatus, "UNPAID");

    const voided = await graphql(
      server,
      `
        mutation ($id: ID!, $reason: String!) {
          voidSale(id: $id, reason: $reason) {
            id
            status
            voidedAt
            voidedBy {
              id
            }
            voidReason
          }
        }
      `,
      {
        variables: { id: unpaidSaleId.id, reason: "unpaid cancellation" },
        headers: ownerAuth.headers,
      },
    );
    assert.equal(voided.body.errors, undefined, JSON.stringify(voided.body));
    assert.equal(
      (voided.body.data?.voidSale as { status: string }).status,
      "VOIDED",
    );
    const [voidMovement] = await testSql`
      select qty_change, movement_type, reference_type
      from stock_movements
      where reference_id = ${unpaidSaleId.id}
      order by created_at desc limit 1`;
    assert.equal(voidMovement.movement_type, "SALE_VOID");
    assert.equal(Number(voidMovement.qty_change), 1);
    assert.equal(voidMovement.reference_type, "SALE");

    const voidPaid = await graphql(
      server,
      `
        mutation ($id: ID!, $reason: String!) {
          voidSale(id: $id, reason: $reason) {
            id
          }
        }
      `,
      {
        variables: { id: cashPayload.sale.id, reason: "should fail" },
        headers: ownerAuth.headers,
      },
    );
    assert.equal(errorCode(voidPaid.body), "CONFLICT");

    const salesPage = await graphql(
      server,
      `query($customerId: ID!) {
        sales(
          filter: { customerId: $customerId }
          page: { page: 1, pageSize: 10 }
          sort: { field: "createdAt", direction: DESC }
        ) {
          items { id settlementMethod paymentStatus }
          pageInfo { total }
        }
        receivables(
          filter: { customerId: $customerId }
          page: { page: 1, pageSize: 10 }
        ) {
          items { invoiceNo outstanding paymentStatus }
          pageInfo { total }
        }
        shifts(
          filter: { userId: "${cashier.id}" }
          page: { page: 1, pageSize: 10 }
        ) {
          items { id status }
          pageInfo { total }
        }
      }`,
      { variables: { customerId: customer.id }, headers: ownerAuth.headers },
    );
    assert.equal(
      salesPage.body.errors,
      undefined,
      JSON.stringify(salesPage.body),
    );
    const receivablePage = salesPage.body.data?.receivables as {
      items: Array<{ outstanding: string }>;
    };
    assert.ok(
      receivablePage.items.some((item) => item.outstanding === "20000"),
    );

    const cashierDiscount = await createSale(server, cashierAuth.headers, {
      shiftId: cashierShift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
          discount: "1000",
        },
      ],
      payments: [{ method: "CASH", amount: "9000", cashReceived: "9000" }],
    });
    assert.equal(errorCode(cashierDiscount.body), "FORBIDDEN");

    const ownerDiscount = await createSale(server, ownerAuth.headers, {
      shiftId: ownerShift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "3",
          unitPrice: "10000",
          discount: "1000",
        },
      ],
      payments: [{ method: "CASH", amount: "27000", cashReceived: "27000" }],
    });
    assert.equal(ownerDiscount.body.errors, undefined);
    const discounted = (
      ownerDiscount.body.data?.createSale as {
        sale: { subtotal: string; discount: string; totalAmount: string };
      }
    ).sale;
    assert.equal(discounted.subtotal, "30000");
    assert.equal(discounted.discount, "3000");
    assert.equal(discounted.totalAmount, "27000");

    const { headers: native } = await nativeHeaders(server, owner);
    const clientOrderId = crypto.randomUUID();
    const nativeInput = {
      shiftId: ownerShift.id,
      clientOrderId,
      clientSeq: "1",
      clientCreatedAt: new Date().toISOString(),
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "2",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "QRIS", amount: "20000" }],
    };
    const first = await createSale(server, native, nativeInput);
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstSale = first.body.data?.createSale as {
      duplicate: boolean;
      sale: { id: string; deviceId: string; clientOrderId: string };
    };
    assert.equal(firstSale.duplicate, false);
    assert.ok(firstSale.sale.deviceId);
    assert.equal(firstSale.sale.clientOrderId, clientOrderId);

    const second = await createSale(server, native, nativeInput);
    const secondSale = second.body.data?.createSale as {
      duplicate: boolean;
      sale: { id: string };
    };
    assert.equal(secondSale.duplicate, true);
    assert.equal(secondSale.sale.id, firstSale.sale.id);

    const changed = await createSale(server, native, {
      ...nativeInput,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "3",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "QRIS", amount: "30000" }],
    });
    assert.equal(errorCode(changed.body), "CONFLICT");
    assert.equal(changed.body.data, null);

    const concurrentId = crypto.randomUUID();
    const concurrentInput = {
      ...nativeInput,
      clientOrderId: concurrentId,
      clientSeq: "2",
    };
    const concurrent = await Promise.all([
      createSale(server, native, concurrentInput),
      createSale(server, native, concurrentInput),
    ]);
    const concurrentSales = concurrent.map((result) => {
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return result.body.data?.createSale as {
        duplicate: boolean;
        sale: { id: string };
      };
    });
    assert.deepEqual(concurrentSales.map((result) => result.duplicate).sort(), [
      false,
      true,
    ]);
    assert.equal(concurrentSales[0]?.sale.id, concurrentSales[1]?.sale.id);

    const [count] = await testSql`
      select count(*)::int as total from sales
      where device_id = ${firstSale.sale.deviceId}
        and client_order_id in (${clientOrderId}, ${concurrentId})`;
    assert.equal(count.total, 2);
    const [movementCount] = await testSql`
      select count(*)::int as total from stock_movements
      where reference_type = 'SALE'
        and reference_id in (${firstSale.sale.id}, ${concurrentSales[0]?.sale.id})`;
    assert.equal(movementCount.total, 2);
  } finally {
    await server.close();
  }
});

test("sale lines use exact decimal half-up rounding", async () => {
  const owner = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, owner);
    const product = await createProduct(auth, server);
    const shift = await openShift(auth, server, { openingCash: "0" });

    async function sell(input: {
      unitName: "pcs" | "dus";
      qty: string;
      unitPrice: string;
      discount?: string;
      amount: string;
    }) {
      const result = await createSale(server, auth.headers, {
        shiftId: shift.id,
        items: [
          {
            productId: product.id,
            productUnitId: unit(product, input.unitName).id,
            qty: input.qty,
            unitPrice: input.unitPrice,
            ...(input.discount ? { discount: input.discount } : {}),
          },
        ],
        payments: [
          { method: "CASH", amount: input.amount, cashReceived: input.amount },
        ],
      });
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (
        result.body.data?.createSale as {
          sale: {
            subtotal: string;
            discount: string;
            totalAmount: string;
            items: Array<{
              qty: string;
              qtyBase: string;
              unitPrice: string;
              discount: string;
              subtotal: string;
            }>;
          };
        }
      ).sale;
    }

    const atHalf = await sell({
      unitName: "pcs",
      qty: "1.005",
      unitPrice: "100",
      amount: "101",
    });
    assert.equal(atHalf.items[0]?.qty, "1.005");
    assert.equal(atHalf.items[0]?.subtotal, "101");
    assert.equal(atHalf.subtotal, "101");
    assert.equal(atHalf.totalAmount, "101");

    const aboveHalf = await sell({
      unitName: "pcs",
      qty: "1.015",
      unitPrice: "100",
      amount: "102",
    });
    assert.equal(aboveHalf.items[0]?.subtotal, "102");
    assert.equal(aboveHalf.subtotal, "102");

    const roundedQty = await sell({
      unitName: "pcs",
      qty: "1.2345",
      unitPrice: "100",
      amount: "124",
    });
    assert.equal(roundedQty.items[0]?.qty, "1.235");
    assert.equal(roundedQty.items[0]?.qtyBase, "1.235");
    assert.equal(roundedQty.items[0]?.subtotal, "124");

    const convertedQty = await sell({
      unitName: "dus",
      qty: "1.2345",
      unitPrice: "120000",
      amount: "148200",
    });
    assert.equal(convertedQty.items[0]?.qtyBase, "14.820");
    assert.equal(convertedQty.items[0]?.subtotal, "148200");

    const halfDiscount = await sell({
      unitName: "pcs",
      qty: "1.5",
      unitPrice: "100",
      discount: "1",
      amount: "148",
    });
    assert.equal(halfDiscount.items[0]?.unitPrice, "100");
    assert.equal(halfDiscount.items[0]?.discount, "1");
    assert.equal(halfDiscount.items[0]?.subtotal, "150");
    assert.equal(halfDiscount.subtotal, "150");
    assert.equal(halfDiscount.discount, "2");
    assert.equal(halfDiscount.totalAmount, "148");
  } finally {
    await server.close();
  }
});

test("DEBT sales reject inactive customers while cash sales still work", async () => {
  const owner = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, owner);
    const product = await createProduct(auth, server);
    const customer = await createCustomer(auth, server);
    const shift = await openShift(auth, server, { openingCash: "0" });

    const deactivated = await graphql(
      server,
      `
        mutation ($id: ID!) {
          setCustomerActive(id: $id, active: false) {
            id
            isActive
          }
        }
      `,
      { variables: { id: customer.id }, headers: auth.headers },
    );
    assert.equal(
      deactivated.body.errors,
      undefined,
      JSON.stringify(deactivated.body),
    );
    assert.equal(
      (deactivated.body.data?.setCustomerActive as { isActive: boolean })
        .isActive,
      false,
    );

    const debtSale = await createSale(server, auth.headers, {
      shiftId: shift.id,
      customerId: customer.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "2",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    assert.equal(errorCode(debtSale.body), "CUSTOMER_INACTIVE");
    assert.equal(debtSale.body.data, null);

    const [debtSales] = await testSql`
      select count(*)::int as total from sales
      where customer_id = ${customer.id}`;
    assert.equal(debtSales.total, 0);

    const cashSale = await createSale(server, auth.headers, {
      shiftId: shift.id,
      customerId: customer.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    assert.equal(
      cashSale.body.errors,
      undefined,
      JSON.stringify(cashSale.body),
    );
    const cashPayload = cashSale.body.data?.createSale as {
      sale: { id: string; settlementMethod: string; customer: { id: string } };
    };
    assert.equal(cashPayload.sale.settlementMethod, "CASH");
    assert.equal(cashPayload.sale.customer.id, customer.id);

    const [cashRow] = await testSql`
      select customer_id, settlement_method from sales
      where id = ${cashPayload.sale.id}`;
    assert.equal(cashRow.customer_id, customer.id);
    assert.equal(cashRow.settlement_method, "CASH");
  } finally {
    await server.close();
  }
});

test("DEBT customer gate waits for a concurrent customer deactivation", async () => {
  const owner = await createUser("OWNER");
  const server = await startServer();
  let release: (() => void) | undefined;
  let holder: Promise<unknown> | undefined;
  let operation: Promise<{ response: Response; body: GraphQLBody }> | undefined;

  try {
    const auth = await webLogin(server, owner);
    const product = await createProduct(auth, server);
    const customer = await createCustomer(auth, server);
    const shift = await openShift(auth, server, { openingCash: "0" });

    let markLocked: (() => void) | undefined;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    holder = testSql.begin(async (transaction) => {
      await transaction`
        update customers
        set is_active = false, updated_at = now()
        where id = ${customer.id}`;
      markLocked?.();
      await hold;
    });
    await locked;

    operation = createSale(server, auth.headers, {
      shiftId: shift.id,
      customerId: customer.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "2",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    const waitingQuery = await waitingLockQuery();
    assert.ok(waitingQuery);
    assert.match(waitingQuery, /from customers[\s\S]*for update/i);

    release?.();
    release = undefined;
    await holder;
    holder = undefined;
    const debtSale = await operation;
    operation = undefined;
    assert.equal(errorCode(debtSale.body), "CUSTOMER_INACTIVE");
    assert.equal(debtSale.body.data, null);

    const [debtSales] = await testSql`
      select count(*)::int as total from sales
      where customer_id = ${customer.id}`;
    assert.equal(debtSales.total, 0);
  } finally {
    release?.();
    await holder?.catch(() => {});
    await operation?.catch(() => {});
    await server.close();
  }
});

test("returns reduce net total before refunding cash and enforce caps", async () => {
  const owner = await createUser("OWNER");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const cashierAuth = await webLogin(server, cashier);
    const product = await createProduct(ownerAuth, server);
    const customer = await createCustomer(cashierAuth, server);
    const shift = await openShift(ownerAuth, server, {
      openingCash: "100000",
    });

    const paidSale = await createSale(server, ownerAuth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "10",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "100000", cashReceived: "100000" }],
    });
    const paidSaleData = (
      paidSale.body.data?.createSale as {
        sale: { id: string; items: Array<{ id: string; qtyBase: string }> };
      }
    ).sale;

    const partialReturn = await graphql(
      server,
      `
        mutation ($input: CreateSaleReturnInput!) {
          createSaleReturn(input: $input) {
            id
            returnNo
            totalRefund
            cashRefund
            refundMethod
            shiftId
            items {
              qty
              qtyBase
              refundAmount
            }
          }
        }
      `,
      {
        variables: {
          input: {
            saleId: paidSaleData.id,
            reason: "damaged",
            items: [{ saleItemId: paidSaleData.items[0]!.id, qty: "3" }],
            refundMethod: "CASH",
          },
        },
        headers: ownerAuth.headers,
      },
    );
    assert.equal(
      partialReturn.body.errors,
      undefined,
      JSON.stringify(partialReturn.body),
    );
    const partialReturnData = partialReturn.body.data?.createSaleReturn as {
      id: string;
      totalRefund: string;
      cashRefund: string;
      refundMethod: string;
      shiftId: string;
      items: Array<{ qtyBase: string; refundAmount: string }>;
    };
    assert.equal(partialReturnData.totalRefund, "30000");
    assert.equal(partialReturnData.cashRefund, "30000");
    assert.equal(partialReturnData.refundMethod, "CASH");
    assert.equal(partialReturnData.shiftId, shift.id);
    assert.equal(partialReturnData.items[0]?.qtyBase, "3.000");
    assert.equal(partialReturnData.items[0]?.refundAmount, "30000");

    const saleAfter = await graphql(
      server,
      `
        query ($id: ID!) {
          sale(id: $id) {
            totalAmount
            paid
            outstanding
            paymentStatus
            returns {
              id
              totalRefund
              cashRefund
            }
          }
        }
      `,
      { variables: { id: paidSaleData.id }, headers: ownerAuth.headers },
    );
    const afterReturn = saleAfter.body.data?.sale as {
      paid: string;
      outstanding: string;
      paymentStatus: string;
      returns: Array<{ totalRefund: string; cashRefund: string }>;
    };
    assert.equal(afterReturn.paid, "100000");
    assert.equal(afterReturn.outstanding, "0");
    assert.equal(afterReturn.paymentStatus, "PAID");
    assert.equal(afterReturn.returns[0]?.cashRefund, "30000");

    const [refundFlow] = await testSql`
      select type, category, amount, shift_id, source
      from cash_flows
      where reference_type = 'SALE_RETURN' and reference_id = ${partialReturnData.id}`;
    assert.equal(refundFlow.type, "OUT");
    assert.equal(refundFlow.category, "REFUND");
    assert.equal(Number(refundFlow.amount), 30000);
    assert.equal(refundFlow.shift_id, shift.id);
    assert.equal(refundFlow.source, "AUTO");

    const tooMany = await graphql(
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
          input: {
            saleId: paidSaleData.id,
            reason: "too many",
            items: [{ saleItemId: paidSaleData.items[0]!.id, qty: "8" }],
            refundMethod: "CASH",
          },
        },
        headers: ownerAuth.headers,
      },
    );
    assert.equal(errorCode(tooMany.body), "VALIDATION_FAILED");

    const cashierReturn = await graphql(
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
          input: {
            saleId: paidSaleData.id,
            reason: "denied",
            items: [{ saleItemId: paidSaleData.items[0]!.id, qty: "1" }],
            refundMethod: "CASH",
          },
        },
        headers: cashierAuth.headers,
      },
    );
    assert.equal(errorCode(cashierReturn.body), "FORBIDDEN");

    const debtSale = await createSale(server, ownerAuth.headers, {
      shiftId: shift.id,
      customerId: customer.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "10",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "40000", cashReceived: "40000" }],
    });
    const debtSaleData = (
      debtSale.body.data?.createSale as {
        sale: { id: string; items: Array<{ id: string }> };
      }
    ).sale;
    const debtReturn = await graphql(
      server,
      `
        mutation ($input: CreateSaleReturnInput!) {
          createSaleReturn(input: $input) {
            totalRefund
            cashRefund
            refundMethod
          }
        }
      `,
      {
        variables: {
          input: {
            saleId: debtSaleData.id,
            reason: "kasbon return",
            items: [{ saleItemId: debtSaleData.items[0]!.id, qty: "6" }],
          },
        },
        headers: ownerAuth.headers,
      },
    );
    const debtReturnData = debtReturn.body.data?.createSaleReturn as {
      totalRefund: string;
      cashRefund: string;
      refundMethod: string | null;
    };
    assert.equal(debtReturnData.totalRefund, "60000");
    assert.equal(debtReturnData.cashRefund, "0");
    assert.equal(debtReturnData.refundMethod, null);

    const debtAfter = await graphql(
      server,
      `
        query ($id: ID!) {
          sale(id: $id) {
            paid
            outstanding
            paymentStatus
          }
        }
      `,
      { variables: { id: debtSaleData.id }, headers: ownerAuth.headers },
    );
    assert.deepEqual(debtAfter.body.data?.sale, {
      paid: "40000",
      outstanding: "0",
      paymentStatus: "PAID",
    });
  } finally {
    await server.close();
  }
});

test("cash refunds use only the acting user's open shift", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const adminAuth = await webLogin(server, admin);
    const product = await createProduct(ownerAuth, server);
    const ownerShift = await openShift(ownerAuth, server, {
      openingCash: "100000",
    });

    const paidSale = await createSale(server, ownerAuth.headers, {
      shiftId: ownerShift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "10",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "100000", cashReceived: "100000" }],
    });
    const sale = (
      paidSale.body.data?.createSale as {
        sale: { id: string; items: Array<{ id: string }> };
      }
    ).sale;

    const createReturn = (
      headers: Record<string, string>,
      refundMethod?: string,
    ) =>
      graphql(
        server,
        `
          mutation ($input: CreateSaleReturnInput!) {
            createSaleReturn(input: $input) {
              id
              totalRefund
              cashRefund
              refundMethod
              shiftId
            }
          }
        `,
        {
          variables: {
            input: {
              saleId: sale.id,
              reason: "acting shift",
              items: [{ saleItemId: sale.items[0]!.id, qty: "1" }],
              refundMethod,
            },
          },
          headers,
        },
      );

    const ownerShiftOnly = await createReturn(adminAuth.headers, "CASH");
    assert.equal(errorCode(ownerShiftOnly.body), "SHIFT_NOT_FOUND");

    const nonCash = await createReturn(adminAuth.headers, "QRIS");
    assert.equal(nonCash.body.errors, undefined, JSON.stringify(nonCash.body));
    const nonCashReturn = nonCash.body.data?.createSaleReturn as {
      totalRefund: string;
      cashRefund: string;
      refundMethod: string | null;
      shiftId: string | null;
    };
    assert.equal(nonCashReturn.totalRefund, "10000");
    assert.equal(nonCashReturn.cashRefund, "10000");
    assert.equal(nonCashReturn.refundMethod, "QRIS");
    assert.equal(nonCashReturn.shiftId, null);

    const adminShift = await openShift(adminAuth, server, {
      openingCash: "50000",
    });
    const actingShift = await createReturn(adminAuth.headers, "CASH");
    assert.equal(
      actingShift.body.errors,
      undefined,
      JSON.stringify(actingShift.body),
    );
    const actingShiftReturn = actingShift.body.data?.createSaleReturn as {
      cashRefund: string;
      refundMethod: string;
      shiftId: string;
    };
    assert.equal(actingShiftReturn.cashRefund, "10000");
    assert.equal(actingShiftReturn.refundMethod, "CASH");
    assert.equal(actingShiftReturn.shiftId, adminShift.id);

    const returnedVoid = await graphql(
      server,
      `
        mutation ($id: ID!, $reason: String!) {
          voidSale(id: $id, reason: $reason) {
            id
          }
        }
      `,
      {
        variables: { id: sale.id, reason: "returned sale" },
        headers: adminAuth.headers,
      },
    );
    assert.equal(errorCode(returnedVoid.body), "CONFLICT");
  } finally {
    await server.close();
  }
});

test("returns replay the same clientReturnId without duplicate refunds", async () => {
  const owner = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, owner);
    const product = await createProduct(auth, server);
    const shift = await openShift(auth, server, {
      openingCash: "100000",
    });
    const sale = await createSale(server, auth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "4",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "40000", cashReceived: "40000" }],
    });
    const saleData = (
      sale.body.data?.createSale as {
        sale: { id: string; items: Array<{ id: string }> };
      }
    ).sale;

    const createReturn = (
      input: Record<string, unknown>,
      headers: Record<string, string> = auth.headers,
    ) =>
      graphql(
        server,
        `
          mutation ($input: CreateSaleReturnInput!) {
            createSaleReturn(input: $input) {
              id
              returnNo
              totalRefund
              cashRefund
              refundMethod
              shiftId
            }
          }
        `,
        { variables: { input }, headers },
      );

    const clientReturnId = crypto.randomUUID();
    const first = await createReturn({
      saleId: saleData.id,
      reason: "retry",
      items: [{ saleItemId: saleData.items[0]!.id, qty: "1" }],
      refundMethod: "CASH",
      clientReturnId,
    });
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstReturn = first.body.data?.createSaleReturn as {
      id: string;
      returnNo: string;
      totalRefund: string;
      cashRefund: string;
      refundMethod: string;
      shiftId: string;
    };
    assert.equal(firstReturn.totalRefund, "10000");
    assert.equal(firstReturn.cashRefund, "10000");

    const replay = await createReturn({
      saleId: saleData.id,
      reason: "different payload on replay",
      items: [{ saleItemId: saleData.items[0]!.id, qty: "999" }],
      refundMethod: "QRIS",
      clientReturnId,
    });
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body));
    assert.deepEqual(replay.body.data?.createSaleReturn, firstReturn);

    const keyedRows = await testSql`
      select id, return_no, total_refund, cash_refund
      from sale_returns where sale_id = ${saleData.id} and client_return_id = ${clientReturnId}`;
    assert.equal(keyedRows.length, 1);
    assert.equal(keyedRows[0]?.id, firstReturn.id);

    const [firstRefundFlow] = await testSql`
      select count(*)::int as total from cash_flows
      where reference_type = 'SALE_RETURN' and reference_id = ${firstReturn.id}`;
    assert.equal(firstRefundFlow.total, 1);
    const [firstReturnMovement] = await testSql`
      select count(*)::int as total from stock_movements
      where reference_type = 'RETURN' and reference_id = ${firstReturn.id}`;
    assert.equal(firstReturnMovement.total, 1);

    const secondSale = await createSale(server, auth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000", cashReceived: "10000" }],
    });
    const secondSaleData = (
      secondSale.body.data?.createSale as {
        sale: { id: string; items: Array<{ id: string }> };
      }
    ).sale;
    const otherSale = await createReturn({
      saleId: secondSaleData.id,
      reason: "same key, different sale",
      items: [{ saleItemId: secondSaleData.items[0]!.id, qty: "1" }],
      refundMethod: "CASH",
      clientReturnId,
    });
    assert.equal(
      otherSale.body.errors,
      undefined,
      JSON.stringify(otherSale.body),
    );
    const otherSaleReturn = otherSale.body.data?.createSaleReturn as {
      id: string;
    };
    assert.notEqual(otherSaleReturn.id, firstReturn.id);
    const allKeyedRows = await testSql`
      select sale_id from sale_returns where client_return_id = ${clientReturnId}`;
    assert.equal(allKeyedRows.length, 2);

    const malformed = await createReturn({
      saleId: saleData.id,
      reason: "bad key",
      items: [{ saleItemId: saleData.items[0]!.id, qty: "1" }],
      refundMethod: "CASH",
      clientReturnId: "not-a-uuid",
    });
    assert.equal(errorCode(malformed.body), "VALIDATION_FAILED");

    const noKeyFirst = await createReturn({
      saleId: saleData.id,
      reason: "no key first",
      items: [{ saleItemId: saleData.items[0]!.id, qty: "1" }],
      refundMethod: "CASH",
    });
    const noKeySecond = await createReturn({
      saleId: saleData.id,
      reason: "no key second",
      items: [{ saleItemId: saleData.items[0]!.id, qty: "1" }],
      refundMethod: "CASH",
    });
    assert.equal(
      noKeyFirst.body.errors,
      undefined,
      JSON.stringify(noKeyFirst.body),
    );
    assert.equal(
      noKeySecond.body.errors,
      undefined,
      JSON.stringify(noKeySecond.body),
    );
    const noKeyFirstReturn = noKeyFirst.body.data?.createSaleReturn as {
      id: string;
      returnNo: string;
    };
    const noKeySecondReturn = noKeySecond.body.data?.createSaleReturn as {
      id: string;
      returnNo: string;
    };
    assert.notEqual(noKeyFirstReturn.id, noKeySecondReturn.id);
    assert.notEqual(noKeyFirstReturn.returnNo, noKeySecondReturn.returnNo);

    const exposed = await graphql(
      server,
      `
        query ($id: ID!) {
          sale(id: $id) {
            returns {
              id
              clientReturnId
            }
          }
        }
      `,
      { variables: { id: saleData.id }, headers: auth.headers },
    );
    assert.equal(exposed.body.errors, undefined, JSON.stringify(exposed.body));
    const exposedReturns = (
      exposed.body.data?.sale as {
        returns: Array<{ id: string; clientReturnId: string | null }>;
      }
    ).returns;
    assert.equal(
      exposedReturns.find((item) => item.id === firstReturn.id)?.clientReturnId,
      clientReturnId,
    );
    assert.equal(
      exposedReturns.find((item) => item.id === noKeyFirstReturn.id)
        ?.clientReturnId,
      null,
    );
    assert.equal(
      exposedReturns.find((item) => item.id === noKeySecondReturn.id)
        ?.clientReturnId,
      null,
    );
  } finally {
    await server.close();
  }
});

test("cash flows include auto sale/refund rows, manual rows, and close expected cash", async () => {
  const owner = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, owner);
    const product = await createProduct(auth, server);
    const shift = await openShift(auth, server, { openingCash: "50000" });

    const cashSale = await createSale(server, auth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "10",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "100000", cashReceived: "100000" }],
    });
    const saleData = (
      cashSale.body.data?.createSale as {
        sale: { id: string; items: Array<{ id: string }> };
      }
    ).sale;

    const splitSale = await createSale(server, auth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [
        { method: "CASH", amount: "5000", cashReceived: "5000" },
        { method: "QRIS", amount: "5000" },
      ],
    });
    const splitData = (
      splitSale.body.data?.createSale as {
        sale: {
          settlementMethod: string;
          payments: Array<{ method: string; shiftId: string | null }>;
        };
      }
    ).sale;
    assert.equal(splitData.settlementMethod, "MIXED");
    assert.equal(
      splitData.payments.find((payment) => payment.method === "QRIS")?.shiftId,
      null,
    );

    const refund = await graphql(
      server,
      `
        mutation ($input: CreateSaleReturnInput!) {
          createSaleReturn(input: $input) {
            id
            cashRefund
          }
        }
      `,
      {
        variables: {
          input: {
            saleId: saleData.id,
            reason: "refund",
            items: [{ saleItemId: saleData.items[0]!.id, qty: "3" }],
            refundMethod: "CASH",
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(
      (refund.body.data?.createSaleReturn as { cashRefund: string }).cashRefund,
      "30000",
    );

    const manualIn = await graphql(
      server,
      `
        mutation ($input: CreateCashFlowInput!) {
          createCashFlow(input: $input) {
            id
            type
            category
            amount
            source
            referenceType
            shiftId
          }
        }
      `,
      {
        variables: {
          input: {
            type: "IN",
            paymentMethod: "CASH",
            category: "OTHER",
            amount: "5000",
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(
      manualIn.body.errors,
      undefined,
      JSON.stringify(manualIn.body),
    );
    const manualOut = await graphql(
      server,
      `
        mutation ($input: CreateCashFlowInput!) {
          createCashFlow(input: $input) {
            id
            type
            category
            amount
            source
            referenceType
            shiftId
          }
        }
      `,
      {
        variables: {
          input: {
            type: "OUT",
            paymentMethod: "CASH",
            category: "EXPENSE",
            amount: "2000",
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(manualOut.body.errors, undefined);

    const close = await graphql(
      server,
      `
        mutation ($input: CloseShiftInput!) {
          closeShift(input: $input) {
            expectedCash
            actualCash
            status
          }
        }
      `,
      {
        variables: { input: { shiftId: shift.id, actualCash: "128000" } },
        headers: auth.headers,
      },
    );
    assert.equal(close.body.errors, undefined, JSON.stringify(close.body));
    const closed = close.body.data?.closeShift as {
      expectedCash: string;
      actualCash: string;
      status: string;
    };
    assert.equal(closed.expectedCash, "128000");
    assert.equal(closed.status, "CLOSED");

    const [saleFlow] = await testSql`
      select id, type, category, amount, shift_id, source, reference_id
      from cash_flows
      where reference_type = 'SALE_PAYMENT'
        and reference_id = (
          select id from sale_payments where sale_id = ${saleData.id} limit 1
        )`;
    assert.equal(saleFlow.type, "IN");
    assert.equal(saleFlow.category, "SALES");
    assert.equal(Number(saleFlow.amount), 100000);
    assert.equal(saleFlow.shift_id, shift.id);
    assert.equal(saleFlow.source, "AUTO");

    await assert.rejects(
      testSql`
        insert into cash_flows (
          type, payment_method, category, amount, shift_id, reference_type,
          reference_id, source, created_by
        )
        values (
          'IN', 'CASH', 'SALES', 100000, ${shift.id}, 'SALE_PAYMENT',
          ${saleFlow.reference_id}, 'AUTO', ${owner.id}
        )`,
      (error: unknown) => (error as { code?: string }).code === "23505",
    );

    const flows = await graphql(
      server,
      `
        {
          cashFlows(filter: {}) {
            items {
              id
              type
              category
              amount
              source
              referenceType
              shiftId
            }
            pageInfo {
              total
            }
          }
        }
      `,
      { headers: auth.headers },
    );
    assert.equal(flows.body.errors, undefined, JSON.stringify(flows.body));
  } finally {
    await server.close();
  }
});

test("role checks and error codes protect shift and sale operations", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const warehouseAuth = await webLogin(server, warehouse);
    const product = await createProduct(ownerAuth, server);
    const shift = await openShift(ownerAuth, server, { openingCash: "0" });

    const warehouseSale = await createSale(server, warehouseAuth.headers, {
      shiftId: shift.id,
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "1",
          unitPrice: "10000",
        },
      ],
      payments: [{ method: "CASH", amount: "10000" }],
    });
    assert.equal(errorCode(warehouseSale.body), "FORBIDDEN");

    const missingReason = await graphql(
      server,
      `
        mutation ($id: ID!, $reason: String!) {
          voidSale(id: $id, reason: $reason) {
            id
          }
        }
      `,
      {
        variables: { id: crypto.randomUUID(), reason: " " },
        headers: ownerAuth.headers,
      },
    );
    assert.equal(errorCode(missingReason.body), "VALIDATION_FAILED");
  } finally {
    await server.close();
  }
});

test("createCashFlow replays its clientRequestId and isolates principals", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const cashier = await createUser("CASHIER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const adminAuth = await webLogin(server, admin);
    const cashierAuth = await webLogin(server, cashier);
    const warehouseAuth = await webLogin(server, warehouse);
    const suffix = randomSuffix();
    const mutation = `
      mutation ($input: CreateCashFlowInput!) {
        createCashFlow(input: $input) {
          id
          type
          category
          amount
          source
          referenceType
          notes
        }
      }
    `;
    const flow = async (
      headers: Record<string, string>,
      input: Record<string, unknown>,
    ) =>
      graphql(server, mutation, {
        variables: { input },
        headers,
      });
    const countFor = async (notes: string) => {
      const [row] = await testSql`
        select count(*)::int as total
        from cash_flows
        where source = 'MANUAL' and notes = ${notes}`;
      return row.total as number;
    };

    const notes = `replay-${suffix}`;
    const clientRequestId = crypto.randomUUID();
    const keyedInput = {
      clientRequestId,
      type: "IN",
      paymentMethod: "CASH",
      category: "OTHER",
      amount: "5000",
      notes,
    };
    const first = await flow(ownerAuth.headers, keyedInput);
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstFlow = first.body.data?.createCashFlow as {
      id: string;
      type: string;
      category: string;
      amount: string;
      source: string;
      referenceType: string;
    };
    assert.equal(firstFlow.type, "IN");
    assert.equal(firstFlow.category, "OTHER");
    assert.equal(firstFlow.amount, "5000");
    assert.equal(firstFlow.source, "MANUAL");
    assert.equal(firstFlow.referenceType, "MANUAL");

    const replay = await flow(ownerAuth.headers, keyedInput);
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body));
    assert.equal(
      (replay.body.data?.createCashFlow as { id: string }).id,
      firstFlow.id,
    );
    assert.equal(await countFor(notes), 1);

    const changed = await flow(ownerAuth.headers, {
      ...keyedInput,
      amount: "6000",
    });
    assert.equal(errorCode(changed.body), "CONFLICT");
    assert.equal(await countFor(notes), 1);

    const concurrentNotes = `concurrent-${suffix}`;
    const concurrentInput = {
      clientRequestId: crypto.randomUUID(),
      type: "OUT",
      paymentMethod: "TRANSFER",
      category: "EXPENSE",
      amount: "7000",
      notes: concurrentNotes,
    };
    const concurrent = await Promise.all([
      flow(ownerAuth.headers, concurrentInput),
      flow(ownerAuth.headers, concurrentInput),
    ]);
    const concurrentFlows = concurrent.map((result) => {
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return result.body.data?.createCashFlow as { id: string };
    });
    assert.equal(concurrentFlows[0]?.id, concurrentFlows[1]?.id);
    assert.equal(await countFor(concurrentNotes), 1);

    const sharedNotes = `shared-${suffix}`;
    const sharedInput = {
      clientRequestId: crypto.randomUUID(),
      type: "IN",
      paymentMethod: "CASH",
      category: "CAPITAL",
      amount: "8000",
      notes: sharedNotes,
    };
    const ownerFlow = await flow(ownerAuth.headers, sharedInput);
    const adminFlow = await flow(adminAuth.headers, sharedInput);
    assert.equal(
      ownerFlow.body.errors,
      undefined,
      JSON.stringify(ownerFlow.body),
    );
    assert.equal(
      adminFlow.body.errors,
      undefined,
      JSON.stringify(adminFlow.body),
    );
    assert.notEqual(
      (ownerFlow.body.data?.createCashFlow as { id: string }).id,
      (adminFlow.body.data?.createCashFlow as { id: string }).id,
    );
    assert.equal(await countFor(sharedNotes), 2);

    const invalidNotes = `invalid-${suffix}`;
    const invalid = await flow(ownerAuth.headers, {
      ...keyedInput,
      clientRequestId: "not-a-uuid",
      notes: invalidNotes,
    });
    assert.equal(errorCode(invalid.body), "VALIDATION_FAILED");
    assert.equal(await countFor(invalidNotes), 0);

    const legacyNotes = `legacy-${suffix}`;
    const legacyInput = {
      type: "OUT",
      paymentMethod: "CASH",
      category: "OTHER",
      amount: "1000",
      notes: legacyNotes,
    };
    const legacyFirst = await flow(ownerAuth.headers, legacyInput);
    const legacySecond = await flow(ownerAuth.headers, legacyInput);
    assert.equal(
      legacyFirst.body.errors,
      undefined,
      JSON.stringify(legacyFirst.body),
    );
    assert.equal(
      legacySecond.body.errors,
      undefined,
      JSON.stringify(legacySecond.body),
    );
    assert.equal(await countFor(legacyNotes), 2);

    const deniedCashier = await flow(cashierAuth.headers, {
      ...keyedInput,
      clientRequestId: crypto.randomUUID(),
      notes: `denied-cashier-${suffix}`,
    });
    assert.equal(errorCode(deniedCashier.body), "FORBIDDEN");
    const deniedWarehouse = await flow(warehouseAuth.headers, {
      ...keyedInput,
      clientRequestId: crypto.randomUUID(),
      notes: `denied-warehouse-${suffix}`,
    });
    assert.equal(errorCode(deniedWarehouse.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});
