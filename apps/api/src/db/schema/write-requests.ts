import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { devices } from "./devices.ts";
import { users } from "./identity.ts";

export const writeRequestLedger = pgTable(
  "write_request_ledger",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuidv7()`),
    actorUserId: uuid("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    deviceId: uuid("device_id").references(() => devices.id, {
      onDelete: "restrict",
    }),
    operation: text("operation").notNull(),
    clientRequestId: uuid("client_request_id").notNull(),
    payloadFingerprint: text("payload_fingerprint").notNull(),
    resultType: text("result_type"),
    resultId: uuid("result_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("write_request_ledger_scope_unique").on(
      table.actorUserId,
      sql`coalesce(${table.deviceId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      table.operation,
      table.clientRequestId,
    ),
    index("write_request_ledger_created_at_idx").on(table.createdAt),
    check(
      "write_request_ledger_operation_valid",
      sql`${table.operation} in ('createPurchase', 'addPurchasePayment', 'createCashFlow', 'createCategory', 'createCustomer', 'createProduct', 'createSupplier', 'createUser')`,
    ),
    check(
      "write_request_ledger_fingerprint_valid",
      sql`${table.payloadFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "write_request_ledger_result_pair",
      sql`(${table.resultType} IS NULL AND ${table.resultId} IS NULL)
        OR (${table.resultType} IS NOT NULL AND ${table.resultId} IS NOT NULL)`,
    ),
    check(
      "write_request_ledger_result_type_valid",
      sql`${table.resultType} IS NULL
        OR ${table.resultType} IN ('PURCHASE', 'CASH_FLOW', 'CATEGORY', 'CUSTOMER', 'PRODUCT', 'SUPPLIER', 'USER')`,
    ),
  ],
);
