package dev.hasino.tokojojo.stock.auth

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class DefaultAuthRepositoryTest {
    private fun repository(
        api: FakeNativeAuthApi = FakeNativeAuthApi(),
        keys: FakeDeviceKeyManager = FakeDeviceKeyManager(),
        tokens: FakeTokenStore = FakeTokenStore(),
        clock: MutableClock = MutableClock(),
        nonce: FakeNonceSource = FakeNonceSource(),
    ): DefaultAuthRepository =
        DefaultAuthRepository(
            api = api,
            signer = NativeRequestSigner(nonce, clock),
            keyManager = keys,
            tokenStore = tokens,
            clock = clock,
            deviceName = { "Test device" },
        )

    @Test
    fun `enrolls a new key and persists tokens on login`() =
        runTest {
            val keys = FakeDeviceKeyManager()
            val tokens = FakeTokenStore()
            val api = FakeNativeAuthApi()
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val result = repository.login("gudang", "password")

            assertTrue(result is AuthResult.Authenticated)
            assertEquals("device-1", keys.handle.deviceId)
            assertEquals(1, keys.markEnrolledCalls)
            assertEquals("access-fake", tokens.tokens?.accessToken)
            assertEquals("refresh-fake", tokens.tokens?.refreshToken)
        }

    @Test
    fun `pending device retries only on explicit login action`() =
        runTest {
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val tokens = FakeTokenStore()
            var approved = false
            val api =
                FakeNativeAuthApi(
                    loginHandler = { _, _, _, _, _ ->
                        if (!approved) pendingPayload() else authenticatedPayload()
                    },
                )
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val pending = repository.login("gudang", "password")
            assertTrue(pending is AuthResult.PendingApproval)
            assertNull(tokens.tokens)
            assertEquals(1, api.loginCalls)

            approved = true
            val authenticated = repository.retryPendingLogin("gudang", "password")
            assertTrue(authenticated is AuthResult.Authenticated)
            assertNotNull(tokens.tokens)
            assertEquals(2, api.loginCalls)
        }

    @Test
    fun `refresh is single-flight and persists the rotated token before release`() =
        runTest {
            val stored = StoredTokens("access-1", "refresh-1")
            val tokens = FakeTokenStore().apply { save(stored) }
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val gate = CompletableDeferred<Unit>()
            val api =
                FakeNativeAuthApi(
                    refreshHandler = { _, _, _, _ ->
                        gate.await()
                        authenticatedPayload(access = "access-2")
                    },
                )
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val first = async { repository.refresh("access-1") }
            runCurrent()
            val second = async { repository.refresh("access-1") }
            runCurrent()
            gate.complete(Unit)

            val firstResult = first.await()
            val secondResult = second.await()
            assertEquals(1, api.refreshCalls)
            assertTrue(firstResult is AuthResult.Authenticated)
            assertTrue(secondResult is AuthResult.Authenticated)
            assertEquals(
                "access-2",
                (firstResult as AuthResult.Authenticated).session.tokens.accessToken,
            )
            assertEquals("access-2", tokens.tokens?.accessToken)
        }

    @Test
    fun `device revoked wipes tokens`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val api = FakeNativeAuthApi(loginHandler = { _, _, _, _, _ -> throw AppError.DeviceRevoked })
            val repository = repository(api = api, keys = keys, tokens = tokens)

            assertEquals(AuthResult.DeviceRevoked, repository.login("gudang", "password"))
            assertNull(tokens.tokens)
        }

    @Test
    fun `lost key wipes tokens and never generates a replacement`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys = FakeDeviceKeyManager().apply { lost = true }
            val repository = repository(keys = keys, tokens = tokens)

            assertEquals(AuthResult.DeviceKeyLost, repository.login("gudang", "password"))
            assertNull(tokens.tokens)
        }

    @Test
    fun `clock skew refreshes the offset and retries once`() =
        runTest {
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val nonce = FakeNonceSource()
            var calls = 0
            val api =
                FakeNativeAuthApi(
                    loginHandler = { _, _, _, _, _ ->
                        calls += 1
                        if (calls == 1) throw AppError.ClockSkew
                        authenticatedPayload()
                    },
                )
            val repository = repository(api = api, keys = keys, nonce = nonce)

            val result = repository.login("gudang", "password")
            assertTrue(result is AuthResult.Authenticated)
            assertEquals(2, api.loginCalls)
            assertEquals(1, nonce.calls)
        }

    @Test
    fun `rate limited login backs off without another request`() =
        runTest {
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val api = FakeNativeAuthApi(loginHandler = { _, _, _, _, _ -> throw AppError.RateLimited() })
            val repository = repository(api = api, keys = keys)

            val first = repository.login("gudang", "password")
            val second = repository.login("gudang", "password")
            assertTrue(first is AuthResult.Failure)
            assertTrue(second is AuthResult.Failure)
            assertTrue((first as AuthResult.Failure).error is AppError.RateLimited)
            assertEquals(1, api.loginCalls)
        }

    @Test
    fun `token store round-trips through the repository fake`() {
        val store = FakeTokenStore()
        store.save(StoredTokens("access-roundtrip", "refresh-roundtrip"))
        assertEquals(
            StoredTokens("access-roundtrip", "refresh-roundtrip"),
            store.load(),
        )
        store.clear()
        assertNull(store.load())
    }

    @Test
    fun `unknown refresh outcome is not retried`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val api =
                FakeNativeAuthApi(
                    refreshHandler = { _, _, _, _ -> throw AppError.Unknown() },
                )
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val result = repository.refresh("access-1")
            assertTrue(result is AuthResult.Failure)
            assertEquals(1, api.refreshCalls)
            assertNotNull(tokens.tokens)
        }

    @Test
    fun `proven signing loss wipes tokens`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val api =
                FakeNativeAuthApi(
                    loginHandler = { _, _, _, _, _ -> throw DeviceKeyLostException() },
                )
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val result = repository.login("gudang", "password")
            assertEquals(AuthResult.DeviceKeyLost, result)
            assertNull(tokens.tokens)
        }

    @Test
    fun `transient signing failure during login keeps tokens`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val api =
                FakeNativeAuthApi(
                    loginHandler = { _, _, _, _, _ -> throw DeviceKeySigningException() },
                )
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val result = repository.login("gudang", "password")
            assertTrue(result is AuthResult.Failure)
            assertTrue((result as AuthResult.Failure).error is AppError.DeviceKeySigning)
            assertEquals("access-1", tokens.tokens?.accessToken)
        }

    @Test
    fun `transient signing failure during refresh keeps tokens`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val api =
                FakeNativeAuthApi(
                    refreshHandler = { _, _, _, _ -> throw DeviceKeySigningException() },
                )
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val result = repository.refresh("access-1")
            assertTrue(result is AuthResult.Failure)
            assertTrue((result as AuthResult.Failure).error is AppError.DeviceKeySigning)
            assertEquals("access-1", tokens.tokens?.accessToken)
        }

    @Test
    fun `transient manager load failure does not wipe tokens`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys =
                FakeDeviceKeyManager(
                    DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()),
                ).apply {
                    currentKeyFailure = DeviceKeySigningException()
                }
            val repository = repository(keys = keys, tokens = tokens)

            val result = repository.refresh("access-1")
            assertTrue(result is AuthResult.Failure)
            assertTrue((result as AuthResult.Failure).error is AppError.DeviceKeySigning)
            assertEquals("access-1", tokens.tokens?.accessToken)
        }

    @Test
    fun `restore reads tokens and device state`() =
        runTest {
            val tokens = FakeTokenStore().apply { save(StoredTokens("access-1", "refresh-1")) }
            val keys = FakeDeviceKeyManager(DeviceKeyHandle("device-1", "kid-test", FixedSeedSigner()))
            val api = FakeNativeAuthApi()
            val repository = repository(api = api, keys = keys, tokens = tokens)

            val result = repository.restore()
            assertTrue(result is AuthResult.Authenticated)
            assertEquals("gudang", (result as AuthResult.Authenticated).session.user.username)
            assertEquals(1, api.meCalls)
            assertEquals(1, api.deviceCalls)
        }
}
