package dev.hasino.tokojojo.stock.ui

import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthDevice
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthUser
import dev.hasino.tokojojo.stock.data.AdjustStockRequest
import dev.hasino.tokojojo.stock.data.Adjustment
import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.CreateOpnameItemRequest
import dev.hasino.tokojojo.stock.data.CreateOpnameRequest
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.FakeStockDraftStore
import dev.hasino.tokojojo.stock.data.FakeStockServerRepository
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.MockStockRepository
import dev.hasino.tokojojo.stock.data.OpnameItem
import dev.hasino.tokojojo.stock.data.Receipt
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.ReceiveStockItemRequest
import dev.hasino.tokojojo.stock.data.ReceiveStockRequest
import dev.hasino.tokojojo.stock.data.StockDraft
import dev.hasino.tokojojo.stock.data.StockDraftInFlightRegistry
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.StockDraftPayloadCodec
import dev.hasino.tokojojo.stock.data.StockDraftState
import dev.hasino.tokojojo.stock.data.StockDraftStep
import dev.hasino.tokojojo.stock.data.StockRepository
import dev.hasino.tokojojo.stock.data.StockResult
import dev.hasino.tokojojo.stock.data.StockSession
import dev.hasino.tokojojo.stock.data.StockWire
import dev.hasino.tokojojo.stock.data.TransferLine
import dev.hasino.tokojojo.stock.data.parseQuantity
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.math.BigDecimal

@OptIn(ExperimentalCoroutinesApi::class)
class StockMutationDraftTest {
    @Before
    fun resetInFlightRegistry() {
        StockDraftInFlightRegistry.clearAllForTest()
    }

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
            val pendingAuth =
                FakeAuthRepository().apply {
                    nextResult =
                        AuthResult.PendingApproval(
                            user = AuthUser("user-1", "Hendra Saputra", "gudang", "WAREHOUSE"),
                            device = AuthDevice("device-1", "Pixel test", "PENDING"),
                            deviceId = "device-1",
                        )
                }
            val pendingVm =
                StockViewModel(
                    scope = this,
                    repository = repository,
                    draftStore = drafts,
                    authRepository = pendingAuth,
                    delayMillis = 0,
                )
            pendingVm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            pendingVm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-PENDING",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            assertEquals(0, drafts.drafts.size)
            assertEquals(0, repository.receiveCalls)

            val revokedAuth = FakeAuthRepository().apply { nextResult = AuthResult.DeviceRevoked }
            val revokedVm =
                StockViewModel(
                    scope = this,
                    repository = repository,
                    draftStore = drafts,
                    authRepository = revokedAuth,
                    delayMillis = 0,
                )
            revokedVm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            revokedVm.createTransfer(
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
    fun `lost receive response blocks a second key and resends the same draft`() =
        runTest {
            val repository = FakeStockServerRepository().apply { receiveFailAfterCommit = true }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val receiptsBefore = repository.receipts.size

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-LOST",
                notes = "catatan",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            val unknown = drafts.drafts.values.single()
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, unknown.state)
            assertEquals(receiptsBefore + 1, repository.receipts.size)
            val created = repository.receipts.first()

            repository.receiveFailAfterCommit = false
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-LOST",
                notes = "catatan",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()

            val sent = drafts.drafts.values.single()
            assertEquals(unknown.clientRequestId, sent.clientRequestId)
            assertEquals(unknown.payloadJson, sent.payloadJson)
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals(created.id, sent.resultId)
            assertEquals(created.number, sent.resultNumber)
            assertEquals(receiptsBefore + 1, repository.receipts.size)
            assertEquals(2, repository.receiveCalls)
        }

