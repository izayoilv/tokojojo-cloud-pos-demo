import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { after, test } from "node:test";

import postgres from "postgres";

import { randomSuffix } from "./db.ts";

const databaseUrl = process.env.DATABASE_URL;
assert.ok(databaseUrl, "DATABASE_URL must be set for migration tests.");
const admin = postgres(databaseUrl, { max: 1 });

after(async () => {
  await admin.end({ timeout: 5 });
});

const migrationsDir = new URL("../drizzle/", import.meta.url);

async function migrationNames(): Promise<string[]> {
  const entries = await readdir(migrationsDir);
  return entries
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort((left, right) => left.localeCompare(right));
}

async function applyMigrations(
  db: postgres.Sql,
  names: string[],
): Promise<void> {
  for (const name of names) {
    const content = await readFile(new URL(name, migrationsDir), "utf8");
    for (const rawStatement of content.split("--> statement-breakpoint")) {
      const statement = rawStatement.trim();
      if (statement) await db.unsafe(statement);
    }
  }
}

test("migration 0013 upgrades a database that already has 0012 ledger data", async () => {
  const dbName = `migration_0013_${randomSuffix()}`;
  const tempUrl = new URL(databaseUrl);
  tempUrl.pathname = `/${dbName}`;
  let db: postgres.Sql | undefined;

  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  try {
    db = postgres(tempUrl.toString(), { max: 1 });
    const names = await migrationNames();
    const legacy = names.filter((name) => Number(name.slice(0, 4)) <= 12);
    const target = names.find((name) => name.startsWith("0013_"));
    assert.ok(legacy.some((name) => name.startsWith("0012_")));
    assert.ok(target, "0013 migration must exist");
    await applyMigrations(db, legacy);

    const [actor] = await db`
      insert into users (name, username, password_hash, role)
      values (
        ${`Migration owner ${randomSuffix()}`},
        ${`migration-owner-${randomSuffix()}`},
        'hash',
        'OWNER'
      )
      returning id`;
    const legacyRequestId = crypto.randomUUID();
    const legacyResultId = crypto.randomUUID();
    const legacyFingerprint = "a".repeat(64);
    await db`
      insert into write_request_ledger (
        actor_user_id, operation, client_request_id, payload_fingerprint,
        result_type, result_id
      )
      values (
        ${actor.id}, 'createCashFlow', ${legacyRequestId},
        ${legacyFingerprint}, 'CASH_FLOW', ${legacyResultId}
      )`;

    await applyMigrations(db, [target]);

    const [legacyRow] = await db`
      select operation, payload_fingerprint, result_type, result_id
      from write_request_ledger
      where actor_user_id = ${actor.id}
        and client_request_id = ${legacyRequestId}`;
    assert.deepEqual(legacyRow, {
      operation: "createCashFlow",
      payload_fingerprint: legacyFingerprint,
      result_type: "CASH_FLOW",
      result_id: legacyResultId,
    });

    const newRequestId = crypto.randomUUID();
    const newResultId = crypto.randomUUID();
    await db`
      insert into write_request_ledger (
        actor_user_id, operation, client_request_id, payload_fingerprint,
        result_type, result_id
      )
      values (
        ${actor.id}, 'createUser', ${newRequestId}, ${"b".repeat(64)},
        'USER', ${newResultId}
      )`;
    const [newRow] = await db`
      select operation, result_type
      from write_request_ledger
      where client_request_id = ${newRequestId}`;
    assert.deepEqual(newRow, { operation: "createUser", result_type: "USER" });

    await assert.rejects(
      db`
        insert into write_request_ledger (
          actor_user_id, operation, client_request_id, payload_fingerprint
        )
        values (
          ${actor.id}, 'createSale', ${crypto.randomUUID()},
          ${"c".repeat(64)}
        )`,
      /write_request_ledger_operation_valid/,
    );
    await assert.rejects(
      db`
        insert into write_request_ledger (
          actor_user_id, operation, client_request_id, payload_fingerprint,
          result_type, result_id
        )
        values (
          ${actor.id}, 'createCategory', ${crypto.randomUUID()},
          ${"d".repeat(64)}, 'SALE', ${crypto.randomUUID()}
        )`,
      /write_request_ledger_result_type_valid/,
    );
  } finally {
    if (db) await db.end({ timeout: 5 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  }
});
