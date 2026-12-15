import assert from "node:assert/strict";
import { after, test } from "node:test";

import { listAuditEvents } from "../src/audit/service.ts";
import { listSuppliers } from "../src/catalog/service.ts";
import {
  listReceivables,
  listSales,
  listShifts,
} from "../src/sales/service.ts";
import {
  listOpnames,
  listStockBalances,
  listStockMovements,
  listTransfers,
} from "../src/stock/service.ts";
import { listUsers } from "../src/users/service.ts";
import { randomSuffix, testSql } from "./db.ts";

const sharedSql = await import("../src/db/client.ts").then(
  (module) => module.sql,
);

after(async () => {
  await Promise.all([testSql.end(), sharedSql.end({ timeout: 5 })]);
});

const PAGE_SIZE = 1;
const ROW_COUNT = 3;
const INSERT_ORDER = [2, 0, 1] as const;
const FIXED_TIME = new Date("2026-01-01T00:00:00.000Z");
const RETENTION_TIME = new Date("2026-01-02T00:00:00.000Z");

async function insertShuffled(
  ids: string[],
  insertRow: (id: string, index: number) => Promise<void>,
): Promise<void> {
  for (const index of INSERT_ORDER) {
    await insertRow(ids[index], index);
  }
}

interface OrderingCase {
  name: string;
  setup: (ids: string[], label: string) => Promise<void>;
  listPage: (
    label: string,
    page: number,
  ) => Promise<{ ids: string[]; total: number }>;
}

