package dev.hasino.tokojojo.stock.ui

import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthDevice
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthSession
import dev.hasino.tokojojo.stock.auth.AuthTokens
import dev.hasino.tokojojo.stock.auth.AuthUser

class FakeAuthRepository : AuthRepository {
    var nextResult: AuthResult? = null

    private val gudang =
        AuthSession(
            user = AuthUser("user-1", "Hendra Saputra", "gudang", "WAREHOUSE"),
            device = AuthDevice("device-1", "Pixel test", "APPROVED"),
            tokens = AuthTokens("access-test", "refresh-test", null, null),
            serverTime = "2026-01-01T00:00:00Z",
            keySet = emptyList(),
        )
    private val admin =
        AuthSession(
            user = AuthUser("user-2", "Admin Toko", "admin", "ADMIN"),
            device = AuthDevice("device-1", "Pixel test", "APPROVED"),
            tokens = AuthTokens("access-test-admin", "refresh-test-admin", null, null),
            serverTime = "2026-01-01T00:00:00Z",
            keySet = emptyList(),
        )

    override suspend fun login(
        username: String,
        password: String,
    ): AuthResult =
        nextResult ?: when {
            username == "gudang" && password == "tokojojo123" -> AuthResult.Authenticated(gudang)
            username == "admin" && password == "tokojojo123" -> AuthResult.Authenticated(admin)
            else -> AuthResult.Failure(AppError.Unauthenticated)
        }

    override suspend fun enrollDevice(
        username: String,
        password: String,
    ): AuthResult = login(username, password)

    override suspend fun restore(): AuthResult = AuthResult.Authenticated(gudang)

    override suspend fun logout() = Unit

    override suspend fun refresh(observedAccessToken: String): AuthResult = AuthResult.Authenticated(gudang)

    override fun resetDeviceIdentity() = Unit
}
