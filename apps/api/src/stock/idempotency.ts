import {
  type DbClient,
  getSqlClient,
  toMoney,
  toQuantity,
} from "../db/query.ts";
import type { RequestContext } from "../graphql/context.ts";
import { conflict, validationFailed } from "../graphql/errors.ts";
import { canonicalJson, sha256Hex } from "../sync/canonical.ts";

export type StockRequestOperation =
  "receiveStock" | "adjustStock" | "createTransfer" | "createOpname";

export type StockResultType = "PURCHASE" | "OPNAME" | "TRANSFER";

export interface StockRequestOutcome {
  replay: boolean;
  resultType: StockResultType;
  resultId: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RESULT_TYPES = new Set<StockResultType>([
  "PURCHASE",
  "OPNAME",
  "TRANSFER",
]);

export function assertClientRequestId(value: string): string {
  const trimmed = value.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw validationFailed("clientRequestId tidak valid.");
  }
  return trimmed.toLowerCase();
}

export function fingerprintUuid(value: string): string {
  return value.trim().toLowerCase();
}

export function fingerprintQuantity(value: string): string {
  const number = Number(value);
  return Number.isFinite(number) ? toQuantity(number) : value.trim();
}

export function fingerprintMoney(value: string): string {
  const number = Number(value);
  return Number.isFinite(number) ? String(toMoney(number)) : value.trim();
}

export function sortFingerprintItems<
  T extends { productId: string; productUnitId?: string },
>(items: T[]): T[] {
  return [...items].sort((left, right) => {
    const leftKey = `${fingerprintUuid(left.productId)}:${left.productUnitId ? fingerprintUuid(left.productUnitId) : ""}`;
    const rightKey = `${fingerprintUuid(right.productId)}:${right.productUnitId ? fingerprintUuid(right.productUnitId) : ""}`;
    return leftKey.localeCompare(rightKey);
  });
}

export function stockRequestFingerprint(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}

function asResultType(value: string | null): StockResultType | null {
  if (value === null || !RESULT_TYPES.has(value as StockResultType)) {
    return null;
  }
  return value as StockResultType;
}

export async function runStockRequest(
  context: RequestContext,
  operation: StockRequestOperation,
  clientRequestId: string,
  payloadFingerprint: string,
  write: (
    transaction: DbClient,
  ) => Promise<{ resultType: StockResultType; resultId: string }>,
): Promise<StockRequestOutcome> {
  if (!context.user) throw validationFailed("Pengguna tidak dikenal.");

  const actorUserId = context.user.id;
  const deviceId = context.device?.id ?? null;
  const requestId = assertClientRequestId(clientRequestId);
  const client = await getSqlClient();

  return client.begin(async (transaction) => {
    const inserted = await transaction`
      insert into stock_request_ledger (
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
        from stock_request_ledger
        where actor_user_id = ${actorUserId}
          and device_id is not distinct from ${deviceId}
          and operation = ${operation}
          and client_request_id = ${requestId}`;
      if (!existing) {
        throw conflict("Permintaan stok tidak dapat dipulihkan.");
      }
      if (existing.payload_fingerprint !== payloadFingerprint) {
        throw conflict("clientRequestId sudah dipakai dengan data berbeda.");
      }
      const resultType = asResultType(existing.result_type);
      if (!resultType || !existing.result_id) {
        throw conflict("Permintaan stok belum selesai.");
      }
      return {
        replay: true,
        resultType,
        resultId: existing.result_id,
      };
    }

    const result = await write(transaction);
    await transaction`
      update stock_request_ledger
      set result_type = ${result.resultType}, result_id = ${result.resultId}
      where id = ${inserted[0].id}`;

    return {
      replay: false,
      resultType: result.resultType,
      resultId: result.resultId,
    };
  });
}

export async function purgeExpiredStockRequests(
  retentionDays = 90,
): Promise<number> {
  const days = Math.max(1, Math.trunc(retentionDays));
  const client = await getSqlClient();
  const deleted = await client`
    delete from stock_request_ledger
    where created_at < now() - make_interval(days => ${days})
    returning id`;
  return deleted.length;
}
