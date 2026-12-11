package dev.hasino.tokojojo.stock.auth

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.time.Clock
import java.time.Duration
import java.time.Instant

interface AuthRepository {
    suspend fun login(
        username: String,
        password: String,
    ): AuthResult

    suspend fun enrollDevice(
        username: String,
        password: String,
    ): AuthResult

    suspend fun retryPendingLogin(
        username: String,
        password: String,
    ): AuthResult = login(username, password)

    suspend fun restore(): AuthResult

    suspend fun logout()

    suspend fun refresh(observedAccessToken: String): AuthResult

    fun resetDeviceIdentity()
}

class DefaultAuthRepository(
    private val api: NativeAuthApi,
    private val signer: NativeRequestSigner,
    private val keyManager: DeviceKeyManager,
    private val tokenStore: TokenStore,
    private val clock: Clock = Clock.systemUTC(),
    private val deviceName: () -> String = { "Android" },
    private val rateLimitBackoffSeconds: Long = 30,
    private val accessTokenVerifier: PasetoAccessTokenVerifier = PasetoAccessTokenVerifier(),
) : AuthRepository {
    private val refreshMutex = Mutex()

    @Volatile
    private var session: AuthSession? = null

    @Volatile
    private var loginBackoffUntil: Instant? = null

    override suspend fun login(
        username: String,
        password: String,
    ): AuthResult =
        try {
            backoffRemaining()?.let { return AuthResult.Failure(AppError.RateLimited(it)) }
            val key = ensureKeyOrLost() ?: return AuthResult.DeviceKeyLost
            val deviceId = key.deviceId
            if (deviceId == null) {
                enrollWithKey(username, password, key)
            } else {
                loginWithKey(username, password, key, deviceId)
            }
        } catch (error: AppError) {
            handleFailure(error)
        } catch (error: DeviceKeySigningException) {
            handleFailure(AppError.DeviceKeySigning)
        } catch (error: Throwable) {
            handleFailure(AppError.Unknown(cause = error))
        }

    override suspend fun enrollDevice(
        username: String,
        password: String,
    ): AuthResult =
        try {
            backoffRemaining()?.let { return AuthResult.Failure(AppError.RateLimited(it)) }
            val key = ensureKeyOrLost() ?: return AuthResult.DeviceKeyLost
            val deviceId = key.deviceId
            if (deviceId == null) {
                enrollWithKey(username, password, key)
            } else {
                loginWithKey(username, password, key, deviceId)
            }
        } catch (error: AppError) {
            handleFailure(error)
        } catch (error: DeviceKeySigningException) {
            handleFailure(AppError.DeviceKeySigning)
        } catch (error: Throwable) {
            handleFailure(AppError.Unknown(cause = error))
        }

    override suspend fun restore(): AuthResult {
        val stored = tokenStore.load() ?: return AuthResult.LoggedOut
        val key =
            try {
                keyManager.currentKey() ?: return loseKey()
            } catch (error: DeviceKeySigningException) {
                return handleFailure(AppError.DeviceKeySigning)
            }
        val deviceId = key.deviceId ?: return loseKey()
        return try {
            val user = api.me(stored.accessToken, deviceId, key.keyId)
            val device =
                api.device(stored.accessToken, deviceId, key.keyId, deviceId)
                    ?: return AuthResult.Failure(AppError.Unknown())
            if (device.status == "REVOKED") return revoked()
            val restored =
                AuthSession(
                    user = user,
                    device = device,
                    tokens =
                        AuthTokens(
                            accessToken = stored.accessToken,
                            refreshToken = stored.refreshToken,
                            accessExpiresAt = null,
                            refreshExpiresAt = null,
                        ),
                    serverTime = "",
                    keySet = emptyList(),
                )
            session = restored
            AuthResult.Authenticated(restored)
        } catch (error: AppError) {
            if (error === AppError.Unauthenticated) {
                refresh(stored.accessToken)
            } else {
                handleFailure(error)
            }
        } catch (error: Throwable) {
            handleFailure(AppError.Unknown(cause = error))
        }
    }

    override suspend fun logout() {
        val stored = tokenStore.load()
        val key =
            try {
                keyManager.currentKey()
            } catch (_: Exception) {
                null
            }
        if (stored != null && key?.deviceId != null) {
            runCatching {
                api.logout(stored.accessToken, key.deviceId, key.keyId)
            }
        }
        clearSession()
    }

    override suspend fun refresh(observedAccessToken: String): AuthResult =
        refreshMutex.withLock {
            val stored = tokenStore.load()
            if (stored == null) {
                session = null
                return@withLock AuthResult.LoggedOut
            }
            val current = session
            if (current != null && current.tokens.accessToken != observedAccessToken) {
                return@withLock AuthResult.Authenticated(current)
            }
            val key =
                try {
                    keyManager.currentKey() ?: return@withLock loseKey()
                } catch (error: DeviceKeySigningException) {
                    return@withLock handleFailure(AppError.DeviceKeySigning)
                }
            val deviceId = key.deviceId ?: return@withLock loseKey()
            try {
                val payload =
                    signedWithClockRetry(key) {
                        api.refresh(stored.refreshToken, deviceId, key.keyId, key.signer)
                    }
                handlePayload(payload, key)
            } catch (error: AppError) {
                handleFailure(error)
            } catch (error: DeviceKeySigningException) {
                handleFailure(AppError.DeviceKeySigning)
            } catch (error: Throwable) {
                handleFailure(AppError.Unknown(cause = error))
            }
        }

    override fun resetDeviceIdentity() {
        clearSession()
        keyManager.clear()
    }

    private suspend fun enrollWithKey(
        username: String,
        password: String,
        key: DeviceKeyHandle,
    ): AuthResult =
        try {
            val payload =
                api.enrollDevice(
                    username = username,
                    password = password,
                    deviceName = deviceName(),
                    keyId = key.keyId,
                    publicKey = Ed25519Keys.base64Url(key.signer.publicKeyRaw()),
                )
            handlePayload(payload, key)
        } catch (error: AppError) {
            handleFailure(error)
        } catch (error: DeviceKeySigningException) {
            handleFailure(AppError.DeviceKeySigning)
        } catch (error: Throwable) {
            handleFailure(AppError.Unknown(cause = error))
        }

    private suspend fun loginWithKey(
        username: String,
        password: String,
        key: DeviceKeyHandle,
        deviceId: String,
    ): AuthResult =
        try {
            val payload =
                signedWithClockRetry(key) {
                    api.login(username, password, deviceId, key.keyId, key.signer)
                }
            handlePayload(payload, key)
        } catch (error: AppError) {
            handleFailure(error)
        } catch (error: DeviceKeyLostException) {
            handleFailure(AppError.DeviceKeyLost)
        } catch (error: DeviceKeySigningException) {
            handleFailure(AppError.DeviceKeySigning)
        } catch (error: Throwable) {
            handleFailure(AppError.Unknown(cause = error))
        }

    private suspend fun <T> signedWithClockRetry(
        key: DeviceKeyHandle,
        block: suspend () -> T,
    ): T =
        try {
            block()
        } catch (error: AppError.ClockSkew) {
            val deviceId = key.deviceId ?: throw AppError.DeviceKeyLost
            signer.syncServerTime(deviceId, key.keyId)
            block()
        } catch (error: DeviceKeyLostException) {
            throw AppError.DeviceKeyLost
        } catch (error: DeviceKeySigningException) {
            throw AppError.DeviceKeySigning
        }

    private fun handlePayload(
        payload: NativeAuthPayload,
        key: DeviceKeyHandle,
    ): AuthResult {
        val device = payload.device ?: return AuthResult.Failure(AppError.Unknown())
        keyManager.markEnrolled(device.id)
        val tokens = payload.tokens
        if (tokens == null) {
            clearSession()
            return AuthResult.PendingApproval(
                user = payload.user,
                device = device,
                deviceId = device.id,
            )
        }
        if (
            payload.keySet.isNotEmpty() &&
            tokens.accessToken.startsWith("v4.public.") &&
            !accessTokenVerifier.verify(tokens.accessToken, payload.keySet)
        ) {
            clearSession()
            return AuthResult.Failure(AppError.InvalidSignature)
        }
        tokenStore.save(
            StoredTokens(
                accessToken = tokens.accessToken,
                refreshToken = tokens.refreshToken,
            ),
        )
        val authenticated =
            AuthSession(
                user = payload.user,
                device = device,
                tokens = tokens,
                serverTime = payload.serverTime,
                keySet = payload.keySet,
            )
        session = authenticated
        return AuthResult.Authenticated(authenticated)
    }

    private fun handleFailure(error: AppError): AuthResult =
        when (error) {
            AppError.Unauthenticated -> {
                clearSession()
                AuthResult.Failure(error)
            }

            AppError.UserDisabled -> {
                clearSession()
                AuthResult.Failure(error)
            }

            AppError.DeviceRevoked -> {
                revoked()
            }

            AppError.DeviceKeyLost -> {
                loseKey()
            }

            AppError.DeviceKeySigning -> {
                AuthResult.Failure(error)
            }

            is AppError.RateLimited -> {
                loginBackoffUntil = clock.instant().plusSeconds(rateLimitBackoffSeconds)
                AuthResult.Failure(error)
            }

            AppError.DevicePending -> {
                AuthResult.Failure(error)
            }

            else -> {
                AuthResult.Failure(error)
            }
        }

    private fun ensureKeyOrLost(): DeviceKeyHandle? =
        try {
            keyManager.ensureKey()
        } catch (error: DeviceKeyLostException) {
            clearSession()
            null
        }

    private fun backoffRemaining(): Long? {
        val until = loginBackoffUntil ?: return null
        val remaining = Duration.between(clock.instant(), until).seconds
        return remaining.takeIf { it > 0 }
    }

    private fun revoked(): AuthResult {
        clearSession()
        return AuthResult.DeviceRevoked
    }

    private fun loseKey(): AuthResult {
        clearSession()
        return AuthResult.DeviceKeyLost
    }

    private fun clearSession() {
        tokenStore.clear()
        session = null
    }
}
