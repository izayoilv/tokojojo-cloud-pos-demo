package dev.hasino.tokojojo.stock.auth

data class DeviceKeyHandle(
    val deviceId: String?,
    val keyId: String,
    val signer: DeviceKeySigner,
)

interface DeviceKeyManager {
    fun currentKey(): DeviceKeyHandle?

    fun ensureKey(): DeviceKeyHandle

    fun markEnrolled(deviceId: String)

    fun clear()
}
