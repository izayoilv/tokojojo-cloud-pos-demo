package dev.hasino.tokojojo.stock.auth

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

class NonceSigningTest {
    @Test
    fun `fetches a fresh nonce for every signed request`() =
        runTest {
            val nonceSource = FakeNonceSource()
            val signer =
                NativeRequestSigner(
                    nonceSource,
                    Clock.fixed(Instant.parse("2026-01-01T08:00:00Z"), ZoneOffset.UTC),
                )
            val deviceSigner = FixedSeedSigner()
            val first =
                signer.signedHeaders(
                    DeviceOperation.LOGIN,
                    "device-1",
                    deviceSigner.keyId,
                    deviceSigner,
                    "gudang",
                )
            val second =
                signer.signedHeaders(
                    DeviceOperation.REFRESH,
                    "device-1",
                    deviceSigner.keyId,
                    deviceSigner,
                    "refresh-fake",
                )

            assertEquals(2, nonceSource.calls)
            assertNotEquals(first["X-Nonce"], second["X-Nonce"])
            assertEquals("ANDROID", first["X-Client-Platform"])
            assertEquals("device-1", first["X-Device-Id"])
            assertEquals(deviceSigner.keyId, first["X-Device-Key-Id"])
            assertTrue(first["X-Device-Signature"]!!.startsWith("v1:"))
            assertEquals("2026-01-01T00:00:00Z", first["X-Client-Time"])
        }

    @Test
    fun `updates the server time offset from the nonce response`() =
        runTest {
            val nonceSource = FakeNonceSource()
            nonceSource.serverTime = Instant.parse("2026-01-01T08:05:00Z")
            val signer =
                NativeRequestSigner(
                    nonceSource,
                    Clock.fixed(Instant.parse("2026-01-01T08:00:00Z"), ZoneOffset.UTC),
                )
            val deviceSigner = FixedSeedSigner()
            val headers =
                signer.signedHeaders(
                    DeviceOperation.LOGIN,
                    "device-1",
                    deviceSigner.keyId,
                    deviceSigner,
                    "gudang",
                )
            assertEquals("2026-01-01T08:05:00Z", headers["X-Client-Time"])
        }
}
