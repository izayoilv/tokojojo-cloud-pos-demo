package dev.hasino.tokojojo.stock.data

import com.apollographql.apollo.ApolloClient
import com.apollographql.apollo.network.http.DefaultHttpEngine
import com.apollographql.apollo.network.http.HttpEngine
import com.apollographql.mockserver.MockResponse
import com.apollographql.mockserver.MockServer
import dev.hasino.tokojojo.stock.auth.ApolloNativeAuthApi
import dev.hasino.tokojojo.stock.auth.FakeNonceSource
import dev.hasino.tokojojo.stock.auth.FakeTokenStore
import dev.hasino.tokojojo.stock.auth.FixedSeedSigner
import dev.hasino.tokojojo.stock.auth.NativeRequestSigner
import dev.hasino.tokojojo.stock.auth.StoredTokens
import dev.hasino.tokojojo.stock.ui.FakeAuthRepository
import dev.hasino.tokojojo.stock.ui.StockViewModel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigDecimal
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

class StockIntegrationMockServerTest {
    private val session = StockSession("user-1", "device-1", "WAREHOUSE")
    private val clock = Clock.fixed(Instant.parse("2026-12-07T00:00:00Z"), ZoneOffset.UTC)

    @Test
    fun `login handles pending null tokens then approved retry over MockServer`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(authResponse(approved = false))
                server.enqueue(authResponse(approved = true))
                val signer = FixedSeedSigner("kid-mock")
                val api =
                    ApolloNativeAuthApi(
                        apollo = ApolloClient.Builder().serverUrl("${url(server)}/graphql").build(),
                        signer = NativeRequestSigner(FakeNonceSource(), clock),
                    )

