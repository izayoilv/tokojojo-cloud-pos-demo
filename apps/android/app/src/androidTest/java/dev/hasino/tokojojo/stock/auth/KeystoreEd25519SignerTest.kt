package dev.hasino.tokojojo.stock.auth

import android.os.Build
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.security.PrivateKey
import java.security.PublicKey
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class KeystoreEd25519SignerTest {
    @Test
    fun failedProbeLeavesNoAlias() {
        assumeTrue("Ed25519 requires API 33+", Build.VERSION.SDK_INT >= 33)
        val backend = ForcedVerifyFailureBackend()
        val result = KeystoreEd25519Signer.probeWithBackend(backend, "forced-failure")
        assertFalse(result.supported)
        assertEquals(ProbeStage.VERIFY, result.stage)
        assertTrue("Expected forced cleanup deletes", backend.deletedAliases.isNotEmpty())
        assertTrue("Alias leaked after failed probe", backend.aliases.isEmpty())
    }

    @Test
    fun probesGeneratesSignsAndVerifies() {
        assumeTrue("Ed25519 Keystore requires API 33+", Build.VERSION.SDK_INT >= 33)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val keyId = "test-instrumented-${UUID.randomUUID()}"
        try {
            val result = KeystoreEd25519Signer.probe(context, keyId)
            assumeTrue(
                "Keystore Ed25519 unsupported at ${result.stage}: ${result.reason}",
                result.supported,
            )
            val signer = result.signer
            assertNotNull("Supported probe must return a signer", signer)
            signer!!
            val message = "instrumented-device-signature".toByteArray()
            val signature = signer.sign(message)
            assertEquals(32, signer.publicKeyRaw().size)
            assertEquals(64, signature.size)
            assertTrue(Ed25519Keys.verify(signer.publicKeyRaw(), message, signature))
            val secureHardware = signer.secureHardware()
            val strongBox = signer.strongBoxBacked()
            when (secureHardware) {
                true -> assertEquals(SignerKind.HARDWARE, signer.kind)
                false -> assertEquals(SignerKind.KEYSTORE_SOFTWARE, signer.kind)
                null -> assertEquals(SignerKind.KEYSTORE_UNVERIFIED, signer.kind)
            }
            if (strongBox == true) {
                assertTrue("StrongBox cannot be reported without secure hardware", secureHardware == true)
            }
            Log.i(
                "DeviceKey",
                "test kind=${signer.kind} secureHardware=${secureHardware ?: "unknown"} " +
                    "strongBox=${strongBox ?: "unknown"}",
            )
            val loaded =
                KeystoreEd25519Signer.loadProbe(context, keyId, signer.publicKeyRaw())
            assumeTrue(
                "Keystore reload unsupported at ${loaded.stage}: ${loaded.reason}",
                loaded.supported,
            )
            val reloaded = loaded.signer
            assertNotNull(reloaded)
            assertTrue(
                Ed25519Keys.verify(
                    reloaded!!.publicKeyRaw(),
                    message,
                    reloaded.sign(message),
                ),
            )
        } finally {
            KeystoreEd25519Signer.delete(context, keyId)
        }
    }

    private class ForcedVerifyFailureBackend : KeystoreProbeBackend {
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
