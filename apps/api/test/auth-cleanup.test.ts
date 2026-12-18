import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

import {
  purgeExpiredAuthArtifacts,
  runScheduledCleanup,
  startAuthCleanupJob,
} from "../src/auth/cleanup.ts";
import type { DbClient } from "../src/db/query.ts";
import type { RequestContext } from "../src/graphql/context.ts";
import {
  purgeExpiredWriteRequests,
  runWriteRequest,
} from "../src/idempotency/write-requests.ts";
import { purgeExpiredStockRequests } from "../src/stock/idempotency.ts";
import { testSql } from "./db.ts";

const sharedSql = await import("../src/db/client.ts").then(
  (module) => module.sql,
);

after(async () => {
  await Promise.all([testSql.end(), sharedSql.end({ timeout: 5 })]);
});

test("auth cleanup removes expired artifacts and keeps live windows", async () => {
  const suffix = randomUUID();
  const now = new Date();
  const old = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
  const future = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
  const [user] = await testSql`
    insert into users (name, username, password_hash, role)
    values (
      ${`Cleanup ${suffix}`}, ${`cleanup-${suffix}`}, 'x', 'OWNER'
    )
    returning id`;
  const [device] = await testSql`
    insert into devices (
      name, platform, enrolled_by_user_id, status, enrolled_at
    )
    values (
      ${`Cleanup device ${suffix}`}, 'ANDROID', ${user.id}, 'ACTIVE', now()
    )
    returning id`;

  const nonceExpired = randomUUID();
  const nonceUsed = randomUUID();
  const nonceLive = randomUUID();
  await testSql`
    insert into auth_nonces (
      nonce_hash, device_id, expires_at, created_at
    )
    values (
      ${nonceExpired}, ${device.id}, ${old.toISOString()}::timestamptz,
      ${new Date(old.getTime() - 60_000).toISOString()}::timestamptz
    )`;
  await testSql`
    insert into auth_nonces (
      nonce_hash, device_id, expires_at, used_at, created_at
    )
    values (
      ${nonceUsed}, ${device.id}, ${future.toISOString()}::timestamptz,
      ${old.toISOString()}::timestamptz,
      ${new Date(old.getTime() - 60_000).toISOString()}::timestamptz
    )`;
  await testSql`
    insert into auth_nonces (
      nonce_hash, device_id, expires_at
    )
    values (${nonceLive}, ${device.id}, ${future.toISOString()}::timestamptz)`;

  const sessionExpired = randomUUID();
  const sessionRevoked = randomUUID();
  const sessionLive = randomUUID();
  await testSql`
    insert into sessions (
      user_id, token_hash, csrf_token_hash, expires_at, created_at
    )
    values (
      ${user.id}, ${sessionExpired}, ${randomUUID()},
      ${old.toISOString()}::timestamptz,
      ${new Date(old.getTime() - 60_000).toISOString()}::timestamptz
    )`;
  await testSql`
    insert into sessions (
      user_id, token_hash, csrf_token_hash, expires_at, revoked_at, created_at
    )
    values (
      ${user.id}, ${sessionRevoked}, ${randomUUID()},
      ${future.toISOString()}::timestamptz, ${old.toISOString()}::timestamptz,
      ${new Date(old.getTime() - 60_000).toISOString()}::timestamptz
    )`;
  await testSql`
    insert into sessions (
      user_id, token_hash, csrf_token_hash, expires_at
    )
    values (${user.id}, ${sessionLive}, ${randomUUID()}, ${future.toISOString()}::timestamptz)`;

  const familyLive = randomUUID();
  const rotatedLiveFamily = randomUUID();
  const liveFamilyToken = randomUUID();
  const familyExpired = randomUUID();
  const expiredRotated = randomUUID();
  await testSql`
    insert into refresh_tokens (
      device_id, user_id, token_hash, family_id, expires_at, rotated_at,
      created_at
    )
    values (
      ${device.id}, ${user.id}, ${rotatedLiveFamily}, ${familyLive},
      ${old.toISOString()}::timestamptz, ${old.toISOString()}::timestamptz,
      ${old.toISOString()}::timestamptz
    )`;
  await testSql`
    insert into refresh_tokens (
      device_id, user_id, token_hash, family_id, expires_at
    )
    values (
      ${device.id}, ${user.id}, ${liveFamilyToken}, ${familyLive},
      ${future.toISOString()}::timestamptz
    )`;
  await testSql`
    insert into refresh_tokens (
      device_id, user_id, token_hash, family_id, expires_at, rotated_at,
      created_at
    )
    values (
      ${device.id}, ${user.id}, ${expiredRotated}, ${familyExpired},
      ${old.toISOString()}::timestamptz, ${old.toISOString()}::timestamptz,
      ${old.toISOString()}::timestamptz
    )`;

  const offlineGraceLive = randomUUID();
  const offlineExpired = randomUUID();
  await testSql`
    insert into offline_tokens (
      jti, device_id, issued_to_user_id, credential_version, scope, issued_at, expires_at,
      grace_until
    )
    values (
      ${offlineGraceLive}, ${device.id}, ${user.id}, 1,
      '{sales:create}', ${old.toISOString()}::timestamptz,
      ${old.toISOString()}::timestamptz, ${future.toISOString()}::timestamptz
    )`;
  await testSql`
    insert into offline_tokens (
      jti, device_id, issued_to_user_id, credential_version, scope, issued_at, expires_at,
      grace_until
    )
    values (
      ${offlineExpired}, ${device.id}, ${user.id}, 1,
      '{sales:create}', ${new Date(old.getTime() - 60_000).toISOString()}::timestamptz,
      ${old.toISOString()}::timestamptz,
      ${new Date(old.getTime() + 30 * 60 * 1000).toISOString()}::timestamptz
    )`;

  const purged = await purgeExpiredAuthArtifacts({
    now,
    nonceRetentionMs: 0,
    sessionRetentionMs: 0,
    refreshRetentionMs: 0,
    offlineRetentionMs: 0,
  });
  assert.ok(purged.nonces >= 2);
  assert.ok(purged.sessions >= 2);
  assert.ok(purged.refreshTokens >= 1);
  assert.ok(purged.offlineTokens >= 1);

  const remainingNonces = (await testSql`
    select nonce_hash from auth_nonces
    where nonce_hash in (${nonceExpired}, ${nonceUsed}, ${nonceLive})`) as Array<{
    nonce_hash: string;
  }>;
  assert.deepEqual(
    remainingNonces.map((row) => row.nonce_hash),
    [nonceLive],
  );

  const remainingSessions = (await testSql`
    select token_hash from sessions
    where token_hash in (${sessionExpired}, ${sessionRevoked}, ${sessionLive})`) as Array<{
    token_hash: string;
  }>;
  assert.deepEqual(
    remainingSessions.map((row) => row.token_hash),
    [sessionLive],
  );

  const remainingRefresh = (await testSql`
    select token_hash from refresh_tokens
    where token_hash in (
      ${rotatedLiveFamily}, ${liveFamilyToken}, ${expiredRotated}
    )`) as Array<{ token_hash: string }>;
  assert.deepEqual(
    new Set(remainingRefresh.map((row) => row.token_hash)),
    new Set([rotatedLiveFamily, liveFamilyToken]),
  );

  const remainingOffline = (await testSql`
    select jti::text from offline_tokens
    where jti in (${offlineGraceLive}, ${offlineExpired})`) as Array<{
    jti: string;
  }>;
  assert.deepEqual(
    remainingOffline.map((row) => row.jti),
    [offlineGraceLive],
  );
});

