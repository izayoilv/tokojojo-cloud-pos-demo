export type AppErrorCode =
  | "UNAUTHENTICATED"
  | "USER_DISABLED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PENDING_APPROVAL"
  | "INVALID_CREDENTIALS"
  | "UNKNOWN";

export const APP_ERROR_MESSAGES: Record<AppErrorCode, string> = {
  UNAUTHENTICATED: "Sesi berakhir. Silakan masuk kembali.",
  USER_DISABLED: "Akun dinonaktifkan. Hubungi admin.",
  FORBIDDEN: "Anda tidak punya akses.",
  RATE_LIMITED: "Terlalu banyak percobaan. Coba lagi nanti.",
  VALIDATION_FAILED: "Periksa kembali isian.",
  NOT_FOUND: "Data tidak ditemukan.",
  CONFLICT: "Data sudah berubah.",
  PENDING_APPROVAL: "Menunggu persetujuan OWNER/ADMIN.",
  INVALID_CREDENTIALS: "Username atau password salah.",
  UNKNOWN: "Terjadi kesalahan. Coba lagi.",
};

export const NETWORK_ERROR_MESSAGE =
  "Tidak bisa menghubungi server. Coba lagi.";
export const REQUEST_REJECTED_MESSAGE = "Permintaan ditolak oleh server.";

export class AppError extends Error {
  readonly name = "AppError";

  constructor(
    readonly code: AppErrorCode,
    message = APP_ERROR_MESSAGES[code],
    readonly status?: number,
  ) {
    super(message);
    Object.setPrototypeOf(this, AppError.prototype);
  }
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
