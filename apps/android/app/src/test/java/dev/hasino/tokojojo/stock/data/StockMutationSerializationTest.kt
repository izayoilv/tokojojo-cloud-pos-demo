package dev.hasino.tokojojo.stock.data

import com.apollographql.apollo.ApolloClient
import com.apollographql.mockserver.MockResponse
import com.apollographql.mockserver.MockServer
import dev.hasino.tokojojo.stock.auth.FakeTokenStore
import dev.hasino.tokojojo.stock.auth.StoredTokens
import dev.hasino.tokojojo.stock.ui.FakeAuthRepository
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertTrue
import org.junit.Test

class StockMutationSerializationTest {
    private val session = StockSession("user-1", "device-1", "WAREHOUSE")

    @Test
    fun `all stock mutations serialize their request keys and metadata`() =
        runTest {
            val server = MockServer()
            try {
                val repository = repository(server)
                repeat(7) { server.enqueue(errorResponse()) }

                runCatching {
                    repository.receiveStock(session, receiveRequest("req-receive"))
                }
                assertRequest(server, "\"clientRequestId\":\"req-receive\"", "\"notes\":\"catatan terima\"", "\"qty\":\"1.000\"")

                runCatching {
                    repository.adjustStock(session, adjustRequest("req-adjust"))
                }
                assertRequest(server, "\"clientRequestId\":\"req-adjust\"", "\"reason\":\"kemasan sobek\"")

                runCatching {
                    repository.createTransfer(session, transferRequest("req-transfer"))
                }
                assertRequest(server, "\"clientRequestId\":\"req-transfer\"", "\"fromLocation\":\"WAREHOUSE\"")

                runCatching { repository.completeTransfer(session, "transfer-1") }
                assertRequest(server, "\"id\":\"transfer-1\"")

                runCatching { repository.cancelTransfer(session, "transfer-2") }
                assertRequest(server, "\"id\":\"transfer-2\"")

                runCatching {
                    repository.createOpname(session, opnameRequest("req-opname"))
                }
                assertRequest(server, "\"clientRequestId\":\"req-opname\"", "\"physicalQty\":\"4.000\"")

                runCatching { repository.submitOpname(session, "opname-1") }
                assertRequest(server, "\"id\":\"opname-1\"")
            } finally {
                server.close()
            }
        }

    private fun assertRequest(
        server: MockServer,
        vararg expected: String,
    ) {
        val body = server.takeRequest().body.utf8()
        expected.forEach { assertTrue("Missing $it in $body", body.contains(it)) }
    }

    private fun receiveRequest(id: String): ReceiveStockRequest =
        ReceiveStockRequest(
            clientRequestId = id,
            supplierId = "supplier-1",
            supplierInvoiceNo = "INV-1",
            location = "WAREHOUSE",
            notes = "catatan terima",
            items = listOf(ReceiveStockItemRequest("product-1", "unit-1", "1.000", "1000.00")),
        )

    private fun adjustRequest(id: String): AdjustStockRequest =
        AdjustStockRequest(
            clientRequestId = id,
            location = "STORE",
            productId = "product-1",
            physicalQty = "4.000",
            systemQty = "5.000",
            reason = "kemasan sobek",
        )

    private fun transferRequest(id: String): CreateTransferRequest =
        CreateTransferRequest(
            clientRequestId = id,
            fromLocation = "WAREHOUSE",
            toLocation = "STORE",
            items = listOf(CreateTransferItemRequest("product-1", "unit-1", "2.000")),
        )

    private fun opnameRequest(id: String): CreateOpnameRequest =
        CreateOpnameRequest(
            clientRequestId = id,
            location = "WAREHOUSE",
            items = listOf(CreateOpnameItemRequest("product-1", "4.000")),
        )

    private fun repository(server: MockServer): RemoteStockRepository {
        val url = runBlocking { server.url().trimEnd('/') }
        val tokenStore =
            FakeTokenStore().apply {
                save(StoredTokens("access-test", "refresh-test"))
            }
        return RemoteStockRepository(
            apollo = ApolloClient.Builder().serverUrl("$url/graphql").build(),
            tokenStore = tokenStore,
            authRepository = FakeAuthRepository(),
        )
    }

    private fun errorResponse(): MockResponse =
        MockResponse
            .Builder()
            .body("""{"errors":[{"message":"validation","extensions":{"code":"VALIDATION_FAILED"}}]}""")
            .build()
}
