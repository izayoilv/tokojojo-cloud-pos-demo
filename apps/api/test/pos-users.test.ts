import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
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
  name: string;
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
  platform: Platform;
  deviceId: string;
  keyId: string;
  privateKey: KeyObject;
}

interface Body {
  data?: Record<string, unknown>;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

interface PosUser {
  id: string;
  username: string;
  name: string;
  role: Role;
}

const POS_USERS_QUERY = `
  {
    posUsers {
      id
      username
      name
      role
    }
  }
`;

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

async function createUser(
  role: Role,
  options: { name: string; isActive?: boolean },
): Promise<TestUser> {
  const suffix = randomSuffix();
  const username = `pos-${role.toLowerCase()}-${suffix}`;
  const password = `pos-password-${suffix}`;
  const config = loadPepperConfigFromEnv();
  const passwordHash = await hashPassword(
    password,
    getPepper(config, config.currentVersion),
  );
  const [row] = await testSql`
    insert into users (
      name, username, password_hash, password_pepper_version, role, is_active
    )
    values (
      ${options.name}, ${username}, ${passwordHash},
      ${config.currentVersion}, ${role}, ${options.isActive ?? true}
    )
    returning id`;
  return {
    id: row.id,
    name: options.name,
    username,
    password,
    role,
  };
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
    keyId: `kid-pos-${randomSuffix()}`,
    publicKey,
    privateKey: pair.privateKey,
  };
}

function signedDeviceHeaders(input: {
  deviceId: string;
  keyId: string;
  privateKey: KeyObject;
  operation: "login";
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
          name: `Pos ${platform} ${randomSuffix()}`,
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
  const payload = login.body.data!.login as { accessToken: string };
  return {
    accessToken: payload.accessToken,
    platform,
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

function posUsers(body: Body): PosUser[] {
  assert.equal(body.errors, undefined, JSON.stringify(body));
  return body.data!.posUsers as PosUser[];
}

async function expectedPosUserIds(): Promise<string[]> {
  const rows = await testSql`
    select id
    from users
    where is_active = true and role in ('OWNER', 'ADMIN', 'CASHIER')
    order by name, username`;
  return rows.map((row) => String(row.id));
}

test("posUsers lists active sales users for web and TAURI admins", async () => {
  const suffix = randomSuffix();
  const owner = await createUser("OWNER", {
    name: `POS ${suffix} A owner`,
  });
  const admin = await createUser("ADMIN", {
    name: `POS ${suffix} B admin`,
  });
  const cashier = await createUser("CASHIER", {
    name: `POS ${suffix} C cashier`,
  });
  const warehouse = await createUser("WAREHOUSE", {
    name: `POS ${suffix} D warehouse`,
  });
  const inactiveCashier = await createUser("CASHIER", {
    name: `POS ${suffix} E inactive cashier`,
    isActive: false,
  });
  const server = await startServer();

  try {
    const ownerWeb = await webLogin(server, owner);
    const adminWeb = await webLogin(server, admin);
    const cashierWeb = await webLogin(server, cashier);
    const expectedIds = await expectedPosUserIds();

    const ownerView = await graphql(server, POS_USERS_QUERY, {
      headers: ownerWeb.headers,
    });
    const ownerRows = posUsers(ownerView.body);
    assert.deepEqual(
      ownerRows.map((row) => row.id),
      expectedIds,
    );

    const adminView = await graphql(server, POS_USERS_QUERY, {
      headers: adminWeb.headers,
    });
    assert.deepEqual(
      posUsers(adminView.body).map((row) => row.id),
      expectedIds,
    );

    const includedIds = new Set(ownerRows.map((row) => row.id));
    for (const user of [owner, admin, cashier]) {
      assert.ok(includedIds.has(user.id), user.username);
    }
    assert.ok(!includedIds.has(warehouse.id));
    assert.ok(!includedIds.has(inactiveCashier.id));
    for (const row of ownerRows) {
      assert.ok(
        row.role === "OWNER" || row.role === "ADMIN" || row.role === "CASHIER",
        row.username,
      );
      assert.deepEqual(Object.keys(row).sort(), [
        "id",
        "name",
        "role",
        "username",
      ]);
    }

    const ourRows = ownerRows.filter((row) =>
      [owner.id, admin.id, cashier.id].includes(row.id),
    );
    assert.deepEqual(
      ourRows.map((row) => row.name),
      [owner.name, admin.name, cashier.name],
    );

    const shape = await graphql(
      server,
      `
        {
          __type(name: "PosUser") {
            fields {
              name
            }
          }
        }
      `,
      { headers: ownerWeb.headers },
    );
    assert.equal(shape.body.errors, undefined, JSON.stringify(shape.body));
    const type = shape.body.data!.__type as { fields: Array<{ name: string }> };
    assert.deepEqual(type.fields.map((field) => field.name).sort(), [
      "id",
      "name",
      "role",
      "username",
    ]);

    const cashierDenied = await graphql(server, POS_USERS_QUERY, {
      headers: cashierWeb.headers,
    });
    assert.equal(errorCode(cashierDenied.body), "FORBIDDEN");

    const adminDevice = await realNativeSession(
      server,
      admin,
      "TAURI",
      ownerWeb,
    );
    const tauriView = await graphql(server, POS_USERS_QUERY, {
      headers: nativeHeaders(adminDevice, "TAURI", admin.id),
    });
    assert.deepEqual(
      posUsers(tauriView.body).map((row) => row.id),
      expectedIds,
    );

    const missingActingUser = await graphql(server, POS_USERS_QUERY, {
      headers: nativeHeaders(adminDevice, "TAURI"),
    });
    assert.equal(errorCode(missingActingUser.body), "FORBIDDEN");

    await testSql`
      insert into cashier_shifts (
        user_id, device_id, status, opening_cash
      )
      values (${cashier.id}, ${adminDevice.deviceId}, 'OPEN', 0)`;
    const tauriCashier = await graphql(server, POS_USERS_QUERY, {
      headers: nativeHeaders(adminDevice, "TAURI", cashier.id),
    });
    assert.equal(errorCode(tauriCashier.body), "FORBIDDEN");

    const androidDevice = await realNativeSession(
      server,
      admin,
      "ANDROID",
      ownerWeb,
    );
    const android = await graphql(server, POS_USERS_QUERY, {
      headers: nativeHeaders(androidDevice, "ANDROID", admin.id),
    });
    assert.equal(errorCode(android.body), "FORBIDDEN");
  } finally {
    await server.close();
  }
});
