package dev.hasino.tokojojo.stock.auth

data class StoredTokens(
    val accessToken: String,
    val refreshToken: String,
)

interface TokenStore {
    fun load(): StoredTokens?

    fun save(tokens: StoredTokens)

    fun clear()
}
