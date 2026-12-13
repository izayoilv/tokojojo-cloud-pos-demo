package dev.hasino.tokojojo.stock.auth

import net.aholbrook.paseto.Purpose
import net.aholbrook.paseto.protocol.Version
import net.aholbrook.paseto.protocol.key.AsymmetricPublicKey
import net.aholbrook.paseto.protocol.key.KeyPair
import net.aholbrook.paseto.tokenService

class PasetoAccessTokenVerifier {
    fun verify(
        token: String,
        keys: List<AuthKey>,
    ): Boolean {
        if (!token.startsWith("v4.public.")) return false
        return keys.any { key ->
            if (key.alg != "Ed25519") {
                false
            } else {
                runCatching {
                    val raw = Ed25519Keys.base64UrlDecode(key.publicKey)
                    require(raw.size == Ed25519Keys.PUBLIC_KEY_BYTES)
                    val publicKey =
                        AsymmetricPublicKey.ofHex(
                            raw.joinToString("") { byte -> "%02x".format(byte) },
                            Version.V4,
                        )
                    val service =
                        tokenService(
                            version = Version.V4,
                            purpose =
                                Purpose.Public {
                                    KeyPair(secretKey = null, publicKey = publicKey)
                                },
                        ) {
                            rules {
                                // Signature/format only: the server owns expiry. An expired
                                // token is rejected by the API and triggers the refresh flow.
                                issuedInPast = null
                                notExpired = null
                            }
                        }
                    service.decode(token)
                    true
                }.getOrDefault(false)
            }
        }
    }
}
