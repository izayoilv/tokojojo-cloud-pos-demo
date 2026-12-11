package dev.hasino.tokojojo.stock.auth

import android.content.Context
import android.os.Build
import com.apollographql.apollo.ApolloClient
import dev.hasino.tokojojo.stock.BuildConfig
import java.time.Clock

object AuthClientFactory {
    fun create(
        context: Context,
        baseUrl: String = BuildConfig.API_BASE_URL,
    ): AuthRepository {
        val apollo = createApollo(baseUrl)
        val nonceClient = HttpNonceClient(baseUrl)
        val requestSigner = NativeRequestSigner(nonceClient, Clock.systemUTC())
        return DefaultAuthRepository(
            api = ApolloNativeAuthApi(apollo, requestSigner),
            signer = requestSigner,
            keyManager = AndroidDeviceKeyManager(context.applicationContext),
            tokenStore = FileTokenStore(context.applicationContext),
            clock = Clock.systemUTC(),
            deviceName = {
                listOf(Build.MANUFACTURER, Build.MODEL)
                    .map(String::trim)
                    .filter(String::isNotEmpty)
                    .joinToString(" ")
                    .ifBlank { "Android" }
            },
        )
    }

    fun createApollo(baseUrl: String): ApolloClient =
        ApolloClient
            .Builder()
            .serverUrl("${baseUrl.trimEnd('/')}/graphql")
            .build()
}
