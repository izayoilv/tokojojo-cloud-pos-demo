package dev.hasino.tokojojo.stock.data

import com.apollographql.apollo.ApolloClient
import com.apollographql.mockserver.MockResponse
import com.apollographql.mockserver.MockServer
import dev.hasino.tokojojo.stock.auth.AuthDevice
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthSession
import dev.hasino.tokojojo.stock.auth.AuthTokens
import dev.hasino.tokojojo.stock.auth.AuthUser
import dev.hasino.tokojojo.stock.auth.FakeTokenStore
import dev.hasino.tokojojo.stock.auth.StoredTokens
import dev.hasino.tokojojo.stock.ui.FakeAuthRepository
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigDecimal
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

class RemoteStockRepositoryTest {
    private val session = StockSession("user-1", "device-1", "WAREHOUSE")
    private val clock = Clock.fixed(Instant.parse("2026-12-02T10:00:00Z"), ZoneOffset.UTC)

    @Test
    fun `products pagination clamps page size and sends the requested page`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(productsResponse(listOf(productJson(id = "p1")), page = 2, pageSize = 100))
                server.enqueue(balancesResponse(emptyList()))
                val repository = repository(server)

                val result = repository.loadProducts(session, ProductQuery(page = 2, pageSize = 500, search = "mie"))

