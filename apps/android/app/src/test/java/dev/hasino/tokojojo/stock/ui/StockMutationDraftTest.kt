package dev.hasino.tokojojo.stock.ui

import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.FakeStockDraftStore
import dev.hasino.tokojojo.stock.data.FakeStockServerRepository
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.OpnameItem
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.StockDraftState
import dev.hasino.tokojojo.stock.data.StockDraftStep
import dev.hasino.tokojojo.stock.data.StockWire
import dev.hasino.tokojojo.stock.data.TransferLine
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.math.BigDecimal

@OptIn(ExperimentalCoroutinesApi::class)
class StockMutationDraftTest {
    private fun viewModel(
        scope: kotlinx.coroutines.CoroutineScope,
        repository: FakeStockServerRepository = FakeStockServerRepository(),
        drafts: FakeStockDraftStore = FakeStockDraftStore(),
    ) = StockViewModel(
        scope = scope,
        repository = repository,
        draftStore = drafts,
        authRepository = FakeAuthRepository(),
        delayMillis = 0,
    )

    @Test
    fun `timeout becomes unknown outcome and resend reuses the same key and payload`() =
        runTest {
            val repository = FakeStockServerRepository().apply { receiveError = AppError.Unknown() }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-TIMEOUT",
                notes = "catatan",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()

            val unknown = drafts.drafts.values.single()
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, unknown.state)
            assertEquals("catatan", unknown.notes)
            val originalPayload = unknown.payloadJson
            assertEquals(1, repository.receiveCalls)

            advanceUntilIdle()
            assertEquals(1, repository.receiveCalls)

            repository.receiveError = null
            vm.resendDraft(unknown.localDraftId)
            advanceUntilIdle()

            assertEquals(2, repository.receiveCalls)
            assertEquals(unknown.clientRequestId, repository.lastReceiveRequest?.clientRequestId)
            assertEquals(
                originalPayload,
                drafts.drafts.values
                    .single()
                    .payloadJson,
            )
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
        }

    @Test
    fun `conflict keeps the frozen draft and its key`() =
        runTest {
            val repository = FakeStockServerRepository().apply { receiveError = AppError.Conflict }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-CONFLICT",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()

            val draft = drafts.drafts.values.single()
            assertEquals(StockDraftState.REJECTED, draft.state)
            assertEquals("CONFLICT", draft.lastErrorCode)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("berubah"),
            )
        }

    @Test
    fun `validation rejection allows an edit with a new key`() =
        runTest {
            val repository = FakeStockServerRepository().apply { receiveError = AppError.ValidationFailed }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-1",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            val first = drafts.drafts.values.single()
            assertEquals(StockDraftState.REJECTED, first.state)

            repository.receiveError = null
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-1",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()

            val keys = drafts.drafts.values.map { it.clientRequestId }
            assertEquals(2, keys.size)
            assertNotEquals(keys[0], keys[1])
        }

    @Test
    fun `quantities are normalized to three decimals before storage`() =
        runTest {
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, drafts = drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-QTY",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            val payload =
                drafts.drafts.values
                    .single()
                    .payloadJson
            assertTrue(payload.contains("\"qty\":\"1.000\""))
            assertTrue(payload.contains("\"unitCost\":\"64200.00\""))
            assertEquals("1.000", StockWire.quantity(BigDecimal("1.000")))
        }

    @Test
    fun `adjust creates then submits an opname for review`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()

            val adjustment =
                vm.uiState.value.adjustments
                    .first()
            assertEquals("PENDING", adjustment.status)
            assertNotNull(adjustment.submittedAt)
            assertEquals(adjustment.id, repository.lastSubmittedOpnameId)
            val draft = drafts.drafts.values.single()
            assertEquals(StockDraftStep.SUBMIT, draft.step)
            assertEquals(StockDraftState.SENT, draft.state)
            assertEquals("Kemasan sobek", draft.reason)
        }

    @Test
    fun `opname create then submit treats conflict after approval as done`() =
        runTest {
            val repository = FakeStockServerRepository().apply { conflictAfterApproval = true }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
                ),
            )
            advanceUntilIdle()

            val opname =
                vm.uiState.value.opnames
                    .first()
            assertEquals("APPROVED", opname.status)
            assertNotNull(opname.submittedAt)
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
        }

    @Test
    fun `transfer create complete and cancel use server state`() =
        runTest {
            val repository = FakeStockServerRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal("2"))),
                ),
            )
            advanceUntilIdle()
            val first =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" }
            vm.completeTransfer(first.id)
            advanceUntilIdle()
            assertEquals(
                "COMPLETED",
                vm.uiState.value.transfers
                    .first { it.id == first.id }
                    .status,
            )

            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-002", "U-002", BigDecimal("1"))),
                ),
            )
            advanceUntilIdle()
            val second =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" }
            vm.cancelTransfer(second.id)
            advanceUntilIdle()
            assertEquals(
                "CANCELLED",
                vm.uiState.value.transfers
                    .first { it.id == second.id }
                    .status,
            )
        }

    @Test
    fun `forbidden hides writes and keeps a rejected draft`() =
        runTest {
            val repository = FakeStockServerRepository().apply { receiveError = AppError.Forbidden }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertTrue(vm.uiState.value.canWriteStock)

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-FORBIDDEN",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()

            assertFalse(vm.uiState.value.canWriteStock)
            assertEquals(
                StockDraftState.REJECTED,
                drafts.drafts.values
                    .single()
                    .state,
            )
            assertEquals(
                "FORBIDDEN",
                drafts.drafts.values
                    .single()
                    .lastErrorCode,
            )
        }

    @Test
    fun `pending and revoked device block writes before a draft is created`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.setDeviceStatus(DeviceStatus.PENDING)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-PENDING",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            assertEquals(0, drafts.drafts.size)
            assertEquals(0, repository.receiveCalls)

            vm.setDeviceStatus(DeviceStatus.REVOKED)
            vm.createTransfer(
                Location.WAREHOUSE,
                Location.STORE,
                listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
            )
            advanceUntilIdle()
            assertEquals(0, drafts.drafts.size)
        }

    @Test
    fun `logout keep retains drafts for the same user and user switch wipes them`() =
        runTest {
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, drafts = drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-KEEP",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            assertEquals(1, drafts.drafts.size)

            vm.confirmLogout(keepDrafts = true)
            advanceUntilIdle()
            assertEquals(1, drafts.drafts.size)

            vm.setConnection(ConnectionState.ONLINE)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertEquals(1, vm.uiState.value.drafts.size)

            vm.logout()
            advanceUntilIdle()
            vm.setConnection(ConnectionState.ONLINE)
            vm.login("admin", "tokojojo123")
            advanceUntilIdle()
            assertEquals(0, vm.uiState.value.drafts.size)
            assertEquals(0, drafts.drafts.size)
        }

    @Test
    fun `exported Room schema contains the draft table and unique request index`() {
        val schema = File("schemas/dev.hasino.tokojojo.stock.data.StockCacheDatabase/2.json")
        assertTrue("Missing exported schema: ${schema.absolutePath}", schema.isFile)
        val text = schema.readText()
        assertTrue(text.contains("stock_drafts"))
        assertTrue(text.contains("index_stock_drafts_userId_deviceId_operation_clientRequestId"))
    }
}
