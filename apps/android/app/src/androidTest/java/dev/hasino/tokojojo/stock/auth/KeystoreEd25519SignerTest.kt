package dev.hasino.tokojojo.stock.auth

import android.os.Build
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class KeystoreEd25519SignerTest {
    @Test
    fun probesGeneratesSignsAndVerifies() {
        if (Build.VERSION.SDK_INT < 33) return
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val keyId = "instrumented-${UUID.randomUUID()}"
        try {
            val signer = KeystoreEd25519Signer.create(context, keyId)
            assertTrue("Keystore Ed25519 probe failed", signer != null)
            signer!!
            val message = "instrumented-device-signature".toByteArray()
            val signature = signer.sign(message)
            assertEquals(32, signer.publicKeyRaw().size)
            assertEquals(64, signature.size)
            assertTrue(Ed25519Keys.verify(signer.publicKeyRaw(), message, signature))
            Log.i(
                "DeviceKey",
                "kind=${signer.kind} secureHardware=${signer.secureHardware()}",
            )
            val loaded =
                KeystoreEd25519Signer.load(context, keyId, signer.publicKeyRaw())
            assertTrue(loaded != null)
            assertTrue(
                Ed25519Keys.verify(
                    loaded!!.publicKeyRaw(),
                    message,
                    loaded.sign(message),
                ),
            )
        } finally {
            KeystoreEd25519Signer.delete(context, keyId)
        }
    }
}
