package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.PrivateKey
import java.security.PublicKey

class KeystoreProbeCleanupTest {
    @Test
    fun `failed generation probe leaves no alias behind`() {
        val backend = FailingProbeBackend()
        val result = KeystoreEd25519Signer.probeWithBackend(backend, "probe-alias")

        assertFalse(result.supported)
        assertEquals(ProbeStage.LOAD_ENTRY, result.stage)
        assertTrue(result.reason!!.contains("Private key missing"))
        assertTrue("Expected cleanup deletes", backend.deletedAliases.isNotEmpty())
        assertTrue("Alias leaked after failed probe", backend.aliases.isEmpty())
    }

    private class FailingProbeBackend : KeystoreProbeBackend {
        val aliases = mutableSetOf<String>()
        val deletedAliases = mutableListOf<String>()

        override fun delete(alias: String) {
            aliases.remove(alias)
            deletedAliases += alias
        }

        override fun create(
            alias: String,
            algorithm: String,
            curve: String?,
            strongBox: Boolean,
        ) {
            aliases += alias
        }

        override fun loadPrivateKey(alias: String): PrivateKey? = null

        override fun loadPublicKey(alias: String): PublicKey? = null

        override fun keyInfo(privateKey: PrivateKey): Pair<Boolean?, Boolean?> = null to null

        override fun sign(
            privateKey: PrivateKey,
            algorithm: String,
            message: ByteArray,
        ): ByteArray = error("not reached")
    }

    @Test
    fun `forced verify failure leaves no alias behind`() {
        val backend = VerifyFailingBackend()
        val result = KeystoreEd25519Signer.probeWithBackend(backend, "verify-failure")

        assertFalse(result.supported)
        assertEquals(ProbeStage.VERIFY, result.stage)
        assertTrue("Expected cleanup deletes", backend.deletedAliases.isNotEmpty())
        assertTrue("Alias leaked after failed probe", backend.aliases.isEmpty())
    }

    private class VerifyFailingBackend : KeystoreProbeBackend {
        val aliases = mutableSetOf<String>()
        val deletedAliases = mutableListOf<String>()
        private val signingSeed = Ed25519Keys.generateSeed()
        private val verificationSeed = Ed25519Keys.generateSeed()
        private val privateKey = TestPrivateKey()
        private val verificationKey =
            TestPublicKey(
                Ed25519Keys.spkiFromRawPublicKey(
                    Ed25519Keys.publicKeyFromSeed(verificationSeed),
                ),
            )

        override fun delete(alias: String) {
            aliases.remove(alias)
            deletedAliases += alias
        }

        override fun create(
            alias: String,
            algorithm: String,
            curve: String?,
            strongBox: Boolean,
        ) {
            aliases += alias
        }

        override fun loadPrivateKey(alias: String): PrivateKey = privateKey

        override fun loadPublicKey(alias: String): PublicKey = verificationKey

        override fun keyInfo(privateKey: PrivateKey): Pair<Boolean?, Boolean?> = false to false

        override fun sign(
            privateKey: PrivateKey,
            algorithm: String,
            message: ByteArray,
        ): ByteArray = Ed25519Keys.sign(signingSeed, message)
    }

    private class TestPrivateKey : PrivateKey {
        override fun getAlgorithm(): String = "Ed25519"

        override fun getFormat(): String? = null

        override fun getEncoded(): ByteArray? = null
    }

    private class TestPublicKey(
        private val encoded: ByteArray,
    ) : PublicKey {
        override fun getAlgorithm(): String = "Ed25519"

        override fun getFormat(): String = "X.509"

        override fun getEncoded(): ByteArray = encoded
    }
}
