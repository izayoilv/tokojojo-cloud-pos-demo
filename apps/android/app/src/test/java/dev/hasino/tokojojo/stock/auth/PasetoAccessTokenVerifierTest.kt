package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PasetoAccessTokenVerifierTest {
    private val publicKeyHex =
        "1eb9dbbbbc047c03fd70604e0071f0987e16b28b757225c11f00415d0e20b1a2"
    private val token =
        "v4.public.eyJkYXRhIjoidGhpcyBpcyBhIHNpZ25lZCBtZXNzYWdlIiwiZXhwIjoiMjAyMi0wMS0wMVQwMDowMDowMCswMDowMCJ9" +
            "bg_XBBzds8lTZShVlwwKSgeKpLT3yukTw6JUz3W4h_ExsQV-P0V54zemZDcAxFaSeef1QlXEFtkqxT1ciiQEDA"
    private val keys =
        listOf(
            AuthKey(
                kid = "vector",
                publicKey =
                    Ed25519Keys.base64Url(
                        publicKeyHex.chunked(2).map { it.toInt(16).toByte() }.toByteArray(),
                    ),
                alg = "Ed25519",
            ),
        )

    @Test
    fun `verifies the official v4 public vector`() {
        assertTrue(PasetoAccessTokenVerifier().verify(token, keys))
    }

    @Test
    fun `rejects tampered tokens`() {
        val tampered = token.dropLast(1) + if (token.endsWith("A")) "B" else "A"
        assertFalse(PasetoAccessTokenVerifier().verify(tampered, keys))
        assertFalse(PasetoAccessTokenVerifier().verify("not-a-token", keys))
    }
}