const zeroAuthRetention = {
  nonceRetentionMs: 0,
  sessionRetentionMs: 0,
  refreshRetentionMs: 0,
  offlineRetentionMs: 0,
};

test("scheduled cleanup purges expired request ledger rows and keeps fresh ones", async () => {
  const suffix = randomUUID();
  const [user] = await testSql`
    insert into users (name, username, password_hash, role)
    values (
      ${`Ledger cleanup ${suffix}`}, ${`ledger-cleanup-${suffix}`}, 'x', 'OWNER'
    )
    returning id`;
  const oldWrite = randomUUID();
  const freshWrite = randomUUID();
  const oldStock = randomUUID();
  const freshStock = randomUUID();
  await testSql`
    insert into write_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint, created_at
    )
    values (
      ${user.id}, 'createCashFlow', ${oldWrite}, ${"c".repeat(64)},
      now() - interval '91 days'
    )`;
  await testSql`
    insert into write_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint
    )
    values (
      ${user.id}, 'createCashFlow', ${freshWrite}, ${"d".repeat(64)}
    )`;
  await testSql`
    insert into stock_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint, created_at
    )
    values (
      ${user.id}, 'receiveStock', ${oldStock}, ${"e".repeat(64)},
      now() - interval '91 days'
    )`;
  await testSql`
    insert into stock_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint
    )
    values (
      ${user.id}, 'receiveStock', ${freshStock}, ${"f".repeat(64)}
    )`;
  const [cashFlow] = await testSql`
    insert into cash_flows (
      type, payment_method, category, amount, reference_type, source, notes,
      created_by
    )
    values (
      'IN', 'CASH', 'OTHER', 1000, 'MANUAL', 'MANUAL',
      ${`retention-${suffix}`}, ${user.id}
    )
    returning id`;

  const result = await runScheduledCleanup({
    now: new Date(),
    ...zeroAuthRetention,
  });
  assert.ok(result.writeRequests >= 1);
  assert.ok(result.stockRequests >= 1);

  const writeRows = (await testSql`
    select client_request_id
    from write_request_ledger
    where client_request_id in (${oldWrite}, ${freshWrite})`) as Array<{
    client_request_id: string;
  }>;
  assert.deepEqual(
    writeRows.map((row) => row.client_request_id),
    [freshWrite],
  );
  const stockRows = (await testSql`
    select client_request_id
    from stock_request_ledger
    where client_request_id in (${oldStock}, ${freshStock})`) as Array<{
    client_request_id: string;
  }>;
  assert.deepEqual(
    stockRows.map((row) => row.client_request_id),
    [freshStock],
  );

  const [remainingFlow] = await testSql`
    select id from cash_flows where id = ${cashFlow.id}`;
  assert.equal(remainingFlow.id, cashFlow.id);
  const [remainingUser] = await testSql`
    select id from users where id = ${user.id}`;
  assert.equal(remainingUser.id, user.id);
});