    @Test
    fun `unknown draft blocks a different payload without sending`() =
        runTest {
            val repository = FakeStockServerRepository().apply { receiveError = AppError.Unknown() }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-BLOCK",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            val calls = repository.receiveCalls

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-BLOCK",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal("2"), 64_200)),
            )
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            assertEquals(calls, repository.receiveCalls)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("belum diketahui"),
            )
        }

    @Test
    fun `recreating a view model recovers SENDING to UNKNOWN with the same key`() =
        runTest {
            val drafts = FakeStockDraftStore()
            val original =
                StockDraft(
                    localDraftId = "draft-stuck",
                    userId = "user-1",
                    deviceId = "device-1",
                    operation = StockDraftOperation.RECEIVE,
                    clientRequestId = "key-stuck",
                    payloadJson = "{\"clientRequestId\":\"key-stuck\"}",
                    notes = null,
                    reason = null,
                    step = StockDraftStep.CREATE,
                    state = StockDraftState.SENDING,
                    createdAt = 1L,
                    updatedAt = 1L,
                )
            drafts.save(original)

            viewModel(this, drafts = drafts)
            advanceUntilIdle()

            val recovered = drafts.drafts.values.single()
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, recovered.state)
            assertEquals("key-stuck", recovered.clientRequestId)
            assertEquals(original.payloadJson, recovered.payloadJson)
        }

    @Test
    fun `discard removes only the selected draft`() =
        runTest {
            val drafts = FakeStockDraftStore()
            drafts.save(draft("draft-1", "key-1", StockDraftState.UNKNOWN_OUTCOME))
            drafts.save(draft("draft-2", "key-2", StockDraftState.REJECTED))
            val vm = viewModel(this, drafts = drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.discardDraft("draft-1")
            advanceUntilIdle()

            assertEquals(setOf("draft-2"), drafts.drafts.keys)
            assertEquals(1, vm.uiState.value.drafts.size)
        }

    @Test
    fun `receive SENT draft stores purchase id and number`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-RESULT",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()

            val sent = drafts.drafts.values.single()
            val receipt =
                vm.uiState.value.receipts
                    .first()
            assertEquals(receipt.id, sent.resultId)
            assertEquals(receipt.number, sent.resultNumber)
        }

    @Test
    fun `adjust and transfer unknown drafts resend the original key`() =
        runTest {
            val repository = FakeStockServerRepository().apply { adjustError = AppError.Unknown() }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()
            val adjustKey =
                drafts.drafts.values
                    .single()
                    .clientRequestId
            repository.adjustError = null
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()
            assertEquals(
                adjustKey,
                drafts.drafts.values
                    .single()
                    .clientRequestId,
            )
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
            assertNotNull(
                drafts.drafts.values
                    .single()
                    .resultId,
            )

            repository.transferError = AppError.Unknown()
            vm.createTransfer(
                Location.WAREHOUSE,
                Location.STORE,
                listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
            )
            advanceUntilIdle()
            val transferKey =
                drafts.drafts.values
                    .first { it.operation == StockDraftOperation.TRANSFER_CREATE }
                    .clientRequestId
            repository.transferError = null
            vm.createTransfer(
                Location.WAREHOUSE,
                Location.STORE,
                listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
            )
            advanceUntilIdle()
            val transferDraft = drafts.drafts.values.first { it.operation == StockDraftOperation.TRANSFER_CREATE }
            assertEquals(transferKey, transferDraft.clientRequestId)
            assertEquals(StockDraftState.SENT, transferDraft.state)
            assertNotNull(transferDraft.resultId)
        }

    @Test
    fun `pending device retry returns to login with username and no password`() =
        runTest {
            val auth =
                FakeAuthRepository().apply {
                    nextResult =
                        AuthResult.PendingApproval(
                            user = AuthUser("user-1", "Hendra Saputra", "gudang", "WAREHOUSE"),
                            device = AuthDevice("device-1", "Pixel test", "PENDING"),
                            deviceId = "device-1",
                        )
                }
            val vm = StockViewModel(repository = MockStockRepository(), scope = this, authRepository = auth, delayMillis = 0)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertNotNull(vm.uiState.value.session)

            vm.retryPendingDeviceApproval()

            assertEquals(null, vm.uiState.value.session)
            assertEquals("gudang", vm.uiState.value.lastUsername)
            assertTrue(
                vm.uiState.value.loginError
                    .orEmpty()
                    .contains("Masuk lagi"),
            )
        }

    @Test
    fun `ADJUST SUBMIT resend calls submitOpname only`() =
        runTest {
            val repository = FakeStockServerRepository()
            val created =
                (
                    repository.adjustStock(
                        StockSession("user-1", "device-1", "WAREHOUSE"),
                        AdjustStockRequest("seed", "STORE", "PRD-003", "83.000", "85.000", "Kemasan sobek"),
                    ) as StockResult.Success
                ).data
            val drafts = FakeStockDraftStore()
            drafts.save(
                draft(
                    "adjust-submit",
                    "key-adjust-submit",
                    StockDraftState.UNKNOWN_OUTCOME,
                    StockDraftOperation.ADJUST,
                    StockDraftStep.SUBMIT,
                    resultId = created.id,
                ),
            )
            repository.sentOperations.clear()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.resendDraft("adjust-submit")
            advanceUntilIdle()

            assertEquals(listOf("submitOpname"), repository.sentOperations)
            val sent = drafts.drafts.values.single()
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals(created.id, sent.resultId)
            assertNotNull(sent.resultNumber)
        }

    @Test
    fun `OPNAME_CREATE SUBMIT resend calls submitOpname only`() =
        runTest {
            val repository = FakeStockServerRepository()
            val created =
                (
                    repository.createOpname(
                        StockSession("user-1", "device-1", "WAREHOUSE"),
                        CreateOpnameRequest(
                            "seed-opname",
                            "WAREHOUSE",
                            listOf(CreateOpnameItemRequest("PRD-001", "44.000")),
                        ),
                    ) as StockResult.Success
                ).data
            val drafts = FakeStockDraftStore()
            drafts.save(
                draft(
                    "opname-submit",
                    "key-opname-submit",
                    StockDraftState.UNKNOWN_OUTCOME,
                    StockDraftOperation.OPNAME_CREATE,
                    StockDraftStep.SUBMIT,
                    resultId = created.id,
                ),
            )
            repository.sentOperations.clear()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.resendDraft("opname-submit")
            advanceUntilIdle()

            assertEquals(listOf("submitOpname"), repository.sentOperations)
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
            assertNotNull(
                drafts.drafts.values
                    .single()
                    .resultNumber,
            )
        }

    @Test
    fun `lost submit response resends submit and only marks SENT after submittedAt`() =
        runTest {
            val repository = FakeStockServerRepository()
            val created =
                (
                    repository.createOpname(
                        StockSession("user-1", "device-1", "WAREHOUSE"),
                        CreateOpnameRequest(
                            "seed-lost-submit",
                            "WAREHOUSE",
                            listOf(CreateOpnameItemRequest("PRD-001", "44.000")),
                        ),
                    ) as StockResult.Success
                ).data
            val drafts = FakeStockDraftStore()
            drafts.save(
                draft(
                    "opname-lost-submit",
                    "key-opname-lost-submit",
                    StockDraftState.UNKNOWN_OUTCOME,
                    StockDraftOperation.OPNAME_CREATE,
                    StockDraftStep.SUBMIT,
                    resultId = created.id,
                ),
            )
            repository.sentOperations.clear()
            repository.submitOpnameError = AppError.Unknown()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.resendDraft("opname-lost-submit")
            advanceUntilIdle()
            assertEquals(
                StockDraftState.UNKNOWN_OUTCOME,
                drafts.drafts.values
                    .single()
                    .state,
            )

            repository.submitOpnameError = null
            vm.resendDraft("opname-lost-submit")
            advanceUntilIdle()

            val sent = drafts.drafts.values.single()
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals(listOf("submitOpname", "submitOpname"), repository.sentOperations)
            assertNotNull(sent.resultNumber)
        }

    @Test
    fun `CREATE replay with submittedAt null continues to SUBMIT`() =
        runTest {
            val repository = FakeStockServerRepository().apply { opnameError = AppError.Unknown() }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.createOpname(
                Location.WAREHOUSE,
                listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
            )
            advanceUntilIdle()
            assertEquals(
                StockDraftState.UNKNOWN_OUTCOME,
                drafts.drafts.values
                    .single()
                    .state,
            )
            repository.opnameError = null
            repository.sentOperations.clear()

            vm.resendDraft(
                drafts.drafts.values
                    .single()
                    .localDraftId,
            )
            advanceUntilIdle()

            assertEquals(listOf("createOpname", "submitOpname"), repository.sentOperations)
            val sent = drafts.drafts.values.single()
            assertEquals(StockDraftState.SENT, sent.state)
            assertNotNull(sent.resultNumber)
        }

    @Test
    fun `recoverSending skips an in-flight draft and recovers others`() =
        runTest {
            val drafts = FakeStockDraftStore()
            drafts.save(draft("inflight", "key-inflight", StockDraftState.SENDING))
            drafts.save(draft("orphan", "key-orphan", StockDraftState.SENDING))
            StockDraftInFlightRegistry.mark("inflight")

            viewModel(this, drafts = drafts)
            advanceUntilIdle()

            assertEquals(StockDraftState.SENDING, drafts.drafts.getValue("inflight").state)
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, drafts.drafts.getValue("orphan").state)

            StockDraftInFlightRegistry.clear("inflight")
            drafts.recoverSending()
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, drafts.drafts.getValue("inflight").state)
        }

    @Test
    fun `cancellation after dispatch leaves UNKNOWN_OUTCOME with the original key`() =
        runTest {
            val repository = FakeStockServerRepository().apply { blockAdjust = CompletableDeferred() }
            val drafts = FakeStockDraftStore()
            val sendScope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
            val vm =
                StockViewModel(
                    scope = sendScope,
                    repository = repository,
                    draftStore = drafts,
                    authRepository = FakeAuthRepository(),
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            runCurrent()
            val sending = drafts.drafts.values.single()
            assertEquals(StockDraftState.SENDING, sending.state)
            assertEquals("adjustStock", repository.sentOperations.last())

            sendScope.cancel()
            advanceUntilIdle()

            val recovered = drafts.drafts.values.single()
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, recovered.state)
            assertEquals(sending.clientRequestId, recovered.clientRequestId)
            assertEquals(sending.payloadJson, recovered.payloadJson)
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `exported Room schema contains the draft table and unique request index`() {
        val schema = File("schemas/dev.hasino.tokojojo.stock.data.StockCacheDatabase/3.json")
        assertTrue("Missing exported schema: ${schema.absolutePath}", schema.isFile)
        val text = schema.readText()
        assertTrue(text.contains("stock_drafts"))
        assertTrue(text.contains("index_stock_drafts_userId_deviceId_operation_clientRequestId"))
        assertTrue(text.contains("resultNumber"))
    }

    @Test
    fun `ADJUST create success then submit IOException preserves SUBMIT and result ids`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            repository.submitOpnameThrowable = IOException("dropped submit")

            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()

            val unknown = drafts.drafts.values.single()
            assertEquals(StockDraftStep.SUBMIT, unknown.step)
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, unknown.state)
            assertNotNull(unknown.resultId)
            assertNotNull(unknown.resultNumber)
            assertEquals(listOf("adjustStock", "submitOpname"), repository.sentOperations)

            repository.submitOpnameThrowable = null
            repository.sentOperations.clear()
            vm.resendDraft(unknown.localDraftId)
            advanceUntilIdle()

            assertEquals(listOf("submitOpname"), repository.sentOperations)
            val sent = drafts.drafts.values.single()
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals(unknown.resultId, sent.resultId)
            assertNotNull(sent.resultNumber)
        }

    @Test
    fun `OPNAME_CREATE create success then submit IOException preserves SUBMIT`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            repository.submitOpnameThrowable = IOException("dropped submit")

            vm.createOpname(
                Location.WAREHOUSE,
                listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
            )
            advanceUntilIdle()

            val unknown = drafts.drafts.values.single()
            assertEquals(StockDraftStep.SUBMIT, unknown.step)
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, unknown.state)
            assertNotNull(unknown.resultId)
            assertEquals(listOf("createOpname", "submitOpname"), repository.sentOperations)

            repository.submitOpnameThrowable = null
            repository.sentOperations.clear()
            vm.resendDraft(unknown.localDraftId)
            advanceUntilIdle()

            assertEquals(listOf("submitOpname"), repository.sentOperations)
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
        }

    @Test
    fun `ADJUST and OPNAME_CREATE IOException keep CREATE step and replay`() =
        runTest {
            val repository = FakeStockServerRepository().apply { adjustThrowable = IOException("create") }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()
            val adjustDraft = drafts.drafts.values.single()
            assertEquals(StockDraftStep.CREATE, adjustDraft.step)
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, adjustDraft.state)
            repository.adjustThrowable = null
            repository.sentOperations.clear()
            vm.resendDraft(adjustDraft.localDraftId)
            advanceUntilIdle()
            assertEquals(listOf("adjustStock", "submitOpname"), repository.sentOperations)

            repository.opnameCreateThrowable = IOException("create")
            vm.createOpname(
                Location.WAREHOUSE,
                listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
            )
            advanceUntilIdle()
            val opnameDraft = drafts.drafts.values.first { it.operation == StockDraftOperation.OPNAME_CREATE }
            assertEquals(StockDraftStep.CREATE, opnameDraft.step)
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, opnameDraft.state)
            repository.opnameCreateThrowable = null
            repository.sentOperations.clear()
            vm.resendDraft(opnameDraft.localDraftId)
            advanceUntilIdle()
            assertEquals(listOf("createOpname", "submitOpname"), repository.sentOperations)
        }

    @Test
    fun `RECEIVE and TRANSFER_CREATE IOException keep key and payload`() =
        runTest {
            val repository = FakeStockServerRepository().apply { receiveThrowable = IOException("receive") }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-IO",
                notes = "catatan",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            val receiveDraft = drafts.drafts.values.single()
            val receiveKey = receiveDraft.clientRequestId
            val receivePayload = receiveDraft.payloadJson
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, receiveDraft.state)

            repository.receiveThrowable = null
            repository.sentOperations.clear()
            vm.resendDraft(receiveDraft.localDraftId)
            advanceUntilIdle()
            assertEquals(receiveKey, repository.lastReceiveRequest?.clientRequestId)
            assertEquals(
                receivePayload,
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

            repository.transferThrowable = IOException("transfer")
            vm.createTransfer(
                Location.WAREHOUSE,
                Location.STORE,
                listOf(TransferLine("PRD-002", "U-002", BigDecimal.ONE)),
            )
            advanceUntilIdle()
            val transferDraft = drafts.drafts.values.first { it.operation == StockDraftOperation.TRANSFER_CREATE }
            val transferKey = transferDraft.clientRequestId
            val transferPayload = transferDraft.payloadJson
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, transferDraft.state)
            repository.transferThrowable = null
            vm.resendDraft(transferDraft.localDraftId)
            advanceUntilIdle()
            assertEquals(transferKey, repository.lastTransferRequest?.clientRequestId)
            assertEquals(
                transferPayload,
                drafts.drafts.values
                    .first { it.operation == StockDraftOperation.TRANSFER_CREATE }
                    .payloadJson,
            )
        }

    @Test
    fun `rapid double submit receipt creates one draft and one request`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val receiptsBefore = repository.receipts.size

            repeat(2) {
                vm.submitReceipt(
                    supplierId = "SUP-01",
                    reference = "INV-DOUBLE",
                    notes = "catatan",
                    lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
                )
            }
            assertTrue(vm.uiState.value.message == null)
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            assertEquals(1, repository.receiveCalls)
            assertEquals(receiptsBefore + 1, repository.receipts.size)
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `rapid double submit adjustment creates one adjustment and one submit`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            repeat(2) {
                vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            }
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            assertEquals(1, repository.sentOperations.count { it == "adjustStock" })
            assertEquals(1, repository.sentOperations.count { it == "submitOpname" })
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `rapid double create transfer creates one draft and one request`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            repeat(2) {
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                )
            }
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            assertEquals(1, repository.sentOperations.count { it == "createTransfer" })
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `rapid double create opname creates one draft and one submit`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            repeat(2) {
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
                )
            }
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            assertEquals(1, repository.sentOperations.count { it == "createOpname" })
            assertEquals(1, repository.sentOperations.count { it == "submitOpname" })
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.values
                    .single()
                    .state,
            )
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `rapid double complete and cancel transfer only send one request`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-002", "U-002", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            val first =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" && it.lines.single().productId == "PRD-001" }
            val second =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" && it.lines.single().productId == "PRD-002" }

            repeat(2) { vm.completeTransfer(first.id) }
            advanceUntilIdle()
            assertEquals(1, repository.sentOperations.count { it == "completeTransfer" })
            assertEquals(
                "COMPLETED",
                vm.uiState.value.transfers
                    .first { it.id == first.id }
                    .status,
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )

            repeat(2) { vm.cancelTransfer(second.id) }
            advanceUntilIdle()
            assertEquals(1, repository.sentOperations.count { it == "cancelTransfer" })
            assertEquals(
                "CANCELLED",
                vm.uiState.value.transfers
                    .first { it.id == second.id }
                    .status,
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )
        }

    @Test
    fun `cancel transfer in flight shows CANCEL and locks complete and second cancel`() =
        runTest {
            val repository = FakeStockServerRepository().apply { blockCancel = CompletableDeferred() }
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            val transfer =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" && it.lines.single().productId == "PRD-001" }
            repository.sentOperations.clear()

            repeat(2) { vm.cancelTransfer(transfer.id) }
            vm.completeTransfer(transfer.id)
            runCurrent()

            assertEquals(
                mapOf(transfer.id to TransferActionKind.CANCEL),
                vm.uiState.value.submittingTransferActions,
            )
            assertEquals(setOf(transfer.id), vm.uiState.value.submittingTransferIds)
            assertEquals(listOf("cancelTransfer"), repository.sentOperations)

            repository.blockCancel?.complete(Unit)
            advanceUntilIdle()
            assertTrue(
                vm.uiState.value.submittingTransferActions
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )
            assertEquals(
                "CANCELLED",
                vm.uiState.value.transfers
                    .first { it.id == transfer.id }
                    .status,
            )
        }

    @Test
    fun `complete transfer in flight shows COMPLETE and locks cancel and second complete`() =
        runTest {
            val repository = FakeStockServerRepository().apply { blockComplete = CompletableDeferred() }
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            val transfer =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" && it.lines.single().productId == "PRD-001" }
            repository.sentOperations.clear()

            repeat(2) { vm.completeTransfer(transfer.id) }
            vm.cancelTransfer(transfer.id)
            runCurrent()

            assertEquals(
                mapOf(transfer.id to TransferActionKind.COMPLETE),
                vm.uiState.value.submittingTransferActions,
            )
            assertEquals(setOf(transfer.id), vm.uiState.value.submittingTransferIds)
            assertEquals(listOf("completeTransfer"), repository.sentOperations)

            repository.blockComplete?.complete(Unit)
            advanceUntilIdle()
            assertTrue(
                vm.uiState.value.submittingTransferActions
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )
            assertEquals(
                "COMPLETED",
                vm.uiState.value.transfers
                    .first { it.id == transfer.id }
                    .status,
            )
        }

    @Test
    fun `cancel transfer guard releases after error so retry uses CANCEL`() =
        runTest {
            val repository = FakeStockServerRepository().apply { cancelError = AppError.ValidationFailed }
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            val transfer =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" && it.lines.single().productId == "PRD-001" }

            vm.cancelTransfer(transfer.id)
            advanceUntilIdle()

            assertTrue(
                vm.uiState.value.submittingTransferActions
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )
            assertEquals(
                "PENDING",
                vm.uiState.value.transfers
                    .first { it.id == transfer.id }
                    .status,
            )

            repository.cancelError = null
            vm.cancelTransfer(transfer.id)
            assertEquals(
                mapOf(transfer.id to TransferActionKind.CANCEL),
                vm.uiState.value.submittingTransferActions,
            )
            advanceUntilIdle()

            assertEquals(
                "CANCELLED",
                vm.uiState.value.transfers
                    .first { it.id == transfer.id }
                    .status,
            )
            assertEquals(2, repository.sentOperations.count { it == "cancelTransfer" })
            assertTrue(
                vm.uiState.value.submittingTransferActions
                    .isEmpty(),
            )
        }

    @Test
    fun `logout clears transfer action and next session can acquire it again`() =
        runTest {
            val repository = FakeStockServerRepository().apply { blockCancel = CompletableDeferred() }
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            val transfer =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" && it.lines.single().productId == "PRD-001" }
            val oldGate = repository.blockCancel!!
            vm.cancelTransfer(transfer.id)
            runCurrent()
            assertEquals(
                mapOf(transfer.id to TransferActionKind.CANCEL),
                vm.uiState.value.submittingTransferActions,
            )

            vm.logout()
            assertTrue(
                vm.uiState.value.submittingTransferActions
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )

            val newGate = CompletableDeferred<Unit>()
            repository.blockCancel = newGate
            vm.login("admin", "tokojojo123")
            advanceUntilIdle()
            vm.cancelTransfer(transfer.id)
            runCurrent()
            assertEquals(
                mapOf(transfer.id to TransferActionKind.CANCEL),
                vm.uiState.value.submittingTransferActions,
            )
            newGate.complete(Unit)
            advanceUntilIdle()
            assertTrue(
                vm.uiState.value.submittingTransferActions
                    .isEmpty(),
            )

            oldGate.complete(Unit)
            advanceUntilIdle()
            assertTrue(
                vm.uiState.value.submittingTransferActions
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )
            assertEquals(
                "CANCELLED",
                vm.uiState.value.transfers
                    .first { it.id == transfer.id }
                    .status,
            )
        }

    @Test
    fun `rapid double submit opname only sends one request`() =
        runTest {
            val repository = FakeStockServerRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            repeat(2) { vm.submitOpname("OPN-001") }
            advanceUntilIdle()

            assertEquals(1, repository.sentOperations.count { it == "submitOpname" })
        }

    @Test
    fun `submit can start again after a rejected create`() =
        runTest {
            val repository = FakeStockServerRepository().apply { transferError = AppError.ValidationFailed }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            assertEquals(
                StockDraftState.REJECTED,
                drafts.drafts.values
                    .single()
                    .state,
            )

            repository.transferError = null
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()

            assertEquals(2, drafts.drafts.size)
            assertEquals(2, repository.sentOperations.count { it == "createTransfer" })
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `complete transfer guard releases after error so retry works`() =
        runTest {
            val repository = FakeStockServerRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            advanceUntilIdle()
            val transfer =
                vm.uiState.value.transfers
                    .first { it.status == "PENDING" }

            repository.completeError = AppError.ValidationFailed
            vm.completeTransfer(transfer.id)
            advanceUntilIdle()
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )

            repository.completeError = null
            vm.completeTransfer(transfer.id)
            advanceUntilIdle()
            assertEquals(
                "COMPLETED",
                vm.uiState.value.transfers
                    .first { it.id == transfer.id }
                    .status,
            )
            assertEquals(2, repository.sentOperations.count { it == "completeTransfer" })
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )
        }

    @Test
    fun `logout clears active guards and next session can submit`() =
        runTest {
            val repository = FakeStockServerRepository().apply { blockAdjust = CompletableDeferred() }
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            runCurrent()
            assertTrue(StockDraftOperation.ADJUST in vm.uiState.value.submittingOperations)

            vm.logout()
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingTransferIds
                    .isEmpty(),
            )

            repository.blockAdjust = null
            vm.login("admin", "tokojojo123")
            advanceUntilIdle()
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()

            assertTrue(drafts.drafts.values.any { it.state == StockDraftState.SENT })
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `old session completion does not release new session guard`() =
        runTest {
            val repository = GatedAdjustRepository()
            val oldGate = CompletableDeferred<Unit>()
            val newGate = CompletableDeferred<Unit>()
            repository.gates.addLast(oldGate)
            repository.gates.addLast(newGate)
            val drafts = FakeStockDraftStore()
            val vm =
                StockViewModel(
                    scope = this,
                    repository = repository,
                    draftStore = drafts,
                    authRepository = FakeAuthRepository(),
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            runCurrent()
            assertTrue(StockDraftOperation.ADJUST in vm.uiState.value.submittingOperations)

            vm.confirmLogout(keepDrafts = true)
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )

            vm.login("admin", "tokojojo123")
            advanceUntilIdle()
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            runCurrent()
            assertTrue(StockDraftOperation.ADJUST in vm.uiState.value.submittingOperations)

            oldGate.complete(Unit)
            runCurrent()
            assertTrue(StockDraftOperation.ADJUST in vm.uiState.value.submittingOperations)

            newGate.complete(Unit)
            advanceUntilIdle()
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
            assertTrue(
                drafts.drafts.values.any {
                    it.operation == StockDraftOperation.ADJUST && it.state == StockDraftState.SENT
                },
            )
        }

    @Test
    fun `offline receive adjust transfer opname persist DRAFT and survive view model recreation`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-OFFLINE",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            assertTrue(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
                ),
            )
            advanceUntilIdle()

            assertEquals(4, drafts.drafts.size)
            assertEquals(4, vm.uiState.value.drafts.size)
            assertEquals(
                setOf(
                    StockDraftOperation.RECEIVE,
                    StockDraftOperation.ADJUST,
                    StockDraftOperation.TRANSFER_CREATE,
                    StockDraftOperation.OPNAME_CREATE,
                ),
                drafts.drafts.values
                    .map { it.operation }
                    .toSet(),
            )
            assertTrue(drafts.drafts.values.all { it.state == StockDraftState.DRAFT })
            assertTrue(repository.sentOperations.isEmpty())

            val recreated = viewModel(this, repository, drafts)
            recreated.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(4, recreated.uiState.value.drafts.size)
            assertTrue(
                recreated.uiState.value.drafts
                    .all { it.state == StockDraftState.DRAFT },
            )
            assertTrue(drafts.drafts.values.all { it.state == StockDraftState.DRAFT })
        }

    @Test
    fun `resend draft offline keeps DRAFT and emits clear message without request`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-OFFLINE-RESEND",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            val draft = drafts.drafts.values.single()

            vm.resendDraft(draft.localDraftId)
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            assertEquals(StockDraftState.DRAFT, drafts.drafts.getValue(draft.localDraftId).state)
            assertEquals(0, repository.receiveCalls)
            val message =
                vm.uiState.value.message
                    .orEmpty()
            assertTrue(message.contains("offline", ignoreCase = true))
            assertTrue(message.contains("tersimpan"))
        }

    @Test
    fun `resend draft online sends stored key and payload for all operations`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-ONLINE-RESEND",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine("PRD-001", "U-001", BigDecimal.ONE)),
                ),
            )
            assertTrue(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
                ),
            )
            advanceUntilIdle()
            val before = drafts.drafts.values.associateBy { it.operation }
            val payloads = before.mapValues { it.value.payloadJson }

            vm.setConnection(ConnectionState.ONLINE)
            before.values.forEach { vm.resendDraft(it.localDraftId) }
            advanceUntilIdle()

            val after = drafts.drafts.values.associateBy { it.operation }
            for ((operation, original) in before) {
                val current = after.getValue(operation)
                assertEquals(StockDraftState.SENT, current.state)
                assertEquals(original.clientRequestId, current.clientRequestId)
                assertEquals(payloads[operation], current.payloadJson)
            }
            assertEquals(1, repository.sentOperations.count { it == "receiveStock" })
            assertEquals(1, repository.sentOperations.count { it == "adjustStock" })
            assertEquals(1, repository.sentOperations.count { it == "createTransfer" })
            assertEquals(1, repository.sentOperations.count { it == "createOpname" })
            assertEquals(2, repository.sentOperations.count { it == "submitOpname" })
            assertEquals(before.getValue(StockDraftOperation.RECEIVE).clientRequestId, repository.lastReceiveRequest?.clientRequestId)
            assertEquals(before.getValue(StockDraftOperation.ADJUST).clientRequestId, repository.lastAdjustRequest?.clientRequestId)
            assertEquals(
                before.getValue(StockDraftOperation.TRANSFER_CREATE).clientRequestId,
                repository.lastTransferRequest?.clientRequestId,
            )
            assertEquals(
                before.getValue(StockDraftOperation.OPNAME_CREATE).clientRequestId,
                repository.lastOpnameRequest?.clientRequestId,
            )
            assertEquals(StockDraftStep.SUBMIT, after.getValue(StockDraftOperation.ADJUST).step)
            assertNotNull(after.getValue(StockDraftOperation.ADJUST).resultId)
            assertEquals(StockDraftStep.SUBMIT, after.getValue(StockDraftOperation.OPNAME_CREATE).step)
            assertNotNull(after.getValue(StockDraftOperation.OPNAME_CREATE).resultId)
        }

    @Test
    fun `submit with matching DRAFT resends old draft after normalizing quantity`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val stored =
                receivePayload(
                    clientRequestId = "key-norm",
                    reference = "INV-NORM",
                    qty = "1.5",
                    notes = "catatan",
                )
            drafts.save(
                draft(
                    "draft-norm",
                    "key-norm",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(stored),
                ).copy(notes = "catatan"),
            )
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-NORM",
                notes = "catatan",
                lines = listOf(ReceiveLine("PRD-001", "U-001", requireNotNull(parseQuantity("1,5")), 64_200)),
            )
            advanceUntilIdle()

            val surviving = drafts.drafts.values.single()
            assertEquals("draft-norm", surviving.localDraftId)
            assertEquals("key-norm", surviving.clientRequestId)
            assertEquals(StockDraftState.SENT, surviving.state)
            assertEquals(1, repository.receiveCalls)
            assertEquals("key-norm", repository.lastReceiveRequest?.clientRequestId)
        }

    @Test
    fun `submit with different payload while DRAFT exists is blocked and mentions stored draft`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-DIFF",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()
            val original = drafts.drafts.values.single()
            vm.setConnection(ConnectionState.ONLINE)

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-DIFF",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal("2"), 64_200)),
            )
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            val surviving = drafts.drafts.values.single()
            assertEquals(original.localDraftId, surviving.localDraftId)
            assertEquals(original.clientRequestId, surviving.clientRequestId)
            assertEquals(StockDraftState.DRAFT, surviving.state)
            assertEquals(0, repository.receiveCalls)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("tersimpan"),
            )
        }

    @Test
    fun `submit with matching second draft resends it when DRAFT and UNKNOWN_OUTCOME are pending`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val unknownPayload = receivePayload("key-unknown", "INV-UNKNOWN")
            val matchingPayload = receivePayload("key-matching", "INV-MATCH-MIXED", qty = "1.5")
            drafts.save(
                draft(
                    "draft-unknown",
                    "key-unknown",
                    StockDraftState.UNKNOWN_OUTCOME,
                    payloadJson = StockDraftPayloadCodec.encode(unknownPayload),
                    createdAt = 1L,
                ),
            )
            drafts.save(
                draft(
                    "draft-matching",
                    "key-matching",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(matchingPayload),
                    createdAt = 2L,
                ),
            )
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-MATCH-MIXED",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", requireNotNull(parseQuantity("1,5")), 64_200)),
            )
            advanceUntilIdle()

            assertEquals(1, repository.receiveCalls)
            assertEquals("key-matching", repository.lastReceiveRequest?.clientRequestId)
            assertEquals(matchingPayload, repository.lastReceiveRequest)
            assertEquals(setOf("draft-unknown", "draft-matching"), drafts.drafts.keys)
            assertEquals(
                setOf("key-unknown", "key-matching"),
                drafts.drafts.values
                    .map { it.clientRequestId }
                    .toSet(),
            )
            assertEquals(
                StockDraftState.UNKNOWN_OUTCOME,
                drafts.drafts.getValue("draft-unknown").state,
            )
            val sent = drafts.drafts.getValue("draft-matching")
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals("key-matching", sent.clientRequestId)
            assertEquals(StockDraftPayloadCodec.encode(matchingPayload), sent.payloadJson)
        }

    @Test
    fun `submit with matching second DRAFT resends that draft when two DRAFT are pending`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val firstPayload = receivePayload("key-first", "INV-FIRST")
            val secondPayload = receivePayload("key-second", "INV-SECOND", qty = "1.50")
            drafts.save(
                draft(
                    "draft-first",
                    "key-first",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(firstPayload),
                    createdAt = 1L,
                ),
            )
            drafts.save(
                draft(
                    "draft-second",
                    "key-second",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(secondPayload),
                    createdAt = 2L,
                ),
            )
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-SECOND",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", requireNotNull(parseQuantity("1,5")), 64_200)),
            )
            advanceUntilIdle()

            assertEquals(1, repository.receiveCalls)
            assertEquals("key-second", repository.lastReceiveRequest?.clientRequestId)
            assertEquals(secondPayload, repository.lastReceiveRequest)
            assertEquals(setOf("draft-first", "draft-second"), drafts.drafts.keys)
            assertEquals(
                setOf("key-first", "key-second"),
                drafts.drafts.values
                    .map { it.clientRequestId }
                    .toSet(),
            )
            assertEquals(StockDraftState.DRAFT, drafts.drafts.getValue("draft-first").state)
            val sent = drafts.drafts.getValue("draft-second")
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals("key-second", sent.clientRequestId)
            assertEquals(StockDraftPayloadCodec.encode(secondPayload), sent.payloadJson)
        }

    @Test
    fun `submit matching neither of two pending drafts is blocked without new draft or request`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val unknownPayload = receivePayload("key-unknown", "INV-UNKNOWN")
            val draftPayload = receivePayload("key-draft", "INV-DRAFT")
            drafts.save(
                draft(
                    "draft-unknown",
                    "key-unknown",
                    StockDraftState.UNKNOWN_OUTCOME,
                    payloadJson = StockDraftPayloadCodec.encode(unknownPayload),
                    createdAt = 1L,
                ),
            )
            drafts.save(
                draft(
                    "draft-pending",
                    "key-draft",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(draftPayload),
                    createdAt = 2L,
                ),
            )
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-NO-MATCH",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            advanceUntilIdle()

            assertEquals(0, repository.receiveCalls)
            assertEquals(setOf("draft-unknown", "draft-pending"), drafts.drafts.keys)
            assertEquals(
                setOf("key-unknown", "key-draft"),
                drafts.drafts.values
                    .map { it.clientRequestId }
                    .toSet(),
            )
            assertEquals(
                StockDraftState.UNKNOWN_OUTCOME,
                drafts.drafts.getValue("draft-unknown").state,
            )
            assertEquals(StockDraftState.DRAFT, drafts.drafts.getValue("draft-pending").state)
            val message =
                vm.uiState.value.message
                    .orEmpty()
            assertTrue(message.contains("tersimpan"))
            assertTrue(message.contains("belum diketahui"))
        }

    @Test
    fun `duplicate matching pending drafts resend UNKNOWN_OUTCOME then oldest createdAt`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val matchingPayloads =
                listOf(
                    Triple("draft-oldest-draft", "key-oldest-draft", StockDraftState.DRAFT) to 1L,
                    Triple("draft-newer-draft", "key-newer-draft", StockDraftState.DRAFT) to 5L,
                    Triple("draft-newer-unknown", "key-newer-unknown", StockDraftState.UNKNOWN_OUTCOME) to 30L,
                    Triple("draft-oldest-unknown", "key-oldest-unknown", StockDraftState.UNKNOWN_OUTCOME) to 10L,
                )
            matchingPayloads.forEach { (identity, createdAt) ->
                val (localDraftId, clientRequestId, state) = identity
                drafts.save(
                    draft(
                        localDraftId,
                        clientRequestId,
                        state,
                        payloadJson =
                            StockDraftPayloadCodec.encode(
                                receivePayload(clientRequestId, "INV-DUPLICATE", qty = "1.5"),
                            ),
                        createdAt = createdAt,
                    ),
                )
            }
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-DUPLICATE",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", requireNotNull(parseQuantity("1,5")), 64_200)),
            )
            advanceUntilIdle()

            assertEquals(1, repository.receiveCalls)
            assertEquals("key-oldest-unknown", repository.lastReceiveRequest?.clientRequestId)
            assertEquals(4, drafts.drafts.size)
            assertEquals(
                setOf(
                    "key-oldest-draft",
                    "key-newer-draft",
                    "key-newer-unknown",
                    "key-oldest-unknown",
                ),
                drafts.drafts.values
                    .map { it.clientRequestId }
                    .toSet(),
            )
            assertEquals(
                StockDraftState.SENT,
                drafts.drafts.getValue("draft-oldest-unknown").state,
            )
            assertEquals(
                StockDraftState.DRAFT,
                drafts.drafts.getValue("draft-oldest-draft").state,
            )
            assertEquals(
                StockDraftState.DRAFT,
                drafts.drafts.getValue("draft-newer-draft").state,
            )
            assertEquals(
                StockDraftState.UNKNOWN_OUTCOME,
                drafts.drafts.getValue("draft-newer-unknown").state,
            )
        }

    @Test
    fun `discard DRAFT removes only selected draft`() =
        runTest {
            val drafts = FakeStockDraftStore()
            drafts.save(draft("draft-1", "key-1", StockDraftState.DRAFT))
            drafts.save(draft("draft-2", "key-2", StockDraftState.DRAFT))
            val vm = viewModel(this, drafts = drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.discardDraft("draft-1")
            advanceUntilIdle()

            assertEquals(setOf("draft-2"), drafts.drafts.keys)
            assertEquals(1, vm.uiState.value.drafts.size)
            assertEquals("Draft dibuang.", vm.uiState.value.message)
        }

    @Test
    fun `double resend and concurrent submit use the guard and only mark the target draft`() =
        runTest {
            val delegate = FakeStockServerRepository()
            val repository = GatedReceiveRepository(delegate)
            val drafts = FakeStockDraftStore()
            val firstPayload = receivePayload("key-1", "INV-1", qty = "1.000")
            val secondPayload = receivePayload("key-2", "INV-2", qty = "2.000")
            drafts.save(
                draft(
                    "draft-1",
                    "key-1",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(firstPayload),
                ),
            )
            drafts.save(
                draft(
                    "draft-2",
                    "key-2",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(secondPayload),
                ),
            )
            val vm =
                StockViewModel(
                    scope = this,
                    repository = repository,
                    draftStore = drafts,
                    authRepository = FakeAuthRepository(),
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.resendDraft("draft-1")
            vm.resendDraft("draft-1")
            assertTrue(StockDraftOperation.RECEIVE in vm.uiState.value.submittingOperations)
            assertEquals(setOf("draft-1"), vm.uiState.value.submittingDraftIds)
            vm.resendDraft("draft-2")
            assertEquals(setOf("draft-1"), vm.uiState.value.submittingDraftIds)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-1",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal.ONE, 64_200)),
            )
            assertEquals(2, drafts.drafts.size)
            runCurrent()
            assertEquals(setOf("draft-1"), vm.uiState.value.submittingDraftIds)
            assertEquals(StockDraftState.SENDING, drafts.drafts.getValue("draft-1").state)

            repository.gate.complete(Unit)
            advanceUntilIdle()

            assertEquals(1, delegate.receiveCalls)
            assertEquals(StockDraftState.SENT, drafts.drafts.getValue("draft-1").state)
            assertEquals(StockDraftState.DRAFT, drafts.drafts.getValue("draft-2").state)
            assertTrue(
                vm.uiState.value.submittingDraftIds
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )

            delegate.receiveError = AppError.ValidationFailed
            vm.resendDraft("draft-2")
            advanceUntilIdle()

            assertEquals(StockDraftState.REJECTED, drafts.drafts.getValue("draft-2").state)
            assertEquals(2, delegate.receiveCalls)
            assertTrue(
                vm.uiState.value.submittingDraftIds
                    .isEmpty(),
            )
            assertTrue(
                vm.uiState.value.submittingOperations
                    .isEmpty(),
            )
        }

    @Test
    fun `resend DRAFT failure maps unknown and validation outcomes without changing key`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val timeoutPayload = receivePayload("key-timeout", "INV-TO", qty = "1.000")
            val invalidPayload = receivePayload("key-invalid", "INV-IN", qty = "2.000")
            drafts.save(
                draft(
                    "draft-timeout",
                    "key-timeout",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(timeoutPayload),
                ),
            )
            drafts.save(
                draft(
                    "draft-invalid",
                    "key-invalid",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(invalidPayload),
                ),
            )
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            repository.receiveError = AppError.Unknown()
            vm.resendDraft("draft-timeout")
            advanceUntilIdle()
            val unknown = drafts.drafts.getValue("draft-timeout")
            assertEquals(StockDraftState.UNKNOWN_OUTCOME, unknown.state)
            assertEquals("key-timeout", unknown.clientRequestId)
            assertEquals(StockDraftPayloadCodec.encode(timeoutPayload), unknown.payloadJson)
            assertEquals(1, repository.receiveCalls)

            repository.receiveError = null
            vm.resendDraft("draft-timeout")
            advanceUntilIdle()
            assertEquals(StockDraftState.SENT, drafts.drafts.getValue("draft-timeout").state)
            assertEquals(2, repository.receiveCalls)
            assertEquals("key-timeout", repository.lastReceiveRequest?.clientRequestId)

            repository.receiveError = AppError.ValidationFailed
            vm.resendDraft("draft-invalid")
            advanceUntilIdle()
            val rejected = drafts.drafts.getValue("draft-invalid")
            assertEquals(StockDraftState.REJECTED, rejected.state)
            assertEquals("VALIDATION_FAILED", rejected.lastErrorCode)
            assertEquals("key-invalid", rejected.clientRequestId)
            assertEquals(3, repository.receiveCalls)
        }

    @Test
    fun `UNKNOWN OUTCOME and REJECTED drafts keep existing behavior`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val unknownPayload = receivePayload("key-unknown", "INV-UNKNOWN", qty = "1.000")
            val rejectedPayload =
                AdjustStockRequest(
                    clientRequestId = "key-rejected",
                    location = "STORE",
                    productId = "PRD-003",
                    physicalQty = "83.000",
                    systemQty = "85.000",
                    reason = "Kemasan sobek",
                )
            drafts.save(
                draft(
                    "draft-unknown",
                    "key-unknown",
                    StockDraftState.UNKNOWN_OUTCOME,
                    payloadJson = StockDraftPayloadCodec.encode(unknownPayload),
                ),
            )
            drafts.save(
                draft(
                    "draft-rejected",
                    "key-rejected",
                    StockDraftState.REJECTED,
                    StockDraftOperation.ADJUST,
                    payloadJson = StockDraftPayloadCodec.encode(rejectedPayload),
                ),
            )
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-OTHER",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", BigDecimal("2"), 64_200)),
            )
            advanceUntilIdle()
            assertEquals(2, drafts.drafts.size)
            assertEquals(0, repository.receiveCalls)
            val message =
                vm.uiState.value.message
                    .orEmpty()
            assertTrue(message.contains("belum diketahui"))
            assertTrue(message.contains("tersimpan"))

            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()
            assertEquals(3, drafts.drafts.size)
            val rejected = drafts.drafts.getValue("draft-rejected")
            assertEquals(StockDraftState.REJECTED, rejected.state)
            assertEquals("key-rejected", rejected.clientRequestId)
            val sentAdjust =
                drafts.drafts.values.first {
                    it.operation == StockDraftOperation.ADJUST &&
                        it.localDraftId != "draft-rejected" &&
                        it.state == StockDraftState.SENT
                }
            assertNotEquals("key-rejected", sentAdjust.clientRequestId)
            assertEquals(1, repository.sentOperations.count { it == "adjustStock" })
            assertEquals(1, repository.sentOperations.count { it == "submitOpname" })
        }

    @Test
    fun `submit adjustment with matching SUBMIT draft submits existing opname only`() =
        runTest {
            val repository = FakeStockServerRepository()
            val created =
                (
                    repository.adjustStock(
                        StockSession("user-1", "device-1", "WAREHOUSE"),
                        AdjustStockRequest("seed-adjust-submit", "STORE", "PRD-003", "83.000", "85.000", "Kemasan sobek"),
                    ) as StockResult.Success
                ).data
            val payload =
                AdjustStockRequest(
                    clientRequestId = "key-adjust-submit",
                    location = "STORE",
                    productId = "PRD-003",
                    physicalQty = "83.000",
                    systemQty = "85.000",
                    reason = "Kemasan sobek",
                )
            val drafts = FakeStockDraftStore()
            drafts.save(
                draft(
                    "adjust-submit-draft",
                    "key-adjust-submit",
                    StockDraftState.UNKNOWN_OUTCOME,
                    StockDraftOperation.ADJUST,
                    StockDraftStep.SUBMIT,
                    payloadJson = StockDraftPayloadCodec.encode(payload),
                    resultId = created.id,
                ).copy(resultNumber = created.number),
            )
            val adjustmentsBefore = repository.adjustments.size
            val opnamesBefore = repository.opnames.size
            repository.sentOperations.clear()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitAdjustment("PRD-003", Location.STORE, BigDecimal("83"), "Kemasan sobek")
            advanceUntilIdle()

            assertEquals(listOf("submitOpname"), repository.sentOperations)
            assertEquals(adjustmentsBefore, repository.adjustments.size)
            assertEquals(opnamesBefore, repository.opnames.size)
            assertEquals(1, drafts.drafts.size)
            val sent = drafts.drafts.values.single()
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals(StockDraftStep.SUBMIT, sent.step)
            assertEquals(created.id, sent.resultId)
            assertEquals("key-adjust-submit", sent.clientRequestId)
        }

    @Test
    fun `create opname with matching SUBMIT draft submits existing opname only`() =
        runTest {
            val repository = FakeStockServerRepository()
            val created =
                (
                    repository.createOpname(
                        StockSession("user-1", "device-1", "WAREHOUSE"),
                        CreateOpnameRequest(
                            "seed-opname-submit",
                            "WAREHOUSE",
                            listOf(CreateOpnameItemRequest("PRD-001", "44.000")),
                        ),
                    ) as StockResult.Success
                ).data
            val payload =
                CreateOpnameRequest(
                    clientRequestId = "key-opname-submit",
                    location = "WAREHOUSE",
                    items = listOf(CreateOpnameItemRequest("PRD-001", "44.000")),
                )
            val drafts = FakeStockDraftStore()
            drafts.save(
                draft(
                    "opname-submit-draft",
                    "key-opname-submit",
                    StockDraftState.UNKNOWN_OUTCOME,
                    StockDraftOperation.OPNAME_CREATE,
                    StockDraftStep.SUBMIT,
                    payloadJson = StockDraftPayloadCodec.encode(payload),
                    resultId = created.id,
                ).copy(resultNumber = created.number),
            )
            val adjustmentsBefore = repository.adjustments.size
            val opnamesBefore = repository.opnames.size
            repository.sentOperations.clear()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertFalse(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(OpnameItem("PRD-001", BigDecimal("45"), BigDecimal("44"))),
                ),
            )
            advanceUntilIdle()

            assertEquals(listOf("submitOpname"), repository.sentOperations)
            assertEquals(adjustmentsBefore, repository.adjustments.size)
            assertEquals(opnamesBefore, repository.opnames.size)
            assertEquals(1, drafts.drafts.size)
            val sent = drafts.drafts.values.single()
            assertEquals(StockDraftState.SENT, sent.state)
            assertEquals(StockDraftStep.SUBMIT, sent.step)
            assertEquals(created.id, sent.resultId)
            assertEquals("key-opname-submit", sent.clientRequestId)
        }

    @Test
    fun `drafts from another user or device are not visible or resent after switch`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val ownPayload = receivePayload("key-own", "INV-OWN")
            drafts.save(
                draft(
                    "draft-own",
                    "key-own",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(ownPayload),
                ),
            )
            drafts.save(
                draft(
                    "draft-other-user",
                    "key-other-user",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(receivePayload("key-other-user", "INV-OTHER-USER")),
                ).copy(userId = "user-2"),
            )
            drafts.save(
                draft(
                    "draft-other-device",
                    "key-other-device",
                    StockDraftState.DRAFT,
                    payloadJson = StockDraftPayloadCodec.encode(receivePayload("key-other-device", "INV-OTHER-DEVICE")),
                ).copy(deviceId = "device-2"),
            )
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(
                listOf("draft-own"),
                vm.uiState.value.drafts
                    .map { it.localDraftId },
            )
            assertEquals(setOf("draft-own"), drafts.drafts.keys)
            vm.resendDraft("draft-other-user")
            vm.resendDraft("draft-other-device")
            advanceUntilIdle()
            assertEquals(0, repository.receiveCalls)

            vm.confirmLogout(keepDrafts = true)
            advanceUntilIdle()
            vm.login("admin", "tokojojo123")
            advanceUntilIdle()

            assertEquals(
                emptyList<String>(),
                vm.uiState.value.drafts
                    .map { it.localDraftId },
            )
            assertEquals(0, drafts.drafts.size)
            vm.resendDraft("draft-own")
            advanceUntilIdle()
            assertEquals(0, repository.receiveCalls)
        }

    private fun receivePayload(
        clientRequestId: String,
        reference: String,
        qty: String = "1.000",
        unitCost: String = "64200.00",
        notes: String? = null,
    ) = ReceiveStockRequest(
        clientRequestId = clientRequestId,
        supplierId = "SUP-01",
        supplierInvoiceNo = reference,
        location = "WAREHOUSE",
        notes = notes,
        items = listOf(ReceiveStockItemRequest("PRD-001", "U-001", qty, unitCost)),
    )

    private fun draft(
        localDraftId: String,
        clientRequestId: String,
        state: StockDraftState,
        operation: StockDraftOperation = StockDraftOperation.RECEIVE,
        step: StockDraftStep = StockDraftStep.CREATE,
        payloadJson: String = "{}",
        resultId: String? = null,
        createdAt: Long = 1L,
    ) = StockDraft(
        localDraftId = localDraftId,
        userId = "user-1",
        deviceId = "device-1",
        operation = operation,
        clientRequestId = clientRequestId,
        payloadJson = payloadJson,
        notes = null,
        reason = null,
        step = step,
        state = state,
        createdAt = createdAt,
        updatedAt = createdAt,
        resultId = resultId,
    )
}

private class GatedAdjustRepository(
    private val delegate: FakeStockServerRepository = FakeStockServerRepository(),
) : StockRepository by delegate {
    val gates = ArrayDeque<CompletableDeferred<Unit>>()
    private var calls = 0

    override suspend fun adjustStock(
        session: StockSession,
        request: AdjustStockRequest,
    ): StockResult<Adjustment> {
        val gate = gates.getOrNull(calls++)
        if (gate != null) withContext(NonCancellable) { gate.await() }
        return delegate.adjustStock(session, request)
    }
}

private class GatedReceiveRepository(
    private val delegate: FakeStockServerRepository = FakeStockServerRepository(),
) : StockRepository by delegate {
    val gate = CompletableDeferred<Unit>()

    override suspend fun receiveStock(
        session: StockSession,
        request: ReceiveStockRequest,
    ): StockResult<Receipt> {
        withContext(NonCancellable) { gate.await() }
        return delegate.receiveStock(session, request)
    }
}
