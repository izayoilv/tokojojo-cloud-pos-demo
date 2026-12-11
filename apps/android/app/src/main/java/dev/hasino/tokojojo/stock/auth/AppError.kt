package dev.hasino.tokojojo.stock.auth

sealed class AppError(
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause) {
    data object Unauthenticated : AppError("Sesi sudah berakhir.")

    data object UserDisabled : AppError("Akun dinonaktifkan.")

    data object Forbidden : AppError("Akses ditolak.")

    data class RateLimited(
        val retryAfterSeconds: Long = 30,
    ) : AppError("Terlalu banyak permintaan.")

    data object DevicePending : AppError("Perangkat menunggu persetujuan.")

    data object DeviceRevoked : AppError("Perangkat dicabut.")

    data object InvalidNonce : AppError("Nonce tidak valid.")

    data object ClockSkew : AppError("Jam perangkat tidak sinkron.")

    data object InvalidSignature : AppError("Tanda tangan perangkat tidak valid.")

    data object ValidationFailed : AppError("Data tidak valid.")

    data object Conflict : AppError("Data sudah berubah.")

    data object NotFound : AppError("Data tidak ditemukan.")

    data object PendingApproval : AppError("Menunggu persetujuan perangkat.")

    data object DeviceKeyLost : AppError("Kunci perangkat tidak dapat dibuka.")

    data object DeviceKeySigning : AppError("Penandatanganan perangkat gagal sementara.")

    class Unknown(
        val code: String? = null,
        cause: Throwable? = null,
    ) : AppError("Terjadi kesalahan.", cause)

    companion object {
        fun fromCode(
            code: String?,
            cause: Throwable? = null,
        ): AppError =
            when (code) {
                "UNAUTHENTICATED" -> Unauthenticated
                "USER_DISABLED" -> UserDisabled
                "FORBIDDEN" -> Forbidden
                "RATE_LIMITED" -> RateLimited()
                "DEVICE_PENDING" -> DevicePending
                "DEVICE_REVOKED" -> DeviceRevoked
                "INVALID_NONCE" -> InvalidNonce
                "CLOCK_SKEW" -> ClockSkew
                "INVALID_SIGNATURE" -> InvalidSignature
                "VALIDATION_FAILED" -> ValidationFailed
                "CONFLICT" -> Conflict
                "NOT_FOUND" -> NotFound
                "PENDING_APPROVAL" -> PendingApproval
                "DEVICE_KEY_SIGNING" -> DeviceKeySigning
                null -> Unknown(cause = cause)
                else -> Unknown(code = code, cause = cause)
            }
    }
}
