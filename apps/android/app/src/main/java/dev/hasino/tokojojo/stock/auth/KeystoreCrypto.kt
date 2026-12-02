package dev.hasino.tokojojo.stock.auth

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Log
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.UnrecoverableKeyException
import java.security.spec.ECGenParameterSpec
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
            try {
                keyStore.getKey(alias, null) as? SecretKey
            } catch (error: UnrecoverableKeyException) {
                Log.w(TAG, "AES key unreadable, regenerating: ${ProbeResult.sanitize(error)}")
                keyStore.deleteEntry(alias)
                null
            } catch (error: Throwable) {
                throw error
            }
        if (existing != null && existing.algorithm == "AES") return existing
        if (existing != null) keyStore.deleteEntry(alias)
        return generateKey(strongBox = supportsStrongBox())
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
            try {
                builder.setIsStrongBoxBacked(true)
            } catch (error: Throwable) {
                Log.w(
                    TAG,
                    "AES StrongBox flag rejected, retrying TEE: ${ProbeResult.sanitize(error)}",
                )
                return generateKey(false)
            }
        }
        return try {
            generator.init(builder.build())
            generator.generateKey()
        } catch (error: Throwable) {
            if (strongBox) {
                Log.w(
                    TAG,
                    "AES StrongBox generation failed, retrying TEE: ${ProbeResult.sanitize(error)}",
                )
                try {
                    keyStore.deleteEntry(alias)
                } catch (cleanupError: Throwable) {
                    Log.w(
                        TAG,
                        "AES key cleanup failed: ${ProbeResult.sanitize(cleanupError)}",
                    )
                }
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
        try {
            if (keyStore.containsAlias(alias)) keyStore.deleteEntry(alias)
        } catch (error: Throwable) {
            Log.w(TAG, "AES key cleanup failed: ${ProbeResult.sanitize(error)}")
        }
    }

    fun secureHardware(): Boolean? = keyInfo()?.let { it.first }

    fun strongBoxBacked(): Boolean? = keyInfo()?.let { it.second }

    private fun keyInfo(): Pair<Boolean, Boolean>? {
        if (Build.VERSION.SDK_INT < 31) return null
        return try {
            val secret = keyStore.getKey(alias, null) as SecretKey
            val info =
                KeyFactory
                    .getInstance(secret.algorithm, ANDROID_KEYSTORE)
                    .getKeySpec(secret, KeyInfo::class.java)
            val strongBox = info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
            val secure =
                strongBox ||
                    info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT
            secure to strongBox
        } catch (error: Throwable) {
            Log.w(TAG, "AES KeyInfo unavailable: ${ProbeResult.sanitize(error)}")
            null
        }
    }

    private fun supportsStrongBox(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P

    private companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val FORMAT_VERSION = 1
        const val TAG = "DeviceKey"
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

enum class ProbeStage {
    GENERATE,
    LOAD_ENTRY,
    EXTRACT_PUBLIC_KEY,
    SIGN,
    VERIFY,
}

data class ProbeResult(
    val supported: Boolean,
    val stage: ProbeStage,
    val reason: String?,
    val secureHardware: Boolean?,
    val kind: SignerKind,
    val strongBox: Boolean? = null,
    val variant: String? = null,
    val signer: KeystoreEd25519Signer? = null,
) {
    fun summary(): String =
        "supported=$supported stage=$stage reason=${reason ?: "-"} " +
            "secureHardware=$secureHardware kind=$kind strongBox=$strongBox variant=$variant"

    companion object {
        private val SENSITIVE_MESSAGE =
            Regex(
                "(?i)(BEGIN [A-Z ]*PRIVATE KEY|[0-9a-f]{32,}|[A-Za-z0-9_-]{40,}|\\bseed\\b|\\bprivateKey\\b|signature)",
            )

        fun sanitize(error: Throwable): String {
            val raw =
                error.message
                    ?.replace('\n', ' ')
                    ?.trim()
                    .orEmpty()
            val safe =
                if (raw.isEmpty()) {
                    ""
                } else if (SENSITIVE_MESSAGE.containsMatchIn(raw)) {
                    "[redacted]"
                } else {
                    raw.take(160)
                }
            return "${error.javaClass.simpleName}: $safe"
        }

        fun failure(
            stage: ProbeStage,
            error: Throwable,
            secureHardware: Boolean? = null,
            strongBox: Boolean? = null,
            variant: String? = null,
        ): ProbeResult =
            ProbeResult(
                supported = false,
                stage = stage,
                reason = sanitize(error),
                secureHardware = secureHardware,
                kind = SignerKind.HARDWARE,
                strongBox = strongBox,
                variant = variant,
            )
    }
}

class KeystoreEd25519Signer private constructor(
    override val keyId: String,
    private val privateKey: PrivateKey,
    private val publicKeyRaw: ByteArray,
    private val secureHardwareFlag: Boolean?,
    private val strongBoxFlag: Boolean?,
    private val signatureAlgorithm: String,
) : DeviceKeySigner {
    override val kind: SignerKind = SignerKind.HARDWARE

    override fun publicKeyRaw(): ByteArray = publicKeyRaw.copyOf()

    override fun sign(message: ByteArray): ByteArray {
        val signature =
            try {
                Signature.getInstance(signatureAlgorithm).run {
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

    fun strongBoxBacked(): Boolean? = strongBoxFlag

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TAG = "DeviceKey"
        private val SIGNATURE_ALGORITHMS = listOf("Ed25519", "EdDSA", "NONEwithEdDSA")
        private val VARIANTS =
            listOf(
                GeneratorVariant("Ed25519", null),
                GeneratorVariant("EC", "ed25519"),
            )
        private val PROBE_MESSAGE = "tokojojo-key-probe".toByteArray()

        fun probe(
            context: android.content.Context,
            keyId: String,
        ): ProbeResult {
            if (Build.VERSION.SDK_INT < 33) {
                val result =
                    ProbeResult.failure(
                        ProbeStage.GENERATE,
                        UnsupportedOperationException("SDK_INT=${Build.VERSION.SDK_INT}"),
                    )
                log(result)
                return result
            }
            delete(context, keyId)
            val attempts = mutableListOf<String>()
            var last = ProbeResult.failure(ProbeStage.GENERATE, IllegalStateException("No variant"))
            for (variant in VARIANTS) {
                for (strongBox in strongBoxAttempts()) {
                    delete(context, keyId)
                    val result =
                        attemptGenerate(
                            context = context,
                            keyId = keyId,
                            variant = variant,
                            strongBox = strongBox,
                        )
                    if (result.supported) {
                        log(result)
                        return result
                    }
                    attempts +=
                        "${variant.label}/${if (strongBox) "strongbox" else "tee"}: " +
                        "${result.stage}: ${result.reason}"
                    last = result
                }
            }
            delete(context, keyId)
            val finalResult =
                last.copy(
                    reason = attempts.joinToString("; "),
                )
            log(finalResult)
            return finalResult
        }

        fun loadProbe(
            context: android.content.Context,
            keyId: String,
            expectedPublicKey: ByteArray,
        ): ProbeResult {
            if (Build.VERSION.SDK_INT < 33) {
                val result =
                    ProbeResult.failure(
                        ProbeStage.LOAD_ENTRY,
                        UnsupportedOperationException("SDK_INT=${Build.VERSION.SDK_INT}"),
                    )
                log(result)
                return result
            }
            val result =
                attemptExisting(
                    context = context,
                    keyId = keyId,
                    expectedPublicKey = expectedPublicKey,
                )
            log(result)
            return result
        }

        fun create(
            context: android.content.Context,
            keyId: String,
        ): KeystoreEd25519Signer? = probe(context, keyId).signer

        fun load(
            context: android.content.Context,
            keyId: String,
            expectedPublicKey: ByteArray,
        ): KeystoreEd25519Signer? = loadProbe(context, keyId, expectedPublicKey).signer

        fun delete(
            context: android.content.Context,
            keyId: String,
        ) {
            try {
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                if (keyStore.containsAlias(keyId)) keyStore.deleteEntry(keyId)
            } catch (error: Throwable) {
                Log.w(TAG, "Keystore cleanup failed: ${ProbeResult.sanitize(error)}")
            }
        }

        private fun attemptGenerate(
            context: android.content.Context,
            keyId: String,
            variant: GeneratorVariant,
            strongBox: Boolean,
        ): ProbeResult {
            val keyPair =
                try {
                    generate(keyId, variant, strongBox)
                } catch (error: Throwable) {
                    delete(context, keyId)
                    return ProbeResult.failure(
                        ProbeStage.GENERATE,
                        error,
                        strongBox = strongBox,
                        variant = variant.label,
                    )
                }
            return evaluateEntry(
                keyId = keyId,
                keyPair = keyPair,
                expectedPublicKey = null,
                strongBox = strongBox,
                variant = variant.label,
            )
        }

        private fun attemptExisting(
            context: android.content.Context,
            keyId: String,
            expectedPublicKey: ByteArray,
        ): ProbeResult {
            val entry =
                try {
                    loadEntry(keyId)
                } catch (error: Throwable) {
                    return ProbeResult.failure(ProbeStage.LOAD_ENTRY, error)
                } ?: return ProbeResult.failure(
                    ProbeStage.LOAD_ENTRY,
                    IllegalStateException("PrivateKeyEntry missing"),
                )
            val raw =
                try {
                    SpkiEd25519.extractRawPublicKey(entry.certificate.publicKey.encoded)
                } catch (error: Throwable) {
                    return ProbeResult.failure(ProbeStage.EXTRACT_PUBLIC_KEY, error)
                }
            if (!raw.contentEquals(expectedPublicKey)) {
                return ProbeResult.failure(
                    ProbeStage.EXTRACT_PUBLIC_KEY,
                    IllegalStateException("Public key mismatch"),
                )
            }
            val keyInfo = keyInfo(entry.privateKey)
            return evaluateEntry(
                keyId = keyId,
                entry = entry,
                raw = raw,
                expectedPublicKey = expectedPublicKey,
                strongBox = keyInfo.second,
                variant = "existing",
            )
        }

        private fun evaluateEntry(
            keyId: String,
            keyPair: java.security.KeyPair,
            expectedPublicKey: ByteArray?,
            strongBox: Boolean?,
            variant: String,
        ): ProbeResult {
            val entry =
                try {
                    loadEntry(keyId)
                } catch (error: Throwable) {
                    return ProbeResult.failure(
                        ProbeStage.LOAD_ENTRY,
                        error,
                        strongBox = strongBox,
                        variant = variant,
                    )
                } ?: return ProbeResult.failure(
                    ProbeStage.LOAD_ENTRY,
                    IllegalStateException("PrivateKeyEntry missing"),
                    strongBox = strongBox,
                    variant = variant,
                )
            return evaluateEntry(
                keyId = keyId,
                entry = entry,
                raw =
                    try {
                        SpkiEd25519.extractRawPublicKey(entry.certificate.publicKey.encoded)
                    } catch (error: Throwable) {
                        return ProbeResult.failure(
                            ProbeStage.EXTRACT_PUBLIC_KEY,
                            error,
                            strongBox = strongBox,
                            variant = variant,
                        )
                    },
                expectedPublicKey = expectedPublicKey,
                strongBox = strongBox,
                variant = variant,
            )
        }

        private fun evaluateEntry(
            keyId: String,
            entry: KeyStore.PrivateKeyEntry,
            raw: ByteArray,
            expectedPublicKey: ByteArray?,
            strongBox: Boolean?,
            variant: String,
        ): ProbeResult {
            if (expectedPublicKey != null && !raw.contentEquals(expectedPublicKey)) {
                return ProbeResult.failure(
                    ProbeStage.EXTRACT_PUBLIC_KEY,
                    IllegalStateException("Public key mismatch"),
                    strongBox = strongBox,
                    variant = variant,
                )
            }
            val keyInfo = keyInfo(entry.privateKey)
            var last: ProbeResult? = null
            for (algorithm in SIGNATURE_ALGORITHMS) {
                val signer =
                    KeystoreEd25519Signer(
                        keyId = keyId,
                        privateKey = entry.privateKey,
                        publicKeyRaw = raw,
                        secureHardwareFlag = keyInfo.first,
                        strongBoxFlag = keyInfo.second,
                        signatureAlgorithm = algorithm,
                    )
                val signature =
                    try {
                        signer.sign(PROBE_MESSAGE)
                    } catch (error: Throwable) {
                        last =
                            ProbeResult.failure(
                                ProbeStage.SIGN,
                                error,
                                secureHardware = keyInfo.first,
                                strongBox = strongBox,
                                variant = variant,
                            )
                        continue
                    }
                if (!Ed25519Keys.verify(raw, PROBE_MESSAGE, signature)) {
                    last =
                        ProbeResult.failure(
                            ProbeStage.VERIFY,
                            IllegalStateException("Signature verification returned false"),
                            secureHardware = keyInfo.first,
                            strongBox = strongBox,
                            variant = variant,
                        )
                    continue
                }
                return ProbeResult(
                    supported = true,
                    stage = ProbeStage.VERIFY,
                    reason = null,
                    secureHardware = keyInfo.first,
                    kind = SignerKind.HARDWARE,
                    strongBox = keyInfo.second,
                    variant = "$variant/${if (strongBox == true) "strongbox" else "tee"}/$algorithm",
                    signer = signer,
                )
            }
            return last ?: ProbeResult.failure(
                ProbeStage.SIGN,
                IllegalStateException("No signature algorithm"),
                secureHardware = keyInfo.first,
                strongBox = strongBox,
                variant = variant,
            )
        }

        private fun generate(
            alias: String,
            variant: GeneratorVariant,
            strongBox: Boolean,
        ): java.security.KeyPair {
            val generator = KeyPairGenerator.getInstance(variant.algorithm, ANDROID_KEYSTORE)
            val builder =
                KeyGenParameterSpec
                    .Builder(
                        alias,
                        KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
                    ).setDigests(KeyProperties.DIGEST_NONE)
            variant.curve?.let {
                builder.setAlgorithmParameterSpec(ECGenParameterSpec(it))
            }
            if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                builder.setIsStrongBoxBacked(true)
            }
            generator.initialize(builder.build())
            return generator.generateKeyPair()
        }

        private fun loadEntry(keyId: String): KeyStore.PrivateKeyEntry? {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            return keyStore.getEntry(keyId, null) as? KeyStore.PrivateKeyEntry
        }

        private fun keyInfo(privateKey: PrivateKey): Pair<Boolean?, Boolean?> {
            if (Build.VERSION.SDK_INT < 31) return null to null
            return try {
                val info =
                    KeyFactory
                        .getInstance("Ed25519", ANDROID_KEYSTORE)
                        .getKeySpec(privateKey, KeyInfo::class.java)
                val strongBox = info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
                val secure =
                    strongBox ||
                        info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT
                secure to strongBox
            } catch (error: Throwable) {
                Log.w(TAG, "KeyInfo unavailable: ${ProbeResult.sanitize(error)}")
                null to null
            }
        }

        private fun strongBoxAttempts(): List<Boolean> =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                listOf(true, false)
            } else {
                listOf(false)
            }

        private fun log(result: ProbeResult) {
            Log.i(TAG, "Ed25519 probe ${result.summary()}")
        }

        private data class GeneratorVariant(
            val algorithm: String,
            val curve: String?,
        ) {
            val label: String = if (curve == null) algorithm else "$algorithm:$curve"
        }
    }
}

internal fun randomKeyId(): String = Ed25519Keys.base64Url(ByteArray(18).also { SecureRandom().nextBytes(it) })
