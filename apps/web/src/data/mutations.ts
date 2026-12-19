import type { QueryClient } from "@tanstack/solid-query";

import {
  decimalToScaled,
  moneyToScaled,
  scaledCompare,
  scaledToDecimalString,
} from "../lib/decimal";
import { PaymentMethod as ApiPaymentMethod } from "./gql/schema";
import {
  APP_ERROR_MESSAGES,
  AppError,
  NetworkError,
  ServerError,
} from "./graphql/errors";
import { queryKeys } from "./queryKeys";
import type { PaymentMethod } from "./types";

/**
 * The API schema accepts optional clientRequestId for non-stock writes since
 * PR #61 merged. All keyed web writes share the persisted keyed-intent map;
 * sale returns use the separate `clientReturnId` field.
 */
export const KEYS_AVAILABLE = true;

export type MutationName =
  | "createCategory"
  | "updateCategory"
  | "createProduct"
  | "updateProduct"
  | "setProductActive"
  | "createCustomer"
  | "updateCustomer"
  | "setCustomerActive"
  | "createSupplier"
  | "updateSupplier"
  | "setSupplierActive"
  | "createPurchase"
  | "cancelPurchase"
  | "addPurchasePayment"
  | "voidSale"
  | "createSaleReturn"
  | "openShift"
  | "closeShift"
  | "createTransfer"
  | "completeTransfer"
  | "cancelTransfer"
  | "createOpname"
  | "submitOpname"
  | "approveOpname"
  | "rejectOpname"
  | "updateOpname"
  | "createCashFlow"
  | "createUser"
  | "updateUser"
  | "setUserActive"
  | "resetUserPassword"
  | "changePassword"
  | "updateStoreSettings"
  | "updateReceiptSettings"
  | "approveDevice"
  | "revokeDevice"
  | "revokeSession";

type KeyFactory = (userId: string | null | undefined) => readonly unknown[];

