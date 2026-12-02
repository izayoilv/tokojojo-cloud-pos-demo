package dev.hasino.tokojojo.stock.auth

import com.apollographql.apollo.ApolloClient
import com.apollographql.apollo.api.http.HttpHeader
import dev.hasino.tokojojo.stock.graphql.DeviceQuery
import dev.hasino.tokojojo.stock.graphql.EnrollDeviceMutation
import dev.hasino.tokojojo.stock.graphql.LoginMutation
import dev.hasino.tokojojo.stock.graphql.LogoutMutation
import dev.hasino.tokojojo.stock.graphql.MeQuery
import dev.hasino.tokojojo.stock.graphql.RefreshMutation
import dev.hasino.tokojojo.stock.graphql.fragment.AuthFields
import dev.hasino.tokojojo.stock.graphql.fragment.DeviceFields
import dev.hasino.tokojojo.stock.graphql.fragment.UserFields
import dev.hasino.tokojojo.stock.graphql.type.DevicePlatform
import dev.hasino.tokojojo.stock.graphql.type.EnrollDeviceInput
import dev.hasino.tokojojo.stock.graphql.type.LoginInput
import dev.hasino.tokojojo.stock.graphql.type.RefreshInput

data class NativeAuthPayload(
    val user: AuthUser,
    val device: AuthDevice?,
    val tokens: AuthTokens?,
    val serverTime: String,
    val keySet: List<AuthKey>,
)

interface NativeAuthApi {
    suspend fun enrollDevice(
        username: String,
        password: String,
        deviceName: String,
        keyId: String,
        publicKey: String,
    ): NativeAuthPayload

    suspend fun login(
        username: String,
        password: String,
        deviceId: String,
        keyId: String,
        signer: DeviceKeySigner,
    ): NativeAuthPayload

    suspend fun refresh(
        refreshToken: String,
        deviceId: String,
        keyId: String,
        signer: DeviceKeySigner,
    ): NativeAuthPayload

    suspend fun logout(
        accessToken: String,
        deviceId: String,
        keyId: String,
    )

    suspend fun me(
        accessToken: String,
        deviceId: String,
        keyId: String,
    ): AuthUser

    suspend fun device(
        accessToken: String,
        deviceId: String,
        keyId: String,
        queryDeviceId: String,
    ): AuthDevice?
}

class ApolloNativeAuthApi(
    private val apollo: ApolloClient,
    private val signer: NativeRequestSigner,
) : NativeAuthApi {
    override suspend fun enrollDevice(
        username: String,
        password: String,
        deviceName: String,
        keyId: String,
        publicKey: String,
    ): NativeAuthPayload {
        val response =
            apollo
                .mutation(
                    EnrollDeviceMutation(
                        EnrollDeviceInput(
                            username = username,
                            password = password,
                            name = deviceName,
                            platform = DevicePlatform.ANDROID,
                            keyId = keyId,
                            publicKey = publicKey,
                        ),
                    ),
                ).httpHeaders(signer.unsignedHeaders(null, null).toHeaders())
                .execute()
        response.throwIfFailed()
        return response
            .requireData()
            .enrollDevice.authFields
            .toPayload()
    }

    override suspend fun login(
        username: String,
        password: String,
        deviceId: String,
        keyId: String,
        signer: DeviceKeySigner,
    ): NativeAuthPayload {
        val headers =
            this.signer.signedHeaders(
                operation = DeviceOperation.LOGIN,
                deviceId = deviceId,
                keyId = keyId,
                signer = signer,
                payload = username,
            )
        val response =
            apollo
                .mutation(LoginMutation(LoginInput(username, password)))
                .httpHeaders(headers.toHeaders())
                .execute()
        response.throwIfFailed()
        return response
            .requireData()
            .login.authFields
            .toPayload()
    }

    override suspend fun refresh(
        refreshToken: String,
        deviceId: String,
        keyId: String,
        signer: DeviceKeySigner,
    ): NativeAuthPayload {
        val headers =
            this.signer.signedHeaders(
                operation = DeviceOperation.REFRESH,
                deviceId = deviceId,
                keyId = keyId,
                signer = signer,
                payload = refreshToken,
            )
        val response =
            apollo
                .mutation(RefreshMutation(RefreshInput(refreshToken)))
                .httpHeaders(headers.toHeaders())
                .execute()
        response.throwIfFailed()
        return response
            .requireData()
            .refresh.authFields
            .toPayload()
    }

    override suspend fun logout(
        accessToken: String,
        deviceId: String,
        keyId: String,
    ) {
        val response =
            apollo
                .mutation(LogoutMutation())
                .httpHeaders(signer.unsignedHeaders(deviceId, keyId, accessToken).toHeaders())
                .execute()
        response.throwIfFailed()
    }

    override suspend fun me(
        accessToken: String,
        deviceId: String,
        keyId: String,
    ): AuthUser {
        val response =
            apollo
                .query(MeQuery())
                .httpHeaders(signer.unsignedHeaders(deviceId, keyId, accessToken).toHeaders())
                .execute()
        response.throwIfFailed()
        return response
            .requireData()
            .me.userFields
            .toAuthUser()
    }

    override suspend fun device(
        accessToken: String,
        deviceId: String,
        keyId: String,
        queryDeviceId: String,
    ): AuthDevice? {
        val response =
            apollo
                .query(DeviceQuery(queryDeviceId))
                .httpHeaders(signer.unsignedHeaders(deviceId, keyId, accessToken).toHeaders())
                .execute()
        response.throwIfFailed()
        return response
            .requireData()
            .device
            ?.deviceFields
            ?.toAuthDevice()
    }

    private fun Map<String, String>.toHeaders(): List<HttpHeader> = map { (name, value) -> HttpHeader(name, value) }

    private fun <T : com.apollographql.apollo.api.Operation.Data> com.apollographql.apollo.api.ApolloResponse<T>.requireData(): T {
        throwIfFailed()
        return data ?: throw AppError.Unknown()
    }

    private fun com.apollographql.apollo.api.ApolloResponse<*>.throwIfFailed() {
        val firstError = errors?.firstOrNull()
        if (firstError != null) {
            val code = firstError.extensions?.get("code") as? String
            throw AppError.fromCode(code)
        }
        exception?.let { throw AppError.Unknown(cause = it) }
    }

    private fun AuthFields.toPayload(): NativeAuthPayload =
        NativeAuthPayload(
            user = user.userFields.toAuthUser(),
            device = device?.deviceFields?.toAuthDevice(),
            tokens =
                accessToken?.let { access ->
                    refreshToken?.let { refresh ->
                        AuthTokens(
                            accessToken = access,
                            refreshToken = refresh,
                            accessExpiresAt = accessExpiresAt,
                            refreshExpiresAt = refreshExpiresAt,
                        )
                    }
                },
            serverTime = serverTime,
            keySet =
                keySet.map { it.pasetoKeyFields }.map {
                    AuthKey(kid = it.kid, publicKey = it.publicKey, alg = it.alg)
                },
        )

    private fun UserFields.toAuthUser(): AuthUser = AuthUser(id = id, name = name, username = username, role = role.name)

    private fun DeviceFields.toAuthDevice(): AuthDevice = AuthDevice(id = id, name = name, status = status.name)
}