test("write replay survives cleanup inside the window and restarts after purge", async () => {
  const suffix = randomUUID();
  const [user] = await testSql`
    insert into users (name, username, password_hash, role)
    values (
      ${`Write replay ${suffix}`}, ${`write-replay-${suffix}`}, 'x', 'OWNER'
    )
    returning id`;
  const context = {
    user: { id: user.id },
    device: null,
  } as RequestContext;
  const clientRequestId = randomUUID();
  const fingerprint = "a".repeat(64);
  const write = async (transaction: DbClient) => {
    const [row] = await transaction`
      insert into cash_flows (
        type, payment_method, category, amount, reference_type, source, notes,
        created_by
      )
      values (
        'IN', 'CASH', 'OTHER', 1000, 'MANUAL', 'MANUAL',
        ${`replay-retention-${suffix}`}, ${user.id}
      )
      returning id`;
    return { resultType: "CASH_FLOW" as const, resultId: row.id as string };
  };

  const first = await runWriteRequest(
    context,
    "createCashFlow",
    clientRequestId,
    fingerprint,
    write,
  );
  const replay = await runWriteRequest(
    context,
    "createCashFlow",
    clientRequestId,
    fingerprint,
    write,
  );
  assert.equal(replay.resultId, first.resultId);

  await runScheduledCleanup({ now: new Date(), ...zeroAuthRetention });
  const insideWindow = await runWriteRequest(
    context,
    "createCashFlow",
    clientRequestId,
    fingerprint,
    write,
  );
  assert.equal(insideWindow.resultId, first.resultId);

  await testSql`
    update write_request_ledger
    set created_at = now() - interval '91 days'
    where actor_user_id = ${user.id}
      and operation = 'createCashFlow'
      and client_request_id = ${clientRequestId}`;
  const cleaned = await runScheduledCleanup({
    now: new Date(),
    ...zeroAuthRetention,
  });
  assert.ok(cleaned.writeRequests >= 1);

  const afterPurge = await runWriteRequest(
    context,
    "createCashFlow",
    clientRequestId,
    fingerprint,
    write,
  );
  assert.notEqual(afterPurge.resultId, first.resultId);
  const [rows] = await testSql`
    select count(*)::int as count
    from write_request_ledger
    where actor_user_id = ${user.id}
      and operation = 'createCashFlow'
      and client_request_id = ${clientRequestId}`;
  assert.equal(rows.count, 1);
});

