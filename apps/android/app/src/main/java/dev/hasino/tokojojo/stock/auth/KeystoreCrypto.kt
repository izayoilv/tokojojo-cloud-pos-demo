package dev.hasino.tokojojo.stock.auth

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.security.KeyFactory
import java.security.KeyStore
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class KeystoreAesGcm(
    private val alias: String,
) {
    private val keyStore: KeyStore =
        KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    @Synchronized
    private fun key(): SecretKey {
        val existing =
            runCatching {
                keyStore.getKey(alias, null) as? SecretKey
            }.getOrElse { error ->
                if (error is UnrecoverableKeyException) {
                    keyStore.deleteEntry(alias)
                    null
                } else {
                    throw error
                }
            }
        if (existing != null && existing.algorithm == "AES") return existing
        keyStore.deleteEntry(alias)
        return generateKey(strongBox = supportsStrongBox(strongBoxFirst = true))
    }

    private fun generateKey(strongBox: Boolean): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val builder =
            KeyGenParameterSpec
                .Builder(
                    alias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
        if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            runCatching { builder.setIsStrongBoxBacked(true) }
                .getOrElse { return generateKey(false) }
        }
        return try {
            generator.init(builder.build())
            generator.generateKey()
        } catch (error: Exception) {
            if (strongBox) {
                keyStore.deleteEntry(alias)
                generateKey(false)
            } else {
                throw error
            }
        }
    }

    fun encrypt(plaintext: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext)
        val output = ByteArrayOutputStream()
        DataOutputStream(output).use { stream ->
            stream.writeByte(FORMAT_VERSION)
            stream.writeByte(iv.size)
            stream.write(iv)
            stream.write(ciphertext)
        }
        return output.toByteArray()
    }

    fun decrypt(payload: ByteArray): ByteArray {
        val input = DataInputStream(ByteArrayInputStream(payload))
        val version = input.readUnsignedByte()
        require(version == FORMAT_VERSION) { "Unsupported encrypted payload version" }
        val ivLength = input.readUnsignedByte()
        val iv = ByteArray(ivLength)
        input.readFully(iv)
        val ciphertext = input.readBytes()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        return cipher.doFinal(ciphertext)
    }

    fun delete() {
        runCatching {
            if (keyStore.containsAlias(alias)) keyStore.deleteEntry(alias)
        }
    }

    fun secureHardware(): Boolean? =
        runCatching {
            val secret = keyStore.getKey(alias, null) as SecretKey
            if (Build.VERSION.SDK_INT < 31) return@runCatching null
            val info =
                KeyFactory
                    .getInstance(secret.algorithm, ANDROID_KEYSTORE)
                    .getKeySpec(secret, KeyInfo::class.java)
            info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX ||
                info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT
        }.getOrNull()

    private fun supportsStrongBox(strongBoxFirst: Boolean): Boolean = strongBoxFirst && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P

    private companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val FORMAT_VERSION = 1
    }
}

class EncryptedSeedVault(
    private val file: File,
    private val cipher: KeystoreAesGcm,
) : SeedVault {
    fun store(seed: ByteArray) {
        require(seed.size == Ed25519Keys.SEED_BYTES)
        file.parentFile?.mkdirs()
        file.writeBytes(cipher.encrypt(seed))
    }

    override fun useSeed(use: (ByteArray) -> ByteArray): ByteArray {
        val seed = cipher.decrypt(file.readBytes())
        try {
            return use(seed)
        } finally {
            seed.fill(0)
        }
    }
}

class FileTokenStore(
    context: android.content.Context,
) : TokenStore {
    private val file = File(context.filesDir, "auth/tokens.bin")
    private val cipher = KeystoreAesGcm("tokojojo-auth-tokens")

    override fun load(): StoredTokens? {
        if (!file.isFile) return null
        return try {
            val plaintext = cipher.decrypt(file.readBytes())
            try {
                val input = DataInputStream(ByteArrayInputStream(plaintext))
                val accessToken = input.readSizedString()
                val refreshToken = input.readSizedString()
                StoredTokens(accessToken, refreshToken)
            } finally {
                plaintext.fill(0)
            }
        } catch (_: Exception) {
            clear()
            null
        }
    }

    override fun save(tokens: StoredTokens) {
        val plaintext = ByteArrayOutputStream()
        DataOutputStream(plaintext).use { stream ->
            stream.writeSizedString(tokens.accessToken)
            stream.writeSizedString(tokens.refreshToken)
        }
        val bytes = plaintext.toByteArray()
        try {
            file.parentFile?.mkdirs()
            file.writeBytes(cipher.encrypt(bytes))
        } finally {
            bytes.fill(0)
        }
    }

    override fun clear() {
        if (file.exists()) file.delete()
    }

    private fun DataInputStream.readSizedString(): String {
        val length = readInt()
        require(length in 0..MAX_TOKEN_BYTES) { "Invalid token length" }
        val bytes = ByteArray(length)
        readFully(bytes)
        return try {
            bytes.toString(Charsets.UTF_8)
        } finally {
            bytes.fill(0)
        }
    }

    private fun DataOutputStream.writeSizedString(value: String) {
        val bytes = value.toByteArray(Charsets.UTF_8)
        require(bytes.size <= MAX_TOKEN_BYTES) { "Token too large" }
        try {
            writeInt(bytes.size)
            write(bytes)
        } finally {
            bytes.fill(0)
        }
    }

    private companion object {
        const val MAX_TOKEN_BYTES = 64 * 1024
    }
}

