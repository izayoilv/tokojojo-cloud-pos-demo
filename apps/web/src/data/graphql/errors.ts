export const API_ERROR_CODES = [
  "UNAUTHENTICATED",
  "DEVICE_REVOKED",
  "USER_DISABLED",
  "OFFLINE_TOKEN_EXPIRED",
  "GRACE_EXPIRED",
  "INVALID_SIGNATURE",
  "INVALID_NONCE",
  "CLOCK_SKEW",
  "RATE_LIMITED",
  "DUPLICATE_ORDER",
  "ORDER_FLAGGED",
  "QUEUE_LIMIT",
  "FORBIDDEN",
  "SHIFT_NOT_FOUND",
  "SHIFT_CLOSED",
  "SHIFT_SYNC_REQUIRED",
  "INVALID_SHIFT",
  "CUSTOMER_INACTIVE",
  "VALIDATION_FAILED",
  "NOT_FOUND",
  "CONFLICT",
  "PENDING_APPROVAL",
  "DEVICE_PENDING",
  "STALE_CATALOG",
  "SYNC_REJECTED",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export type AppErrorCode = ApiErrorCode | "INVALID_CREDENTIALS" | "UNKNOWN";

export const APP_ERROR_MESSAGES: Record<AppErrorCode, string> = {
  UNAUTHENTICATED: "Sesi berakhir. Silakan masuk kembali.",
  DEVICE_REVOKED: "Perangkat dicabut. Hubungi admin.",
  USER_DISABLED: "Akun dinonaktifkan. Hubungi admin.",
  OFFLINE_TOKEN_EXPIRED: "Masa offline berakhir.",
  GRACE_EXPIRED: "Masa tenggang berakhir. POS terkunci.",
  INVALID_SIGNATURE: "Tanda tangan transaksi tidak valid.",
  INVALID_NONCE: "Permintaan tidak valid.",
  CLOCK_SKEW: "Waktu perangkat tidak sinkron.",
  RATE_LIMITED: "Terlalu banyak percobaan. Coba lagi nanti.",
  DUPLICATE_ORDER: "Transaksi sudah tersinkron.",
  ORDER_FLAGGED: "Transaksi ditandai untuk ditinjau.",
  QUEUE_LIMIT: "Antrean offline penuh.",
  FORBIDDEN: "Anda tidak punya akses.",
  SHIFT_NOT_FOUND: "Shift tidak ditemukan.",
  SHIFT_CLOSED: "Shift sudah ditutup.",
  SHIFT_SYNC_REQUIRED: "Shift harus disinkronkan dulu.",
  INVALID_SHIFT: "Shift tidak valid.",
  CUSTOMER_INACTIVE: "Customer dinonaktifkan. Pilih customer aktif.",
  VALIDATION_FAILED: "Periksa kembali isian.",
  NOT_FOUND: "Data tidak ditemukan.",
  CONFLICT: "Data sudah berubah.",
  PENDING_APPROVAL: "Menunggu persetujuan OWNER/ADMIN.",
  DEVICE_PENDING: "Perangkat menunggu persetujuan admin.",
  STALE_CATALOG: "Katalog perlu diperbarui.",
  SYNC_REJECTED: "Sinkronisasi ditolak.",
  INVALID_CREDENTIALS: "Username atau password salah.",
  UNKNOWN: "Terjadi kesalahan. Coba lagi.",
};

export const NETWORK_ERROR_MESSAGE =
  "Tidak bisa menghubungi server. Coba lagi.";
export const REQUEST_REJECTED_MESSAGE = "Permintaan ditolak oleh server.";

export class AppError extends Error {
  readonly name = "AppError";
  readonly detail?: string;

  constructor(
    readonly code: AppErrorCode,
    message = APP_ERROR_MESSAGES[code],
    readonly status?: number,
    detail?: string,
  ) {
    super(message);
    this.detail = detail?.trim() || undefined;
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof AppError && error.detail) return error.detail;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export class RequestRejected extends Error {
  readonly name = "RequestRejected";
  readonly code = "REQUEST_REJECTED";

  constructor(message = REQUEST_REJECTED_MESSAGE) {
    super(message);
    Object.setPrototypeOf(this, RequestRejected.prototype);
  }
}

export class NetworkError extends Error {
  readonly name = "NetworkError";
  readonly code = "NETWORK";

  constructor(message = NETWORK_ERROR_MESSAGE) {
    super(message);
    Object.setPrototypeOf(this, NetworkError.prototype);
  }
}

export class ServerError extends Error {
  readonly name = "ServerError";
  readonly code = "SERVER";

  constructor(
    readonly status?: number,
    message = NETWORK_ERROR_MESSAGE,
  ) {
    super(message);
    Object.setPrototypeOf(this, ServerError.prototype);
  }
}

export function isSessionError(
  error: unknown,
): error is AppError & { code: "UNAUTHENTICATED" | "USER_DISABLED" } {
  return (
    error instanceof AppError &&
    (error.code === "UNAUTHENTICATED" || error.code === "USER_DISABLED")
  );
}

export function shouldRetryQuery(
  failureCount: number,
  error: unknown,
): boolean {
  if (error instanceof NetworkError) return failureCount < 2;
  if (error instanceof ServerError) {
    return (
      (error.status === undefined || error.status >= 500) && failureCount < 2
    );
  }
  return false;
}