const productKeys: KeyFactory[] = [
  (userId) => queryKeys.products(userId),
  (userId) => [...queryKeys.root(userId), "product"],
  (userId) => queryKeys.lowStockProducts(userId),
  (userId) => queryKeys.stockSummary(userId),
  (userId) => queryKeys.stockBalances(userId),
  (userId) => queryKeys.dashboardAll(userId),
  (userId) => queryKeys.inventoryReportAll(userId),
];
const categoryKeys: KeyFactory[] = [
  (userId) => queryKeys.categories(userId),
  (userId) => queryKeys.products(userId),
];
const customerKeys: KeyFactory[] = [
  (userId) => queryKeys.customers(userId),
  (userId) => [...queryKeys.root(userId), "customer"],
  (userId) => queryKeys.receivables(userId),
];
const supplierKeys: KeyFactory[] = [
  (userId) => queryKeys.suppliers(userId),
  (userId) => [...queryKeys.root(userId), "supplier"],
  (userId) => queryKeys.payables(userId),
];
const purchaseKeys: KeyFactory[] = [
  (userId) => queryKeys.purchases(userId),
  (userId) => [...queryKeys.root(userId), "purchase"],
  (userId) => queryKeys.payables(userId),
  (userId) => queryKeys.suppliers(userId),
  (userId) => queryKeys.products(userId),
  (userId) => queryKeys.stockBalances(userId),
  (userId) => queryKeys.stockMovements(userId),
  (userId) => queryKeys.lowStockProducts(userId),
  (userId) => queryKeys.stockSummary(userId),
  (userId) => queryKeys.cashFlows(userId),
  (userId) => queryKeys.dashboardAll(userId),
  (userId) => queryKeys.financeReportAll(userId),
  (userId) => queryKeys.inventoryReportAll(userId),
];
const saleKeys: KeyFactory[] = [
  (userId) => queryKeys.sales(userId),
  (userId) => [...queryKeys.root(userId), "sale"],
  (userId) => queryKeys.receivables(userId),
  (userId) => queryKeys.customers(userId),
  (userId) => queryKeys.products(userId),
  (userId) => queryKeys.stockBalances(userId),
  (userId) => queryKeys.stockMovements(userId),
  (userId) => queryKeys.lowStockProducts(userId),
  (userId) => queryKeys.stockSummary(userId),
  (userId) => queryKeys.cashFlows(userId),
  (userId) => queryKeys.dashboardAll(userId),
  (userId) => queryKeys.salesReportAll(userId),
  (userId) => queryKeys.financeReportAll(userId),
  (userId) => queryKeys.inventoryReportAll(userId),
];
const shiftKeys: KeyFactory[] = [
  (userId) => queryKeys.shifts(userId),
  (userId) => queryKeys.currentShift(userId),
  (userId) => queryKeys.auditEvents(userId),
];
const transferKeys: KeyFactory[] = [
  (userId) => queryKeys.transfers(userId),
  (userId) => queryKeys.products(userId),
  (userId) => queryKeys.lowStockProducts(userId),
  (userId) => queryKeys.stockBalances(userId),
  (userId) => queryKeys.stockMovements(userId),
  (userId) => queryKeys.stockSummary(userId),
  (userId) => queryKeys.dashboardAll(userId),
  (userId) => queryKeys.inventoryReportAll(userId),
];
const opnameKeys: KeyFactory[] = [
  (userId) => queryKeys.opnames(userId),
  (userId) => queryKeys.products(userId),
  (userId) => queryKeys.lowStockProducts(userId),
  (userId) => queryKeys.stockBalances(userId),
  (userId) => queryKeys.stockMovements(userId),
  (userId) => queryKeys.stockSummary(userId),
  (userId) => queryKeys.dashboardAll(userId),
  (userId) => queryKeys.inventoryReportAll(userId),
];
const cashFlowKeys: KeyFactory[] = [
  (userId) => queryKeys.cashFlows(userId),
  (userId) => queryKeys.financeReportAll(userId),
  (userId) => queryKeys.dashboardAll(userId),
];
const userKeys: KeyFactory[] = [
  (userId) => queryKeys.users(userId),
  (userId) => [...queryKeys.root(userId), "user"],
  (userId) => queryKeys.auditEvents(userId),
];
const accountKeys: KeyFactory[] = [
  ...userKeys,
  (userId) => queryKeys.sessions(userId),
];
const settingsKeys: KeyFactory[] = [
  (userId) => queryKeys.storeSettings(userId),
  (userId) => queryKeys.receiptSettings(userId),
];
const deviceSessionKeys: KeyFactory[] = [
  (userId) => queryKeys.devices(userId),
  (userId) => queryKeys.sessions(userId),
  (userId) => queryKeys.auditEvents(userId),
];

/**
 * Central invalidation map: every mutation below invalidates exactly the lists
 * owned by its domain. Additions must be justified by an SDL field or a screen.
 */
export const MUTATION_INVALIDATIONS: Record<MutationName, KeyFactory[]> = {
  createCategory: categoryKeys,
  updateCategory: categoryKeys,
  createProduct: productKeys,
  updateProduct: productKeys,
  setProductActive: productKeys,
  createCustomer: customerKeys,
  updateCustomer: customerKeys,
  setCustomerActive: customerKeys,
  createSupplier: supplierKeys,
  updateSupplier: supplierKeys,
  setSupplierActive: supplierKeys,
  createPurchase: purchaseKeys,
  cancelPurchase: purchaseKeys,
  addPurchasePayment: purchaseKeys,
  voidSale: saleKeys,
  createSaleReturn: saleKeys,
  openShift: shiftKeys,
  closeShift: shiftKeys,
  createTransfer: transferKeys,
  completeTransfer: transferKeys,
  cancelTransfer: transferKeys,
  createOpname: opnameKeys,
  submitOpname: opnameKeys,
  approveOpname: opnameKeys,
  rejectOpname: opnameKeys,
  updateOpname: opnameKeys,
  createCashFlow: cashFlowKeys,
  createUser: userKeys,
  updateUser: userKeys,
  setUserActive: userKeys,
  resetUserPassword: userKeys,
  changePassword: accountKeys,
  updateStoreSettings: settingsKeys,
  updateReceiptSettings: settingsKeys,
  approveDevice: deviceSessionKeys,
  revokeDevice: deviceSessionKeys,
  revokeSession: deviceSessionKeys,
};

