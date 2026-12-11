package dev.hasino.tokojojo.stock.auth

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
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
import javax.crypto.SecretKeyFactory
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

    fun secureHardware(): Boolean? = keyInfo()?.insideSecureHardware

    fun isInsideSecureHardware(): Boolean? = secureHardware()

    fun strongBoxBacked(): Boolean? = keyInfo()?.strongBox

    fun securityLevelLabel(): String? = keyInfo()?.securityLevel

    private fun keyInfo(): AesKeyInfo? =
        try {
            val secret = keyStore.getKey(alias, null) as SecretKey
            val info =
                SecretKeyFactory
                    .getInstance(secret.algorithm, ANDROID_KEYSTORE)
                    .getKeySpec(secret, KeyInfo::class.java) as KeyInfo
            val level =
                if (Build.VERSION.SDK_INT >= 31) {
                    when (info.securityLevel) {
                        KeyProperties.SECURITY_LEVEL_STRONGBOX -> "STRONGBOX"
                        KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "TEE"
                        KeyProperties.SECURITY_LEVEL_SOFTWARE -> "SOFTWARE"
                        else -> "UNKNOWN"
                    }
                } else {
                    null
                }
            AesKeyInfo(
                insideSecureHardware = info.isInsideSecureHardware(),
                strongBox = level == "STRONGBOX",
                securityLevel = level,
            )
        } catch (error: Throwable) {
            Log.w(TAG, "AES KeyInfo unavailable: ${ProbeResult.sanitize(error)}")
            null
        }

    private data class AesKeyInfo(
        val insideSecureHardware: Boolean?,
        val strongBox: Boolean?,
        val securityLevel: String?,
    )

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
    storageDir: File = File(context.filesDir, "auth"),
    aliasPrefix: String = "",
) : TokenStore {
    private val file = File(storageDir, "tokens.bin")
    private val cipher = KeystoreAesGcm("${aliasPrefix}tokojojo-auth-tokens")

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
    val kind: SignerKind?,
    val strongBox: Boolean? = null,
    val variant: String? = null,
    val signer: KeystoreEd25519Signer? = null,
    val cause: Throwable? = null,
) {
    fun summary(): String =
        "supported=$supported stage=$stage reason=${reason ?: "-"} " +
            "secureHardware=${secureHardware ?: "unknown"} " +
            "kind=${kind ?: "NONE"} strongBox=${strongBox ?: "unknown"} " +
            "variant=${variant ?: "none"}"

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
                kind = null,
                strongBox = strongBox,
                variant = variant,
                cause = error,
            )
    }
}

internal interface KeystoreProbeBackend {
    fun delete(alias: String)

    fun create(
        alias: String,
        algorithm: String,
        curve: String?,
        strongBox: Boolean,
    )

    fun loadPrivateKey(alias: String): PrivateKey?

    fun loadPublicKey(alias: String): java.security.PublicKey?

    fun keyInfo(privateKey: PrivateKey): Pair<Boolean?, Boolean?>

    fun sign(
        privateKey: PrivateKey,
        algorithm: String,
        message: ByteArray,
    ): ByteArray
}

