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

class DeviceKeySigningException(
    cause: Throwable? = null,
) : Exception("Device key signing failed", cause)

internal fun exceptionClassChain(error: Throwable): String {
    val classes = mutableListOf<String>()
    var current: Throwable? = error
    val seen = mutableSetOf<Throwable>()
    while (current != null && seen.add(current) && classes.size < MAX_CAUSE_DEPTH) {
        classes += current.javaClass.simpleName
        current = current.cause
    }
    return classes.joinToString(" -> ")
}

private const val MAX_CAUSE_DEPTH = 6
