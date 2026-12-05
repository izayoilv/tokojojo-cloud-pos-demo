package dev.hasino.tokojojo.stock.auth

import java.time.Clock
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.atomic.AtomicLong

class NativeRequestSigner(
    private val nonceSource: NonceSource,
    private val clock: Clock = Clock.systemUTC(),
) {
    private val serverOffsetMillis = AtomicLong(0L)

    fun serverNow(): Instant =
        clock
            .instant()
            .plusMillis(serverOffsetMillis.get())
            .truncatedTo(ChronoUnit.SECONDS)

    suspend fun syncServerTime(
        deviceId: String,
        keyId: String,
    ) {
        updateOffset(nonceSource.fetch(deviceId, keyId).serverTime)
    }

    suspend fun signedHeaders(
        operation: DeviceOperation,
        deviceId: String,
        keyId: String,
        signer: DeviceKeySigner,
        payload: String,
        accessToken: String? = null,
    ): Map<String, String> {
        val nonce = nonceSource.fetch(deviceId, keyId)
        updateOffset(nonce.serverTime)
        val clientTime = serverNow().toString()
        return unsignedHeaders(deviceId, keyId, accessToken) +
            mapOf(
                "X-Nonce" to nonce.value,
                "X-Client-Time" to clientTime,
                "X-Device-Signature" to
                    SignatureBuilder.signatureHeader(
                        signer = signer,
                        operation = operation,
                        deviceId = deviceId,
                        keyId = keyId,
                        nonce = nonce.value,
                        clientTime = clientTime,
                        payload = payload,
                    ),
            )
    }

    fun unsignedHeaders(
        deviceId: String?,
        keyId: String?,
        accessToken: String? = null,
    ): Map<String, String> =
        buildMap {
            put("X-Client-Platform", "ANDROID")
            if (deviceId != null) put("X-Device-Id", deviceId)
            if (keyId != null) put("X-Device-Key-Id", keyId)
            if (accessToken != null) put("Authorization", "Bearer $accessToken")
        }

    private fun updateOffset(serverTime: Instant) {
        serverOffsetMillis.set(serverTime.toEpochMilli() - clock.instant().toEpochMilli())
    }
}
