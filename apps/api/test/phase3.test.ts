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
import { purgeExpiredWriteRequests } from "../src/idempotency/write-requests.ts";
import { purgeExpiredStockRequests } from "../src/stock/idempotency.ts";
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

async function createUser(role: TestUser["role"] = "OWNER"): Promise<TestUser> {
  const suffix = randomSuffix();
  const username = `phase3-${suffix}`;
  const password = "phase3-password";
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
      ${`Phase3 ${suffix}`}, ${username}, ${passwordHash},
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
  return {
    user,
    headers: { cookie, "x-csrf-token": csrf },
  };
}

async function createCategory(auth: WebAuth, server: TestServer) {
  const result = await graphql(
    server,
    `
      mutation ($input: CategoryInput!) {
        createCategory(input: $input) {
          id
          name
        }
      }
    `,
    {
      variables: { input: { name: `Category ${randomSuffix()}` } },
      headers: auth.headers,
    },
  );
  assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
  return result.body.data?.createCategory as { id: string; name: string };
}

async function createSupplier(auth: WebAuth, server: TestServer) {
  const result = await graphql(
    server,
    `
      mutation ($input: SupplierInput!) {
        createSupplier(input: $input) {
          id
          name
        }
      }
    `,
    {
      variables: { input: { name: `Supplier ${randomSuffix()}` } },
      headers: auth.headers,
    },
  );
  assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
  return result.body.data?.createSupplier as { id: string; name: string };
}

