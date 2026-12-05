package dev.hasino.tokojojo.stock.auth

import android.security.keystore.KeyPermanentlyInvalidatedException
import java.io.FileNotFoundException
import java.security.UnrecoverableKeyException
import java.util.logging.Logger
import javax.crypto.AEADBadTagException

private val WRAPPED_LOGGER = Logger.getLogger("DeviceKey")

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
                    if (seed.size != Ed25519Keys.SEED_BYTES) {
                        throw DeviceKeyLostException(
                            IllegalArgumentException("Invalid wrapped seed length"),
                        )
                    }
                    val signature = Ed25519Keys.sign(seed, message)
                    if (signature.size != Ed25519Keys.SIGNATURE_BYTES) {
                        throw DeviceKeyLostException(
                            IllegalArgumentException("Invalid signature length"),
                        )
                    }
                    signature
                } finally {
                    seed.fill(0)
                }
            }
        } catch (error: DeviceKeyLostException) {
            WRAPPED_LOGGER.warning("Device key lost classes=${exceptionClassChain(error)}")
            throw error
        } catch (error: AEADBadTagException) {
            WRAPPED_LOGGER.warning("Device key lost classes=${exceptionClassChain(error)}")
            throw DeviceKeyLostException(error)
        } catch (error: FileNotFoundException) {
            WRAPPED_LOGGER.warning("Device key lost classes=${exceptionClassChain(error)}")
            throw DeviceKeyLostException(error)
        } catch (error: KeyPermanentlyInvalidatedException) {
            WRAPPED_LOGGER.warning("Device key lost classes=${exceptionClassChain(error)}")
            throw DeviceKeyLostException(error)
        } catch (error: UnrecoverableKeyException) {
            WRAPPED_LOGGER.warning("Device key lost classes=${exceptionClassChain(error)}")
            throw DeviceKeyLostException(error)
        } catch (error: DeviceKeySigningException) {
            throw error
        } catch (error: Throwable) {
            WRAPPED_LOGGER.warning("Device key signing failed classes=${exceptionClassChain(error)}")
            throw DeviceKeySigningException(error)
        }
}
