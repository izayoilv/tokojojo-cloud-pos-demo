import assert from "node:assert/strict";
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
  variables: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ response: Response; body: GraphQLBody }> {
  const response = await fetch(`${server.baseUrl}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ query, variables }),
  });
  return { response, body: (await response.json()) as GraphQLBody };
}

function errorCode(body: GraphQLBody): string | undefined {
  return body.errors?.[0]?.extensions?.code;
}

async function ownerAuth(server: TestServer) {
  const suffix = randomSuffix();
  const username = `create-idem-${suffix}`;
  const password = "create-idem-password";
  const config = loadPepperConfigFromEnv();
  const passwordHash = await hashPassword(
    password,
    getPepper(config, config.currentVersion),
  );
  await testSql`
    insert into users (
      name, username, password_hash, password_pepper_version, role
    )
    values (
      ${`CreateIdem ${suffix}`}, ${username}, ${passwordHash},
      ${config.currentVersion}, 'OWNER'
    )`;
  const result = await graphql(
    server,
    `
      mutation ($input: LoginInput!) {
        login(input: $input) {
          user {
            id
          }
        }
      }
    `,
    { input: { username, password } },
    { "x-client-platform": "WEB" },
  );
  assert.equal(result.body.errors, undefined, JSON.stringify(result.body));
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
  return { cookie, "x-csrf-token": csrf };
}

test("create mutations replay the same key+payload and reject changed payloads", async () => {
  const server = await startServer();
  try {
    const auth = await ownerAuth(server);
    const suffix = randomSuffix();

    const category = async (input: Record<string, unknown>) =>
      graphql(
        server,
        `
          mutation ($input: CategoryInput!) {
            createCategory(input: $input) {
              id
              name
            }
          }
        `,
        { input },
        auth,
      );
    const categoryKey = crypto.randomUUID();
    const categoryInput = {
      clientRequestId: categoryKey,
      name: `Idem category ${suffix}`,
    };
    const catFirst = await category(categoryInput);
    assert.equal(
      catFirst.body.errors,
      undefined,
      JSON.stringify(catFirst.body),
    );
    const catId = (catFirst.body.data?.createCategory as { id: string }).id;
    const catReplay = await category(categoryInput);
    assert.equal(
      catReplay.body.errors,
      undefined,
      JSON.stringify(catReplay.body),
    );
    assert.equal(
      (catReplay.body.data?.createCategory as { id: string }).id,
      catId,
    );
    const catChanged = await category({
      ...categoryInput,
      name: `Idem category changed ${suffix}`,
    });
    assert.equal(errorCode(catChanged.body), "CONFLICT");
    const [catCount] = await testSql`
      select count(*)::int as total from categories
      where name = ${categoryInput.name}`;
    assert.equal(catCount.total, 1);

    const product = async (input: Record<string, unknown>) =>
      graphql(
        server,
        `
          mutation ($input: CreateProductInput!) {
            createProduct(input: $input) {
              id
              name
            }
          }
        `,
        { input },
        auth,
      );
    const productKey = crypto.randomUUID();
    const productInput = {
      clientRequestId: productKey,
      sku: `IDEM-${suffix}`,
      name: `Idem product ${suffix}`,
      categoryId: catId,
      baseUnit: "pcs",
      units: [
        {
          unitName: "pcs",
          conversionQty: "1",
          sellingPrice: "5000",
          barcode: `IDEM${suffix}`,
        },
      ],
      thresholds: [{ location: "WAREHOUSE", minQty: "1" }],
    };
    const prodFirst = await product(productInput);
    assert.equal(
      prodFirst.body.errors,
      undefined,
      JSON.stringify(prodFirst.body),
    );
    const productId = (prodFirst.body.data?.createProduct as { id: string }).id;
    const prodReplay = await product(productInput);
    assert.equal(
      prodReplay.body.errors,
      undefined,
      JSON.stringify(prodReplay.body),
    );
    assert.equal(
      (prodReplay.body.data?.createProduct as { id: string }).id,
      productId,
    );
    const prodChanged = await product({
      ...productInput,
      name: `Idem product changed ${suffix}`,
    });
    assert.equal(errorCode(prodChanged.body), "CONFLICT");
    const [prodCount] = await testSql`
      select count(*)::int as total from products where sku = ${productInput.sku}`;
    assert.equal(prodCount.total, 1);

    const supplier = async (input: Record<string, unknown>) =>
      graphql(
        server,
        `
          mutation ($input: SupplierInput!) {
            createSupplier(input: $input) {
              id
              name
            }
          }
        `,
        { input },
        auth,
      );
    const supplierKey = crypto.randomUUID();
    const supplierInput = {
      clientRequestId: supplierKey,
      name: `Idem supplier ${suffix}`,
      phone: "0811",
    };
    const supFirst = await supplier(supplierInput);
    assert.equal(
      supFirst.body.errors,
      undefined,
      JSON.stringify(supFirst.body),
    );
    const supplierId = (supFirst.body.data?.createSupplier as { id: string })
      .id;
    const supReplay = await supplier(supplierInput);
    assert.equal(
      supReplay.body.errors,
      undefined,
      JSON.stringify(supReplay.body),
    );
    assert.equal(
      (supReplay.body.data?.createSupplier as { id: string }).id,
      supplierId,
    );
    const supChanged = await supplier({
      ...supplierInput,
      phone: "0822",
    });
    assert.equal(errorCode(supChanged.body), "CONFLICT");
    const [supCount] = await testSql`
      select count(*)::int as total from suppliers
      where name = ${supplierInput.name}`;
    assert.equal(supCount.total, 1);

    const customer = async (input: Record<string, unknown>) =>
      graphql(
        server,
        `
          mutation ($input: CustomerInput!) {
            createCustomer(input: $input) {
              id
              name
            }
          }
        `,
        { input },
        auth,
      );
    const customerKey = crypto.randomUUID();
    const customerInput = {
      clientRequestId: customerKey,
      name: `Idem customer ${suffix}`,
      phone: "0811",
    };
    const custFirst = await customer(customerInput);
    assert.equal(
      custFirst.body.errors,
      undefined,
      JSON.stringify(custFirst.body),
    );
    const customerId = (custFirst.body.data?.createCustomer as { id: string })
      .id;
    const custReplay = await customer(customerInput);
    assert.equal(
      custReplay.body.errors,
      undefined,
      JSON.stringify(custReplay.body),
    );
    assert.equal(
      (custReplay.body.data?.createCustomer as { id: string }).id,
      customerId,
    );
    const custChanged = await customer({
      ...customerInput,
      phone: "0822",
    });
    assert.equal(errorCode(custChanged.body), "CONFLICT");
    const [custCount] = await testSql`
      select count(*)::int as total from customers
      where name = ${customerInput.name}`;
    assert.equal(custCount.total, 1);

    const user = async (input: Record<string, unknown>) =>
      graphql(
        server,
        `
          mutation ($input: CreateUserInput!) {
            createUser(input: $input) {
              id
              username
            }
          }
        `,
        { input },
        auth,
      );
    const userKey = crypto.randomUUID();
    const userInput = {
      clientRequestId: userKey,
      name: `Idem user ${suffix}`,
      username: `idem-user-${suffix}`,
      password: "idem-password",
      role: "CASHIER",
    };
    const userFirst = await user(userInput);
    assert.equal(
      userFirst.body.errors,
      undefined,
      JSON.stringify(userFirst.body),
    );
    const userId = (userFirst.body.data?.createUser as { id: string }).id;
    const userReplay = await user(userInput);
    assert.equal(
      userReplay.body.errors,
      undefined,
      JSON.stringify(userReplay.body),
    );
    assert.equal(
      (userReplay.body.data?.createUser as { id: string }).id,
      userId,
    );
    const userChanged = await user({
      ...userInput,
      name: `Idem user changed ${suffix}`,
    });
    assert.equal(errorCode(userChanged.body), "CONFLICT");
    const [userCount] = await testSql`
      select count(*)::int as total from users
      where username = ${userInput.username}`;
    assert.equal(userCount.total, 1);
  } finally {
    await server.close();
  }
});