                val pending = api.login("gudang", "password", "device-1", signer.keyId, signer)
                assertNull(pending.tokens)
                assertEquals("PENDING", pending.device?.status)
                val approved = api.login("gudang", "password", "device-1", signer.keyId, signer)
                assertNotNull(approved.tokens)
                assertEquals("ACTIVE", approved.device?.status)
            } finally {
                server.close()
            }
        }

    @Test
    fun `receive through repository persists SENT draft with result id and number`() =
        runBlocking {
            val server = MockServer()
            try {
                server.enqueue(receiveResponse())
                val remote = remote(server)
                val repository = ReceiveOnlyRepository(remote, FakeStockServerRepository())
                val drafts = FakeStockDraftStore()
                val vm =
                    StockViewModel(
                        repository = repository,
                        draftStore = drafts,
                        authRepository = FakeAuthRepository(),
                        scope = this,
                        delayMillis = 0,
                    )
                vm.login("gudang", "tokojojo123")
                withTimeout(5_000) {
                    vm.uiState.first { it.session != null && it.suppliers.isNotEmpty() }
                }
                vm.submitReceipt(
                    supplierId = "SUP-01",
                    reference = "INV-MOCK",
                    notes = "catatan",
                    lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
                )
                withTimeout(5_000) {
                    vm.uiState.first { state -> state.drafts.any { it.state == StockDraftState.SENT } }
                }

                val sent = drafts.drafts.values.single()
                assertEquals(StockDraftState.SENT, sent.state)
                assertEquals("purchase-1", sent.resultId)
                assertEquals("PB-MOCK-1", sent.resultNumber)
                val body = server.takeRequest().body.utf8()
                assertEquals(true, body.contains(sent.clientRequestId))
                assertEquals(true, body.contains("\"notes\":\"catatan\""))
            } finally {
                server.close()
            }
        }

    @Test
    fun `stock list requests the first hundred and maps server pagination`() =
        runBlocking {
            val server = MockServer()
            try {
                server.enqueue(productsResponse())
                server.enqueue(balancesResponse())
                val page =
                    (
                        remote(server).loadProducts(
                            session,
                            ProductQuery(pageSize = 100),
                        ) as StockResult.Success
                    ).data

                assertEquals(1, page.items.size)
                assertEquals("PRD-001", page.items.single().id)
                assertEquals(150, page.pageInfo.total)
                assertEquals(100, page.pageInfo.pageSize)
                assertEquals(2, page.pageInfo.totalPages)

                val request = server.takeRequest().body.utf8()
                assertTrue(request.contains("\"pageSize\":100"))
                assertTrue(request.contains("Products"))
            } finally {
                server.close()
            }
        }

    @Test
    fun `receive server error keeps the draft key and replay succeeds`() =
        runBlocking {
            val server = MockServer()
            try {
                server.enqueue(MockResponse.Builder().statusCode(503).build())
                server.enqueue(receiveResponse())
                val drafts = FakeStockDraftStore()
                val vm =
                    StockViewModel(
                        repository = ReceiveOnlyRepository(remote(server), FakeStockServerRepository()),
                        draftStore = drafts,
                        authRepository = FakeAuthRepository(),
                        scope = this,
                        delayMillis = 0,
                    )
                vm.login("gudang", "tokojojo123")
                withTimeout(5_000) { vm.uiState.first { it.session != null } }

                vm.submitReceipt(
                    supplierId = "SUP-01",
                    reference = "INV-REPLAY",
                    notes = "catatan",
                    lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
                )
                val unknown =
                    withTimeout(5_000) {
                        vm.uiState
                            .first { state ->
                                state.drafts.singleOrNull()?.state == StockDraftState.UNKNOWN_OUTCOME
                            }.drafts
                            .single()
                    }
                val key = unknown.clientRequestId
                val payload = unknown.payloadJson

                vm.resendDraft(unknown.localDraftId)
                val sent =
                    withTimeout(5_000) {
                        vm.uiState
                            .first { state ->
                                state.drafts.singleOrNull()?.state == StockDraftState.SENT
                            }.drafts
                            .single()
                    }

                assertEquals(key, sent.clientRequestId)
                assertEquals(payload, sent.payloadJson)
                assertEquals("purchase-1", sent.resultId)
                val first = server.takeRequest().body.utf8()
                val second = server.takeRequest().body.utf8()
                assertTrue(first.contains(key))
                assertTrue(second.contains(key))
                assertTrue(second.contains("receiveStock"))
            } finally {
                server.close()
            }
        }

    @Test
    fun `transfer lost response replays createTransfer with the same key`() =
        runBlocking {
            val server = MockServer()
            try {
                server.enqueue(MockResponse.Builder().statusCode(503).build())
                server.enqueue(transferResponse())
                val drafts = FakeStockDraftStore()
                val vm =
                    StockViewModel(
                        repository = TransferOnlyRepository(remote(server), FakeStockServerRepository()),
                        draftStore = drafts,
                        authRepository = FakeAuthRepository(),
                        scope = this,
                        delayMillis = 0,
                    )
                vm.login("gudang", "tokojojo123")
                withTimeout(5_000) { vm.uiState.first { it.session != null } }

                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-002", "U-002", BigDecimal.ONE)),
                )
                val unknown =
                    withTimeout(5_000) {
                        vm.uiState
                            .first { state ->
                                state.drafts.singleOrNull()?.state == StockDraftState.UNKNOWN_OUTCOME
                            }.drafts
                            .single()
                    }
                val key = unknown.clientRequestId
                val payload = unknown.payloadJson

                vm.resendDraft(unknown.localDraftId)
                val sent =
                    withTimeout(5_000) {
                        vm.uiState
                            .first { state ->
                                state.drafts.singleOrNull()?.state == StockDraftState.SENT
                            }.drafts
                            .single()
                    }

                assertEquals(key, sent.clientRequestId)
                assertEquals(payload, sent.payloadJson)
                assertEquals("transfer-1", sent.resultId)
                assertEquals("TRF-MOCK-1", sent.resultNumber)
                val first = server.takeRequest().body.utf8()
                val second = server.takeRequest().body.utf8()
                assertTrue(first.contains(key))
                assertTrue(second.contains(key))
                assertTrue(second.contains("createTransfer"))
            } finally {
                server.close()
            }
        }

    @Test
    fun `MockServer timeout becomes unknown outcome`() =
        runBlocking {
            val server = MockServer()
            try {
                server.enqueue(receiveResponse().newBuilder().delayMillis(2_000).build())
                val drafts = FakeStockDraftStore()
                val vm =
                    StockViewModel(
                        repository =
                            ReceiveOnlyRepository(
                                remote(server, DefaultHttpEngine(200, 200)),
                                FakeStockServerRepository(),
                            ),
                        draftStore = drafts,
                        authRepository = FakeAuthRepository(),
                        scope = this,
                        delayMillis = 0,
                    )
                vm.login("gudang", "tokojojo123")
                withTimeout(5_000) { vm.uiState.first { it.session != null } }

                vm.submitReceipt(
                    supplierId = "SUP-01",
                    reference = "INV-TIMEOUT",
                    notes = "",
                    lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
                )

                val draft =
                    withTimeout(5_000) {
                        vm.uiState
                            .first { state ->
                                state.drafts.singleOrNull()?.state == StockDraftState.UNKNOWN_OUTCOME
                            }.drafts
                            .single()
                    }
                assertEquals("UNKNOWN", draft.lastErrorCode)
            } finally {
                server.close()
            }
        }

    private class ReceiveOnlyRepository(
        private val remote: RemoteStockRepository,
        private val reads: FakeStockServerRepository,
    ) : StockRepository by reads {
        override suspend fun receiveStock(
            session: StockSession,
            request: ReceiveStockRequest,
        ): StockResult<Receipt> = remote.receiveStock(session, request)
    }

    private class TransferOnlyRepository(
        private val remote: RemoteStockRepository,
        private val reads: FakeStockServerRepository,
    ) : StockRepository by reads {
        override suspend fun createTransfer(
            session: StockSession,
            request: CreateTransferRequest,
        ): StockResult<Transfer> = remote.createTransfer(session, request)
    }

    private fun remote(
        server: MockServer,
        engine: HttpEngine? = null,
    ): RemoteStockRepository {
        val tokenStore =
            FakeTokenStore().apply {
                save(StoredTokens("access-test", "refresh-test"))
            }
        val apollo =
            ApolloClient
                .Builder()
                .serverUrl("${url(server)}/graphql")
                .apply { engine?.let { httpEngine(it) } }
                .build()
        return RemoteStockRepository(
            apollo = apollo,
            tokenStore = tokenStore,
            authRepository = FakeAuthRepository(),
            clock = clock,
        )
    }

    private fun url(server: MockServer): String = runBlocking { server.url().trimEnd('/') }

    private fun receiveResponse(): MockResponse =
        json(
            """"receiveStock":{"purchase":{"__typename":"Purchase","id":"purchase-1","purchaseNo":"PB-MOCK-1","notes":"catatan","supplierName":"Supplier","receivedAt":"2026-12-07T00:00:00Z","createdAt":"2026-12-07T00:00:00Z","totalAmount":"1000"},"movements":[]}""",
        )

    private fun transferResponse(): MockResponse =
        json(
            """"createTransfer":{"__typename":"CreateTransfer","id":"transfer-1","transferNo":"TRF-MOCK-1","fromLocation":"WAREHOUSE","toLocation":"STORE","status":"PENDING","createdAt":"2026-12-07T00:00:00Z","createdBy":{"__typename":"User","id":"user-1","name":"Hendra Saputra"},"items":[{"__typename":"TransferItem","id":"item-1","productId":"PRD-002","productUnitId":"U-002","qty":"1.000","qtyBase":"1.000"}]}""",
        )

    private fun productsResponse(): MockResponse =
        json(
            """"products":{"items":[{"__typename":"Product","id":"PRD-001","sku":"SKU-1","name":"Gula","categoryId":"CAT-1","baseUnit":"pcs","avgCost":"1000.00","isActive":true,"category":{"__typename":"Category","id":"CAT-1","name":"Sembako"},"thresholds":[],"units":[]}],"pageInfo":{"__typename":"PageInfo","page":1,"pageSize":100,"total":150,"totalPages":2}}""",
        )

    private fun balancesResponse(): MockResponse =
        json(
            """"stockBalances":{"items":[],"pageInfo":{"__typename":"PageInfo","page":1,"pageSize":100,"total":0,"totalPages":0}}""",
        )

    private fun authResponse(approved: Boolean): MockResponse =
        json(
            """"login":{"__typename":"AuthPayload","accessToken":${if (approved) "\"access-1\"" else "null"},"accessExpiresAt":"2026-12-08T00:00:00Z","refreshToken":${if (approved) "\"refresh-1\"" else "null"},"refreshExpiresAt":${if (approved) "\"2026-12-20T00:00:00Z\"" else "null"},"device":${deviceJson(
                approved,
            )},"serverTime":"2026-12-07T00:00:00Z","keySet":[],"user":${userJson()}}""",
        )

    private fun deviceJson(approved: Boolean): String =
        """{"__typename":"Device","id":"device-1","name":"Pixel test","platform":"ANDROID","status":"${if (approved) "ACTIVE" else "PENDING"}","enrolledBy":${userJson()},"enrolledAt":"2026-12-01T00:00:00Z","lastSeenAt":null,"revokedAt":null,"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z","keys":[]}"""

    private fun userJson(): String =
        """{"__typename":"User","id":"user-1","name":"Hendra Saputra","username":"gudang","role":"WAREHOUSE","isActive":true,"lastLoginAt":null,"passwordChangedAt":"2026-12-01T00:00:00Z","createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"}"""

    private fun json(data: String): MockResponse = MockResponse.Builder().body("""{"data":{$data}}""").build()
}