test("offset lists order equal sort values by id across pages", async () => {
  const fixtureSuffix = randomSuffix();
  const fixtureUserId = crypto.randomUUID();
  const shiftCaseUserId = crypto.randomUUID();
  const categoryId = crypto.randomUUID();
  await testSql`
    insert into users (id, name, username, password_hash, role)
    values
      (${fixtureUserId}, ${`Ordering fixture ${fixtureSuffix}`},
        ${`ordering-fixture-${fixtureSuffix}`}, 'unused', 'CASHIER'),
      (${shiftCaseUserId}, ${`Ordering shifts fixture ${fixtureSuffix}`},
        ${`ordering-shifts-fixture-${fixtureSuffix}`}, 'unused', 'CASHIER')`;
  await testSql`
    insert into categories (id, name)
    values (${categoryId}, ${`Ordering category ${fixtureSuffix}`})`;

  let salesShiftId = "";
  let receivablesCustomerId = "";
  let stockMovementProductId = "";
  const cases: OrderingCase[] = [
    {
      name: "suppliers",
      setup: async (ids, label) => {
        await insertShuffled(ids, async (id) => {
          await testSql`
            insert into suppliers (id, name)
            values (${id}, ${label})`;
        });
      },
      listPage: async (label, page) => {
        const result = await listSuppliers({
          filter: { search: label },
          page: { page, pageSize: PAGE_SIZE },
          sort: { field: "name", direction: "ASC" },
        });
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "shifts",
      setup: async (ids) => {
        await insertShuffled(ids, async (id) => {
          await testSql`
            insert into cashier_shifts (
              id, user_id, status, opened_at, closed_at, expected_cash,
              actual_cash, created_at
            )
            values (
              ${id}, ${shiftCaseUserId}, 'CLOSED', ${FIXED_TIME}, ${FIXED_TIME},
              0, 0, ${FIXED_TIME}
            )`;
        });
      },
      listPage: async (_label, page) => {
        const result = await listShifts(
          { role: "OWNER", user: { id: fixtureUserId } } as never,
          {
            filter: { userId: shiftCaseUserId },
            page: { page, pageSize: PAGE_SIZE },
            sort: { field: "openedAt", direction: "ASC" },
          },
        );
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "sales",
      setup: async (ids, label) => {
        salesShiftId = crypto.randomUUID();
        await testSql`
          insert into cashier_shifts (
            id, user_id, status, opened_at, closed_at, expected_cash,
            actual_cash, created_at
          )
          values (
            ${salesShiftId}, ${fixtureUserId}, 'CLOSED', ${FIXED_TIME},
            ${FIXED_TIME}, 0, 0, ${FIXED_TIME}
          )`;
        await insertShuffled(ids, async (id, index) => {
          await testSql`
            insert into sales (
              id, invoice_no, shift_id, user_id, subtotal, discount,
              total_amount, settlement_method, status, source, created_at
            )
            values (
              ${id}, ${`${label}-${index}`}, ${salesShiftId}, ${fixtureUserId},
              1000, 0, 1000, 'CASH', 'COMPLETED', 'ONLINE', ${FIXED_TIME}
            )`;
        });
      },
      listPage: async (_label, page) => {
        const result = await listSales(
          { role: "OWNER", user: { id: fixtureUserId } },
          {
            filter: { shiftId: salesShiftId },
            page: { page, pageSize: PAGE_SIZE },
            sort: { field: "createdAt", direction: "ASC" },
          },
        );
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "receivables",
      setup: async (ids, label) => {
        receivablesCustomerId = crypto.randomUUID();
        const shiftId = crypto.randomUUID();
        await testSql`
          insert into customers (id, name)
          values (${receivablesCustomerId}, ${label})`;
        await testSql`
          insert into cashier_shifts (
            id, user_id, status, opened_at, closed_at, expected_cash,
            actual_cash, created_at
          )
          values (
            ${shiftId}, ${fixtureUserId}, 'CLOSED', ${FIXED_TIME},
            ${FIXED_TIME}, 0, 0, ${FIXED_TIME}
          )`;
        await insertShuffled(ids, async (id, index) => {
          await testSql`
            insert into sales (
              id, invoice_no, shift_id, user_id, customer_id, subtotal,
              discount, total_amount, settlement_method, status, source,
              created_at
            )
            values (
              ${id}, ${`${label}-${index}`}, ${shiftId}, ${fixtureUserId},
              ${receivablesCustomerId}, 1000, 0, 1000, 'DEBT', 'COMPLETED',
              'ONLINE', ${FIXED_TIME}
            )`;
        });
      },
      listPage: async (_label, page) => {
        const result = await listReceivables(
          { role: "OWNER", user: { id: fixtureUserId } },
          {
            filter: { customerId: receivablesCustomerId },
            page: { page, pageSize: PAGE_SIZE },
            sort: { field: "createdAt", direction: "ASC" },
          },
        );
        return {
          ids: result.items.map((item) => item.sale.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "audit",
      setup: async (ids, label) => {
        await insertShuffled(ids, async (id) => {
          await testSql`
            insert into audit_events (
              id, event_type, created_at, retention_until
            )
            values (${id}, ${label}, ${FIXED_TIME}, ${RETENTION_TIME})`;
        });
      },
      listPage: async (label, page) => {
        const result = await listAuditEvents({
          filter: { eventType: label },
          page: { page, pageSize: PAGE_SIZE },
          sort: { field: "createdAt", direction: "ASC" },
        });
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "users",
      setup: async (ids, label) => {
        await insertShuffled(ids, async (id, index) => {
          await testSql`
            insert into users (id, name, username, password_hash, role)
            values (${id}, ${label}, ${`${label}-${index}`}, 'unused',
              'CASHIER')`;
        });
      },
      listPage: async (label, page) => {
        const result = await listUsers({
          filter: { search: label },
          page: { page, pageSize: PAGE_SIZE },
          sort: { field: "name", direction: "ASC" },
        });
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "stock-balances",
      setup: async (ids, label) => {
        await insertShuffled(ids, async (id, index) => {
          await testSql`
            insert into products (
              id, sku, name, category_id, base_unit, created_at
            )
            values (
              ${id}, ${`${label}-${index}`}, ${label}, ${categoryId}, 'pcs',
              ${FIXED_TIME}
            )`;
          await testSql`
            insert into stock_movements (
              id, product_id, location, qty_change, movement_type,
              reference_type, created_by, created_at
            )
            values (
              ${crypto.randomUUID()}, ${id}, 'WAREHOUSE', '5.000',
              'ADJUSTMENT', 'MANUAL', ${fixtureUserId}, ${FIXED_TIME}
            )`;
        });
      },
      listPage: async (label, page) => {
        const result = await listStockBalances({
          filter: { search: label },
          page: { page, pageSize: PAGE_SIZE },
          sort: { field: "productName", direction: "ASC" },
        });
        return {
          ids: result.items.map((item) => item.productId),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "stock-movements",
      setup: async (ids, label) => {
        stockMovementProductId = crypto.randomUUID();
        await testSql`
          insert into products (id, sku, name, category_id, base_unit, created_at)
          values (
            ${stockMovementProductId}, ${label}, ${label}, ${categoryId},
            'pcs', ${FIXED_TIME}
          )`;
        await insertShuffled(ids, async (id) => {
          await testSql`
            insert into stock_movements (
              id, product_id, location, qty_change, movement_type,
              reference_type, created_by, created_at
            )
            values (
              ${id}, ${stockMovementProductId}, 'WAREHOUSE', '1.000',
              'ADJUSTMENT', 'MANUAL', ${fixtureUserId}, ${FIXED_TIME}
            )`;
        });
      },
      listPage: async (_label, page) => {
        const result = await listStockMovements({
          filter: { productId: stockMovementProductId },
          page: { page, pageSize: PAGE_SIZE },
          sort: { field: "createdAt", direction: "ASC" },
        });
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "transfers",
      setup: async (ids, label) => {
        await insertShuffled(ids, async (id, index) => {
          await testSql`
            insert into stock_transfers (
              id, transfer_no, from_location, to_location, status,
              created_by, created_at
            )
            values (
              ${id}, ${`${label}-${index}`}, 'WAREHOUSE', 'STORE', 'PENDING',
              ${fixtureUserId}, ${FIXED_TIME}
            )`;
        });
      },
      listPage: async (label, page) => {
        const result = await listTransfers({
          filter: { search: label },
          page: { page, pageSize: PAGE_SIZE },
          sort: { field: "createdAt", direction: "ASC" },
        });
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
    {
      name: "opnames",
      setup: async (ids, label) => {
        await insertShuffled(ids, async (id, index) => {
          await testSql`
            insert into stock_opnames (
              id, opname_no, location, status, created_by, created_at
            )
            values (
              ${id}, ${`${label}-${index}`}, 'WAREHOUSE', 'PENDING',
              ${fixtureUserId}, ${FIXED_TIME}
            )`;
        });
      },
      listPage: async (label, page) => {
        const result = await listOpnames({
          filter: { search: label },
          page: { page, pageSize: PAGE_SIZE },
          sort: { field: "createdAt", direction: "ASC" },
        });
        return {
          ids: result.items.map((item) => item.id),
          total: result.pageInfo.total,
        };
      },
    },
  ];

  for (const testCase of cases) {
    const suffix = randomSuffix();
    const label = `ordering-${testCase.name}-${suffix}`;
    const ids = Array.from({ length: ROW_COUNT }, () =>
      crypto.randomUUID(),
    ).sort();

    await testCase.setup(ids, label);

    const seen: string[] = [];
    for (let page = 1; page <= ROW_COUNT; page += 1) {
      const result = await testCase.listPage(label, page);
      assert.equal(result.total, ROW_COUNT, `${testCase.name} total`);
      seen.push(...result.ids);
    }

    assert.equal(seen.length, ROW_COUNT, `${testCase.name} length`);
    assert.equal(new Set(seen).size, ROW_COUNT, `${testCase.name} unique`);
    assert.deepEqual(seen, ids, `${testCase.name} deterministic id order`);
  }
});