class KeystoreEd25519Signer private constructor(
    private val context: android.content.Context,
    override val keyId: String,
    private val privateKey: java.security.PrivateKey,
    private val publicKeyRaw: ByteArray,
    private val secureHardwareFlag: Boolean?,
) : DeviceKeySigner {
    override val kind: SignerKind = SignerKind.HARDWARE

    override fun publicKeyRaw(): ByteArray = publicKeyRaw.copyOf()

    override fun sign(message: ByteArray): ByteArray {
        val signature =
            try {
                java.security.Signature.getInstance("Ed25519").run {
                    initSign(privateKey)
                    update(message)
                    sign()
                }
            } catch (error: Throwable) {
                throw DeviceKeyLostException(error)
            }
        require(signature.size == Ed25519Keys.SIGNATURE_BYTES) {
            "Invalid Ed25519 signature"
        }
        return signature
    }

    fun secureHardware(): Boolean? = secureHardwareFlag

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"

        fun create(
            context: android.content.Context,
            keyId: String,
        ): KeystoreEd25519Signer? {
            if (Build.VERSION.SDK_INT < 33) return null
            for (strongBox in listOf(true, false)) {
                if (strongBox && Build.VERSION.SDK_INT < Build.VERSION_CODES.P) continue
                delete(context, keyId)
                val created =
                    runCatching {
                        generate(context, keyId, keyId, strongBox)
                    }.getOrElse {
                        delete(context, keyId)
                        null
                    }
                if (created != null) return created
            }
            return null
        }

        fun load(
            context: android.content.Context,
            keyId: String,
            expectedPublicKey: ByteArray,
        ): KeystoreEd25519Signer? {
            if (Build.VERSION.SDK_INT < 33) return null
            val loaded =
                runCatching {
                    loadEntry(context, keyId, keyId, expectedPublicKey)
                }.getOrNull() ?: return null
            val probe = "tokojojo-key-probe".toByteArray()
            val signature =
                runCatching { loaded.sign(probe) }.getOrElse {
                    return null
                }
            return if (Ed25519Keys.verify(loaded.publicKeyRaw, probe, signature)) loaded else null
        }

        fun delete(
            context: android.content.Context,
            keyId: String,
        ) {
            runCatching {
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                if (keyStore.containsAlias(keyId)) keyStore.deleteEntry(keyId)
            }
        }

        private fun generate(
            context: android.content.Context,
            alias: String,
            keyId: String,
            strongBox: Boolean,
        ): KeystoreEd25519Signer? {
            val generator =
                java.security.KeyPairGenerator.getInstance("Ed25519", ANDROID_KEYSTORE)
            val builder =
                KeyGenParameterSpec
                    .Builder(alias, KeyProperties.PURPOSE_SIGN)
                    .setDigests(KeyProperties.DIGEST_NONE)
            if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                runCatching { builder.setIsStrongBoxBacked(true) }
            }
            generator.initialize(builder.build())
            generator.generateKeyPair()
            val signer = loadEntry(context, keyId, keyId, null) ?: return null
            val probe = "tokojojo-key-probe".toByteArray()
            val signature = signer.sign(probe)
            return if (Ed25519Keys.verify(signer.publicKeyRaw, probe, signature)) signer else null
        }

        private fun loadEntry(
            context: android.content.Context,
            alias: String,
            keyId: String,
            expectedPublicKey: ByteArray?,
        ): KeystoreEd25519Signer? {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val entry =
                keyStore.getEntry(alias, null) as? KeyStore.PrivateKeyEntry
                    ?: return null
            val raw =
                runCatching {
                    SpkiEd25519.extractRawPublicKey(entry.certificate.publicKey.encoded)
                }.getOrElse { return null }
            if (expectedPublicKey != null && !raw.contentEquals(expectedPublicKey)) return null
            val secureHardware =
                runCatching {
                    if (Build.VERSION.SDK_INT < 31) return@runCatching null
                    val info =
                        KeyFactory
                            .getInstance(entry.privateKey.algorithm, ANDROID_KEYSTORE)
                            .getKeySpec(entry.privateKey, KeyInfo::class.java)
                    info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX ||
                        info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT
                }.getOrNull()
            return KeystoreEd25519Signer(
                context = context,
                keyId = keyId,
                privateKey = entry.privateKey,
                publicKeyRaw = raw,
                secureHardwareFlag = secureHardware,
            )
        }
    }
}

internal fun randomKeyId(): String = Ed25519Keys.base64Url(ByteArray(18).also { SecureRandom().nextBytes(it) })