export function invalidationKeys(
  userId: string | null | undefined,
  mutation: MutationName,
): readonly unknown[][] {
  const seen = new Set<string>();
  const keys: unknown[][] = [];

  for (const factory of MUTATION_INVALIDATIONS[mutation]) {
    const key = [...factory(userId)];
    const signature = JSON.stringify(key);
    if (seen.has(signature)) continue;
    seen.add(signature);
    keys.push(key);
  }

  return keys;
}

export function invalidateMutation(
  queryClient: QueryClient,
  userId: string | null | undefined,
  mutation: MutationName,
): Promise<unknown> {
  return Promise.all(
    invalidationKeys(userId, mutation).map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  );
}

/** A lost response is not a failure: the server may already have committed. */
export class MutationOutcomeUnknown extends Error {
  readonly name = "MutationOutcomeUnknown";
  readonly code = "UNKNOWN_OUTCOME";

  constructor(
    message = "Status tidak diketahui. Muat ulang dan periksa data terbaru sebelum mencoba lagi.",
  ) {
    super(message);
    Object.setPrototypeOf(this, MutationOutcomeUnknown.prototype);
  }
}

export class PartialSaveError extends Error {
  readonly name = "PartialSaveError";
  readonly code = "PARTIAL_SAVE";
  readonly savedId: string;
  readonly created: boolean;
  readonly cause: unknown;
  readonly unknownOutcome: boolean;

  constructor(savedId: string, cause: unknown, created = true) {
    const reason =
      cause instanceof Error && cause.message.trim()
        ? cause.message.trim()
        : null;
    super(
      reason
        ? `Data tersimpan, tetapi status aktif gagal diubah. ${reason}`
        : "Data tersimpan, tetapi status aktif gagal diubah. Muat ulang lalu coba simpan lagi.",
    );
    this.savedId = savedId;
    this.created = created;
    this.cause = cause;
    this.unknownOutcome = cause instanceof MutationOutcomeUnknown;
    Object.setPrototypeOf(this, PartialSaveError.prototype);
  }
}

export function isUnknownOutcome(
  error: unknown,
): error is MutationOutcomeUnknown | PartialSaveError {
  return (
    error instanceof MutationOutcomeUnknown ||
    (error instanceof PartialSaveError && error.unknownOutcome)
  );
}

export function partialSaveId(error: unknown): string | null {
  return error instanceof PartialSaveError ? error.savedId : null;
}

export function partialSaveCreated(error: unknown): boolean {
  return error instanceof PartialSaveError ? error.created : false;
}

export function mapMutationError(error: unknown): Error {
  if (error instanceof MutationOutcomeUnknown) return error;

  if (error instanceof AppError) {
    switch (error.code) {
      case "CONFLICT":
        return new AppError(
          "CONFLICT",
          "Data sudah berubah. Muat ulang lalu coba lagi.",
          undefined,
          error.detail,
        );
      case "NOT_FOUND":
        return new AppError(
          "NOT_FOUND",
          "Data tidak ditemukan. Data terbaru akan dimuat ulang.",
          undefined,
          error.detail,
        );
      case "PENDING_APPROVAL":
        return new AppError(
          "PENDING_APPROVAL",
          APP_ERROR_MESSAGES.PENDING_APPROVAL,
          undefined,
          error.detail,
        );
      case "RATE_LIMITED":
        return new AppError(
          "RATE_LIMITED",
          "Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi.",
          undefined,
          error.detail,
        );
      case "UNKNOWN":
        return new MutationOutcomeUnknown();
      default:
        return error;
    }
  }

  if (
    error instanceof NetworkError ||
    error instanceof ServerError ||
    (error instanceof AppError && error.code === "UNKNOWN")
  ) {
    return new MutationOutcomeUnknown();
  }

  return error instanceof Error ? error : new Error("Terjadi kesalahan.");
}

