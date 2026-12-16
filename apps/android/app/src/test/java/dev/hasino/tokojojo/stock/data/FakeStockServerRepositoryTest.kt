package dev.hasino.tokojojo.stock.data

import dev.hasino.tokojojo.stock.auth.AppError
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigDecimal

class FakeStockServerRepositoryTest {
    private val session = StockSession("user-1", "device-1", "WAREHOUSE")

    @Test
    fun `same key and payload replays the current transfer state`() =
        runTest {
            val repository = FakeStockServerRepository()
            val request =
                CreateTransferRequest(
                    clientRequestId = "same-transfer",
                    fromLocation = "WAREHOUSE",
                    toLocation = "STORE",
                    items = listOf(CreateTransferItemRequest("PRD-001", "U-001", "1.000")),
                )
            val created = repository.createTransfer(session, request)
            val id = (created as StockResult.Success).data.id
            repository.completeTransfer(session, id)

            val replay = repository.createTransfer(session, request)

            assertTrue(replay is StockResult.Success)
            assertEquals("COMPLETED", (replay as StockResult.Success).data.status)
        }

    @Test
    fun `same key with different payload conflicts and writes nothing`() =
        runTest {
            val repository = FakeStockServerRepository()
            val request =
                ReceiveStockRequest(
                    clientRequestId = "same-receive",
                    supplierId = "SUP-01",
                    location = "WAREHOUSE",
                    items = listOf(ReceiveStockItemRequest("PRD-001", "U-001", "1.000", "64200.00")),
                )
            repository.receiveStock(session, request)
            val before = repository.receipts.size

            val changed =
                request.copy(
                    items = listOf(ReceiveStockItemRequest("PRD-001", "U-001", "2.000", "64200.00")),
                )
            val error = runCatching { repository.receiveStock(session, changed) }.exceptionOrNull()

            assertEquals(AppError.Conflict, error)
            assertEquals(before, repository.receipts.size)
        }

    @Test
    fun `wire quantities normalize one and one point zero zero zero identically`() {
        assertEquals(StockWire.quantity(BigDecimal("1")), StockWire.quantity(BigDecimal("1.000")))
        assertEquals("1.000", StockWire.quantity(BigDecimal("1")))
    }
}
