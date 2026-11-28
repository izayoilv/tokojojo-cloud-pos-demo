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
  operation: "login" | "refresh";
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
  };
  return {
    accessToken: payload.accessToken,
    refreshToken: payload.refreshToken,
    deviceId,
    keyId: key.keyId,
    privateKey: key.privateKey,
  };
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
      await graphql(
        server,
        `
          {
            me {
              id
            }
          }
        `,
        { headers },
      ),
    ];
    for (const result of denied) {
      assert.equal(
        errorCode(result.body),
        "FORBIDDEN",
        JSON.stringify(result.body),
      );
    }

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