                assertTrue(result is StockResult.Success)
                val page = (result as StockResult.Success).data
                assertEquals(1, page.items.size)
                assertEquals(2, page.pageInfo.page)
                assertEquals(100, page.pageInfo.pageSize)
                val request = server.takeRequest().body.utf8()
                assertTrue(request.contains("\"page\":2"))
                assertTrue(request.contains("\"pageSize\":100"))
                assertTrue(request.contains("\"search\":\"mie\""))
            } finally {
                server.close()
            }
        }

    @Test
    fun `barcode lookup uses the products barcode filter and maps null cost`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(
                    productsResponse(
                        listOf(productJson(id = "p1", avgCost = null, barcode = "899123")),
                        page = 1,
                        pageSize = 1,
                    ),
                )
                server.enqueue(balancesResponse(emptyList()))
                val repository = repository(server)

                val result = repository.findProductByBarcode(session, "899123")

                assertTrue(result is StockResult.Success)
                val product = (result as StockResult.Success).data
                assertNotNull(product)
                assertNull(product?.avgCost)
                assertNull(product?.toUiProduct()?.cost)
                val request = server.takeRequest().body.utf8()
                assertTrue(request.contains("\"barcode\":\"899123\""))
                assertTrue(
                    "barcode lookup must exclude archived products",
                    request.contains("\"isActive\":true"),
                )
            } finally {
                server.close()
            }
        }

    @Test
    fun `product by id stays readable after the product is archived`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(
                    jsonResponse(
                        "\"product\":${productJson(id = "p1", isActive = false)}",
                    ),
                )
                server.enqueue(balancesResponse(emptyList()))
                val repository = repository(server)

                val result = repository.loadProduct(session, "p1")

                assertTrue(result is StockResult.Success)
                val product = (result as StockResult.Success).data
                assertNotNull(product)
                assertFalse(product!!.isActive)
                assertFalse(product.toUiProduct().isActive)
                assertEquals("Produk p1", product.toUiProduct().name)
            } finally {
                server.close()
            }
        }

    @Test
    fun `null total value and location value stay unavailable`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(summaryResponse(totalValue = null, locationValue = null))
                val repository = repository(server)

                val result = repository.loadStockSummary(session, null)

                assertTrue(result is StockResult.Success)
                val summary = (result as StockResult.Success).data
                assertNull(summary.totalValue)
                assertTrue(summary.byLocation.isNotEmpty())
                assertTrue(summary.byLocation.all { it.value == null })
            } finally {
                server.close()
            }
        }

    @Test
    fun `negative stock is exposed`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(
                    productsResponse(
                        listOf(productJson(id = "p1", avgCost = "1200")),
                        page = 1,
                        pageSize = 20,
                    ),
                )
                server.enqueue(
                    balancesResponse(
                        listOf(balanceJson(productJson(id = "p1", avgCost = "1200"), qty = "-2.500", isNegative = true)),
                    ),
                )
                val repository = repository(server)

                val result = repository.loadProducts(session, ProductQuery())

                assertTrue(result is StockResult.Success)
                val product = (result as StockResult.Success).data.items.single()
                assertTrue(product.warehouseNegative)
                assertEquals(BigDecimal("-2.500"), product.warehouseQty)
                assertTrue(product.toUiProduct().isNegative)
            } finally {
                server.close()
            }
        }

    @Test
    fun `android dashboard maps stock fields without sales`() =
        runTest {
            val server = MockServer()
            try {
                server.enqueue(dashboardResponse())
                val repository = repository(server)

                val result = repository.loadDashboard(session, null)

                assertTrue(result is StockResult.Success)
                val dashboard = (result as StockResult.Success).data
                assertEquals("2026-12-02T10:00:00Z", dashboard.asOf)
                assertEquals(2, dashboard.stockStatus[StockStatus.AMAN])
                assertEquals(1, dashboard.stockStatus[StockStatus.MENIPIS])
                assertEquals(listOf("transfer-1"), dashboard.pendingTransferIds)
                assertEquals(listOf("opname-1"), dashboard.pendingOpnameIds)
            } finally {
                server.close()
            }
        }

    @Test
    fun `unauthenticated request refreshes once and retries`() =
        runTest {
            val server = MockServer()
            try {
                val auth = RefreshCountingAuth()
                val repository = repository(server, auth = auth)
                server.enqueue(
                    MockResponse
                        .Builder()
                        .body(
                            """{"errors":[{"message":"expired","extensions":{"code":"UNAUTHENTICATED"}}]}""",
                        ).build(),
                )
                server.enqueue(productsResponse(listOf(productJson(id = "p1")), page = 1, pageSize = 20))
                server.enqueue(balancesResponse(emptyList()))

                val result = repository.loadProducts(session, ProductQuery())

                assertTrue(result is StockResult.Success)
                assertEquals(1, auth.refreshCalls)
                assertEquals("access-test", auth.lastObservedToken)
            } finally {
                server.close()
            }
        }

    @Test
    fun `user or device switch drops another owner cache entry`() =
        runTest {
            val server = MockServer()
            try {
                val cache = FakeStockCache()
                cache.entries["old-user|old-device|products:1:20"] = StockCacheEntry("old", 0)
                val repository = repository(server, cache)
                server.enqueue(productsResponse(listOf(productJson(id = "p1")), page = 1, pageSize = 20))
                server.enqueue(balancesResponse(emptyList()))

                val result = repository.loadProducts(session, ProductQuery())

                assertTrue(result is StockResult.Success)
                assertFalse(cache.entries.keys.any { it.startsWith("old-user|old-device|") })
            } finally {
                server.close()
            }
        }

    @Test
    fun `network failure reads stale product cache`() =
        runTest {
            val server = MockServer()
            try {
                val cache = FakeStockCache()
                val repository = repository(server, cache)
                server.enqueue(productsResponse(listOf(productJson(id = "p1")), page = 1, pageSize = 20))
                server.enqueue(balancesResponse(emptyList()))
                val online = repository.loadProducts(session, ProductQuery())
                assertTrue(online is StockResult.Success)
                assertFalse(cache.entries.isEmpty())

                server.enqueue(
                    MockResponse
                        .Builder()
                        .statusCode(500)
                        .body("{}")
                        .build(),
                )
                val offline = repository.loadProducts(session, ProductQuery())

                assertTrue(offline is StockResult.Stale)
                val stale = offline as StockResult.Stale
                assertEquals(1, stale.data.items.size)
                assertTrue(stale.asOf.isNotBlank())
            } finally {
                server.close()
            }
        }

    private fun repository(
        server: MockServer,
        cache: StockCacheStore = NoopStockCache,
        auth: AuthRepository = FakeAuthRepository(),
    ): RemoteStockRepository {
        val url = runBlockingUrl(server)
        val tokenStore =
            FakeTokenStore().apply {
                save(StoredTokens("access-test", "refresh-test"))
            }
        return RemoteStockRepository(
            apollo = ApolloClient.Builder().serverUrl("$url/graphql").build(),
            tokenStore = tokenStore,
            authRepository = auth,
            cache = cache,
            clock = clock,
        )
    }

    private fun runBlockingUrl(server: MockServer): String = kotlinx.coroutines.runBlocking { server.url().trimEnd('/') }

    private fun productsResponse(
        items: List<String>,
        page: Int,
        pageSize: Int,
    ): MockResponse =
        jsonResponse(
            """
            "products":{"items":[${items.joinToString(",")}],"pageInfo":${pageInfo(page, pageSize, items.size)}}
            """.trimIndent(),
        )

    private fun balancesResponse(items: List<String>): MockResponse =
        jsonResponse(
            """
            "stockBalances":{"items":[${items.joinToString(",")}],"pageInfo":${pageInfo(1, 100, items.size)}}
            """.trimIndent(),
        )

    private fun summaryResponse(
        totalValue: String?,
        locationValue: String?,
    ): MockResponse =
        jsonResponse(
            """
            "stockSummary":{"__typename":"StockSummary","asOf":"2026-12-02T10:00:00Z","okCount":1,"lowCount":0,"outCount":0,"negativeCount":0,"totalValue":${totalValue ?: "null"},"byLocation":[{"__typename":"StockLocationSummary","location":"WAREHOUSE","totalQty":"4.000","value":${locationValue ?: "null"}}]}
            """.trimIndent(),
        )

    private fun dashboardResponse(): MockResponse =
        jsonResponse(
            """
            "dashboardSummary":{"__typename":"DashboardSummary","asOf":"2026-12-02T10:00:00Z","stockStatus":{"__typename":"StockStatusCounts","ok":2,"low":1,"out":0},"lowStock":[],"pendingTransfers":[{"__typename":"StockTransfer","id":"transfer-1"}],"pendingOpnames":[{"__typename":"StockOpname","id":"opname-1"}]}
            """.trimIndent(),
        )

    private fun pageInfo(
        page: Int,
        pageSize: Int,
        total: Int,
    ): String = """{"__typename":"PageInfo","page":$page,"pageSize":$pageSize,"total":$total,"totalPages":1}"""

    private fun productJson(
        id: String,
        avgCost: String? = "1200",
        barcode: String = "899123",
        isActive: Boolean = true,
    ): String =
        """
        {"__typename":"Product","id":"$id","sku":"SKU-$id","name":"Produk $id","categoryId":"cat-1","baseUnit":"Pcs","avgCost":${avgCost ?: "null"},"isActive":$isActive,"category":{"__typename":"Category","id":"cat-1","name":"Makanan"},"thresholds":[{"__typename":"ProductStockThreshold","location":"WAREHOUSE","minQty":"10.000"},{"__typename":"ProductStockThreshold","location":"STORE","minQty":"2.000"}],"units":[{"__typename":"ProductUnit","id":"u-$id","unitName":"Pcs","conversionQty":"1.000","sellingPrice":"5000","barcode":"$barcode"}]}
        """.trimIndent()

    private fun balanceJson(
        product: String,
        qty: String,
        isNegative: Boolean,
    ): String =
        """
        {"__typename":"StockBalance","productId":"p1","location":"WAREHOUSE","qty":"$qty","minQty":"10.000","isNegative":$isNegative,"status":"LOW","product":$product}
        """.trimIndent()

    private fun jsonResponse(data: String): MockResponse =
        MockResponse
            .Builder()
            .body("""{"data":{$data}}""")
            .build()

    private class FakeStockCache : StockCacheStore {
        val entries = mutableMapOf<String, StockCacheEntry>()
        var wipes = 0

        override suspend fun read(
            userId: String,
            deviceId: String,
            key: String,
        ): StockCacheEntry? = entries["$userId|$deviceId|$key"]

        override suspend fun write(
            userId: String,
            deviceId: String,
            key: String,
            entry: StockCacheEntry,
        ) {
            entries["$userId|$deviceId|$key"] = entry
        }

        override suspend fun wipe() {
            wipes += 1
            entries.clear()
        }

        override suspend fun wipeExcept(
            userId: String,
            deviceId: String,
        ) {
            entries.keys.removeAll { !it.startsWith("$userId|$deviceId|") }
        }
    }
}

private class RefreshCountingAuth : AuthRepository by FakeAuthRepository() {
    var refreshCalls: Int = 0
        private set
    var lastObservedToken: String? = null
        private set

    private val session =
        AuthSession(
            user = AuthUser("user-1", "Hendra Saputra", "gudang", "WAREHOUSE"),
            device = AuthDevice("device-1", "Pixel test", "APPROVED"),
            tokens = AuthTokens("retry-token", "refresh-test", null, null),
            serverTime = "2026-12-02T10:00:00Z",
            keySet = emptyList(),
        )

    override suspend fun refresh(observedAccessToken: String): AuthResult {
        refreshCalls += 1
        lastObservedToken = observedAccessToken
        return AuthResult.Authenticated(session)
    }
}
