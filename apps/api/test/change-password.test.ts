import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
  name: string;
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

async function createUser(
  role: TestUser["role"],
  password = "initial-password-123",
): Promise<TestUser> {
  const suffix = randomSuffix();
  const name = `Change ${role} ${suffix}`;
  const username = `change-${suffix}`;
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
      ${name}, ${username}, ${passwordHash},
      ${config.currentVersion}, ${role}
    )
    returning id`;
  return { id: row.id, name, username, password, role };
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
  return { user, headers: { cookie, "x-csrf-token": csrf } };
}

const changePasswordMutation = `
  mutation ($input: ChangePasswordInput!) {
    changePassword(input: $input)
  }
`;

async function changePassword(
  server: TestServer,
  auth: WebAuth,
  currentPassword: string,
  newPassword: string,
) {
  return graphql(server, changePasswordMutation, {
    variables: { input: { currentPassword, newPassword } },
    headers: auth.headers,
  });
}

test("changePassword validates input and wrong current passwords without mutating state", async () => {
  const user = await createUser("CASHIER");
  const server = await startServer();

  try {
    const auth = await webLogin(server, user);
    const [before] = await testSql`
      select credential_version, password_hash
      from users where id = ${user.id}`;

    const wrongCurrent = await changePassword(
      server,
      auth,
      "not-the-current-password",
      "new-password-456",
    );
    assert.equal(errorCode(wrongCurrent.body), "VALIDATION_FAILED");
    assert.match(
      wrongCurrent.body.errors?.[0]?.message ?? "",
      /Password saat ini salah/,
    );

    const shortPassword = await changePassword(
      server,
      auth,
      user.password,
      "short",
    );
    assert.equal(errorCode(shortPassword.body), "VALIDATION_FAILED");
    assert.match(shortPassword.body.errors?.[0]?.message ?? "", /minimal 12/);

    const demoPassword = await changePassword(
      server,
      auth,
      user.password,
      "tokojojo_dev",
    );
    assert.equal(errorCode(demoPassword.body), "VALIDATION_FAILED");
    assert.match(demoPassword.body.errors?.[0]?.message ?? "", /password demo/);

    const emptyCurrent = await changePassword(
      server,
      auth,
      "   ",
      "new-password-456",
    );
    assert.equal(errorCode(emptyCurrent.body), "VALIDATION_FAILED");

    const emptyNew = await changePassword(server, auth, user.password, "");
    assert.equal(errorCode(emptyNew.body), "VALIDATION_FAILED");

    const me = await graphql(
      server,
      `
        query {
          me {
            id
          }
        }
      `,
      {
        headers: auth.headers,
      },
    );
    assert.equal(me.body.errors, undefined, JSON.stringify(me.body));
    assert.equal((me.body.data?.me as { id: string }).id, user.id);

    const [afterRow] = await testSql`
      select credential_version, password_hash
      from users where id = ${user.id}`;
    assert.equal(afterRow.credential_version, before.credential_version);
    assert.equal(afterRow.password_hash, before.password_hash);

    const unauthenticated = await graphql(server, changePasswordMutation, {
      variables: {
        input: {
          currentPassword: user.password,
          newPassword: "new-password-456",
        },
      },
    });
    assert.equal(errorCode(unauthenticated.body), "UNAUTHENTICATED");
  } finally {
    await server.close();
  }
});

test("changePassword rate-limits repeated wrong current passwords and audits failures", async () => {
  const user = await createUser("CASHIER");
  const server = await startServer({
    auth: { passwordChangeRateLimit: { perIp: 100, perUsername: 2 } },
  });

  try {
    const auth = await webLogin(server, user);
    const first = await changePassword(
      server,
      auth,
      "wrong-current-1",
      "new-password-456",
    );
    assert.equal(errorCode(first.body), "VALIDATION_FAILED");
    const second = await changePassword(
      server,
      auth,
      "wrong-current-2",
      "new-password-456",
    );
    assert.equal(errorCode(second.body), "VALIDATION_FAILED");
    const blocked = await changePassword(
      server,
      auth,
      user.password,
      "new-password-456",
    );
    assert.equal(errorCode(blocked.body), "RATE_LIMITED");

    const audit = await testSql`
      select metadata from audit_events
      where actor_user_id = ${user.id} and event_type = 'AUTH_LOGIN_FAILED'
      order by created_at desc`;
    const reasons = audit.map((row) => {
      const metadata = row.metadata as string | { reason?: string };
      return (typeof metadata === "string" ? JSON.parse(metadata) : metadata)
        .reason;
    });
    assert.ok(reasons.includes("CURRENT_PASSWORD_MISMATCH"));
    assert.ok(reasons.includes("RATE_LIMITED"));
  } finally {
    await server.close();
  }
});

test("changePassword rotates the hash, keeps the current session, and revokes other auth state", async () => {
  const user = await createUser("ADMIN");
  const server = await startServer();

  try {
    const auth = await webLogin(server, user);
    const suffix = randomSuffix();
    const [currentSession] = await testSql`
      select id from sessions
      where user_id = ${user.id} and revoked_at is null
      order by created_at desc
      limit 1`;
    const [otherSession] = await testSql`
      insert into sessions (user_id, token_hash, csrf_token_hash, expires_at)
      values (
        ${user.id}, ${`other-session-${suffix}`}, ${`other-csrf-${suffix}`},
        now() + interval '1 hour'
      )
      returning id`;
    const [device] = await testSql`
      insert into devices (name, platform, enrolled_by_user_id, status, enrolled_at)
      values (${`Change Device ${suffix}`}, 'ANDROID', ${user.id}, 'ACTIVE', now())
      returning id`;
    const [refreshToken] = await testSql`
      insert into refresh_tokens (
        device_id, user_id, token_hash, family_id, expires_at
      )
      values (
        ${device.id}, ${user.id}, ${`refresh-${suffix}`},
        ${randomUUID()}, now() + interval '1 hour'
      )
      returning id`;
    const offlineJti = randomUUID();
    await testSql`
      insert into offline_tokens (
        jti, device_id, issued_to_user_id, credential_version, scope,
        expires_at, grace_until
      )
      values (
        ${offlineJti}, ${device.id}, ${user.id}, 1, ARRAY['stock:read'],
        now() + interval '1 hour', now() + interval '2 hours'
      )`;
    await testSql`
      update users
      set password_changed_at = now() - interval '1 day'
      where id = ${user.id}`;
    const [beforeRow] = await testSql`
      select credential_version, password_hash, password_changed_at
      from users where id = ${user.id}`;

    const changed = await changePassword(
      server,
      auth,
      user.password,
      "new-password-456",
    );
    assert.equal(changed.body.errors, undefined, JSON.stringify(changed.body));
    assert.equal(changed.body.data?.changePassword, true);

    const me = await graphql(
      server,
      `
        query {
          me {
            id
          }
        }
      `,
      {
        headers: auth.headers,
      },
    );
    assert.equal(me.body.errors, undefined, JSON.stringify(me.body));
    assert.equal((me.body.data?.me as { id: string }).id, user.id);

    const [afterRow] = await testSql`
      select credential_version, password_hash, password_changed_at
      from users where id = ${user.id}`;
    assert.equal(afterRow.credential_version, beforeRow.credential_version + 1);
    assert.notEqual(afterRow.password_hash, beforeRow.password_hash);
    assert.ok(
      new Date(afterRow.password_changed_at).getTime() >
        new Date(beforeRow.password_changed_at).getTime(),
    );

    const [keptSession] = await testSql`
      select revoked_at from sessions where id = ${currentSession.id}`;
    assert.equal(keptSession.revoked_at, null);
    const [revokedSession] = await testSql`
      select revoked_at from sessions where id = ${otherSession.id}`;
    assert.ok(revokedSession.revoked_at);
    const [revokedRefresh] = await testSql`
      select revoked_at from refresh_tokens where id = ${refreshToken.id}`;
    assert.ok(revokedRefresh.revoked_at);
    const [revokedOffline] = await testSql`
      select revoked_at from offline_tokens where jti = ${offlineJti}`;
    assert.ok(revokedOffline.revoked_at);

    const oldPasswordLogin = await graphql(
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
      {
        variables: {
          input: { username: user.username, password: user.password },
        },
        headers: { "x-client-platform": "WEB" },
      },
    );
    assert.equal(errorCode(oldPasswordLogin.body), "UNAUTHENTICATED");

    const newLogin = await webLogin(server, {
      ...user,
      password: "new-password-456",
    });
    assert.ok(newLogin.headers.cookie);

    const audit = await testSql`
      select event_type from audit_events
      where actor_user_id = ${user.id}
        and event_type in (
          'USER_PASSWORD_CHANGED', 'AUTH_TOKENS_REVOKED', 'SESSION_REVOKED'
        )
      order by created_at desc`;
    const events = audit.map((row) => row.event_type as string);
    assert.ok(events.includes("USER_PASSWORD_CHANGED"));
    assert.ok(events.includes("AUTH_TOKENS_REVOKED"));
    assert.ok(events.includes("SESSION_REVOKED"));
  } finally {
    await server.close();
  }
});
