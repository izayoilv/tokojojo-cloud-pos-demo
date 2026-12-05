package dev.hasino.tokojojo.stock.auth

enum class DeviceOperation(
    val wireName: String,
) {
    LOGIN("login"),
    REFRESH("refresh"),
    ROTATE_DEVICE_KEY("rotateDeviceKey"),
}

object SignatureBuilder {
    fun payloadHash(payload: String): String = Ed25519Keys.sha256Hex(payload)

    fun canonical(
        operation: DeviceOperation,
        deviceId: String,
        keyId: String,
        nonce: String,
        clientTime: String,
        payload: String,
    ): String =
        listOf(
            "v1",
            operation.wireName,
            deviceId,
            keyId,
            nonce,
            clientTime,
            payloadHash(payload),
        ).joinToString("\n")

    fun signatureHeader(
        signer: DeviceKeySigner,
        operation: DeviceOperation,
        deviceId: String,
        keyId: String,
        nonce: String,
        clientTime: String,
        payload: String,
    ): String {
        val canonical = canonical(operation, deviceId, keyId, nonce, clientTime, payload)
        val signature = signer.sign(canonical.toByteArray(Charsets.UTF_8))
        require(signature.size == Ed25519Keys.SIGNATURE_BYTES) {
            "Ed25519 signature must be 64 bytes"
        }
        return "v1:${Ed25519Keys.base64Url(signature)}"
    }
}
