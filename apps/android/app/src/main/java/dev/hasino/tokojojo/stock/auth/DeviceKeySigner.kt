package dev.hasino.tokojojo.stock.auth

enum class SignerKind {
    HARDWARE,
    KEYSTORE_UNVERIFIED,
    SOFTWARE_WRAPPED,
}

interface DeviceKeySigner {
    val keyId: String
    val kind: SignerKind

    fun publicKeyRaw(): ByteArray

    fun sign(message: ByteArray): ByteArray
}

class DeviceKeyLostException(
    cause: Throwable? = null,
) : Exception("Device key is no longer usable", cause)
