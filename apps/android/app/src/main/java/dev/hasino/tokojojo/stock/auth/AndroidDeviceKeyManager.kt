package dev.hasino.tokojojo.stock.auth

import android.content.Context
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.util.Log
import java.io.File
import java.util.Properties

class AndroidDeviceKeyManager(
    private val context: Context,
    private val storageDir: File = File(context.filesDir, "auth"),
    private val aliasPrefix: String = "",
    private val hardwareProbe: (Context, String) -> ProbeResult = { ctx, keyId ->
        KeystoreEd25519Signer.probe(ctx, keyId)
    },
) : DeviceKeyManager {
    private val authDir = storageDir
    private val identityFile = File(authDir, "identity.properties")

    override fun currentKey(): DeviceKeyHandle? =
        try {
            readIdentity()?.let { identity ->
                DeviceKeyHandle(
                    deviceId = identity.deviceId,
                    keyId = identity.keyId,
                    signer = loadSigner(identity),
                )
            }
        } catch (error: DeviceKeyLostException) {
            Log.w(TAG, "Current device key is lost classes=${exceptionClassChain(error)}")
            null
        } catch (error: DeviceKeySigningException) {
            Log.w(TAG, "Current device key signing failed classes=${exceptionClassChain(error)}")
            throw error
        } catch (error: Throwable) {
            Log.w(TAG, "Current device key load failed classes=${exceptionClassChain(error)}")
            throw DeviceKeySigningException(error)
        }

    override fun ensureKey(): DeviceKeyHandle {
        val existing = readIdentity()
        if (existing != null) {
            return DeviceKeyHandle(
                deviceId = existing.deviceId,
                keyId = existing.keyId,
                signer = loadSigner(existing),
            )
        }
        return createKey()
    }

    override fun markEnrolled(deviceId: String) {
        val identity = readIdentity() ?: throw IllegalStateException("No device identity")
        writeIdentity(identity.copy(deviceId = deviceId))
    }

    override fun clear() {
        val identity = readIdentity()
        if (identity != null) {
            deleteKeyMaterial(identity)
        }
        if (identityFile.exists()) identityFile.delete()
    }

    private fun createKey(): DeviceKeyHandle {
        val keyId = randomKeyId()
        val hardware = hardwareProbe(context, alias(keyId)).signer
        if (hardware != null) {
            val identity =
                StoredIdentity(
                    keyId = keyId,
                    kind = SignerKind.HARDWARE,
                    publicKey = Ed25519Keys.base64Url(hardware.publicKeyRaw()),
                    deviceId = null,
                )
            writeIdentity(identity)
            return DeviceKeyHandle(deviceId = null, keyId = keyId, signer = hardware)
        }

        val seed = Ed25519Keys.generateSeed()
        try {
            val publicKey = Ed25519Keys.publicKeyFromSeed(seed)
            val vault =
                EncryptedSeedVault(
                    file = keyMaterialFile(keyId),
                    cipher = seedCipher(keyId),
                )
            vault.store(seed)
            val signer = WrappedSeedSigner(keyId, publicKey, vault)
            verifyProbe(signer)
            val identity =
                StoredIdentity(
                    keyId = keyId,
                    kind = SignerKind.SOFTWARE_WRAPPED,
                    publicKey = Ed25519Keys.base64Url(publicKey),
                    deviceId = null,
                )
            writeIdentity(identity)
            return DeviceKeyHandle(deviceId = null, keyId = keyId, signer = signer)
        } catch (error: DeviceKeyLostException) {
            keyMaterialFile(keyId).delete()
            throw error
        } catch (error: DeviceKeySigningException) {
            keyMaterialFile(keyId).delete()
            throw error
        } catch (error: Throwable) {
            keyMaterialFile(keyId).delete()
            throw DeviceKeySigningException(error)
        } finally {
            seed.fill(0)
        }
    }

    private fun loadSigner(identity: StoredIdentity): DeviceKeySigner =
        try {
            when (identity.kind) {
                SignerKind.HARDWARE,
                SignerKind.KEYSTORE_SOFTWARE,
                SignerKind.KEYSTORE_UNVERIFIED,
                -> {
                    val expected = Ed25519Keys.base64UrlDecode(identity.publicKey)
                    if (!keystoreAliasExists(identity.keyId)) {
                        throw DeviceKeyLostException(IllegalStateException("Alias missing"))
                    }
                    val result =
                        KeystoreEd25519Signer.loadProbe(context, alias(identity.keyId), expected)
                    result.signer ?: run {
                        val cause = result.cause
                        if (cause != null && isProvenKeyLoss(cause)) {
                            throw DeviceKeyLostException(cause)
                        }
                        throw DeviceKeySigningException(
                            cause ?: IllegalStateException(result.reason ?: "Keystore key unavailable"),
                        )
                    }
                }

                SignerKind.SOFTWARE_WRAPPED -> {
                    val expected = Ed25519Keys.base64UrlDecode(identity.publicKey)
                    val file = keyMaterialFile(identity.keyId)
                    if (!file.isFile) throw DeviceKeyLostException()
                    val signer =
                        WrappedSeedSigner(
                            keyId = identity.keyId,
                            publicKey = expected,
                            vault =
                                EncryptedSeedVault(
                                    file = file,
                                    cipher = seedCipher(identity.keyId),
                                ),
                        )
                    verifyProbe(signer)
                    signer
                }
            }
        } catch (error: DeviceKeyLostException) {
            Log.w(TAG, "Device key lost classes=${exceptionClassChain(error)}")
            throw error
        } catch (error: DeviceKeySigningException) {
            Log.w(TAG, "Device key signing failed classes=${exceptionClassChain(error)}")
            throw error
        } catch (error: Throwable) {
            Log.w(TAG, "Device key load failed classes=${exceptionClassChain(error)}")
            throw DeviceKeySigningException(error)
        }

    private fun verifyProbe(signer: DeviceKeySigner) {
        val probe = "tokojojo-key-probe".toByteArray()
        val signature = signer.sign(probe)
        if (!Ed25519Keys.verify(signer.publicKeyRaw(), probe, signature)) {
            throw DeviceKeySigningException(IllegalStateException("Signature verification failed"))
        }
    }

    private fun readIdentity(): StoredIdentity? {
        if (!identityFile.isFile) return null
        val properties = Properties()
        return try {
            identityFile.inputStream().use(properties::load)
            StoredIdentity(
                keyId = properties.getProperty("keyId") ?: error("Missing keyId"),
                kind = SignerKind.valueOf(properties.getProperty("kind")),
                publicKey = properties.getProperty("publicKey") ?: error("Missing publicKey"),
                deviceId = properties.getProperty("deviceId"),
            )
        } catch (error: Throwable) {
            Log.w(TAG, "Device identity read failed classes=${exceptionClassChain(error)}")
            throw DeviceKeySigningException(error)
        }
    }

    private fun writeIdentity(identity: StoredIdentity) {
        val properties =
            Properties().apply {
                setProperty("keyId", identity.keyId)
                setProperty("kind", identity.kind.name)
                setProperty("publicKey", identity.publicKey)
                identity.deviceId?.let { setProperty("deviceId", it) }
            }
        authDir.mkdirs()
        val temporary = File(authDir, "identity.properties.tmp")
        temporary.outputStream().use { output ->
            properties.store(output, null)
        }
        if (!temporary.renameTo(identityFile)) {
            temporary.copyTo(identityFile, overwrite = true)
            temporary.delete()
        }
    }

    private fun deleteKeyMaterial(identity: StoredIdentity) {
        when (identity.kind) {
            SignerKind.HARDWARE,
            SignerKind.KEYSTORE_SOFTWARE,
            SignerKind.KEYSTORE_UNVERIFIED,
            -> {
                KeystoreEd25519Signer.delete(context, alias(identity.keyId))
            }

            SignerKind.SOFTWARE_WRAPPED -> {
                keyMaterialFile(identity.keyId).delete()
                seedCipher(identity.keyId).delete()
            }
        }
    }

    private fun keystoreAliasExists(keyId: String): Boolean =
        try {
            val keyStore =
                java.security.KeyStore
                    .getInstance("AndroidKeyStore")
                    .apply { load(null) }
            keyStore.containsAlias(alias(keyId))
        } catch (error: Throwable) {
            throw DeviceKeySigningException(error)
        }

    private fun isProvenKeyLoss(error: Throwable): Boolean =
        generateSequence(error) { it.cause }.any {
            it is KeyPermanentlyInvalidatedException ||
                it is java.security.UnrecoverableKeyException
        }

    private fun keyMaterialFile(keyId: String): File = File(authDir, "keys/$keyId.seed")

    private fun alias(keyId: String): String = "$aliasPrefix$keyId"

    private fun seedCipher(keyId: String): KeystoreAesGcm = KeystoreAesGcm("${aliasPrefix}tokojojo-auth-seed-$keyId")

    private data class StoredIdentity(
        val keyId: String,
        val kind: SignerKind,
        val publicKey: String,
        val deviceId: String?,
    )

    private companion object {
        const val TAG = "DeviceKey"
    }
}
