package dev.hasino.tokojojo.stock.auth

import com.apollographql.apollo.ApolloClient
import com.apollographql.apollo.api.ApolloRequest
import com.apollographql.apollo.api.ApolloResponse
import com.apollographql.apollo.api.Error
import com.apollographql.apollo.api.Operation
import com.apollographql.apollo.network.NetworkTransport
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID

class ApolloNativeAuthApiTest {
    @Test
    fun `adds auth and device headers to every operation`() =
        runTest {
            val transport = CapturingTransport()
            val apollo =
                ApolloClient
                    .Builder()
                    .networkTransport(transport)
                    .build()
            val nonce = FakeNonceSource()
            val requestSigner =
                NativeRequestSigner(
                    nonce,
                    Clock.fixed(Instant.parse("2026-01-01T00:00:00Z"), ZoneOffset.UTC),
                )
            val api =
                ApolloNativeAuthApi(
                    apollo,
                    requestSigner,
                    errorLogger = AuthErrorLogger { _, _ -> },
                )
            val deviceSigner = FixedSeedSigner()
            val loginPayload = "gudang"

            runCatching {
                api.login("gudang", "password", "device-1", deviceSigner.keyId, deviceSigner)
            }
            val loginHeaders = transport.lastHeaders()
            assertEquals("ANDROID", loginHeaders["X-Client-Platform"])
            assertEquals("device-1", loginHeaders["X-Device-Id"])
            assertEquals(deviceSigner.keyId, loginHeaders["X-Device-Key-Id"])
            assertEquals("nonce-1", loginHeaders["X-Nonce"])
            assertEquals("2026-01-01T00:00:00Z", loginHeaders["X-Client-Time"])
            assertTrue(loginHeaders["X-Device-Signature"]!!.startsWith("v1:"))
            verifySignature(deviceSigner, DeviceOperation.LOGIN, loginHeaders, loginPayload)

            val refreshPayload = "refresh-fake"
            runCatching {
                api.refresh(refreshPayload, "device-1", deviceSigner.keyId, deviceSigner)
            }
            val refreshHeaders = transport.lastHeaders()
            assertEquals("nonce-2", refreshHeaders["X-Nonce"])
            assertNotEquals(loginHeaders["X-Device-Signature"], refreshHeaders["X-Device-Signature"])
            verifySignature(deviceSigner, DeviceOperation.REFRESH, refreshHeaders, refreshPayload)

            runCatching {
                api.me("access-fake", "device-1", deviceSigner.keyId)
            }
            val meHeaders = transport.lastHeaders()
            assertEquals("Bearer access-fake", meHeaders["Authorization"])
            assertEquals("device-1", meHeaders["X-Device-Id"])
            assertEquals(deviceSigner.keyId, meHeaders["X-Device-Key-Id"])
            assertFalse(meHeaders.containsKey("X-Nonce"))
            assertEquals(2, nonce.calls)
        }

    private fun verifySignature(
        signer: DeviceKeySigner,
        operation: DeviceOperation,
        headers: Map<String, String>,
        payload: String,
    ) {
        val signature = headers.getValue("X-Device-Signature").removePrefix("v1:")
        val canonical =
            SignatureBuilder.canonical(
                operation = operation,
                deviceId = headers.getValue("X-Device-Id"),
                keyId = headers.getValue("X-Device-Key-Id"),
                nonce = headers.getValue("X-Nonce"),
                clientTime = headers.getValue("X-Client-Time"),
                payload = payload,
            )
        assertTrue(
            Ed25519Keys.verify(
                signer.publicKeyRaw(),
                canonical.toByteArray(),
                Ed25519Keys.base64UrlDecode(signature),
            ),
        )
    }

    private class CapturingTransport : NetworkTransport {
        private var captured: ApolloRequest<*>? = null

        override fun <D : Operation.Data> execute(request: ApolloRequest<D>): Flow<ApolloResponse<D>> {
            captured = request
            val error =
                Error
                    .Builder("mock")
                    .extensions(mapOf("code" to "UNAUTHENTICATED"))
                    .build()
            return flowOf(
                ApolloResponse
                    .Builder(request.operation, request.requestUuid)
                    .errors(listOf(error))
                    .build(),
            )
        }

        override fun dispose() = Unit

        fun lastHeaders(): Map<String, String> = captured!!.httpHeaders.orEmpty().associate { it.name to it.value }
    }
}