export function requireDecimalString(
  value: string | number | null | undefined,
  scale: number,
  label: string,
): string {
  if (value === null || value === undefined) {
    throw new Error(`${label} wajib diisi.`);
  }

  const text = String(value).trim();
  if (!text) throw new Error(`${label} wajib diisi.`);
  if (!/^-?\d+(\.\d+)?$/.test(text)) {
    throw new Error(`${label} harus berupa angka.`);
  }

  return scaledToDecimalString(decimalToScaled(text, scale), scale);
}

export function moneyString(
  value: string | number | null | undefined,
): string | null {
  if (value === null || value === undefined || String(value).trim() === "") {
    return null;
  }
  return requireDecimalString(value, 2, "Nominal");
}

export function quantityString(value: string | number): string {
  return requireDecimalString(value, 3, "Jumlah");
}

export type ReturnQuantityResult =
  { ok: true; qty: string; scaled: bigint } | { ok: false; error: string };

export function parseReturnQuantity(
  raw: string,
  remaining: string | number,
): ReturnQuantityResult {
  const text = raw.trim();
  if (!/^\d+(\.\d{1,3})?$/.test(text)) {
    return {
      ok: false,
      error: "Jumlah retur harus angka positif dengan maksimal 3 desimal.",
    };
  }

  const scaled = decimalToScaled(text, 3);
  if (scaled <= 0n) {
    return { ok: false, error: "Jumlah retur harus lebih dari nol." };
  }

  const remainingScaled = decimalToScaled(String(remaining), 3);
  if (scaledCompare(scaled, remainingScaled) > 0) {
    return {
      ok: false,
      error: "Jumlah retur melebihi sisa penjualan.",
    };
  }

  return { ok: true, qty: scaledToDecimalString(scaled, 3), scaled };
}

export type RefundPayment = {
  method: PaymentMethod;
  amount: number;
  paidAt: string;
};

export function preselectRefundMethod(
  payments: RefundPayment[] | undefined,
): PaymentMethod | null {
  if (!payments || payments.length === 0) return null;

  const methods = new Set(payments.map((payment) => payment.method));
  if (methods.size === 1) return payments[0]!.method;

  let largest = payments[0]!;
  let largestAmount = moneyToScaled(String(largest.amount));

  for (const payment of payments.slice(1)) {
    const amount = moneyToScaled(String(payment.amount));
    const comparison = scaledCompare(amount, largestAmount);
    if (
      comparison > 0 ||
      (comparison === 0 && payment.paidAt > largest.paidAt)
    ) {
      largest = payment;
      largestAmount = amount;
    }
  }

  return largest.method;
}

export function refundMethodToApi(
  method: PaymentMethod | null,
): ApiPaymentMethod | null {
  switch (method) {
    case "TUNAI":
      return ApiPaymentMethod.Cash;
    case "QRIS":
      return ApiPaymentMethod.Qris;
    case "TRANSFER":
      return ApiPaymentMethod.Transfer;
    case "DEBIT":
      return ApiPaymentMethod.Debit;
    default:
      return null;
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export type PersistedReturnIntent = { id: string; fingerprint: string };

const RETURN_INTENT_PREFIX = "tokojojo:return-intents:";

function returnIntentStorageKey(userId: string | null | undefined): string {
  return `${RETURN_INTENT_PREFIX}${userId ?? "anonymous"}`;
}

function storageAvailable(): boolean {
  return typeof sessionStorage !== "undefined";
}

export function loadReturnIntents(
  userId: string | null | undefined,
): Map<string, PersistedReturnIntent> {
  const result = new Map<string, PersistedReturnIntent>();
  if (!storageAvailable()) return result;
  try {
    const raw = sessionStorage.getItem(returnIntentStorageKey(userId));
    if (!raw) return result;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return result;
    }
    for (const [saleId, value] of Object.entries(parsed)) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as { id?: unknown }).id === "string" &&
        typeof (value as { fingerprint?: unknown }).fingerprint === "string"
      ) {
        result.set(saleId, {
          id: (value as { id: string }).id,
          fingerprint: (value as { fingerprint: string }).fingerprint,
        });
      }
    }
  } catch {
    return result;
  }
  return result;
}

