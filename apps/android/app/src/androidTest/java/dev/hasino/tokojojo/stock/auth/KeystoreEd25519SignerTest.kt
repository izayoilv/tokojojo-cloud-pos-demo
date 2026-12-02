package dev.hasino.tokojojo.stock.auth

import android.os.Build
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyStore
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class KeystoreEd25519SignerTest {
    @Test
    fun failedProbeLeavesNoAlias() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val keyId = "instrumented-fail-${UUID.randomUUID()}"
        val before = aliases()
        val result = KeystoreEd25519Signer.probe(context, keyId)
        try {
            if (!result.supported) {
                assertEquals(before, aliases())
            }
        } finally {
            KeystoreEd25519Signer.delete(context, keyId)
        }
    }

    @Test
    fun probesGeneratesSignsAndVerifies() {
        assumeTrue("Ed25519 Keystore requires API 33+", Build.VERSION.SDK_INT >= 33)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val keyId = "instrumented-${UUID.randomUUID()}"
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

                false,
                null,
                -> assertEquals(SignerKind.KEYSTORE_UNVERIFIED, signer.kind)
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

    private fun aliases(): Set<String> {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return keyStore.aliases().toList().toSet()
    }
}