async function createProduct(
  auth: WebAuth,
  server: TestServer,
  options: { categoryId?: string } = {},
) {
  const suffix = randomSuffix();
  const categoryId =
    options.categoryId ?? (await createCategory(auth, server)).id;
  const result = await graphql(
    server,
    `
      mutation ($input: CreateProductInput!) {
        createProduct(input: $input) {
          id
          name
          sku
          baseUnit
          avgCost
          isActive
          units {
            id
            unitName
            conversionQty
            sellingPrice
            barcode
          }
          thresholds {
            location
            minQty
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
            {
              unitName: "pcs",
              conversionQty: "1",
              sellingPrice: "1000",
              barcode: `BAR-${suffix}`,
            },
            {
              unitName: "dus",
              conversionQty: "12",
              sellingPrice: "12000",
            },
          ],
          thresholds: [
            { location: "WAREHOUSE", minQty: "5" },
            { location: "STORE", minQty: "3" },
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
    units: Array<{
      id: string;
      unitName: string;
      conversionQty: string;
      sellingPrice: string;
    }>;
  };
}

function unit(
  product: { units: Array<{ id: string; unitName: string }> },
  name: string,
) {
  const value = product.units.find((unit) => unit.unitName === name);
  assert.ok(value);
  return value;
}

test("catalog CRUD enforces the base-unit rule and allow-listed sorting", async () => {
  const user = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, user);
    const category = await createCategory(auth, server);
    const product = await createProduct(auth, server, {
      categoryId: category.id,
    });
    assert.equal(product.units[0]?.conversionQty, "1.000");

    const invalidBase = await graphql(
      server,
      `
        mutation ($input: CreateProductInput!) {
          createProduct(input: $input) {
            id
          }
        }
      `,
      {
        variables: {
          input: {
            sku: `BAD-${randomSuffix()}`,
            name: "Bad base",
            categoryId: category.id,
            baseUnit: "pcs",
            units: [
              { unitName: "pcs", conversionQty: "1", sellingPrice: "1000" },
              { unitName: "box", conversionQty: "1", sellingPrice: "5000" },
            ],
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(errorCode(invalidBase.body), "VALIDATION_FAILED");

    const list = await graphql(
      server,
      `
        query ($filter: ProductFilter) {
          products(
            filter: $filter
            page: { page: 1, pageSize: 1 }
            sort: { field: "name", direction: ASC }
          ) {
            items {
              id
              name
            }
            pageInfo {
              page
              pageSize
              total
              totalPages
            }
          }
        }
      `,
      {
        variables: { filter: { search: product.name } },
        headers: auth.headers,
      },
    );
    assert.equal(list.body.errors, undefined, JSON.stringify(list.body));
    const page = list.body.data?.products as {
      items: Array<{ id: string; name: string }>;
      pageInfo: {
        page: number;
        pageSize: number;
        total: number;
        totalPages: number;
      };
    };
    assert.equal(page.pageInfo.total, 1);
    assert.equal(page.pageInfo.pageSize, 1);
    assert.equal(page.pageInfo.totalPages, 1);

    const invalidSort = await graphql(
      server,
      `
        {
          products(sort: { field: "dropTable", direction: ASC }) {
            pageInfo {
              total
            }
          }
        }
      `,
      { headers: auth.headers },
    );
    assert.equal(errorCode(invalidSort.body), "VALIDATION_FAILED");

    const updated = await graphql(
      server,
      `
        mutation ($id: ID!, $input: UpdateProductInput!) {
          updateProduct(id: $id, input: $input) {
            id
            name
            isActive
            units {
              unitName
              sellingPrice
            }
          }
        }
      `,
      {
        variables: {
          id: product.id,
          input: {
            name: `${product.name} updated`,
            units: [
              {
                productUnitId: unit(product, "pcs").id,
                unitName: "pcs",
                conversionQty: "1",
                sellingPrice: "1500",
              },
              {
                productUnitId: unit(product, "dus").id,
                unitName: "dus",
                conversionQty: "12",
                sellingPrice: "15000",
              },
            ],
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(updated.body.errors, undefined, JSON.stringify(updated.body));

    const archived = await graphql(
      server,
      `
        mutation ($id: ID!) {
          setProductActive(id: $id, active: false) {
            id
            isActive
          }
        }
      `,
      { variables: { id: product.id }, headers: auth.headers },
    );
    assert.equal(
      (archived.body.data?.setProductActive as { isActive: boolean }).isActive,
      false,
    );

    const supplier = await createSupplier(auth, server);
    const customer = await graphql(
      server,
      `
        mutation ($input: CustomerInput!) {
          createCustomer(input: $input) {
            id
            name
            outstandingReceivable
          }
        }
      `,
      {
        variables: { input: { name: `Customer ${randomSuffix()}` } },
        headers: auth.headers,
      },
    );
    assert.equal(customer.body.errors, undefined);
    const customerId = (customer.body.data?.createCustomer as { id: string })
      .id;
    const customerUpdated = await graphql(
      server,
      `
        mutation ($id: ID!, $input: CustomerInput!) {
          updateCustomer(id: $id, input: $input) {
            id
            name
            isActive
          }
          setCustomerActive(id: $id, active: false) {
            id
            isActive
          }
        }
      `,
      {
        variables: { id: customerId, input: { name: "Customer Updated" } },
        headers: auth.headers,
      },
    );
    assert.equal(customerUpdated.body.errors, undefined);

    const lists = await graphql(
      server,
      `
        {
          suppliers(
            filter: { search: "" }
            page: { page: 1, pageSize: 10 }
            sort: { field: "name", direction: ASC }
          ) {
            items {
              id
              name
            }
            pageInfo {
              total
            }
          }
          customers(
            page: { page: 1, pageSize: 10 }
            sort: { field: "name", direction: ASC }
          ) {
            items {
              id
              name
              outstandingReceivable
            }
            pageInfo {
              total
            }
          }
          categories {
            id
            name
          }
        }
      `,
      { headers: auth.headers },
    );
    assert.equal(lists.body.errors, undefined, JSON.stringify(lists.body));

    const sync = await graphql(
      server,
      `
        {
          catalogSync {
            serverTime
            products {
              id
              updatedAt
              units {
                barcode
                conversionQty
              }
            }
            categories {
              id
              name
              updatedAt
            }
            suppliers {
              id
              updatedAt
            }
            tombstones {
              entityType
              entityId
              deletedAt
            }
          }
        }
      `,
      { headers: auth.headers },
    );
    assert.equal(sync.body.errors, undefined, JSON.stringify(sync.body));
    assert.ok(supplier.id);
  } finally {
    await server.close();
  }
});

test("updateProduct replaces the complete unit set and protects referenced units", async () => {
  const user = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, user);
    const product = await createProduct(auth, server);
    const pcs = unit(product, "pcs");
    const dus = unit(product, "dus");
    const update = (
      id: string,
      units: Array<Record<string, unknown>>,
      extra: Record<string, unknown> = {},
    ) =>
      graphql(
        server,
        `
          mutation ($id: ID!, $input: UpdateProductInput!) {
            updateProduct(id: $id, input: $input) {
              id
              name
              units {
                id
                unitName
                conversionQty
              }
            }
          }
        `,
        {
          variables: { id, input: { units, ...extra } },
          headers: auth.headers,
        },
      );

    const missingBase = await update(product.id, [
      {
        productUnitId: pcs.id,
        unitName: "pcs",
        conversionQty: "12",
        sellingPrice: "1200",
      },
      {
        productUnitId: dus.id,
        unitName: "dus",
        conversionQty: "6",
        sellingPrice: "2400",
      },
    ]);
    assert.equal(errorCode(missingBase.body), "VALIDATION_FAILED");

    const twoBases = await update(product.id, [
      {
        productUnitId: pcs.id,
        unitName: "pcs",
        conversionQty: "1",
        sellingPrice: "1200",
      },
      {
        productUnitId: dus.id,
        unitName: "dus",
        conversionQty: "1",
        sellingPrice: "1200",
      },
    ]);
    assert.equal(errorCode(twoBases.body), "VALIDATION_FAILED");

    const duplicateIds = await update(product.id, [
      {
        productUnitId: pcs.id,
        unitName: "pcs",
        conversionQty: "1",
        sellingPrice: "1200",
      },
      {
        productUnitId: pcs.id,
        unitName: "pcs-2",
        conversionQty: "2",
        sellingPrice: "2400",
      },
    ]);
    assert.equal(errorCode(duplicateIds.body), "VALIDATION_FAILED");

    const other = await createProduct(auth, server);
    const foreign = await update(product.id, [
      {
        productUnitId: unit(other, "pcs").id,
        unitName: "pcs",
        conversionQty: "1",
        sellingPrice: "1000",
      },
    ]);
    assert.equal(errorCode(foreign.body), "NOT_FOUND");
    const invalid = await update(product.id, [
      {
        productUnitId: "not-a-uuid",
        unitName: "pcs",
        conversionQty: "1",
        sellingPrice: "1000",
      },
    ]);
    assert.equal(errorCode(invalid.body), "NOT_FOUND");

    const removed = await update(product.id, [
      {
        productUnitId: pcs.id,
        unitName: "pcs",
        conversionQty: "1",
        sellingPrice: "1200",
      },
    ]);
    assert.equal(removed.body.errors, undefined, JSON.stringify(removed.body));
    const removedProduct = removed.body.data?.updateProduct as {
      units: Array<{ id: string; unitName: string }>;
    };
    assert.deepEqual(
      removedProduct.units.map((entry) => entry.unitName),
      ["pcs"],
    );
    assert.equal(removedProduct.units[0]?.id, pcs.id);

    const protectedProduct = await createProduct(auth, server);
    const protectedPcs = unit(protectedProduct, "pcs");
    const protectedDus = unit(protectedProduct, "dus");
    const supplier = await createSupplier(auth, server);
    const purchase = await graphql(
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
            supplierId: supplier.id,
            supplierInvoiceNo: `INV-${randomSuffix()}`,
            dueDate: "2026-12-31",
            items: [
              {
                productId: protectedProduct.id,
                productUnitId: protectedDus.id,
                qty: "1",
                unitCost: "12000",
              },
            ],
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(
      purchase.body.errors,
      undefined,
      JSON.stringify(purchase.body),
    );

    const blocked = await update(
      protectedProduct.id,
      [
        {
          productUnitId: protectedPcs.id,
          unitName: "pcs",
          conversionQty: "1",
          sellingPrice: "1200",
        },
      ],
      { name: "Name must roll back" },
    );
    assert.equal(errorCode(blocked.body), "CONFLICT");
    assert.match(blocked.body.errors?.[0]?.message ?? "", /dipakai transaksi/);

    const after = await graphql(
      server,
      `
        query ($id: ID!) {
          product(id: $id) {
            name
            units {
              id
            }
          }
        }
      `,
      { variables: { id: protectedProduct.id }, headers: auth.headers },
    );
    assert.equal(after.body.errors, undefined, JSON.stringify(after.body));
    const view = after.body.data?.product as {
      name: string;
      units: Array<{ id: string }>;
    };
    assert.equal(view.name, protectedProduct.name);
    assert.equal(view.units.length, 2);
    assert.ok(view.units.some((entry) => entry.id === protectedDus.id));
  } finally {
    await server.close();
  }
});

test("receive creates qty_base, purchase, movements, and negative stock flags", async () => {
  const user = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, user);
    const product = await createProduct(auth, server);
    const supplier = await createSupplier(auth, server);

    const received = await graphql(
      server,
      `
        mutation ($input: ReceiveStockInput!) {
          receiveStock(input: $input) {
            purchase {
              id
              purchaseNo
              totalAmount
              paid
              outstanding
              paymentStatus
              items {
                qty
                qtyBase
                unitCost
                subtotal
                unit {
                  unitName
                }
              }
            }
            movements {
              id
              qtyChange
              movementType
              location
              flagged
              product {
                id
              }
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            supplierId: supplier.id,
            location: "WAREHOUSE",
            items: [
              {
                productId: product.id,
                productUnitId: unit(product, "dus").id,
                qty: "2",
                unitCost: "10000",
              },
            ],
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(
      received.body.errors,
      undefined,
      JSON.stringify(received.body),
    );
    const payload = received.body.data?.receiveStock as {
      purchase: {
        id: string;
        totalAmount: string;
        outstanding: string;
        items: Array<{ qty: string; qtyBase: string; subtotal: string }>;
      };
      movements: Array<{
        id: string;
        qtyChange: string;
        movementType: string;
        location: string;
        flagged: boolean;
      }>;
    };
    assert.equal(payload.purchase.totalAmount, "20000");
    assert.equal(payload.purchase.outstanding, "20000");
    assert.equal(payload.purchase.items[0]?.qtyBase, "24.000");
    assert.equal(payload.purchase.items[0]?.subtotal, "20000");
    assert.equal(payload.movements.length, 1);
    assert.equal(payload.movements[0]?.qtyChange, "24.000");
    assert.equal(payload.movements[0]?.movementType, "PURCHASE");
    assert.equal(payload.movements[0]?.flagged, false);

    const balance = await graphql(
      server,
      `
        query ($id: ID!) {
          stockBalances(filter: { productId: $id }) {
            items {
              qty
              location
              status
              isNegative
              minQty
            }
            pageInfo {
              total
            }
          }
        }
      `,
      { variables: { id: product.id }, headers: auth.headers },
    );
    const balanceItem = (
      balance.body.data?.stockBalances as {
        items: Array<{ qty: string; location: string; status: string }>;
      }
    ).items.find((item) => item.location === "WAREHOUSE");
    assert.equal(balanceItem?.qty, "24.000");
    assert.equal(balanceItem?.status, "OK");

    const summary = await graphql(
      server,
      `
        {
          lowStockProducts(location: WAREHOUSE) {
            qty
            status
          }
          stockSummary(location: WAREHOUSE) {
            okCount
            lowCount
            outCount
            negativeCount
            totalValue
            byLocation {
              location
              totalQty
              value
            }
          }
        }
      `,
      { headers: auth.headers },
    );
    assert.equal(summary.body.errors, undefined, JSON.stringify(summary.body));
    assert.ok(
      (summary.body.data?.stockSummary as { okCount: number }).okCount >= 1,
    );

    const transfer = await graphql(
      server,
      `
        mutation ($input: CreateTransferInput!) {
          createTransfer(input: $input) {
            id
            status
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
                productId: product.id,
                productUnitId: unit(product, "dus").id,
                qty: "3",
              },
            ],
          },
        },
        headers: auth.headers,
      },
    );
    const transferId = (transfer.body.data?.createTransfer as { id: string })
      .id;

    const completed = await graphql(
      server,
      `
        mutation ($id: ID!) {
          completeTransfer(id: $id) {
            id
            status
            items {
              qty
              qtyBase
            }
          }
        }
      `,
      { variables: { id: transferId }, headers: auth.headers },
    );
    assert.equal(
      completed.body.errors,
      undefined,
      JSON.stringify(completed.body),
    );
    assert.equal(
      (completed.body.data?.completeTransfer as { status: string }).status,
      "COMPLETED",
    );

    const after = await graphql(
      server,
      `
        query ($id: ID!) {
          stockBalances(filter: { productId: $id }) {
            items {
              qty
              location
              status
              isNegative
            }
          }
          stockMovements(filter: { productId: $id, flagged: true }) {
            items {
              id
              qtyChange
              movementType
              flagged
              flagReason
            }
          }
        }
      `,
      { variables: { id: product.id }, headers: auth.headers },
    );
    const afterData = after.body.data as {
      stockBalances: {
        items: Array<{
          qty: string;
          location: string;
          status: string;
          isNegative: boolean;
        }>;
      };
      stockMovements: {
        items: Array<{
          qtyChange: string;
          movementType: string;
          flagged: boolean;
          flagReason: string;
        }>;
      };
    };
    const warehouse = afterData.stockBalances.items.find(
      (item) => item.location === "WAREHOUSE",
    );
    const store = afterData.stockBalances.items.find(
      (item) => item.location === "STORE",
    );
    assert.equal(warehouse?.qty, "-12.000");
    assert.equal(warehouse?.status, "OUT");
    assert.equal(warehouse?.isNegative, true);
    assert.equal(store?.qty, "36.000");
    assert.ok(
      afterData.stockMovements.items.some(
        (movement) =>
          movement.movementType === "TRANSFER_OUT" &&
          movement.flagged &&
          movement.flagReason === "NEGATIVE_STOCK",
      ),
    );
  } finally {
    await server.close();
  }
});

test("adjust and opname submit/approve/reject follow the review workflow", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const warehouseAuth = await webLogin(server, warehouse);
    const product = await createProduct(ownerAuth, server);

    const adjusted = await graphql(
      server,
      `
        mutation ($input: AdjustStockInput!) {
          adjustStock(input: $input) {
            opname {
              id
              opnameNo
              status
              submittedAt
              items {
                systemQty
                physicalQty
                diffQty
              }
            }
            movements {
              id
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "STORE",
            productId: product.id,
            physicalQty: "20",
            systemQty: "0",
            reason: "stock count",
          },
        },
        headers: warehouseAuth.headers,
      },
    );
    assert.equal(
      adjusted.body.errors,
      undefined,
      JSON.stringify(adjusted.body),
    );
    const adjustPayload = adjusted.body.data?.adjustStock as {
      opname: { id: string; status: string; items: Array<{ diffQty: string }> };
      movements: unknown[];
    };
    assert.equal(adjustPayload.opname.status, "PENDING");
    assert.equal(adjustPayload.opname.items[0]?.diffQty, "20.000");
    assert.equal(adjustPayload.movements.length, 0);

    const submit = await graphql(
      server,
      `
        mutation ($id: ID!) {
          submitOpname(id: $id) {
            id
            status
            submittedAt
          }
        }
      `,
      {
        variables: { id: adjustPayload.opname.id },
        headers: warehouseAuth.headers,
      },
    );
    assert.equal(
      (submit.body.data?.submitOpname as { status: string }).status,
      "PENDING",
    );

    const updateLocked = await graphql(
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
          id: adjustPayload.opname.id,
          input: { items: [{ productId: product.id, physicalQty: "10" }] },
        },
        headers: warehouseAuth.headers,
      },
    );
    assert.equal(errorCode(updateLocked.body), "CONFLICT");

    const denied = await graphql(
      server,
      `
        mutation ($id: ID!) {
          approveOpname(id: $id) {
            id
          }
        }
      `,
      {
        variables: { id: adjustPayload.opname.id },
        headers: warehouseAuth.headers,
      },
    );
    assert.equal(errorCode(denied.body), "FORBIDDEN");

    const approved = await graphql(
      server,
      `
        mutation ($id: ID!) {
          approveOpname(id: $id) {
            id
            status
            reviewedAt
            items {
              diffQty
            }
          }
        }
      `,
      {
        variables: { id: adjustPayload.opname.id },
        headers: ownerAuth.headers,
      },
    );
    assert.equal(
      (approved.body.data?.approveOpname as { status: string }).status,
      "APPROVED",
    );

    const balance = await graphql(
      server,
      `{ stockBalances(filter: { productId: "${product.id}", location: STORE }) {
        items { qty }
      } }`,
      { headers: ownerAuth.headers },
    );
    assert.equal(
      (balance.body.data?.stockBalances as { items: Array<{ qty: string }> })
        .items[0]?.qty,
      "20.000",
    );

    const rejectedOpname = await graphql(
      server,
      `
        mutation ($input: CreateOpnameInput!) {
          createOpname(input: $input) {
            id
            status
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "STORE",
            items: [{ productId: product.id, physicalQty: "15" }],
          },
        },
        headers: warehouseAuth.headers,
      },
    );
    const rejectedId = (
      rejectedOpname.body.data?.createOpname as { id: string }
    ).id;
    await graphql(
      server,
      `
        mutation ($id: ID!) {
          submitOpname(id: $id) {
            id
          }
        }
      `,
      {
        variables: { id: rejectedId },
        headers: warehouseAuth.headers,
      },
    );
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
      { variables: { id: rejectedId }, headers: ownerAuth.headers },
    );
    assert.equal(
      (rejected.body.data?.rejectOpname as { status: string }).status,
      "REJECTED",
    );

    const afterReject = await graphql(
      server,
      `{ stockBalances(filter: { productId: "${product.id}", location: STORE }) {
        items { qty }
      } }`,
      { headers: ownerAuth.headers },
    );
    assert.equal(
      (
        afterReject.body.data?.stockBalances as {
          items: Array<{ qty: string }>;
        }
      ).items[0]?.qty,
      "20.000",
    );
  } finally {
    await server.close();
  }
});

test("transfer completion and cancellation only append movements when completed", async () => {
  const user = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, user);
    const product = await createProduct(auth, server);
    const supplier = await createSupplier(auth, server);

    await graphql(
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
            supplierId: supplier.id,
            location: "WAREHOUSE",
            items: [
              {
                productId: product.id,
                productUnitId: unit(product, "dus").id,
                qty: "2",
                unitCost: "10000",
              },
            ],
          },
        },
        headers: auth.headers,
      },
    );

    const createTransfer = async () =>
      (
        await graphql(
          server,
          `
            mutation ($input: CreateTransferInput!) {
              createTransfer(input: $input) {
                id
                status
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
                    productId: product.id,
                    productUnitId: unit(product, "dus").id,
                    qty: "1",
                  },
                ],
              },
            },
            headers: auth.headers,
          },
        )
      ).body.data?.createTransfer as { id: string; status: string };

    const cancelled = await createTransfer();
    const cancelResult = await graphql(
      server,
      `
        mutation ($id: ID!) {
          cancelTransfer(id: $id) {
            id
            status
          }
        }
      `,
      { variables: { id: cancelled.id }, headers: auth.headers },
    );
    assert.equal(
      (cancelResult.body.data?.cancelTransfer as { status: string }).status,
      "CANCELLED",
    );

    const cancelledMovements = await graphql(
      server,
      `
        query ($id: ID!) {
          stockMovements(filter: { referenceType: TRANSFER }) {
            items {
              id
            }
          }
          transfer(id: $id) {
            id
            status
            items {
              id
            }
          }
        }
      `,
      { variables: { id: cancelled.id }, headers: auth.headers },
    );
    assert.equal(
      (cancelledMovements.body.data?.transfer as { status: string }).status,
      "CANCELLED",
    );

    const cancelledMovementCount = await testSql`
      select count(*)::int as total
      from stock_movements
      where reference_type = 'TRANSFER' and reference_id = ${cancelled.id}`;
    assert.equal(cancelledMovementCount[0]?.total, 0);

    const completed = await createTransfer();
    const completeResult = await graphql(
      server,
      `
        mutation ($id: ID!) {
          completeTransfer(id: $id) {
            id
            status
            reviewedAt
            completedAt
            items {
              qty
              qtyBase
            }
          }
        }
      `,
      { variables: { id: completed.id }, headers: auth.headers },
    );
    assert.equal(
      (completeResult.body.data?.completeTransfer as { status: string }).status,
      "COMPLETED",
    );

    const movements = await testSql`
      select movement_type, location, qty_change
      from stock_movements
      where reference_type = 'TRANSFER' and reference_id = ${completed.id}
      order by movement_type`;
    assert.deepEqual(
      movements.map((row) => [
        row.movement_type,
        row.location,
        Number(row.qty_change),
      ]),
      [
        ["TRANSFER_OUT", "WAREHOUSE", -12],
        ["TRANSFER_IN", "STORE", 12],
      ],
    );
  } finally {
    await server.close();
  }
});