function writeReturnIntents(
  userId: string | null | undefined,
  intents: Map<string, PersistedReturnIntent>,
): void {
  if (!storageAvailable()) return;
  try {
    const key = returnIntentStorageKey(userId);
    if (intents.size === 0) {
      sessionStorage.removeItem(key);
      return;
    }
    sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(intents)));
  } catch {
    // Storage can be unavailable (quota/privacy mode); in-memory intent still works.
  }
}

export function saveReturnIntent(
  userId: string | null | undefined,
  saleId: string,
  intent: PersistedReturnIntent,
): void {
  const current = loadReturnIntents(userId);
  current.set(saleId, intent);
  writeReturnIntents(userId, current);
}

export function deleteReturnIntent(
  userId: string | null | undefined,
  saleId: string,
): void {
  const current = loadReturnIntents(userId);
  current.delete(saleId);
  writeReturnIntents(userId, current);
}

export function clearReturnIntents(userId: string | null | undefined): void {
  if (!storageAvailable()) return;
  try {
    sessionStorage.removeItem(returnIntentStorageKey(userId));
  } catch {
    // ignore storage failures
  }
}

const keyedIntents = new Map<string, string>();
const keyedIntentResetters = new Set<() => void>();
const KEYED_INTENTS_STORAGE_KEY = "tokojojo:keyed-intents";
const INTENT_OWNER_STORAGE_KEY = "tokojojo:intent-owner";

export function loadIntentOwner(): string | null {
  if (!storageAvailable()) return null;
  try {
    const owner = sessionStorage.getItem(INTENT_OWNER_STORAGE_KEY);
    return owner?.trim() ? owner : null;
  } catch {
    return null;
  }
}

/**
 * Binds persisted intents to the authenticated user. Intents from a different
 * owner are cleared before recording the new owner so a failed /me check on a
 * reload cannot let another user inherit them.
 */
export function adoptIntentOwner(userId: string): void {
  const owner = loadIntentOwner();
  if (owner && owner !== userId) {
    resetKeyedIntents();
  }
  if (!storageAvailable()) return;
  try {
    sessionStorage.setItem(INTENT_OWNER_STORAGE_KEY, userId);
  } catch {
    // Storage can be unavailable (quota/privacy mode); active-session checks still apply.
  }
}

function readStoredKeyedIntents(): Map<string, string> {
  const result = new Map<string, string>();
  if (!storageAvailable()) return result;
  try {
    const raw = sessionStorage.getItem(KEYED_INTENTS_STORAGE_KEY);
    if (!raw) return result;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return result;
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") result.set(key, value);
    }
  } catch {
    return result;
  }
  return result;
}

