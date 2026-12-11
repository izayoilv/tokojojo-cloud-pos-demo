package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import javax.crypto.AEADBadTagException

class WrappedSeedSignerTest {
    @Test
    fun `wrapped seed signs deterministically and zeroes the seed`() {
        val seed = FixedSeedSigner.TEST_SEED.copyOf()
        var usedSeed: ByteArray? = null
        val vault =
            SeedVault { use ->
                val copy = seed.copyOf()
                usedSeed = copy
                use(copy)
            }
        val signer =
            WrappedSeedSigner(
                keyId = "kid-wrapped",
                publicKey = Ed25519Keys.publicKeyFromSeed(seed),
                vault = vault,
            )
        val message = "wrapped-message".toByteArray()

        val first = signer.sign(message)
        val second = signer.sign(message)

        assertEquals(32, signer.publicKeyRaw().size)
        assertEquals(64, first.size)
        assertTrue(first.contentEquals(second))
        assertTrue(Ed25519Keys.verify(signer.publicKeyRaw(), message, first))
        assertTrue(usedSeed!!.all { it == 0.toByte() })
        assertArrayEquals(Ed25519Keys.publicKeyFromSeed(seed), signer.publicKeyRaw())
    }

    @Test
    fun `unwrapped seed corruption is key loss`() {
        val publicKey = Ed25519Keys.publicKeyFromSeed(FixedSeedSigner.TEST_SEED)
        val signer =
            WrappedSeedSigner(
                keyId = "kid-loss",
                publicKey = publicKey,
                vault = { throw AEADBadTagException() },
            )
        assertThrows(DeviceKeyLostException::class.java) {
            signer.sign("message".toByteArray())
        }
    }

    @Test
    fun `transient signing failure is retryable`() {
        val publicKey = Ed25519Keys.publicKeyFromSeed(FixedSeedSigner.TEST_SEED)
        val signer =
            WrappedSeedSigner(
                keyId = "kid-signing",
                publicKey = publicKey,
                vault = { throw IllegalStateException("provider busy") },
            )
        assertThrows(DeviceKeySigningException::class.java) {
            signer.sign("message".toByteArray())
        }
    }

    @Test
    fun `reproduces the API canonical node vector`() {
        val seed = FixedSeedSigner.TEST_SEED.copyOf()
        val signer =
            WrappedSeedSigner(
                keyId = "kid-vector-1",
                publicKey = Ed25519Keys.publicKeyFromSeed(seed),
                vault = { use -> use(seed.copyOf()) },
            )
        val header =
            SignatureBuilder.signatureHeader(
                signer = signer,
                operation = DeviceOperation.LOGIN,
                deviceId = "01a1b2c3-d4e5-7f60-8123-456789abcdef",
                keyId = "kid-vector-1",
                nonce = "bm9uY2UtdmVjdG9yLTE",
                clientTime = "2026-01-01T00:00:00Z",
                payload = "gudang",
            )
        assertEquals(
            "v1:8BH4UUgl_Cr9AaYdNsnKwtkimBe6tK-VtuKRrBhEkahKLV7iHlQlOmijrq2mqA6MjY0be8gkTL5qWuGNCZuMCQ",
            header,
        )
    }
}
