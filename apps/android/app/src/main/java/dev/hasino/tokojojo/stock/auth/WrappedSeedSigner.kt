package dev.hasino.tokojojo.stock.auth

fun interface SeedVault {
    /**
     * Returns a decrypted seed for the duration of [use]. Implementations must
     * zero the returned array when this call returns.
     */
    fun useSeed(use: (ByteArray) -> ByteArray): ByteArray
}

class WrappedSeedSigner(
    override val keyId: String,
    private val publicKey: ByteArray,
    private val vault: SeedVault,
) : DeviceKeySigner {
    override val kind: SignerKind = SignerKind.SOFTWARE_WRAPPED

    init {
        require(publicKey.size == Ed25519Keys.PUBLIC_KEY_BYTES) {
            "Ed25519 public key must be 32 bytes"
        }
    }

    override fun publicKeyRaw(): ByteArray = publicKey.copyOf()

    override fun sign(message: ByteArray): ByteArray =
        try {
            vault.useSeed { seed ->
                try {
                    require(seed.size == Ed25519Keys.SEED_BYTES) { "Invalid wrapped seed" }
                    Ed25519Keys.sign(seed, message).also { signature ->
                        require(signature.size == Ed25519Keys.SIGNATURE_BYTES) {
                            "Invalid Ed25519 signature"
                        }
                    }
                } finally {
                    seed.fill(0)
                }
            }
        } catch (error: DeviceKeyLostException) {
            throw error
        } catch (error: Throwable) {
            throw DeviceKeyLostException(error)
        }
}
