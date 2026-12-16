package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProbeResultTest {
    @Test
    fun `failure sanitizes key-like messages`() {
        val hex = "a".repeat(64)
        val base64 = "A".repeat(48)
        val error =
            IllegalStateException(
                "failed key=$hex base64=$base64 signature=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
            )
        val result =
            ProbeResult.failure(
                stage = ProbeStage.SIGN,
                error = error,
                secureHardware = false,
                strongBox = false,
                variant = "Ed25519",
            )
        val summary = result.summary()
        assertFalse(summary.contains(hex))
        assertFalse(summary.contains(base64))
        assertFalse(summary.contains("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"))
        assertTrue(result.reason!!.contains("IllegalStateException"))
        assertTrue(summary.contains("stage=SIGN"))
        assertTrue(summary.contains("secureHardware=false"))
        assertTrue(summary.contains("kind=NONE"))
        assertFalse(summary.contains("kind=HARDWARE"))
    }
}
