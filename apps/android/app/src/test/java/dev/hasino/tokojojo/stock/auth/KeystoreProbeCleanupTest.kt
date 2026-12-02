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
    }
}
