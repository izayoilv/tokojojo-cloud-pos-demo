package dev.hasino.tokojojo.stock.auth

import android.content.pm.ApplicationInfo
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.hasino.tokojojo.stock.R
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class FallbackDeviceKeyManagerTest {
    @Test
    fun wrappedSignerPersistsWithoutPlaintextSeed() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val suffix = UUID.randomUUID().toString()
        val keyId = "wrapped-$suffix"
        val file = File(context.cacheDir, "auth-test-$suffix.seed")
        val aes = KeystoreAesGcm("test-seed-$suffix")
        val seed = Ed25519Keys.generateSeed()
        try {
            val publicKey = Ed25519Keys.publicKeyFromSeed(seed)
            val vault = EncryptedSeedVault(file, aes)
            vault.store(seed)
            val signer = WrappedSeedSigner(keyId, publicKey, vault)
            val message = "wrapped-device-signature".toByteArray()
            val first = signer.sign(message)
            val second = signer.sign(message)
            assertTrue(first.contentEquals(second))
            assertEquals(32, signer.publicKeyRaw().size)
            assertEquals(64, first.size)
            assertTrue(Ed25519Keys.verify(publicKey, message, first))
            assertFalse(containsSubsequence(file.readBytes(), seed))
            assertTrue(seed.any { it != 0.toByte() })
            Log.i(
                "DeviceKey",
                "wrapped kind=${signer.kind} " +
                    "aesInsideSecureHardware=${aes.isInsideSecureHardware()} " +
                    "aesSecurityLevel=${aes.securityLevelLabel()} " +
                    "aesStrongBox=${aes.strongBoxBacked()}",
            )

            val recreated =
                WrappedSeedSigner(
                    keyId,
                    Ed25519Keys.publicKeyFromSeed(seed),
                    EncryptedSeedVault(file, aes),
                )
            assertArrayEquals(publicKey, recreated.publicKeyRaw())
            assertEquals(keyId, recreated.keyId)
        } finally {
            seed.fill(0)
            file.delete()
            aes.delete()
        }
    }

    @Test
    fun managerChoosesSignerFromProbeAndReportsKind() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val suffix = UUID.randomUUID().toString()
        val storage = File(context.cacheDir, "auth-test-$suffix")
        val aliasPrefix = "test-$suffix-"
        val probeKey = "${aliasPrefix}probe-${UUID.randomUUID()}"
        val probe = KeystoreEd25519Signer.probe(context, probeKey)
        KeystoreEd25519Signer.delete(context, probeKey)
        val manager = AndroidDeviceKeyManager(context, storage, aliasPrefix)
        try {
            try {
                manager.clear()
            } catch (_: Exception) {
                // A lost key is the state this test starts from.
            }
            val handle = manager.ensureKey()
            val expected =
                if (probe.supported) {
                    probe.signer?.kind ?: SignerKind.KEYSTORE_UNVERIFIED
                } else {
                    SignerKind.SOFTWARE_WRAPPED
                }
            assertEquals(expected, handle.signer.kind)
            when (val signer = handle.signer) {
                is KeystoreEd25519Signer -> {
                    Log.i(
                        "DeviceKey",
                        "manager kind=${signer.kind} " +
                            "secureHardware=${signer.secureHardware() ?: "unknown"} " +
                            "strongBox=${signer.strongBoxBacked() ?: "unknown"}",
                    )
                }

                else -> {
                    val aes = KeystoreAesGcm("${aliasPrefix}tokojojo-auth-seed-${handle.keyId}")
                    Log.i(
                        "DeviceKey",
                        "manager kind=${handle.signer.kind} " +
                            "aesInsideSecureHardware=${aes.isInsideSecureHardware()} " +
                            "aesSecurityLevel=${aes.securityLevelLabel()} " +
                            "aesStrongBox=${aes.strongBoxBacked()}",
                    )
                }
            }
        } finally {
            manager.clear()
            storage.deleteRecursively()
        }
    }

    @Test
    fun existingKeyIdentityIsNotReplaced() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val suffix = UUID.randomUUID().toString()
        val storage = File(context.cacheDir, "auth-test-$suffix")
        val aliasPrefix = "test-$suffix-"
        val manager = AndroidDeviceKeyManager(context, storage, aliasPrefix)
        try {
            try {
                manager.clear()
            } catch (_: Exception) {
                // Start from no identity.
            }
            val first = manager.ensureKey()
            val second = manager.ensureKey()
            assertEquals(first.keyId, second.keyId)
            assertEquals(first.signer.kind, second.signer.kind)
            assertArrayEquals(first.signer.publicKeyRaw(), second.signer.publicKeyRaw())
        } finally {
            try {
                manager.clear()
            } catch (_: Exception) {
                // Test cleanup only.
            }
            storage.deleteRecursively()
        }
    }

    @Test
    fun wrappedKeyLossReportsLostAndWipesTokens() =
        runBlocking {
            val context = InstrumentationRegistry.getInstrumentation().targetContext
            val suffix = UUID.randomUUID().toString()
            val storage = File(context.cacheDir, "auth-test-$suffix")
            val aliasPrefix = "test-$suffix-"
            val manager =
                AndroidDeviceKeyManager(
                    context,
                    storage,
                    aliasPrefix,
                    hardwareProbe = { _, _ ->
                        ProbeResult.failure(
                            ProbeStage.GENERATE,
                            IllegalStateException("forced hardware probe failure"),
                        )
                    },
                )
            val tokenStore = FileTokenStore(context, storage, aliasPrefix)
            try {
                try {
                    manager.clear()
                } catch (_: Exception) {
                    // A lost key is the state this test starts from.
                }
                val handle = manager.ensureKey()
                assertEquals(SignerKind.SOFTWARE_WRAPPED, handle.signer.kind)
                tokenStore.save(StoredTokens("access-test", "refresh-test"))
                KeystoreAesGcm("${aliasPrefix}tokojojo-auth-seed-${handle.keyId}").delete()

                assertNull(manager.currentKey())
                val repository =
                    DefaultAuthRepository(
                        api = UnusedAuthApi,
                        signer = NativeRequestSigner(UnusedNonceSource),
                        keyManager = manager,
                        tokenStore = tokenStore,
                        deviceName = { "Instrumented test" },
                    )
                val result = repository.login("gudang", "password")
                assertEquals(AuthResult.DeviceKeyLost, result)
                assertNull(tokenStore.load())
            } finally {
                tokenStore.clear()
                try {
                    manager.clear()
                } catch (_: Exception) {
                    // Test cleanup only.
                }
                storage.deleteRecursively()
            }
        }

    @Test
    fun keyFilesAreExcludedFromBackupAndTransfer() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assertTrue(
            "allowBackup must stay disabled",
            context.applicationInfo.flags and ApplicationInfo.FLAG_ALLOW_BACKUP == 0,
        )
        assertXmlContainsExclude(context, R.xml.backup_rules)
        assertXmlContainsExclude(context, R.xml.data_extraction_rules)
    }

    private fun assertXmlContainsExclude(
        context: android.content.Context,
        resource: Int,
    ) {
        val parser = context.resources.getXml(resource)
        var count = 0
        while (parser.next() != org.xmlpull.v1.XmlPullParser.END_DOCUMENT) {
            if (parser.eventType == org.xmlpull.v1.XmlPullParser.START_TAG &&
                parser.name == "exclude"
            ) {
                if (parser.getAttributeValue(null, "domain") == "file" &&
                    parser.getAttributeValue(null, "path") == "auth/"
                ) {
                    count += 1
                }
            }
        }
        assertTrue("Missing auth/ exclusion in XML resource", count >= 1)
    }

    private fun containsSubsequence(
        haystack: ByteArray,
        needle: ByteArray,
    ): Boolean {
        if (needle.isEmpty() || needle.size > haystack.size) return false
        for (index in 0..haystack.size - needle.size) {
            var match = true
            for (offset in needle.indices) {
                if (haystack[index + offset] != needle[offset]) {
                    match = false
                    break
                }
            }
            if (match) return true
        }
        return false
    }

    private object UnusedNonceSource : NonceSource {
        override suspend fun fetch(
            deviceId: String,
            keyId: String,
        ): ServerNonce = error("not used")
    }

    private object UnusedAuthApi : NativeAuthApi {
        override suspend fun enrollDevice(
            username: String,
            password: String,
            deviceName: String,
            keyId: String,
            publicKey: String,
        ): NativeAuthPayload = error("not used")

        override suspend fun login(
            username: String,
            password: String,
            deviceId: String,
            keyId: String,
            signer: DeviceKeySigner,
        ): NativeAuthPayload = error("not used")

        override suspend fun refresh(
            refreshToken: String,
            deviceId: String,
            keyId: String,
            signer: DeviceKeySigner,
        ): NativeAuthPayload = error("not used")

        override suspend fun logout(
            accessToken: String,
            deviceId: String,
            keyId: String,
        ) = Unit

        override suspend fun me(
            accessToken: String,
            deviceId: String,
            keyId: String,
        ): AuthUser = error("not used")

        override suspend fun device(
            accessToken: String,
            deviceId: String,
            keyId: String,
            queryDeviceId: String,
        ): AuthDevice = error("not used")
    }
}