test("purchasing payments create auto cash flows and payables stay OPEN-only", async () => {
  const user = await createUser("OWNER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, user);
    const product = await createProduct(auth, server);
    const supplier = await createSupplier(auth, server);

    const created = await graphql(
      server,
      `
        mutation ($input: CreatePurchaseInput!) {
          createPurchase(input: $input) {
            id
            purchaseNo
            status
            totalAmount
            paid
            outstanding
            paymentStatus
            items {
              qty
              qtyBase
              unitCost
              subtotal
            }
          }
        }
      `,
      {
        variables: {
          input: {
            supplierId: supplier.id,
            supplierInvoiceNo: `INV-${randomSuffix()}`,
            dueDate: "2026-12-31",
            items: [
              {
                productId: product.id,
                productUnitId: unit(product, "pcs").id,
                qty: "5",
                unitCost: "1000",
              },
            ],
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(created.body.errors, undefined, JSON.stringify(created.body));
    const purchase = created.body.data?.createPurchase as {
      id: string;
      totalAmount: string;
      status: string;
    };
    assert.equal(purchase.totalAmount, "5000");
    assert.equal(purchase.status, "OPEN");

    const payment = await graphql(
      server,
      `
        mutation ($input: AddPurchasePaymentInput!) {
          addPurchasePayment(input: $input) {
            id
            totalAmount
            paid
            outstanding
            paymentStatus
            payments {
              id
              amount
              paymentMethod
            }
          }
        }
      `,
      {
        variables: {
          input: {
            purchaseId: purchase.id,
            amount: "2000",
            paymentMethod: "TRANSFER",
            reference: "TRX-1",
          },
        },
        headers: auth.headers,
      },
    );
    assert.equal(payment.body.errors, undefined, JSON.stringify(payment.body));
    const paidPurchase = payment.body.data?.addPurchasePayment as {
      paid: string;
      outstanding: string;
      paymentStatus: string;
      payments: Array<{ id: string }>;
    };
    assert.equal(paidPurchase.paid, "2000");
    assert.equal(paidPurchase.outstanding, "3000");
    assert.equal(paidPurchase.paymentStatus, "PARTIAL");

    const paymentId = paidPurchase.payments[0]!.id;
    const cashFlows = await testSql`
      select id, type, category, source, amount, reference_type, reference_id
      from cash_flows
      where reference_type = 'PURCHASE_PAYMENT' and reference_id = ${paymentId}`;
    assert.equal(cashFlows.length, 1);
    assert.equal(cashFlows[0]?.type, "OUT");
    assert.equal(cashFlows[0]?.category, "PURCHASE");
    assert.equal(cashFlows[0]?.source, "AUTO");
    assert.equal(Number(cashFlows[0]?.amount), 2000);

    await assert.rejects(
      testSql`
        insert into cash_flows (
          type, payment_method, category, amount, reference_type,
          reference_id, source, created_by
        )
        values (
          'OUT', 'TRANSFER', 'PURCHASE', 2000, 'PURCHASE_PAYMENT',
          ${paymentId}, 'AUTO', ${user.id}
        )`,
      (error: unknown) => (error as { code?: string }).code === "23505",
    );

    const listed = await graphql(
      server,
      `
        query ($supplierId: ID!) {
          purchases(
            filter: { supplierId: $supplierId }
            page: { page: 1, pageSize: 10 }
            sort: { field: "createdAt", direction: DESC }
          ) {
            items {
              id
              purchaseNo
              status
              totalAmount
              paid
              outstanding
              paymentStatus
              items {
                qtyBase
              }
            }
            pageInfo {
              total
            }
          }
        }
      `,
      { variables: { supplierId: supplier.id }, headers: auth.headers },
    );
    assert.equal(listed.body.errors, undefined, JSON.stringify(listed.body));
    const listedPage = listed.body.data?.purchases as {
      items: Array<{ id: string; paymentStatus: string }>;
      pageInfo: { total: number };
    };
    assert.ok(listedPage.items.some((item) => item.id === purchase.id));
    assert.equal(
      listedPage.items.find((item) => item.id === purchase.id)?.paymentStatus,
      "PARTIAL",
    );

    const detail = await graphql(
      server,
      `
        query ($id: ID!) {
          purchase(id: $id) {
            id
            purchaseNo
            items {
              id
            }
          }
        }
      `,
      { variables: { id: purchase.id }, headers: auth.headers },
    );
    assert.equal(detail.body.errors, undefined, JSON.stringify(detail.body));

    const payables = await graphql(
      server,
      `
        query ($supplierId: ID!) {
          payables(filter: { supplierId: $supplierId }) {
            items {
              purchaseNo
              outstanding
              paymentStatus
              supplier {
                id
                name
              }
            }
            pageInfo {
              total
            }
          }
        }
      `,
      { variables: { supplierId: supplier.id }, headers: auth.headers },
    );
    assert.equal(
      payables.body.errors,
      undefined,
      JSON.stringify(payables.body),
    );
    const payablePage = payables.body.data?.payables as {
      items: Array<{ purchaseNo: string; outstanding: string }>;
      pageInfo: { total: number };
    };
    assert.ok(
      payablePage.items.some(
        (item) =>
          item.purchaseNo ===
          (created.body.data?.createPurchase as { purchaseNo: string })
            .purchaseNo,
      ),
    );

    const cancelled = await graphql(
      server,
      `
        mutation ($id: ID!) {
          cancelPurchase(id: $id) {
            id
            status
          }
        }
      `,
      { variables: { id: purchase.id }, headers: auth.headers },
    );
    assert.equal(
      (cancelled.body.data?.cancelPurchase as { status: string }).status,
      "CANCELLED",
    );

    const cancelMovements = await testSql`
      select movement_type, sum(qty_change)::numeric(12,3) as qty
      from stock_movements
      where reference_type = 'PURCHASE' and reference_id = ${purchase.id}
      group by movement_type
      order by movement_type`;
    assert.deepEqual(
      cancelMovements.map((row) => [row.movement_type, Number(row.qty)]),
      [
        ["PURCHASE", 5],
        ["PURCHASE_CANCEL", -5],
      ],
    );

    const afterCancel = await graphql(
      server,
      `
        query ($supplierId: ID!) {
          payables(filter: { supplierId: $supplierId }) {
            pageInfo {
              total
            }
          }
        }
      `,
      { variables: { supplierId: supplier.id }, headers: auth.headers },
    );
    assert.equal(
      (afterCancel.body.data?.payables as { pageInfo: { total: number } })
        .pageInfo.total,
      0,
    );
  } finally {
    await server.close();
  }
});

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

async function nativeWarehouseAuth(
  server: TestServer,
  user: TestUser,
): Promise<Record<string, string>> {
  const key = createDeviceKey();
  const enroll = await graphql(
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
          name: `Warehouse ${randomSuffix()}`,
          platform: "ANDROID",
          keyId: key.keyId,
          publicKey: key.publicKey,
        },
      },
    },
  );
  const deviceId = (
    enroll.body.data?.enrollDevice as { device: { id: string } }
  ).device.id;
  await testSql`
    update devices set status = 'ACTIVE', enrolled_at = now()
    where id = ${deviceId}`;

  const nonce = await nonceFor(server, deviceId, key.keyId);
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
        "x-client-platform": "ANDROID",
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
  assert.ok(accessToken);
  return {
    authorization: `Bearer ${accessToken}`,
    "x-client-platform": "ANDROID",
  };
}

test("WAREHOUSE can receive and adjust through native auth but cannot approve opname", async () => {
  const warehouse = await createUser("WAREHOUSE");
  const owner = await createUser("OWNER");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const product = await createProduct(ownerAuth, server);
    const supplier = await createSupplier(ownerAuth, server);
    const nativeHeaders = await nativeWarehouseAuth(server, warehouse);

    const received = await graphql(
      server,
      `
        mutation ($input: ReceiveStockInput!) {
          receiveStock(input: $input) {
            purchase {
              id
              totalAmount
            }
            movements {
              qtyChange
              movementType
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            supplierId: supplier.id,
            location: "WAREHOUSE",
            items: [
              {
                productId: product.id,
                productUnitId: unit(product, "pcs").id,
                qty: "10",
                unitCost: "1000",
              },
            ],
          },
        },
        headers: nativeHeaders,
      },
    );
    assert.equal(
      received.body.errors,
      undefined,
      JSON.stringify(received.body),
    );

    const adjusted = await graphql(
      server,
      `
        mutation ($input: AdjustStockInput!) {
          adjustStock(input: $input) {
            opname {
              id
              status
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "WAREHOUSE",
            productId: product.id,
            physicalQty: "8",
            reason: "native count",
          },
        },
        headers: nativeHeaders,
      },
    );
    assert.equal(
      adjusted.body.errors,
      undefined,
      JSON.stringify(adjusted.body),
    );
    const opnameId = (
      adjusted.body.data?.adjustStock as { opname: { id: string } }
    ).opname.id;

    const denied = await graphql(
      server,
      `
        mutation ($id: ID!) {
          approveOpname(id: $id) {
            id
          }
        }
      `,
      { variables: { id: opnameId }, headers: nativeHeaders },
    );
    assert.equal(errorCode(denied.body), "FORBIDDEN");

    const transfer = await graphql(
      server,
      `
        mutation ($input: CreateTransferInput!) {
          createTransfer(input: $input) {
            id
            status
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
                productId: product.id,
                productUnitId: unit(product, "pcs").id,
                qty: "2",
              },
            ],
          },
        },
        headers: nativeHeaders,
      },
    );
    assert.equal(
      transfer.body.errors,
      undefined,
      JSON.stringify(transfer.body),
    );
  } finally {
    await server.close();
  }
});

test("receiveStock replays the same purchase and rejects a changed payload", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const warehouseAuth = await webLogin(server, warehouse);
    const supplier = await createSupplier(ownerAuth, server);
    const product = await createProduct(ownerAuth, server);
    const clientRequestId = crypto.randomUUID();
    const mutation = `
      mutation Receive($input: ReceiveStockInput!) {
        receiveStock(input: $input) {
          purchase {
            id
            purchaseNo
            totalAmount
          }
          movements {
            id
          }
        }
      }
    `;

    const input = {
      clientRequestId,
      supplierId: supplier.id,
      location: "WAREHOUSE",
      notes: "idempotent receive",
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "2",
          unitCost: "1000",
        },
      ],
    };

    const first = await graphql(server, mutation, {
      variables: { input },
      headers: warehouseAuth.headers,
    });
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstPurchase = (
      first.body.data?.receiveStock as {
        purchase: { id: string; purchaseNo: string; totalAmount: string };
        movements: Array<{ id: string }>;
      }
    ).purchase;

    const second = await graphql(server, mutation, {
      variables: { input },
      headers: warehouseAuth.headers,
    });
    assert.equal(second.body.errors, undefined, JSON.stringify(second.body));
    const secondPurchase = (
      second.body.data?.receiveStock as {
        purchase: { id: string; purchaseNo: string; totalAmount: string };
        movements: Array<{ id: string }>;
      }
    ).purchase;
    assert.equal(secondPurchase.id, firstPurchase.id);
    assert.equal(secondPurchase.purchaseNo, firstPurchase.purchaseNo);

    const [counts] = await testSql`
      select
        (select count(*)::int from purchases
          where supplier_id = ${supplier.id}) as purchases,
        (select count(*)::int from stock_movements
          where reference_type = 'PURCHASE' and reference_id = ${firstPurchase.id}) as movements`;
    assert.equal(counts.purchases, 1);
    assert.equal(counts.movements, 1);

    const changed = await graphql(server, mutation, {
      variables: {
        input: {
          ...input,
          items: [{ ...input.items[0], qty: "3" }],
        },
      },
      headers: warehouseAuth.headers,
    });
    assert.equal(errorCode(changed.body), "CONFLICT");

    const invalid = await graphql(server, mutation, {
      variables: {
        input: { ...input, clientRequestId: "not-a-uuid" },
      },
      headers: warehouseAuth.headers,
    });
    assert.equal(errorCode(invalid.body), "VALIDATION_FAILED");
  } finally {
    await server.close();
  }
});

test("adjust, transfer, and opname replay the same entity and current state", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const warehouseAuth = await webLogin(server, warehouse);
    const product = await createProduct(ownerAuth, server);
    const productUnitId = unit(product, "pcs").id;

    const adjustInput = {
      clientRequestId: crypto.randomUUID(),
      location: "STORE",
      productId: product.id,
      physicalQty: "5",
      systemQty: "0",
      reason: "cycle count",
    };
    const adjustMutation = `
      mutation Adjust($input: AdjustStockInput!) {
        adjustStock(input: $input) {
          opname {
            id
            status
            submittedAt
          }
        }
      }
    `;
    const adjustFirst = await graphql(server, adjustMutation, {
      variables: { input: adjustInput },
      headers: warehouseAuth.headers,
    });
    assert.equal(
      adjustFirst.body.errors,
      undefined,
      JSON.stringify(adjustFirst.body),
    );
    const adjustId = (
      adjustFirst.body.data?.adjustStock as {
        opname: { id: string; status: string; submittedAt: string | null };
      }
    ).opname.id;

    const adjustReplay = await graphql(server, adjustMutation, {
      variables: { input: adjustInput },
      headers: warehouseAuth.headers,
    });
    assert.equal(
      (adjustReplay.body.data?.adjustStock as { opname: { id: string } }).opname
        .id,
      adjustId,
    );

    const adjustConflict = await graphql(server, adjustMutation, {
      variables: {
        input: { ...adjustInput, physicalQty: "6" },
      },
      headers: warehouseAuth.headers,
    });
    assert.equal(errorCode(adjustConflict.body), "CONFLICT");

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
      { variables: { id: adjustId }, headers: ownerAuth.headers },
    );
    assert.equal(
      approved.body.errors,
      undefined,
      JSON.stringify(approved.body),
    );
    const adjustAfterApproval = await graphql(server, adjustMutation, {
      variables: { input: adjustInput },
      headers: warehouseAuth.headers,
    });
    const approvedOpname = (
      adjustAfterApproval.body.data?.adjustStock as {
        opname: { id: string; status: string };
      }
    ).opname;
    assert.equal(approvedOpname.id, adjustId);
    assert.equal(approvedOpname.status, "APPROVED");

    const transferInput = {
      clientRequestId: crypto.randomUUID(),
      fromLocation: "WAREHOUSE",
      toLocation: "STORE",
      items: [
        {
          productId: product.id,
          productUnitId,
          qty: "2",
        },
      ],
    };
    const transferMutation = `
      mutation Transfer($input: CreateTransferInput!) {
        createTransfer(input: $input) {
          id
          status
        }
      }
    `;
    const transferFirst = await graphql(server, transferMutation, {
      variables: { input: transferInput },
      headers: warehouseAuth.headers,
    });
    assert.equal(
      transferFirst.body.errors,
      undefined,
      JSON.stringify(transferFirst.body),
    );
    const transferId = (
      transferFirst.body.data?.createTransfer as { id: string }
    ).id;

    const transferReplay = await graphql(server, transferMutation, {
      variables: { input: transferInput },
      headers: warehouseAuth.headers,
    });
    assert.equal(
      (transferReplay.body.data?.createTransfer as { id: string }).id,
      transferId,
    );

    const completed = await graphql(
      server,
      `
        mutation ($id: ID!) {
          completeTransfer(id: $id) {
            id
            status
          }
        }
      `,
      { variables: { id: transferId }, headers: warehouseAuth.headers },
    );
    assert.equal(
      completed.body.errors,
      undefined,
      JSON.stringify(completed.body),
    );
    const transferAfterCompletion = await graphql(server, transferMutation, {
      variables: { input: transferInput },
      headers: warehouseAuth.headers,
    });
    const completedTransfer = transferAfterCompletion.body.data
      ?.createTransfer as {
      id: string;
      status: string;
    };
    assert.equal(completedTransfer.id, transferId);
    assert.equal(completedTransfer.status, "COMPLETED");

    const opnameInput = {
      clientRequestId: crypto.randomUUID(),
      location: "STORE",
      items: [{ productId: product.id, physicalQty: "9" }],
    };
    const opnameMutation = `
      mutation Opname($input: CreateOpnameInput!) {
        createOpname(input: $input) {
          id
          status
          submittedAt
        }
      }
    `;
    const opnameFirst = await graphql(server, opnameMutation, {
      variables: { input: opnameInput },
      headers: warehouseAuth.headers,
    });
    assert.equal(
      opnameFirst.body.errors,
      undefined,
      JSON.stringify(opnameFirst.body),
    );
    const opnameId = (opnameFirst.body.data?.createOpname as { id: string }).id;

    const opnameReplay = await graphql(server, opnameMutation, {
      variables: { input: opnameInput },
      headers: warehouseAuth.headers,
    });
    assert.equal(
      (opnameReplay.body.data?.createOpname as { id: string }).id,
      opnameId,
    );

    const submitted = await graphql(
      server,
      `
        mutation ($id: ID!) {
          submitOpname(id: $id) {
            id
            status
            submittedAt
          }
        }
      `,
      { variables: { id: opnameId }, headers: warehouseAuth.headers },
    );
    assert.equal(
      submitted.body.errors,
      undefined,
      JSON.stringify(submitted.body),
    );
    const opnameAfterSubmit = await graphql(server, opnameMutation, {
      variables: { input: opnameInput },
      headers: warehouseAuth.headers,
    });
    const submittedOpname = opnameAfterSubmit.body.data?.createOpname as {
      id: string;
      status: string;
      submittedAt: string | null;
    };
    assert.equal(submittedOpname.id, opnameId);
    assert.equal(submittedOpname.status, "PENDING");
    assert.ok(submittedOpname.submittedAt);
  } finally {
    await server.close();
  }
});

test("concurrent receiveStock retries produce one purchase", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const warehouseAuth = await webLogin(server, warehouse);
    const supplier = await createSupplier(ownerAuth, server);
    const product = await createProduct(ownerAuth, server);
    const input = {
      clientRequestId: crypto.randomUUID(),
      supplierId: supplier.id,
      location: "WAREHOUSE",
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "4",
          unitCost: "1200",
        },
      ],
    };
    const mutation = `
      mutation Receive($input: ReceiveStockInput!) {
        receiveStock(input: $input) {
          purchase {
            id
          }
        }
      }
    `;

    const [first, second] = await Promise.all([
      graphql(server, mutation, {
        variables: { input },
        headers: warehouseAuth.headers,
      }),
      graphql(server, mutation, {
        variables: { input },
        headers: warehouseAuth.headers,
      }),
    ]);
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    assert.equal(second.body.errors, undefined, JSON.stringify(second.body));
    const firstId = (
      first.body.data?.receiveStock as { purchase: { id: string } }
    ).purchase.id;
    const secondId = (
      second.body.data?.receiveStock as { purchase: { id: string } }
    ).purchase.id;
    assert.equal(firstId, secondId);

    const [counts] = await testSql`
      select count(*)::int as purchases
      from purchases where supplier_id = ${supplier.id}`;
    assert.equal(counts.purchases, 1);
  } finally {
    await server.close();
  }
});

test("stock request keys isolate principals and roll back failed writes", async () => {
  const owner = await createUser("OWNER");
  const firstWarehouse = await createUser("WAREHOUSE");
  const secondWarehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const firstAuth = await webLogin(server, firstWarehouse);
    const secondAuth = await webLogin(server, secondWarehouse);
    const supplier = await createSupplier(ownerAuth, server);
    const product = await createProduct(ownerAuth, server);
    const clientRequestId = crypto.randomUUID();
    const mutation = `
      mutation Receive($input: ReceiveStockInput!) {
        receiveStock(input: $input) {
          purchase {
            id
          }
        }
      }
    `;
    const baseInput = {
      clientRequestId,
      supplierId: supplier.id,
      location: "WAREHOUSE",
      items: [
        {
          productId: product.id,
          productUnitId: unit(product, "pcs").id,
          qty: "2",
          unitCost: "1000",
        },
      ],
    };

    const failed = await graphql(server, mutation, {
      variables: {
        input: { ...baseInput, supplierId: crypto.randomUUID() },
      },
      headers: firstAuth.headers,
    });
    assert.equal(errorCode(failed.body), "NOT_FOUND");

    const first = await graphql(server, mutation, {
      variables: { input: baseInput },
      headers: firstAuth.headers,
    });
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstId = (
      first.body.data?.receiveStock as { purchase: { id: string } }
    ).purchase.id;

    const second = await graphql(server, mutation, {
      variables: { input: baseInput },
      headers: secondAuth.headers,
    });
    assert.equal(second.body.errors, undefined, JSON.stringify(second.body));
    const secondId = (
      second.body.data?.receiveStock as { purchase: { id: string } }
    ).purchase.id;
    assert.notEqual(secondId, firstId);

    const [counts] = await testSql`
      select count(*)::int as purchases
      from purchases where supplier_id = ${supplier.id}`;
    assert.equal(counts.purchases, 2);
  } finally {
    await server.close();
  }
});

test("stock metadata persists adjustment reasons and purchase notes", async () => {
  const owner = await createUser("OWNER");
  const warehouse = await createUser("WAREHOUSE");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const warehouseAuth = await webLogin(server, warehouse);
    const supplier = await createSupplier(ownerAuth, server);
    const product = await createProduct(ownerAuth, server);
    const productUnitId = unit(product, "pcs").id;
    const reason = "cycle count reason";

    const adjusted = await graphql(
      server,
      `
        mutation ($input: AdjustStockInput!) {
          adjustStock(input: $input) {
            opname {
              id
              status
              reason
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "STORE",
            productId: product.id,
            physicalQty: "5",
            reason,
          },
        },
        headers: warehouseAuth.headers,
      },
    );
    assert.equal(
      adjusted.body.errors,
      undefined,
      JSON.stringify(adjusted.body),
    );
    const adjustedOpname = (
      adjusted.body.data?.adjustStock as {
        opname: { id: string; status: string; reason: string | null };
      }
    ).opname;
    assert.equal(adjustedOpname.reason, reason);

    const fetched = await graphql(
      server,
      `
        query ($id: ID!) {
          opname(id: $id) {
            id
            status
            reason
          }
        }
      `,
      { variables: { id: adjustedOpname.id }, headers: ownerAuth.headers },
    );
    assert.equal(fetched.body.errors, undefined, JSON.stringify(fetched.body));
    assert.equal(
      (fetched.body.data?.opname as { reason: string | null }).reason,
      reason,
    );

    const approved = await graphql(
      server,
      `
        mutation ($id: ID!) {
          approveOpname(id: $id) {
            id
            status
            reason
          }
        }
      `,
      { variables: { id: adjustedOpname.id }, headers: ownerAuth.headers },
    );
    assert.equal(
      approved.body.errors,
      undefined,
      JSON.stringify(approved.body),
    );
    const approvedOpname = approved.body.data?.approveOpname as {
      status: string;
      reason: string | null;
    };
    assert.equal(approvedOpname.status, "APPROVED");
    assert.equal(approvedOpname.reason, reason);

    const notes = "supplier delivery note";
    const received = await graphql(
      server,
      `
        mutation ($input: ReceiveStockInput!) {
          receiveStock(input: $input) {
            purchase {
              id
              notes
            }
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            supplierId: supplier.id,
            location: "WAREHOUSE",
            notes,
            items: [
              {
                productId: product.id,
                productUnitId,
                qty: "2",
                unitCost: "1000",
              },
            ],
          },
        },
        headers: warehouseAuth.headers,
      },
    );
    assert.equal(
      received.body.errors,
      undefined,
      JSON.stringify(received.body),
    );
    const receivedPurchase = (
      received.body.data?.receiveStock as {
        purchase: { id: string; notes: string | null };
      }
    ).purchase;
    assert.equal(receivedPurchase.notes, notes);

    const purchaseQuery = await graphql(
      server,
      `
        query ($id: ID!) {
          purchase(id: $id) {
            id
            notes
          }
        }
      `,
      { variables: { id: receivedPurchase.id }, headers: ownerAuth.headers },
    );
    assert.equal(
      purchaseQuery.body.errors,
      undefined,
      JSON.stringify(purchaseQuery.body),
    );
    assert.equal(
      (purchaseQuery.body.data?.purchase as { notes: string | null }).notes,
      notes,
    );

    const opnameCreated = await graphql(
      server,
      `
        mutation ($input: CreateOpnameInput!) {
          createOpname(input: $input) {
            id
            reason
          }
        }
      `,
      {
        variables: {
          input: {
            clientRequestId: crypto.randomUUID(),
            location: "STORE",
            items: [{ productId: product.id, physicalQty: "7" }],
          },
        },
        headers: warehouseAuth.headers,
      },
    );
    assert.equal(
      opnameCreated.body.errors,
      undefined,
      JSON.stringify(opnameCreated.body),
    );
    assert.equal(
      (opnameCreated.body.data?.createOpname as { reason: string | null })
        .reason,
      null,
    );

    const purchaseCreated = await graphql(
      server,
      `
        mutation ($input: CreatePurchaseInput!) {
          createPurchase(input: $input) {
            id
            notes
          }
        }
      `,
      {
        variables: {
          input: {
            supplierId: supplier.id,
            items: [
              {
                productId: product.id,
                productUnitId,
                qty: "1",
                unitCost: "1000",
              },
            ],
          },
        },
        headers: ownerAuth.headers,
      },
    );
    assert.equal(
      purchaseCreated.body.errors,
      undefined,
      JSON.stringify(purchaseCreated.body),
    );
    assert.equal(
      (purchaseCreated.body.data?.createPurchase as { notes: string | null })
        .notes,
      null,
    );
  } finally {
    await server.close();
  }
});

test("stock request ledger retention removes old rows", async () => {
  const warehouse = await createUser("WAREHOUSE");
  const requestId = crypto.randomUUID();
  await testSql`
    insert into stock_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint, created_at
    )
    values (
      ${warehouse.id}, 'receiveStock', ${requestId},
      ${"a".repeat(64)}, now() - interval '91 days'
    )`;

  const deleted = await purgeExpiredStockRequests(90);
  assert.ok(deleted >= 1);
  const [remaining] = await testSql`
    select count(*)::int as count
    from stock_request_ledger
    where client_request_id = ${requestId}`;
  assert.equal(remaining.count, 0);
});

test("write request ledger retention removes old rows", async () => {
  const owner = await createUser("OWNER");
  const requestId = crypto.randomUUID();
  await testSql`
    insert into write_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint, created_at
    )
    values (
      ${owner.id}, 'createCashFlow', ${requestId},
      ${"b".repeat(64)}, now() - interval '91 days'
    )`;

  const deleted = await purgeExpiredWriteRequests(90);
  assert.ok(deleted >= 1);
  const [remaining] = await testSql`
    select count(*)::int as count
    from write_request_ledger
    where client_request_id = ${requestId}`;
  assert.equal(remaining.count, 0);
});

test("write request ledger rejects the removed createSaleReturn operation", async () => {
  const owner = await createUser("OWNER");
  const requestId = crypto.randomUUID();
  await assert.rejects(
    testSql`
      insert into write_request_ledger (
        actor_user_id, operation, client_request_id, payload_fingerprint
      )
      values (
        ${owner.id}, 'createSaleReturn', ${requestId}, ${"f".repeat(64)}
      )`,
    (error: unknown) => (error as { code?: string }).code === "23514",
  );
});

test("createPurchase replays its clientRequestId and isolates principals", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const adminAuth = await webLogin(server, admin);
    const warehouseAuth = await webLogin(server, warehouse);
    const cashierAuth = await webLogin(server, cashier);
    const supplier = await createSupplier(ownerAuth, server);
    const product = await createProduct(ownerAuth, server);
    const productUnitId = unit(product, "pcs").id;
    const suffix = randomSuffix();
    const mutation = `
      mutation ($input: CreatePurchaseInput!) {
        createPurchase(input: $input) {
          id
          purchaseNo
          totalAmount
          status
          items {
            qty
            unitCost
          }
        }
      }
    `;
    const purchase = async (
      headers: Record<string, string>,
      input: Record<string, unknown>,
    ) =>
      graphql(server, mutation, {
        variables: { input },
        headers,
      });
    const cost = async () => {
      const result = await graphql(
        server,
        `
          query ($id: ID!) {
            product(id: $id) {
              avgCost
            }
          }
        `,
        { variables: { id: product.id }, headers: warehouseAuth.headers },
      );
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data?.product as { avgCost: string }).avgCost;
    };

    const seed = await purchase(ownerAuth.headers, {
      supplierId: supplier.id,
      supplierInvoiceNo: `SEED-${suffix}`,
      dueDate: "2026-12-31",
      items: [
        {
          productId: product.id,
          productUnitId,
          qty: "10",
          unitCost: "500",
        },
      ],
    });
    assert.equal(seed.body.errors, undefined, JSON.stringify(seed.body));
    assert.equal(await cost(), "500");

    const clientRequestId = crypto.randomUUID();
    const keyedInput = {
      clientRequestId,
      supplierId: supplier.id,
      supplierInvoiceNo: `KEYED-${suffix}`,
      dueDate: "2026-12-31",
      items: [
        {
          productId: product.id,
          productUnitId,
          qty: "10",
          unitCost: "1000",
        },
      ],
    };

    const first = await purchase(warehouseAuth.headers, keyedInput);
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstPurchase = first.body.data?.createPurchase as {
      id: string;
      purchaseNo: string;
      totalAmount: string;
    };
    assert.equal(firstPurchase.totalAmount, "10000");
    assert.equal(await cost(), "750");

    const replay = await purchase(warehouseAuth.headers, keyedInput);
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body));
    const replayPurchase = replay.body.data?.createPurchase as {
      id: string;
      purchaseNo: string;
    };
    assert.equal(replayPurchase.id, firstPurchase.id);
    assert.equal(replayPurchase.purchaseNo, firstPurchase.purchaseNo);
    assert.equal(await cost(), "750");

    let [counts] = await testSql`
      select
        (select count(*)::int from purchases
          where supplier_invoice_no = ${keyedInput.supplierInvoiceNo}) as purchases,
        (select count(*)::int from purchase_items
          where purchase_id = ${firstPurchase.id}) as items,
        (select count(*)::int from stock_movements
          where reference_type = 'PURCHASE'
            and reference_id = ${firstPurchase.id}) as movements`;
    assert.deepEqual(counts, { purchases: 1, items: 1, movements: 1 });

    const concurrentInput = {
      ...keyedInput,
      clientRequestId: crypto.randomUUID(),
      supplierInvoiceNo: `CONCURRENT-${suffix}`,
      items: [
        {
          productId: product.id,
          productUnitId,
          qty: "2",
          unitCost: "100",
        },
      ],
    };
    const concurrent = await Promise.all([
      purchase(warehouseAuth.headers, concurrentInput),
      purchase(warehouseAuth.headers, concurrentInput),
    ]);
    const concurrentPurchases = concurrent.map((result) => {
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return result.body.data?.createPurchase as { id: string };
    });
    assert.equal(concurrentPurchases[0]?.id, concurrentPurchases[1]?.id);
    assert.equal(await cost(), "691");
    [counts] = await testSql`
      select
        (select count(*)::int from purchases
          where supplier_invoice_no = ${concurrentInput.supplierInvoiceNo}) as purchases,
        (select count(*)::int from purchase_items
          where purchase_id = ${concurrentPurchases[0]!.id}) as items,
        (select count(*)::int from stock_movements
          where reference_type = 'PURCHASE'
            and reference_id = ${concurrentPurchases[0]!.id}) as movements`;
    assert.deepEqual(counts, { purchases: 1, items: 1, movements: 1 });

    const changed = await purchase(warehouseAuth.headers, {
      ...keyedInput,
      items: [{ ...keyedInput.items[0], qty: "11" }],
    });
    assert.equal(errorCode(changed.body), "CONFLICT");
    [counts] = await testSql`
      select
        (select count(*)::int from purchases
          where supplier_invoice_no = ${keyedInput.supplierInvoiceNo}) as purchases,
        (select count(*)::int from purchase_items
          where purchase_id = ${firstPurchase.id}) as items,
        (select count(*)::int from stock_movements
          where reference_type = 'PURCHASE'
            and reference_id = ${firstPurchase.id}) as movements`;
    assert.deepEqual(counts, { purchases: 1, items: 1, movements: 1 });

    const otherPrincipal = await purchase(adminAuth.headers, keyedInput);
    assert.equal(
      otherPrincipal.body.errors,
      undefined,
      JSON.stringify(otherPrincipal.body),
    );
    const otherPurchase = otherPrincipal.body.data?.createPurchase as {
      id: string;
    };
    assert.notEqual(otherPurchase.id, firstPurchase.id);
    [counts] = await testSql`
      select count(*)::int as purchases
      from purchases
      where supplier_invoice_no = ${keyedInput.supplierInvoiceNo}`;
    assert.equal(counts.purchases, 2);

    const invalid = await purchase(warehouseAuth.headers, {
      ...keyedInput,
      clientRequestId: "not-a-uuid",
    });
    assert.equal(errorCode(invalid.body), "VALIDATION_FAILED");

    const legacyInput: Omit<typeof keyedInput, "clientRequestId"> & {
      clientRequestId?: string;
    } = {
      ...keyedInput,
      supplierInvoiceNo: `LEGACY-${suffix}`,
    };
    delete legacyInput.clientRequestId;
    const legacyFirst = await purchase(warehouseAuth.headers, legacyInput);
    const legacySecond = await purchase(warehouseAuth.headers, legacyInput);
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
    assert.notEqual(
      (legacyFirst.body.data?.createPurchase as { id: string }).id,
      (legacySecond.body.data?.createPurchase as { id: string }).id,
    );
    [counts] = await testSql`
      select count(*)::int as purchases
      from purchases
      where supplier_invoice_no = ${legacyInput.supplierInvoiceNo}`;
    assert.equal(counts.purchases, 2);

    const denied = await purchase(cashierAuth.headers, {
      ...keyedInput,
      clientRequestId: crypto.randomUUID(),
      supplierInvoiceNo: `DENIED-${suffix}`,
    });
    assert.equal(errorCode(denied.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});

test("addPurchasePayment replays its clientRequestId and isolates principals", async () => {
  const owner = await createUser("OWNER");
  const admin = await createUser("ADMIN");
  const warehouse = await createUser("WAREHOUSE");
  const cashier = await createUser("CASHIER");
  const server = await startServer();

  try {
    const ownerAuth = await webLogin(server, owner);
    const adminAuth = await webLogin(server, admin);
    const warehouseAuth = await webLogin(server, warehouse);
    const cashierAuth = await webLogin(server, cashier);
    const supplier = await createSupplier(ownerAuth, server);
    const product = await createProduct(ownerAuth, server);
    const suffix = randomSuffix();
    const purchaseMutation = `
      mutation ($input: CreatePurchaseInput!) {
        createPurchase(input: $input) {
          id
          totalAmount
        }
      }
    `;
    const createPurchaseForPayment = async () => {
      const result = await graphql(server, purchaseMutation, {
        variables: {
          input: {
            supplierId: supplier.id,
            supplierInvoiceNo: `PAYABLE-${randomSuffix()}`,
            items: [
              {
                productId: product.id,
                productUnitId: unit(product, "pcs").id,
                qty: "20",
                unitCost: "1000",
              },
            ],
          },
        },
        headers: ownerAuth.headers,
      });
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return (result.body.data?.createPurchase as { id: string }).id;
    };
    const mutation = `
      mutation ($input: AddPurchasePaymentInput!) {
        addPurchasePayment(input: $input) {
          id
          paid
          outstanding
          paymentStatus
          payments {
            id
            amount
          }
        }
      }
    `;
    const pay = async (
      headers: Record<string, string>,
      input: Record<string, unknown>,
    ) =>
      graphql(server, mutation, {
        variables: { input },
        headers,
      });
    const countsFor = async (purchaseId: string) => {
      const [row] = await testSql`
        select
          (select count(*)::int from purchase_payments
            where purchase_id = ${purchaseId}) as payments,
          (select count(*)::int from cash_flows cf
            join purchase_payments pp on pp.id = cf.reference_id
            where pp.purchase_id = ${purchaseId}
              and cf.reference_type = 'PURCHASE_PAYMENT') as flows`;
      return row as { payments: number; flows: number };
    };

    const firstPurchaseId = await createPurchaseForPayment();
    const clientRequestId = crypto.randomUUID();
    const keyedInput = {
      clientRequestId,
      purchaseId: firstPurchaseId,
      amount: "3000",
      paymentMethod: "TRANSFER",
      reference: `TRX-${suffix}`,
    };
    const first = await pay(warehouseAuth.headers, keyedInput);
    assert.equal(first.body.errors, undefined, JSON.stringify(first.body));
    const firstState = first.body.data?.addPurchasePayment as {
      id: string;
      paid: string;
      outstanding: string;
      paymentStatus: string;
      payments: Array<{ id: string }>;
    };
    assert.equal(firstState.paid, "3000");
    assert.equal(firstState.outstanding, "17000");
    assert.equal(firstState.paymentStatus, "PARTIAL");
    assert.equal(firstState.payments.length, 1);

    const replay = await pay(warehouseAuth.headers, keyedInput);
    assert.equal(replay.body.errors, undefined, JSON.stringify(replay.body));
    const replayState = replay.body.data?.addPurchasePayment as {
      id: string;
      paid: string;
      payments: Array<{ id: string }>;
    };
    assert.equal(replayState.id, firstPurchaseId);
    assert.equal(replayState.paid, "3000");
    assert.deepEqual(
      replayState.payments.map((payment) => payment.id),
      firstState.payments.map((payment) => payment.id),
    );
    assert.deepEqual(await countsFor(firstPurchaseId), {
      payments: 1,
      flows: 1,
    });

    const changed = await pay(warehouseAuth.headers, {
      ...keyedInput,
      amount: "4000",
    });
    assert.equal(errorCode(changed.body), "CONFLICT");
    assert.deepEqual(await countsFor(firstPurchaseId), {
      payments: 1,
      flows: 1,
    });

    const secondPurchaseId = await createPurchaseForPayment();
    const concurrentInput = {
      clientRequestId: crypto.randomUUID(),
      purchaseId: secondPurchaseId,
      amount: "2500",
      paymentMethod: "TRANSFER",
      reference: `CONCURRENT-${suffix}`,
    };
    const concurrent = await Promise.all([
      pay(warehouseAuth.headers, concurrentInput),
      pay(warehouseAuth.headers, concurrentInput),
    ]);
    const concurrentStates = concurrent.map((result) => {
      assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
      return result.body.data?.addPurchasePayment as {
        id: string;
        payments: Array<{ id: string }>;
      };
    });
    assert.equal(concurrentStates[0]?.id, secondPurchaseId);
    assert.equal(concurrentStates[1]?.id, secondPurchaseId);
    assert.equal(
      concurrentStates[0]?.payments[0]?.id,
      concurrentStates[1]?.payments[0]?.id,
    );
    assert.deepEqual(await countsFor(secondPurchaseId), {
      payments: 1,
      flows: 1,
    });

    const thirdPurchaseId = await createPurchaseForPayment();
    const sharedKey = crypto.randomUUID();
    const sharedInput = {
      clientRequestId: sharedKey,
      purchaseId: thirdPurchaseId,
      amount: "1500",
      paymentMethod: "TRANSFER",
      reference: `SHARED-${suffix}`,
    };
    const ownerPayment = await pay(ownerAuth.headers, sharedInput);
    const adminPayment = await pay(adminAuth.headers, sharedInput);
    assert.equal(
      ownerPayment.body.errors,
      undefined,
      JSON.stringify(ownerPayment.body),
    );
    assert.equal(
      adminPayment.body.errors,
      undefined,
      JSON.stringify(adminPayment.body),
    );
    const ownerPaymentIds = (
      ownerPayment.body.data?.addPurchasePayment as {
        payments: Array<{ id: string }>;
      }
    ).payments.map((payment) => payment.id);
    const adminPaymentIds = (
      adminPayment.body.data?.addPurchasePayment as {
        payments: Array<{ id: string }>;
      }
    ).payments.map((payment) => payment.id);
    assert.equal(adminPaymentIds.length, 2);
    assert.equal(new Set([...ownerPaymentIds, ...adminPaymentIds]).size, 2);
    assert.deepEqual(await countsFor(thirdPurchaseId), {
      payments: 2,
      flows: 2,
    });

    const invalid = await pay(warehouseAuth.headers, {
      ...keyedInput,
      clientRequestId: "not-a-uuid",
    });
    assert.equal(errorCode(invalid.body), "VALIDATION_FAILED");
    assert.deepEqual(await countsFor(firstPurchaseId), {
      payments: 1,
      flows: 1,
    });

    const legacyInput = { ...sharedInput } as Record<string, unknown>;
    delete legacyInput.clientRequestId;
    const legacyFirst = await pay(warehouseAuth.headers, legacyInput);
    const legacySecond = await pay(warehouseAuth.headers, legacyInput);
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
    assert.deepEqual(await countsFor(thirdPurchaseId), {
      payments: 4,
      flows: 4,
    });

    const denied = await pay(cashierAuth.headers, {
      purchaseId: firstPurchaseId,
      amount: "100",
      paymentMethod: "CASH",
      clientRequestId: crypto.randomUUID(),
    });
    assert.equal(errorCode(denied.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});