function writeStoredKeyedIntents(intents: Map<string, string>): void {
  if (!storageAvailable()) return;
  try {
    if (intents.size === 0) {
      sessionStorage.removeItem(KEYED_INTENTS_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(
      KEYED_INTENTS_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(intents)),
    );
  } catch {
    // Storage can be unavailable (quota/privacy mode); memory still works.
  }
}

/**
 * One UUID per user intent. The canonical payload is the key, so an identical
 * retry or reload reuses the id while an edited payload gets a new id. The map
 * is mirrored in sessionStorage and cleared on success/logout/expiry.
 */
export function keyedClientRequestId(
  operation: string,
  payload: unknown,
): string {
  const key = `${operation}:${canonicalJson(payload)}`;
  const inMemory = keyedIntents.get(key);
  if (inMemory) return inMemory;
  const stored = readStoredKeyedIntents().get(key);
  if (stored) {
    keyedIntents.set(key, stored);
    return stored;
  }

  const id = crypto.randomUUID();
  keyedIntents.set(key, id);
  const storedIntents = readStoredKeyedIntents();
  storedIntents.set(key, id);
  writeStoredKeyedIntents(storedIntents);
  return id;
}

export function releaseKeyedIntent(operation: string, payload: unknown): void {
  const key = `${operation}:${canonicalJson(payload)}`;
  keyedIntents.delete(key);
  const stored = readStoredKeyedIntents();
  if (stored.delete(key)) writeStoredKeyedIntents(stored);
}

const keyedResults = new Map<string, string>();
const KEYED_RESULTS_STORAGE_KEY = "tokojojo:keyed-intent-results";

const keyedResultKey = (operation: string, resultId: string) =>
  `${operation}:${resultId}`;

function readStoredKeyedResults(): Map<string, string> {
  const result = new Map<string, string>();
  if (!storageAvailable()) return result;
  try {
    const raw = sessionStorage.getItem(KEYED_RESULTS_STORAGE_KEY);
    if (!raw) return result;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return result;
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") result.set(key, value);
    }
  } catch {
    return result;
  }
  return result;
}

function writeStoredKeyedResults(results: Map<string, string>): void {
  if (!storageAvailable()) return;
  try {
    if (results.size === 0) {
      sessionStorage.removeItem(KEYED_RESULTS_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(
      KEYED_RESULTS_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(results)),
    );
  } catch {
    // Storage can be unavailable (quota/privacy mode); memory still works.
  }
}

export function rememberKeyedResult(
  operation: string,
  payload: unknown,
  resultId: string,
): void {
  const intentKey = `${operation}:${canonicalJson(payload)}`;
  const resultKey = keyedResultKey(operation, resultId);
  keyedResults.set(resultKey, intentKey);
  const stored = readStoredKeyedResults();
  stored.set(resultKey, intentKey);
  writeStoredKeyedResults(stored);
}

export function releaseKeyedIntentForResult(
  operation: string,
  resultId: string,
): void {
  const resultKey = keyedResultKey(operation, resultId);
  const intentKey =
    keyedResults.get(resultKey) ?? readStoredKeyedResults().get(resultKey);
  keyedResults.delete(resultKey);
  const storedResults = readStoredKeyedResults();
  if (storedResults.delete(resultKey)) writeStoredKeyedResults(storedResults);
  if (!intentKey) return;
  keyedIntents.delete(intentKey);
  const storedIntents = readStoredKeyedIntents();
  if (storedIntents.delete(intentKey)) writeStoredKeyedIntents(storedIntents);
}

/** Register in-memory intent state that must also clear on logout/expiry. */
export function onKeyedIntentsReset(listener: () => void): () => void {
  keyedIntentResetters.add(listener);
  return () => {
    keyedIntentResetters.delete(listener);
  };
}

export function resetKeyedIntents(): void {
  keyedIntents.clear();
  keyedResults.clear();
  if (storageAvailable()) {
    try {
      sessionStorage.removeItem(KEYED_INTENTS_STORAGE_KEY);
      sessionStorage.removeItem(KEYED_RESULTS_STORAGE_KEY);
      sessionStorage.removeItem(INTENT_OWNER_STORAGE_KEY);
      const keys: string[] = [];
      for (let index = 0; index < sessionStorage.length; index += 1) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(RETURN_INTENT_PREFIX)) keys.push(key);
      }
      for (const key of keys) sessionStorage.removeItem(key);
    } catch {
      // ignore storage failures
    }
  }
  for (const listener of keyedIntentResetters) listener();
}