test("a failing auth purge does not skip the ledger purges", async () => {
  const calls: string[] = [];
  const result = await runScheduledCleanup(
    {},
    {
      auth: async () => {
        calls.push("auth");
        throw new Error("boom");
      },
      stockRequests: async () => {
        calls.push("stock");
        return 2;
      },
      writeRequests: async () => {
        calls.push("write");
        return 3;
      },
      reportError: (step) => {
        calls.push(`error:${step}`);
      },
    },
  );

  assert.deepEqual(calls, ["auth", "error:auth", "stock", "write"]);
  assert.equal(result.stockRequests, 2);
  assert.equal(result.writeRequests, 3);
});

test("scheduled cleanup job stops on shutdown", async () => {
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  let runs = 0;
  const stop = startAuthCleanupJob({
    intervalMs: 15,
    hooks: {
      auth: async () => {
        runs += 1;
        return {
          nonces: 0,
          sessions: 0,
          refreshTokens: 0,
          offlineTokens: 0,
        };
      },
      stockRequests: async () => 0,
      writeRequests: async () => 0,
      reportError: () => {},
    },
  });

  await sleep(50);
  stop();
  const stoppedAt = runs;
  await sleep(60);

  assert.ok(stoppedAt >= 1);
  assert.equal(runs, stoppedAt);
});