class KeystoreEd25519Signer private constructor(
    override val keyId: String,
    private val privateKey: PrivateKey,
    private val publicKeyRaw: ByteArray,
    private val secureHardwareFlag: Boolean?,
    private val strongBoxFlag: Boolean?,
    private val signatureAlgorithm: String,
) : DeviceKeySigner {
    override val kind: SignerKind = signerKindFor(secureHardwareFlag)

    override fun publicKeyRaw(): ByteArray = publicKeyRaw.copyOf()

    override fun sign(message: ByteArray): ByteArray {
        val aliasPresent =
            try {
                KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }.containsAlias(keyId)
            } catch (error: Throwable) {
                Log.w(TAG, "Keystore alias check failed classes=${exceptionClassChain(error)}")
                throw DeviceKeySigningException(error)
            }
        if (!aliasPresent) {
            Log.w(TAG, "Keystore alias missing classes=IllegalStateException")
            throw DeviceKeyLostException(IllegalStateException("Alias missing"))
        }
        val signature =
            try {
                platformSign(privateKey, signatureAlgorithm, message)
            } catch (error: Throwable) {
                if (isProvenSigningLoss(error)) {
                    Log.w(TAG, "Device key lost classes=${exceptionClassChain(error)}")
                    throw DeviceKeyLostException(error)
                }
                Log.w(TAG, "Device key signing failed classes=${exceptionClassChain(error)}")
                throw DeviceKeySigningException(error)
            }
        if (signature.size != Ed25519Keys.SIGNATURE_BYTES) {
            Log.w(TAG, "Device key lost classes=IllegalArgumentException")
            throw DeviceKeyLostException(IllegalArgumentException("Invalid signature length"))
        }
        return signature
    }

    fun secureHardware(): Boolean? = secureHardwareFlag

    fun strongBoxBacked(): Boolean? = strongBoxFlag

    companion object {
        internal fun isProvenSigningLoss(error: Throwable): Boolean =
            generateSequence(error) { it.cause }.any { cause ->
                cause is KeyPermanentlyInvalidatedException || cause is UnrecoverableKeyException
            }

        internal fun platformSign(
            privateKey: PrivateKey,
            algorithm: String,
            message: ByteArray,
        ): ByteArray =
            Signature.getInstance(algorithm).run {
                initSign(privateKey)
                update(message)
                sign()
            }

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
            val result = probeWithBackend(AndroidProbeBackend(context), keyId)
            log(result)
            return result
        }

        internal fun probeWithBackend(
            backend: KeystoreProbeBackend,
            keyId: String,
        ): ProbeResult {
            backend.delete(keyId)
            val attempts = mutableListOf<String>()
            var last = ProbeResult.failure(ProbeStage.GENERATE, IllegalStateException("No variant"))
            for (variant in VARIANTS) {
                for (strongBox in strongBoxAttempts()) {
                    backend.delete(keyId)
                    val result =
                        attemptGenerate(
                            backend = backend,
                            keyId = keyId,
                            variant = variant,
                            strongBox = strongBox,
                        )
                    if (result.supported) {
                        return result
                    }
                    attempts +=
                        "${variant.label}/${if (strongBox) "strongbox" else "tee"}: " +
                        "${result.stage}: ${result.reason}"
                    last = result
                }
            }
            backend.delete(keyId)
            return last.copy(reason = attempts.joinToString("; "))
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
                loadProbeWithBackend(
                    backend = AndroidProbeBackend(context),
                    keyId = keyId,
                    expectedPublicKey = expectedPublicKey,
                )
            log(result)
            return result
        }

        internal fun loadProbeWithBackend(
            backend: KeystoreProbeBackend,
            keyId: String,
            expectedPublicKey: ByteArray,
        ): ProbeResult =
            attemptExisting(
                backend = backend,
                keyId = keyId,
                expectedPublicKey = expectedPublicKey,
            )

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
            backend: KeystoreProbeBackend,
            keyId: String,
            variant: GeneratorVariant,
            strongBox: Boolean,
        ): ProbeResult {
            try {
                backend.create(keyId, variant.algorithm, variant.curve, strongBox)
            } catch (error: Throwable) {
                backend.delete(keyId)
                return ProbeResult.failure(
                    ProbeStage.GENERATE,
                    error,
                    strongBox = strongBox,
                    variant = variant.label,
                )
            }
            return evaluateEntry(
                backend = backend,
                keyId = keyId,
                expectedPublicKey = null,
                strongBox = strongBox,
                variant = variant.label,
            )
        }

        private fun attemptExisting(
            backend: KeystoreProbeBackend,
            keyId: String,
            expectedPublicKey: ByteArray,
        ): ProbeResult {
            val privateKey =
                try {
                    backend.loadPrivateKey(keyId)
                } catch (error: Throwable) {
                    return ProbeResult.failure(ProbeStage.LOAD_ENTRY, error)
                } ?: return ProbeResult.failure(
                    ProbeStage.LOAD_ENTRY,
                    IllegalStateException("Private key missing"),
                )
            val publicKey =
                try {
                    backend.loadPublicKey(keyId)
                } catch (error: Throwable) {
                    return ProbeResult.failure(ProbeStage.LOAD_ENTRY, error)
                } ?: return ProbeResult.failure(
                    ProbeStage.LOAD_ENTRY,
                    IllegalStateException("Public key missing"),
                )
            val raw =
                try {
                    extractRawPublicKey(publicKey.encoded)
                } catch (error: Throwable) {
                    return ProbeResult.failure(ProbeStage.EXTRACT_PUBLIC_KEY, error)
                }
            if (!raw.contentEquals(expectedPublicKey)) {
                return ProbeResult.failure(
                    ProbeStage.EXTRACT_PUBLIC_KEY,
                    IllegalStateException("Public key mismatch"),
                )
            }
            val keyInfo = backend.keyInfo(privateKey)
            return evaluateEntry(
                backend = backend,
                keyId = keyId,
                privateKey = privateKey,
                raw = raw,
                expectedPublicKey = expectedPublicKey,
                strongBox = keyInfo.second,
                variant = "existing",
            )
        }

        private fun evaluateEntry(
            backend: KeystoreProbeBackend,
            keyId: String,
            expectedPublicKey: ByteArray?,
            strongBox: Boolean?,
            variant: String,
        ): ProbeResult {
            val privateKey =
                try {
                    backend.loadPrivateKey(keyId)
                } catch (error: Throwable) {
                    return ProbeResult.failure(
                        ProbeStage.LOAD_ENTRY,
                        error,
                        strongBox = strongBox,
                        variant = variant,
                    )
                } ?: return ProbeResult.failure(
                    ProbeStage.LOAD_ENTRY,
                    IllegalStateException("Private key missing"),
                    strongBox = strongBox,
                    variant = variant,
                )
            val publicKey =
                try {
                    backend.loadPublicKey(keyId)
                } catch (error: Throwable) {
                    return ProbeResult.failure(
                        ProbeStage.LOAD_ENTRY,
                        error,
                        strongBox = strongBox,
                        variant = variant,
                    )
                } ?: return ProbeResult.failure(
                    ProbeStage.LOAD_ENTRY,
                    IllegalStateException("Public key missing"),
                    strongBox = strongBox,
                    variant = variant,
                )
            val raw =
                try {
                    extractRawPublicKey(publicKey.encoded)
                } catch (error: Throwable) {
                    return ProbeResult.failure(
                        ProbeStage.EXTRACT_PUBLIC_KEY,
                        error,
                        strongBox = strongBox,
                        variant = variant,
                    )
                }
            return evaluateEntry(
                backend = backend,
                keyId = keyId,
                privateKey = privateKey,
                raw = raw,
                expectedPublicKey = expectedPublicKey,
                strongBox = strongBox,
                variant = variant,
            )
        }

        private fun evaluateEntry(
            backend: KeystoreProbeBackend,
            keyId: String,
            privateKey: PrivateKey,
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
            val keyInfo = backend.keyInfo(privateKey)
            var last: ProbeResult? = null
            for (algorithm in SIGNATURE_ALGORITHMS) {
                val signer =
                    KeystoreEd25519Signer(
                        keyId = keyId,
                        privateKey = privateKey,
                        publicKeyRaw = raw,
                        secureHardwareFlag = keyInfo.first,
                        strongBoxFlag = keyInfo.second,
                        signatureAlgorithm = algorithm,
                    )
                val signature =
                    try {
                        backend.sign(privateKey, algorithm, PROBE_MESSAGE)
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
                    kind = signer.kind,
                    strongBox = keyInfo.second,
                    variant =
                        "$variant/${if (strongBox == true) "strongbox" else "non-strongbox"}/$algorithm",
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

        private fun extractRawPublicKey(encoded: ByteArray): ByteArray = SpkiEd25519.extractRawPublicKey(encoded)

        private fun keyInfo(privateKey: PrivateKey): Pair<Boolean?, Boolean?> {
            val algorithms = listOf("EC", privateKey.algorithm).distinct()
            for (algorithm in algorithms) {
                try {
                    val info =
                        KeyFactory
                            .getInstance(algorithm, ANDROID_KEYSTORE)
                            .getKeySpec(privateKey, KeyInfo::class.java)
                    val secure = info.isInsideSecureHardware()
                    val level =
                        if (Build.VERSION.SDK_INT >= 31) {
                            when (info.securityLevel) {
                                KeyProperties.SECURITY_LEVEL_STRONGBOX -> "STRONGBOX"
                                KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT -> "TEE"
                                KeyProperties.SECURITY_LEVEL_SOFTWARE -> "SOFTWARE"
                                else -> "UNKNOWN"
                            }
                        } else {
                            "unknown"
                        }
                    val strongBox =
                        if (Build.VERSION.SDK_INT >= 31) {
                            info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX
                        } else {
                            null
                        }
                    Log.i(
                        TAG,
                        "Ed25519 KeyInfo algorithm=$algorithm securityLevel=$level " +
                            "secure=$secure strongBox=${strongBox ?: "unknown"}",
                    )
                    return secure to strongBox
                } catch (error: Throwable) {
                    Log.w(
                        TAG,
                        "Ed25519 KeyInfo algorithm=$algorithm unavailable: " +
                            ProbeResult.sanitize(error),
                    )
                }
            }
            return null to null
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

        private class AndroidProbeBackend(
            private val context: android.content.Context,
        ) : KeystoreProbeBackend {
            override fun delete(alias: String) {
                this@Companion.delete(context, alias)
            }

            override fun create(
                alias: String,
                algorithm: String,
                curve: String?,
                strongBox: Boolean,
            ) {
                val generator = KeyPairGenerator.getInstance(algorithm, ANDROID_KEYSTORE)
                val builder =
                    KeyGenParameterSpec
                        .Builder(
                            alias,
                            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
                        ).setDigests(KeyProperties.DIGEST_NONE)
                curve?.let { builder.setAlgorithmParameterSpec(ECGenParameterSpec(it)) }
                if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    builder.setIsStrongBoxBacked(true)
                }
                generator.initialize(builder.build())
                generator.generateKeyPair()
            }

            override fun loadPrivateKey(alias: String): PrivateKey? {
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                return keyStore.getKey(alias, null) as? PrivateKey
            }

            override fun loadPublicKey(alias: String): java.security.PublicKey? {
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                return keyStore.getCertificate(alias)?.publicKey
            }

            override fun keyInfo(privateKey: PrivateKey): Pair<Boolean?, Boolean?> = this@Companion.keyInfo(privateKey)

            override fun sign(
                privateKey: PrivateKey,
                algorithm: String,
                message: ByteArray,
            ): ByteArray = platformSign(privateKey, algorithm, message)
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
