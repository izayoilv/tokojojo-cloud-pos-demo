package dev.hasino.tokojojo.stock.auth

data class AuthUser(
    val id: String,
    val name: String,
    val username: String,
    val role: String,
)

data class AuthDevice(
    val id: String,
    val name: String,
    val status: String,
)

data class AuthTokens(
    val accessToken: String,
    val refreshToken: String,
    val accessExpiresAt: String?,
    val refreshExpiresAt: String?,
)

data class AuthKey(
    val kid: String,
    val publicKey: String,
    val alg: String,
)

data class AuthSession(
    val user: AuthUser,
    val device: AuthDevice,
    val tokens: AuthTokens,
    val serverTime: String,
    val keySet: List<AuthKey>,
)

sealed interface AuthResult {
    data class Authenticated(
        val session: AuthSession,
    ) : AuthResult

    data class PendingApproval(
        val user: AuthUser,
        val device: AuthDevice,
        val deviceId: String,
    ) : AuthResult

    data object LoggedOut : AuthResult

    data object DeviceRevoked : AuthResult

    data object DeviceKeyLost : AuthResult

    data class Failure(
        val error: AppError,
    ) : AuthResult
}