test("ledger purges delete expired rows across bounded batches and keep fresh rows", async () => {
  const suffix = randomUUID().replaceAll("-", "");
  await testSql`
    delete from stock_request_ledger
    where created_at < now() - interval '90 days'`;
  await testSql`
    delete from write_request_ledger
    where created_at < now() - interval '90 days'`;
  const [user] = await testSql`
    insert into users (name, username, password_hash, role)
    values (
      ${`Batch purge ${suffix}`}, ${`batch-purge-${suffix}`}, 'x', 'OWNER'
    )
    returning id`;
  const oldStockIds = Array.from({ length: 5 }, () => randomUUID());
  const freshStockId = randomUUID();
  const oldWriteIds = Array.from({ length: 5 }, () => randomUUID());
  const freshWriteId = randomUUID();
  for (const clientRequestId of oldStockIds) {
    await testSql`
      insert into stock_request_ledger (
        actor_user_id, operation, client_request_id, payload_fingerprint, created_at
      )
      values (
        ${user.id}, 'receiveStock', ${clientRequestId}, ${"a".repeat(64)},
        now() - interval '91 days'
      )`;
  }
  await testSql`
    insert into stock_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint
    )
    values (
      ${user.id}, 'receiveStock', ${freshStockId}, ${"b".repeat(64)}
    )`;
  for (const clientRequestId of oldWriteIds) {
    await testSql`
      insert into write_request_ledger (
        actor_user_id, operation, client_request_id, payload_fingerprint, created_at
      )
      values (
        ${user.id}, 'createCashFlow', ${clientRequestId}, ${"c".repeat(64)},
        now() - interval '91 days'
      )`;
  }
  await testSql`
    insert into write_request_ledger (
      actor_user_id, operation, client_request_id, payload_fingerprint
    )
    values (
      ${user.id}, 'createCashFlow', ${freshWriteId}, ${"d".repeat(64)}
    )`;

  const stockSequence = `stock_purge_stmt_${suffix}`;
  const writeSequence = `write_purge_stmt_${suffix}`;
  const stockFunction = `stock_purge_fn_${suffix}`;
  const writeFunction = `write_purge_fn_${suffix}`;
  const stockTrigger = `stock_purge_trigger_${suffix}`;
  const writeTrigger = `write_purge_trigger_${suffix}`;
  await testSql.unsafe(`create sequence ${stockSequence}`);
  await testSql.unsafe(`create sequence ${writeSequence}`);
  await testSql.unsafe(
    `create function ${stockFunction}() returns trigger language plpgsql as $$
      begin perform nextval('${stockSequence}'); return null; end $$`,
  );
  await testSql.unsafe(
    `create function ${writeFunction}() returns trigger language plpgsql as $$
      begin perform nextval('${writeSequence}'); return null; end $$`,
  );
  await testSql.unsafe(
    `create trigger ${stockTrigger} after delete on stock_request_ledger
      for each statement execute function ${stockFunction}()`,
  );
  await testSql.unsafe(
    `create trigger ${writeTrigger} after delete on write_request_ledger
      for each statement execute function ${writeFunction}()`,
  );
  try {
    await testSql.unsafe(`select setval('${stockSequence}', 1, false)`);
    assert.equal(await purgeExpiredStockRequests(90, 2), 5);
    const [stockStatements] = await testSql.unsafe(
      `select last_value::int as value from ${stockSequence}`,
    );
    assert.equal(stockStatements.value, 3);
    assert.equal(await purgeExpiredStockRequests(90, 2), 0);
    const remainingStock = (await testSql`
      select client_request_id from stock_request_ledger
      where actor_user_id = ${user.id}`) as Array<{
      client_request_id: string;
    }>;
    assert.deepEqual(
      remainingStock.map((row) => row.client_request_id),
      [freshStockId],
    );

    await testSql.unsafe(`select setval('${writeSequence}', 1, false)`);
    assert.equal(await purgeExpiredWriteRequests(90, 2), 5);
    const [writeStatements] = await testSql.unsafe(
      `select last_value::int as value from ${writeSequence}`,
    );
    assert.equal(writeStatements.value, 3);
    assert.equal(await purgeExpiredWriteRequests(90, 2), 0);
    const remainingWrite = (await testSql`
      select client_request_id from write_request_ledger
      where actor_user_id = ${user.id}`) as Array<{
      client_request_id: string;
    }>;
    assert.deepEqual(
      remainingWrite.map((row) => row.client_request_id),
      [freshWriteId],
    );
  } finally {
    await testSql.unsafe(
      `drop trigger if exists ${stockTrigger} on stock_request_ledger`,
    );
    await testSql.unsafe(
      `drop trigger if exists ${writeTrigger} on write_request_ledger`,
    );
    await testSql.unsafe(`drop function if exists ${stockFunction}()`);
    await testSql.unsafe(`drop function if exists ${writeFunction}()`);
    await testSql.unsafe(`drop sequence if exists ${stockSequence}`);
    await testSql.unsafe(`drop sequence if exists ${writeSequence}`);
  }
});
