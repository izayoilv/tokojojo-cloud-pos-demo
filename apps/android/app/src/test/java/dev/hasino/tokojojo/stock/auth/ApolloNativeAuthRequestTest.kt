package dev.hasino.tokojojo.stock.auth

import com.apollographql.apollo.ApolloClient
import com.apollographql.mockserver.MockResponse
import com.apollographql.mockserver.MockServer
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

class ApolloNativeAuthRequestTest {
    private val username = "sentinel-username-7f3a"
    private val password = "sentinel-password-92c1"
    private val refreshToken = "sentinel-refresh-4d8e"
    private val deviceId = "device-1"
    private val keyId = "kid-request-test"
    private val clock = Clock.fixed(Instant.parse("2026-12-03T00:00:00Z"), ZoneOffset.UTC)

    @Test
    fun `login sends username and password in the named fields and signs username`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(errorResponse("UNAUTHENTICATED"))
                val signer = FixedSeedSigner(keyId = keyId)
                val logger = CapturingAuthErrorLogger()
                val api = api(server, signer, logger)

                runCatching { api.login(username, password, deviceId, keyId, signer) }

                val request = server.takeRequest()
                val input = variablesInput(request.body.utf8())
                assertEquals(username, input.getValue("username").jsonPrimitive.content)
                assertEquals(password, input.getValue("password").jsonPrimitive.content)
                assertTrue(verifySignature(request, signer, DeviceOperation.LOGIN, username))
                assertFalse(verifySignature(request, signer, DeviceOperation.LOGIN, password))
                assertEquals("Unauthenticated", logger.entries.single().first)
                assertEquals("UNAUTHENTICATED", logger.entries.single().second)
                assertFalse(logger.entries.toString().contains(username))
                assertFalse(logger.entries.toString().contains(password))
            } finally {
                server.close()
            }
        }

    @Test
    fun `enrollDevice sends all distinct string fields by name`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(errorResponse("UNAUTHENTICATED"))
                val signer = FixedSeedSigner(keyId = keyId)
                val api = api(server, signer)

                runCatching {
                    api.enrollDevice(
                        username = "enroll-username-sentinel",
                        password = "enroll-password-sentinel",
                        deviceName = "enroll-device-sentinel",
                        keyId = "enroll-key-sentinel",
                        publicKey = "enroll-public-sentinel",
                    )
                }

                val input = variablesInput(server.takeRequest().body.utf8())
                assertEquals("enroll-username-sentinel", input.getValue("username").jsonPrimitive.content)
                assertEquals("enroll-password-sentinel", input.getValue("password").jsonPrimitive.content)
                assertEquals("enroll-device-sentinel", input.getValue("name").jsonPrimitive.content)
                assertEquals("enroll-key-sentinel", input.getValue("keyId").jsonPrimitive.content)
                assertEquals("enroll-public-sentinel", input.getValue("publicKey").jsonPrimitive.content)
            } finally {
                server.close()
            }
        }

    @Test
    fun `refresh sends the refresh token and signs that same token`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(errorResponse("UNAUTHENTICATED"))
                val signer = FixedSeedSigner(keyId = keyId)
                val api = api(server, signer)

                runCatching { api.refresh(refreshToken, deviceId, keyId, signer) }

                val request = server.takeRequest()
                val input = variablesInput(request.body.utf8())
                assertEquals(refreshToken, input.getValue("refreshToken").jsonPrimitive.content)
                assertTrue(verifySignature(request, signer, DeviceOperation.REFRESH, refreshToken))
            } finally {
                server.close()
            }
        }

    private fun api(
        server: MockServer,
        signer: FixedSeedSigner,
        logger: AuthErrorLogger = AuthErrorLogger { _, _ -> },
    ): ApolloNativeAuthApi {
        val baseUrl = runBlocking { server.url().trimEnd('/') }
        val nonce = FakeNonceSource()
        return ApolloNativeAuthApi(
            apollo =
                ApolloClient
                    .Builder()
                    .serverUrl("$baseUrl/graphql")
                    .build(),
            signer = NativeRequestSigner(nonce, clock),
            errorLogger = logger,
        )
    }

    private fun variablesInput(body: String): Map<String, kotlinx.serialization.json.JsonElement> =
        Json
            .parseToJsonElement(body)
            .jsonObject
            .getValue("variables")
            .jsonObject
            .getValue("input")
            .jsonObject

    private fun verifySignature(
        request: com.apollographql.mockserver.MockRequest,
        signer: FixedSeedSigner,
        operation: DeviceOperation,
        payload: String,
    ): Boolean {
        val signature = header(request, "X-Device-Signature").removePrefix("v1:")
        val canonical =
            SignatureBuilder.canonical(
                operation = operation,
                deviceId = header(request, "X-Device-Id"),
                keyId = header(request, "X-Device-Key-Id"),
                nonce = header(request, "X-Nonce"),
                clientTime = header(request, "X-Client-Time"),
                payload = payload,
            )
        return Ed25519Keys.verify(
            signer.publicKeyRaw(),
            canonical.toByteArray(),
            Ed25519Keys.base64UrlDecode(signature),
        )
    }

    private fun header(
        request: com.apollographql.mockserver.MockRequest,
        name: String,
    ): String =
        request.headers.entries
            .first { it.key.equals(name, ignoreCase = true) }
            .value

    private fun errorResponse(code: String): MockResponse =
        MockResponse
            .Builder()
            .body("""{"errors":[{"message":"mock","extensions":{"code":"$code"}}]}""")
            .build()

    private class CapturingAuthErrorLogger : AuthErrorLogger {
        val entries = mutableListOf<Pair<String, String?>>()

        override fun log(
            errorClass: String,
            code: String?,
        ) {
            entries += errorClass to code
        }
    }
}
