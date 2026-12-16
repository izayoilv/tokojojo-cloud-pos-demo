package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SignatureBuilderTest {
    private val deviceId = "01a1b2c3-d4e5-7f60-8123-456789abcdef"
    private val keyId = "kid-vector-1"
    private val nonce = "bm9uY2UtdmVjdG9yLTE"
    private val clientTime = "2026-01-01T00:00:00Z"
    private val payload = "gudang"

    @Test
    fun `canonical vector matches the API device proof`() {
        assertEquals(
            "b72651a072cdad6cc6e2d1aa68b34e84d0fe69bbd5b2b98db05717f3ca87a90c",
            SignatureBuilder.payloadHash(payload),
        )
        assertEquals(
            "v1\nlogin\n$deviceId\n$keyId\n$nonce\n$clientTime\n" +
                "b72651a072cdad6cc6e2d1aa68b34e84d0fe69bbd5b2b98db05717f3ca87a90c",
            SignatureBuilder.canonical(
                DeviceOperation.LOGIN,
                deviceId,
                keyId,
                nonce,
                clientTime,
                payload,
            ),
        )
    }

    @Test
    fun `signs the canonical string with the known Ed25519 vector`() {
        val signer = FixedSeedSigner(keyId = keyId)
        val header =
            SignatureBuilder.signatureHeader(
                signer = signer,
                operation = DeviceOperation.LOGIN,
                deviceId = deviceId,
                keyId = keyId,
                nonce = nonce,
                clientTime = clientTime,
                payload = payload,
            )
        assertEquals(
            "v1:8BH4UUgl_Cr9AaYdNsnKwtkimBe6tK-VtuKRrBhEkahKLV7iHlQlOmijrq2mqA6MjY0be8gkTL5qWuGNCZuMCQ",
            header,
        )
    }

    @Test
    fun `signatures are deterministic and exactly 64 bytes`() {
        val signer = FixedSeedSigner()
        val message = "same-message".toByteArray()
        val first = signer.sign(message)
        val second = signer.sign(message)
        assertTrue(first.contentEquals(second))
        assertEquals(64, first.size)
        assertTrue(Ed25519Keys.verify(signer.publicKeyRaw(), message, first))
    }
}
