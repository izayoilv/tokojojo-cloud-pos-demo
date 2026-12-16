package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertEquals
import org.junit.Test

class SignerKindTest {
    @Test
    fun `kind follows measured KeyInfo security`() {
        assertEquals(SignerKind.HARDWARE, signerKindFor(true))
        assertEquals(SignerKind.KEYSTORE_SOFTWARE, signerKindFor(false))
        assertEquals(SignerKind.KEYSTORE_UNVERIFIED, signerKindFor(null))
    }
}
