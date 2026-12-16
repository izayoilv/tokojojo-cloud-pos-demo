package dev.hasino.tokojojo.stock.auth

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant

data class ServerNonce(
    val value: String,
    val serverTime: Instant,
    val expiresAt: Instant,
)

interface NonceSource {
    suspend fun fetch(
        deviceId: String,
        keyId: String,
    ): ServerNonce
}

class HttpNonceClient(
    baseUrl: String,
    private val connectionFactory: (URL) -> HttpURLConnection = { url ->
        url.openConnection() as HttpURLConnection
    },
) : NonceSource {
    private val nonceUrl = URL("${baseUrl.trimEnd('/')}/auth/nonce")

    override suspend fun fetch(
        deviceId: String,
        keyId: String,
    ): ServerNonce =
        withContext(Dispatchers.IO) {
            val connection = connectionFactory(nonceUrl)
            try {
                connection.requestMethod = "GET"
                connection.connectTimeout = 10_000
                connection.readTimeout = 10_000
                connection.setRequestProperty("X-Device-Id", deviceId)
                connection.setRequestProperty("X-Device-Key-Id", keyId)
                val status = connection.responseCode
                val body =
                    if (status in 200..299) {
                        connection.inputStream.bufferedReader().use { it.readText() }
                    } else {
                        connection.errorStream
                            ?.bufferedReader()
                            ?.use { it.readText() }
                            .orEmpty()
                    }
                if (status !in 200..299) {
                    throw errorFromBody(body, status)
                }
                parseNonce(body)
            } finally {
                connection.disconnect()
            }
        }

    private fun parseNonce(body: String): ServerNonce {
        val objectValue =
            runCatching { Json.parseToJsonElement(body).jsonObject }.getOrElse {
                throw AppError.Unknown(cause = it)
            }
        val nonce = objectValue["nonce"]?.jsonPrimitive?.content
        val serverTime = objectValue["serverTime"]?.jsonPrimitive?.content
        val expiresAt = objectValue["expiresAt"]?.jsonPrimitive?.content
        if (nonce.isNullOrBlank() || serverTime == null || expiresAt == null) {
            throw AppError.ValidationFailed
        }
        return runCatching {
            ServerNonce(
                value = nonce,
                serverTime = Instant.parse(serverTime),
                expiresAt = Instant.parse(expiresAt),
            )
        }.getOrElse {
            throw AppError.ValidationFailed
        }
    }

    private fun errorFromBody(
        body: String,
        status: Int,
    ): AppError {
        val code =
            runCatching {
                Json
                    .parseToJsonElement(body)
                    .jsonObject["error"]
                    ?.jsonObject
                    ?.get("code")
                    ?.jsonPrimitive
                    ?.content
            }.getOrNull()
        if (code != null) return AppError.fromCode(code)
        return if (status == 429) AppError.RateLimited() else AppError.Unknown()
    }
}
