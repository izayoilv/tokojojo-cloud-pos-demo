package dev.hasino.tokojojo.stock.auth

import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.security.MessageDigest
import java.util.Base64

object Ed25519Keys {
    const val SEED_BYTES = 32
    const val PUBLIC_KEY_BYTES = 32
    const val SIGNATURE_BYTES = 64

    fun generateSeed(): ByteArray =
        ByteArray(SEED_BYTES).also { seed ->
            java.security.SecureRandom().nextBytes(seed)
        }

    fun publicKeyFromSeed(seed: ByteArray): ByteArray {
        require(seed.size == SEED_BYTES) { "Ed25519 seed must be 32 bytes" }
        val privateKey = Ed25519PrivateKeyParameters(seed, 0)
        return privateKey.generatePublicKey().encoded
    }

    fun sign(
        seed: ByteArray,
        message: ByteArray,
    ): ByteArray {
        require(seed.size == SEED_BYTES) { "Ed25519 seed must be 32 bytes" }
        val signer = Ed25519Signer()
        signer.init(true, Ed25519PrivateKeyParameters(seed, 0))
        signer.update(message, 0, message.size)
        return signer.generateSignature()
    }

    fun verify(
        publicKey: ByteArray,
        message: ByteArray,
        signature: ByteArray,
    ): Boolean {
        if (publicKey.size != PUBLIC_KEY_BYTES) return false
        if (signature.size != SIGNATURE_BYTES) return false
        return runCatching {
            val verifier = Ed25519Signer()
            verifier.init(false, Ed25519PublicKeyParameters(publicKey, 0))
            verifier.update(message, 0, message.size)
            verifier.verifySignature(signature)
        }.getOrDefault(false)
    }

    fun sha256Hex(value: String): String =
        MessageDigest
            .getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8))
            .joinToString("") { byte -> "%02x".format(byte) }

    fun base64Url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun base64UrlDecode(value: String): ByteArray = Base64.getUrlDecoder().decode(value)

    fun spkiFromRawPublicKey(raw: ByteArray): ByteArray {
        require(raw.size == PUBLIC_KEY_BYTES) { "Ed25519 public key must be 32 bytes" }
        return SpkiEd25519.PREFIX + raw
    }
}

object SpkiEd25519 {
    val PREFIX: ByteArray =
        byteArrayOf(
            0x30,
            0x2a,
            0x30,
            0x05,
            0x06,
            0x03,
            0x2b,
            0x65,
            0x70,
            0x03,
            0x21,
            0x00,
        )

    fun extractRawPublicKey(spki: ByteArray): ByteArray {
        require(spki.size == PREFIX.size + Ed25519Keys.PUBLIC_KEY_BYTES) {
            "Unsupported Ed25519 SPKI length"
        }
        require(spki.copyOfRange(0, PREFIX.size).contentEquals(PREFIX)) {
            "Unsupported Ed25519 SPKI prefix"
        }
        return spki.copyOfRange(PREFIX.size, spki.size)
    }
}
