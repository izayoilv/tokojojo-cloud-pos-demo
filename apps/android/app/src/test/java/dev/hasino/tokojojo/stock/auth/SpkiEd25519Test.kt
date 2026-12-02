package dev.hasino.tokojojo.stock.auth

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class SpkiEd25519Test {
    private val seed = FixedSeedSigner.TEST_SEED
    private val raw = Ed25519Keys.publicKeyFromSeed(seed)

    @Test
    fun `extracts raw Ed25519 public key from SPKI`() {
        assertArrayEquals(
            raw,
            SpkiEd25519.extractRawPublicKey(Ed25519Keys.spkiFromRawPublicKey(raw)),
        )
    }

    @Test
    fun `rejects non Ed25519 SPKI shapes`() {
        assertThrows(IllegalArgumentException::class.java) {
            SpkiEd25519.extractRawPublicKey(ByteArray(44))
        }
        assertThrows(IllegalArgumentException::class.java) {
            SpkiEd25519.extractRawPublicKey(
                Ed25519Keys.spkiFromRawPublicKey(raw) + byteArrayOf(0),
            )
        }
    }
}
