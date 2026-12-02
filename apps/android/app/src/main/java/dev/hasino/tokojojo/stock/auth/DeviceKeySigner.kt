package dev.hasino.tokojojo.stock.auth

enum class SignerKind {
    HARDWARE,
    KEYSTORE_SOFTWARE,
    KEYSTORE_UNVERIFIED,
    SOFTWARE_WRAPPED,
}

interface DeviceKeySigner {
    val keyId: String
    val kind: SignerKind

    fun publicKeyRaw(): ByteArray

    fun sign(message: ByteArray): ByteArray
}

internal fun signerKindFor(secureHardware: Boolean?): SignerKind =
    when (secureHardware) {
        true -> SignerKind.HARDWARE
        false -> SignerKind.KEYSTORE_SOFTWARE
        null -> SignerKind.KEYSTORE_UNVERIFIED
    }

class DeviceKeyLostException(
    cause: Throwable? = null,
) : Exception("Device key is no longer usable", cause)
