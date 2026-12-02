package dev.hasino.tokojojo.stock.auth

import kotlinx.coroutines.CompletableDeferred
import java.time.Clock
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

class FixedSeedSigner(
    keyId: String = "kid-test",
    seed: ByteArray = TEST_SEED.copyOf(),
) : DeviceKeySigner {
    private val publicKey = Ed25519Keys.publicKeyFromSeed(seed)
    private val seed = seed

    override val keyId: String = keyId
    override val kind: SignerKind = SignerKind.SOFTWARE_WRAPPED

    override fun publicKeyRaw(): ByteArray = publicKey.copyOf()

    override fun sign(message: ByteArray): ByteArray = Ed25519Keys.sign(seed, message)

    companion object {
        val TEST_SEED: ByteArray =
            "b4cbfb43df4ce210727d953e4a713307fa19bb7d9f85041438d9e11b942a3774"
                .chunked(2)
                .map { it.toInt(16).toByte() }
                .toByteArray()
    }
}

class FakeTokenStore : TokenStore {
    var tokens: StoredTokens? = null
        private set
    var saves = 0
        private set
    var clears = 0
        private set

    override fun load(): StoredTokens? = tokens

    override fun save(tokens: StoredTokens) {
        this.tokens = tokens
        saves += 1
    }

    override fun clear() {
        tokens = null
        clears += 1
    }
}

class FakeDeviceKeyManager(
    var handle: DeviceKeyHandle = DeviceKeyHandle(null, "kid-test", FixedSeedSigner()),
) : DeviceKeyManager {
    var lost = false
    var currentKeyFailure: Throwable? = null
    var markEnrolledCalls = 0

    override fun currentKey(): DeviceKeyHandle? {
        currentKeyFailure?.let { throw it }
        return if (lost) null else handle
    }

    override fun ensureKey(): DeviceKeyHandle {
        if (lost) throw DeviceKeyLostException()
        return handle
    }

    override fun markEnrolled(deviceId: String) {
        markEnrolledCalls += 1
        handle = handle.copy(deviceId = deviceId)
    }

    override fun clear() {
        handle = handle.copy(deviceId = null)
    }
}

class FakeNonceSource : NonceSource {
    var calls = 0
        private set
    var serverTime: Instant = Instant.parse("2026-01-01T00:00:00Z")

    override suspend fun fetch(
        deviceId: String,
        keyId: String,
    ): ServerNonce {
        calls += 1
        return ServerNonce(
            value = "nonce-$calls",
            serverTime = serverTime,
            expiresAt = serverTime.plusSeconds(120),
        )
    }
}

class FakeNativeAuthApi(
    var loginHandler: suspend (String, String, String, String, DeviceKeySigner) -> NativeAuthPayload =
        { _, _, deviceId, keyId, signer -> authenticatedPayload(deviceId, keyId, signer) },
    var refreshHandler: suspend (String, String, String, DeviceKeySigner) -> NativeAuthPayload =
        { refresh, deviceId, keyId, signer ->
            authenticatedPayload(deviceId, keyId, signer, access = "access-$refresh")
        },
    var enrollHandler: suspend (String, String, String, String, String) -> NativeAuthPayload =
        { _, _, _, keyId, _ -> authenticatedPayload(keyId = keyId) },
) : NativeAuthApi {
    var loginCalls = 0
        private set
    var refreshCalls = 0
        private set
    var logoutCalls = 0
        private set
    var meCalls = 0
        private set
    var deviceCalls = 0
        private set

    override suspend fun enrollDevice(
        username: String,
        password: String,
        deviceName: String,
        keyId: String,
        publicKey: String,
    ): NativeAuthPayload = enrollHandler(username, password, deviceName, keyId, publicKey)

    override suspend fun login(
        username: String,
        password: String,
        deviceId: String,
        keyId: String,
        signer: DeviceKeySigner,
    ): NativeAuthPayload {
        loginCalls += 1
        return loginHandler(username, password, deviceId, keyId, signer)
    }

    override suspend fun refresh(
        refreshToken: String,
        deviceId: String,
        keyId: String,
        signer: DeviceKeySigner,
    ): NativeAuthPayload {
        refreshCalls += 1
        return refreshHandler(refreshToken, deviceId, keyId, signer)
    }

    override suspend fun logout(
        accessToken: String,
        deviceId: String,
        keyId: String,
    ) {
        logoutCalls += 1
    }

    override suspend fun me(
        accessToken: String,
        deviceId: String,
        keyId: String,
    ): AuthUser {
        meCalls += 1
        return user()
    }

    override suspend fun device(
        accessToken: String,
        deviceId: String,
        keyId: String,
        queryDeviceId: String,
    ): AuthDevice {
        deviceCalls += 1
        return device()
    }
}

class MutableClock(
    var current: Instant = Instant.parse("2026-01-01T00:00:00Z"),
) : Clock() {
    override fun getZone(): ZoneId = ZoneOffset.UTC

    override fun withZone(zone: ZoneId?): Clock = this

    override fun instant(): Instant = current
}

fun user(username: String = "gudang"): AuthUser = AuthUser("user-1", "Hendra Saputra", username, "WAREHOUSE")

fun device(status: String = "APPROVED"): AuthDevice = AuthDevice("device-1", "Pixel test", status)

fun tokens(
    access: String = "access-fake",
    refresh: String = "refresh-fake",
): AuthTokens = AuthTokens(access, refresh, "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z")

fun authenticatedPayload(
    deviceId: String = "device-1",
    keyId: String = "kid-test",
    signer: DeviceKeySigner = FixedSeedSigner(keyId),
    access: String = "access-fake",
): NativeAuthPayload =
    NativeAuthPayload(
        user = user(),
        device = device().copy(id = deviceId),
        tokens = tokens(access = access),
        serverTime = "2026-01-01T00:00:00Z",
        keySet = listOf(AuthKey("kid-server", Ed25519Keys.base64Url(signer.publicKeyRaw()), "Ed25519")),
    )

fun pendingPayload(): NativeAuthPayload =
    NativeAuthPayload(
        user = user(),
        device = device("PENDING"),
        tokens = null,
        serverTime = "2026-01-01T00:00:00Z",
        keySet = emptyList(),
    )

@Suppress("UNUSED_PARAMETER")
private fun unusedDeferred(value: CompletableDeferred<Unit>? = null) = value
