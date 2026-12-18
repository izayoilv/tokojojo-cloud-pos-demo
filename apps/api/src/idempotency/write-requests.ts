import { type DbClient, getSqlClient } from "../db/query.ts";
import type { RequestContext } from "../graphql/context.ts";
import { conflict, validationFailed } from "../graphql/errors.ts";
import {
  assertClientRequestId,
  fingerprintMoney,
  fingerprintQuantity,
  fingerprintUuid,
  sortFingerprintItems,
  stockRequestFingerprint,
} from "../stock/idempotency.ts";
import { canonicalJson } from "../sync/canonical.ts";

export {
  fingerprintMoney,
  fingerprintQuantity,
  fingerprintUuid,
  sortFingerprintItems,
};

export function fingerprintText(value: string): string {
  return value.trim();
}

export function sortCanonicalFingerprintItems<T>(items: T[]): T[] {
  return sortFingerprintItems(items, (item) => canonicalJson(item));
}

export type WriteRequestOperation =
  | "createPurchase"
  | "addPurchasePayment"
  | "createCashFlow"
  | "createCategory"
  | "createCustomer"
  | "createProduct"
  | "createSupplier"
  | "createUser";

export type WriteResultType =
  | "PURCHASE"
  | "CASH_FLOW"
  | "CATEGORY"
  | "CUSTOMER"
  | "PRODUCT"
  | "SUPPLIER"
  | "USER";

export interface WriteRequestOutcome {
  replay: boolean;
  resultType: WriteResultType;
  resultId: string;
}

const RESULT_TYPES = new Set<WriteResultType>([
  "PURCHASE",
  "CASH_FLOW",
  "CATEGORY",
  "CUSTOMER",
  "PRODUCT",
  "SUPPLIER",
  "USER",
]);

export function writeRequestFingerprint(payload: unknown): string {
  return stockRequestFingerprint(payload);
}

function asResultType(value: string | null): WriteResultType | null {
  if (value === null || !RESULT_TYPES.has(value as WriteResultType)) {
    return null;
  }
  return value as WriteResultType;
}

/**
 * Reuses the stock request ledger mechanism for non-stock writes: the key is
 * scoped to the effective principal, device when present, operation, and
 * request ID. The unique index is the concurrency guard, so a replay and the
 * original write never race into two domain rows.
 */
export async function runWriteRequest(
  context: RequestContext,
  operation: WriteRequestOperation,
  clientRequestId: string,
  payloadFingerprint: string,
  write: (
    transaction: DbClient,
  ) => Promise<{ resultType: WriteResultType; resultId: string }>,
): Promise<WriteRequestOutcome> {
  if (!context.user) throw validationFailed("Pengguna tidak dikenal.");

  const actorUserId = context.user.id;
  const deviceId = context.device?.id ?? null;
  const requestId = assertClientRequestId(clientRequestId);
  const client = await getSqlClient();

  return client.begin(async (transaction) => {
    const inserted = await transaction`
      insert into write_request_ledger (
        actor_user_id, device_id, operation, client_request_id, payload_fingerprint
      )
      values (
        ${actorUserId}, ${deviceId}, ${operation}, ${requestId},
        ${payloadFingerprint}
      )
      on conflict do nothing
      returning id`;

    if (inserted.length === 0) {
      const [existing] = await transaction`
        select payload_fingerprint, result_type, result_id
        from write_request_ledger
        where actor_user_id = ${actorUserId}
          and device_id is not distinct from ${deviceId}
          and operation = ${operation}
          and client_request_id = ${requestId}`;
      if (!existing) {
        throw conflict("Permintaan tidak dapat dipulihkan.");
      }
      if (existing.payload_fingerprint !== payloadFingerprint) {
        throw conflict("clientRequestId sudah dipakai dengan data berbeda.");
      }
      const resultType = asResultType(existing.result_type);
      if (!resultType || !existing.result_id) {
        throw conflict("Permintaan belum selesai.");
      }
      return {
        replay: true,
        resultType,
        resultId: existing.result_id,
      };
    }

    const result = await write(transaction);
    await transaction`
      update write_request_ledger
      set result_type = ${result.resultType}, result_id = ${result.resultId}
      where id = ${inserted[0].id}`;

    return {
      replay: false,
      resultType: result.resultType,
      resultId: result.resultId,
    };
  });
}

export const WRITE_REQUEST_PURGE_BATCH_SIZE = 5000;
const LEDGER_PURGE_PAUSE_MS = 25;

export async function purgeExpiredWriteRequests(
  retentionDays = 90,
  batchSize = WRITE_REQUEST_PURGE_BATCH_SIZE,
): Promise<number> {
  const days = Math.max(1, Math.trunc(retentionDays));
  const limit = Math.max(1, Math.trunc(batchSize));
  const client = await getSqlClient();
  let total = 0;
  while (true) {
    const deleted = await client`
      with expired as (
        select id
        from write_request_ledger
        where created_at < now() - make_interval(days => ${days})
        order by created_at, id
        limit ${limit}
      )
      delete from write_request_ledger
      where id in (select id from expired)
      returning id`;
    total += deleted.length;
    if (deleted.length < limit) break;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, LEDGER_PURGE_PAUSE_MS),
    );
  }
  return total;
}
