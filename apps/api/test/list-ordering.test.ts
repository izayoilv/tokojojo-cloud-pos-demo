import assert from "node:assert/strict";
import { after, test } from "node:test";

import { listSuppliers } from "../src/catalog/service.ts";
import { randomSuffix, testSql } from "./db.ts";

const sharedSql = await import("../src/db/client.ts").then(
  (module) => module.sql,
);

after(async () => {
  await Promise.all([testSql.end(), sharedSql.end({ timeout: 5 })]);
});

const PAGE_SIZE = 2;
const ROW_COUNT = 2 * PAGE_SIZE + 1;

test("offset lists order equal sort values by id across pages", async () => {
  const suffix = randomSuffix();
  const name = `Ordering supplier ${suffix}`;
  const ids = Array.from({ length: ROW_COUNT }, () =>
    crypto.randomUUID(),
  ).sort();

  // Insert in an order that differs from both id order and page order.
  for (const index of [3, 1, 5, 2, 4]) {
    await testSql`
      insert into suppliers (id, name)
      values (${ids[index - 1]}, ${name})`;
  }

  const seen: string[] = [];
  const pageCount = Math.ceil(ROW_COUNT / PAGE_SIZE);
  for (let page = 1; page <= pageCount; page += 1) {
    const result = await listSuppliers({
      filter: { search: name },
      page: { page, pageSize: PAGE_SIZE },
      sort: { field: "name", direction: "ASC" },
    });
    assert.equal(result.pageInfo.total, ROW_COUNT);
    seen.push(...result.items.map((item) => item.id));
  }

  assert.equal(seen.length, ROW_COUNT);
  assert.equal(new Set(seen).size, ROW_COUNT);
  assert.deepEqual(seen, [...ids].sort());
});
