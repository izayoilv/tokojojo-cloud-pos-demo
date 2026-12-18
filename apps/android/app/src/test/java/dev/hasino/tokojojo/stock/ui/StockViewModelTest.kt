package dev.hasino.tokojojo.stock.ui

import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthDevice
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthUser
import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.FakeStockDraftStore
import dev.hasino.tokojojo.stock.data.FakeStockServerRepository
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.MockStockRepository
import dev.hasino.tokojojo.stock.data.OpnameItem
import dev.hasino.tokojojo.stock.data.Paged
import dev.hasino.tokojojo.stock.data.ProductQuery
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.StockDraft
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.StockDraftState
import dev.hasino.tokojojo.stock.data.StockDraftStep
import dev.hasino.tokojojo.stock.data.StockPreferences
import dev.hasino.tokojojo.stock.data.StockProduct
import dev.hasino.tokojojo.stock.data.StockRepository
import dev.hasino.tokojojo.stock.data.StockResult
import dev.hasino.tokojojo.stock.data.StockSession
import dev.hasino.tokojojo.stock.data.TextSize
import dev.hasino.tokojojo.stock.data.ThemeMode
import dev.hasino.tokojojo.stock.data.TransferLine
import dev.hasino.tokojojo.stock.ui.navigation.HomeKey
import dev.hasino.tokojojo.stock.ui.navigation.navTitle
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigDecimal

@OptIn(ExperimentalCoroutinesApi::class)
class StockViewModelTest {
    private fun viewModel(
        scope: kotlinx.coroutines.CoroutineScope,
        repository: StockRepository = FakeStockServerRepository(),
        draftStore: dev.hasino.tokojojo.stock.data.StockDraftStore = FakeStockDraftStore(),
    ) = StockViewModel(
        scope = scope,
        repository = repository,
        authRepository = FakeAuthRepository(),
        draftStore = draftStore,
        delayMillis = 0,
    )

    @Test
    fun `login loads warehouse data`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(
                "Hendra Saputra",
                vm.uiState.value.session
                    ?.name,
            )
            assertEquals(12, vm.uiState.value.products.size)
            assertNull(vm.uiState.value.loginError)
            assertEquals(DeviceStatus.APPROVED, vm.uiState.value.device.status)
        }

    @Test
    fun `stock catalog query requests only active products`() =
        runTest {
            val repository = ProductQueryRecordingRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(repository.queries.isNotEmpty())
            assertTrue(repository.queries.all { it.isActive == true })
        }

    @Test
    fun `greeting follows the signed-in user name instead of username`() =
        runTest {
            val vm = viewModel(this)
            vm.login("admin", "tokojojo123")
            advanceUntilIdle()

            val session = vm.uiState.value.session
            assertEquals("Admin Toko", session?.name)
            assertEquals("admin", session?.username)
            assertEquals(
                "Selamat pagi, Admin Toko",
                navTitle(HomeKey, session?.name).second,
            )
        }

    @Test
    fun `repeated login taps while loading launch one request`() =
        runTest {
            val auth = SlowAuthRepository()
            val vm = StockViewModel(repository = MockStockRepository(), scope = this, authRepository = auth, delayMillis = 0)

            vm.login("gudang", "password")
            vm.login("gudang", "password")
            runCurrent()

            assertEquals(1, auth.loginCalls)
            advanceUntilIdle()
        }

    @Test
    fun `refresh without session keeps last sync placeholder`() =
        runTest {
            val vm = viewModel(this)
            assertEquals("—", vm.uiState.value.lastSync)

            vm.refresh()
            advanceUntilIdle()

            assertEquals("—", vm.uiState.value.lastSync)
            assertEquals("Data diperbarui.", vm.uiState.value.message)
        }

    @Test
    fun `login rejects bad credentials`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "salah")
            advanceUntilIdle()

            assertNull(vm.uiState.value.session)
            assertEquals("Username atau password salah.", vm.uiState.value.loginError)
        }

    @Test
    fun `receipt sends normalized multi-unit line and refreshes server stock`() =
        runTest {
            val repository = FakeStockServerRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val receiptsBefore = vm.uiState.value.receipts.size

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-001",
                notes = "Catatan supplier",
                lines = listOf(ReceiveLine("PRD-003", "U-013", quantity = 2.toBigDecimal(), unitCost = 110_000)),
            )
            advanceUntilIdle()

            val product =
                vm.uiState.value.products
                    .first { it.id == "PRD-003" }
            assertEquals(0, product.warehouseStock.compareTo(BigDecimal("400")))
            assertEquals(receiptsBefore + 1, vm.uiState.value.receipts.size)
            val request = repository.lastReceiveRequest
            assertNotNull(request)
            assertEquals("2.000", request?.items?.single()?.qty)
            assertEquals("110000.00", request?.items?.single()?.unitCost)
            assertEquals("Catatan supplier", request?.notes)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Penerimaan"),
            )
        }

    @Test
    fun `receipt rejects a missing unit cost`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val receiptsBefore = vm.uiState.value.receipts.size

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-003",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", quantity = 1.toBigDecimal(), unitCost = 0)),
            )
            advanceUntilIdle()

            assertEquals("Harga satuan wajib diisi.", vm.uiState.value.message)
            assertEquals(receiptsBefore, vm.uiState.value.receipts.size)
        }

    @Test
    fun `offline receipt persists a draft and sends only on explicit resend`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val before =
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock
            vm.setConnection(ConnectionState.OFFLINE)

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-002",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", quantity = 1.toBigDecimal(), unitCost = 64_200)),
            )
            advanceUntilIdle()

            val draft =
                vm.uiState.value.drafts
                    .single()
            assertEquals(dev.hasino.tokojojo.stock.data.StockDraftState.DRAFT, draft.state)
            assertEquals(0, repository.receiveCalls)
            assertEquals(
                before,
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )

            vm.setConnection(ConnectionState.ONLINE)
            assertEquals(0, repository.receiveCalls)
            vm.resendDraft(draft.localDraftId)
            advanceUntilIdle()

            assertEquals(1, repository.receiveCalls)
            assertEquals(
                dev.hasino.tokojojo.stock.data.StockDraftState.SENT,
                vm.uiState.value.drafts
                    .single()
                    .state,
            )
            assertEquals(draft.clientRequestId, repository.lastReceiveRequest?.clientRequestId)
            assertEquals(
                0,
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock
                    .compareTo(before + BigDecimal.ONE),
            )
        }

    @Test
    fun `adjustment waits for approval without changing stock`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitAdjustment("PRD-003", Location.STORE, physicalQty = 83.toBigDecimal(), reason = "Kemasan sobek")
            advanceUntilIdle()

            val adjustment =
                vm.uiState.value.adjustments
                    .first()
            assertEquals(0, (adjustment.physicalQty - adjustment.systemQty).compareTo(BigDecimal("-2")))
            assertEquals("PENDING", adjustment.status)
            assertNotNull(adjustment.submittedAt)
            assertEquals(
                0,
                vm.uiState.value.products
                    .first { it.id == "PRD-003" }
                    .storeStock
                    .compareTo(BigDecimal("85")),
            )
        }

    @Test
    fun `successful adjustment signals the form to reset once`() =
        runTest {
            val repository = FakeStockServerRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertEquals(0, vm.uiState.value.adjustFormResetVersion)

            vm.submitAdjustment("PRD-003", Location.STORE, physicalQty = 83.toBigDecimal(), reason = "Kemasan sobek")
            advanceUntilIdle()

            assertEquals(1, vm.uiState.value.adjustFormResetVersion)
            assertEquals(1, repository.sentOperations.count { it == "adjustStock" })
            assertEquals(1, repository.sentOperations.count { it == "submitOpname" })
        }

    @Test
    fun `offline or rejected adjustment does not signal the form to reset`() =
        runTest {
            val offlineDrafts = FakeStockDraftStore()
            val offlineVm = viewModel(this, FakeStockServerRepository(), offlineDrafts)
            offlineVm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            offlineVm.setConnection(ConnectionState.OFFLINE)

            offlineVm.submitAdjustment("PRD-003", Location.STORE, physicalQty = 83.toBigDecimal(), reason = "Kemasan sobek")
            advanceUntilIdle()

            assertEquals(0, offlineVm.uiState.value.adjustFormResetVersion)
            assertEquals(
                StockDraftState.DRAFT,
                offlineDrafts.drafts.values
                    .single()
                    .state,
            )

            val failingVm =
                viewModel(
                    this,
                    FakeStockServerRepository().apply { adjustError = AppError.ValidationFailed },
                )
            failingVm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            failingVm.submitAdjustment("PRD-003", Location.STORE, physicalQty = 83.toBigDecimal(), reason = "Kemasan sobek")
            advanceUntilIdle()

            assertEquals(0, failingVm.uiState.value.adjustFormResetVersion)
        }

    @Test
    fun `adjustment rejects a blank reason`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val before = vm.uiState.value.adjustments.size

            vm.submitAdjustment("PRD-001", Location.WAREHOUSE, physicalQty = 10.toBigDecimal(), reason = "   ")
            advanceUntilIdle()

            assertEquals(before, vm.uiState.value.adjustments.size)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Alasan"),
            )
            assertEquals(
                BigDecimal("45"),
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )
        }

    @Test
    fun `multi-line transfer validates quantity and duplicates then creates a draft`() =
        runTest {
            val repository = FakeStockServerRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val products = vm.uiState.value.products
            val first = products.first { it.id == "PRD-001" }
            val second = products.first { it.id == "PRD-002" }
            val transfersBefore = vm.uiState.value.transfers.size
            val firstUnit = first.baseUnit.id
            val secondUnit = second.baseUnit.id

            assertFalse(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine(first.id, firstUnit, quantity = 0.toBigDecimal())),
                ),
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("lebih dari nol"),
            )

            assertFalse(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(
                        TransferLine(first.id, firstUnit, quantity = 1.toBigDecimal()),
                        TransferLine(first.id, firstUnit, quantity = 1.toBigDecimal()),
                    ),
                ),
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("duplikat"),
            )

            assertTrue(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(
                        TransferLine(first.id, firstUnit, quantity = 1.toBigDecimal()),
                        TransferLine(second.id, secondUnit, quantity = 2.toBigDecimal()),
                    ),
                ),
            )
            advanceUntilIdle()

            assertEquals(transfersBefore + 1, vm.uiState.value.transfers.size)
            assertEquals(
                dev.hasino.tokojojo.stock.data.StockDraftState.SENT,
                vm.uiState.value.drafts
                    .single()
                    .state,
            )
            assertEquals(2, repository.lastTransferRequest?.items?.size)
        }

    @Test
    fun `opname validates negative physical counts and duplicate products`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val opnamesBefore = vm.uiState.value.opnames.size

            assertFalse(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(OpnameItem("PRD-001", systemQty = 45.toBigDecimal(), physicalQty = -1.toBigDecimal())),
                ),
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("fisik"),
            )

            assertFalse(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(
                        OpnameItem("PRD-001", systemQty = 45.toBigDecimal(), physicalQty = 44.toBigDecimal()),
                        OpnameItem("PRD-001", systemQty = 45.toBigDecimal(), physicalQty = 43.toBigDecimal()),
                    ),
                ),
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("duplikat"),
            )

            assertTrue(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(
                        OpnameItem("PRD-001", systemQty = 45.toBigDecimal(), physicalQty = 44.toBigDecimal()),
                        OpnameItem("PRD-002", systemQty = 12.toBigDecimal(), physicalQty = 12.toBigDecimal()),
                    ),
                ),
            )
            advanceUntilIdle()

            assertEquals(opnamesBefore + 1, vm.uiState.value.opnames.size)
            assertNotNull(
                vm.uiState.value.opnames
                    .first()
                    .submittedAt,
            )
            assertEquals(
                dev.hasino.tokojojo.stock.data.StockDraftState.SENT,
                vm.uiState.value.drafts
                    .single()
                    .state,
            )
        }

    @Test
    fun `completing a transfer uses server state and refresh`() =
        runTest {
            val repository = FakeStockServerRepository()
            val vm = viewModel(this, repository)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val transfersBefore = vm.uiState.value.transfers.size
            val created =
                vm.createTransfer(
                    from = Location.WAREHOUSE,
                    to = Location.STORE,
                    lines = listOf(TransferLine("PRD-001", "U-001", quantity = 5.toBigDecimal())),
                )
            advanceUntilIdle()

            assertTrue(created)
            assertEquals(transfersBefore + 1, vm.uiState.value.transfers.size)
            val transfer =
                vm.uiState.value.transfers
                    .first { it.id.startsWith("TRF-") }
            vm.completeTransfer(transfer.id)
            advanceUntilIdle()

            assertEquals(
                "COMPLETED",
                vm.uiState.value.transfers
                    .first { it.id == transfer.id }
                    .status,
            )
        }

    @Test
    fun `logout discard wipes drafts and keeps stock unchanged`() =
        runTest {
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, draftStore = drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val stockBefore =
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock
            vm.setConnection(ConnectionState.OFFLINE)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-QUEUE",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", quantity = 1.toBigDecimal(), unitCost = 64_200)),
            )
            advanceUntilIdle()
            assertEquals(1, drafts.drafts.size)
            assertEquals(
                stockBefore,
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )

            vm.logout()
            advanceUntilIdle()

            assertEquals(0, vm.uiState.value.drafts.size)
            assertEquals(0, drafts.drafts.size)
            assertEquals(1, drafts.wipes)
        }

    @Test
    fun `offline draft is not sent in the background and keeps its key`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)
            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-GUARD",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", quantity = 1.toBigDecimal(), unitCost = 64_200)),
            )
            advanceUntilIdle()

            val draft = drafts.drafts.values.single()
            assertEquals(0, repository.receiveCalls)
            assertEquals(dev.hasino.tokojojo.stock.data.StockDraftState.DRAFT, draft.state)
            assertEquals(draft.clientRequestId, draft.payloadJson.substringAfter("\"clientRequestId\":\"").substringBefore("\""))
        }

    @Test
    fun `offline transfer create stores a draft and completion is blocked`() =
        runTest {
            val repository = FakeStockServerRepository()
            val drafts = FakeStockDraftStore()
            val vm = viewModel(this, repository, drafts)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)
            val transfersBefore = vm.uiState.value.transfers.size
            val created =
                vm.createTransfer(
                    from = Location.WAREHOUSE,
                    to = Location.STORE,
                    lines = listOf(TransferLine("PRD-001", "U-001", quantity = 2.toBigDecimal())),
                )
            advanceUntilIdle()

            assertTrue(created)
            assertEquals(transfersBefore, vm.uiState.value.transfers.size)
            assertEquals(1, drafts.drafts.size)
            assertEquals(
                dev.hasino.tokojojo.stock.data.StockDraftState.DRAFT,
                drafts.drafts.values
                    .single()
                    .state,
            )
            vm.completeTransfer("TRF-missing")
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("saat online"),
            )
        }

    @Test
    fun `theme and text size persist across view model recreation`() =
        runTest {
            val preferences = FakeStockPreferences()
            val first =
                StockViewModel(
                    repository = MockStockRepository(),
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )
            first.setTheme(ThemeMode.LIGHT)
            first.setTextSize(TextSize.LARGE)

            val second =
                StockViewModel(
                    repository = MockStockRepository(),
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )

            assertEquals(ThemeMode.LIGHT, second.uiState.value.themeMode)
            assertEquals(TextSize.LARGE, second.uiState.value.textSize)
        }

    @Test
    fun `scanner and location preferences persist across view model recreation`() =
        runTest {
            val preferences = FakeStockPreferences()
            val first =
                StockViewModel(
                    repository = MockStockRepository(),
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )
            first.setScannerSound(false)
            first.setScannerVibrate(false)
            first.setDefaultLocation(Location.STORE)

            val second =
                StockViewModel(
                    repository = MockStockRepository(),
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )

            assertEquals(false, second.uiState.value.scannerSound)
            assertEquals(false, second.uiState.value.scannerVibrate)
            assertEquals(Location.STORE, second.uiState.value.defaultLocation)

            second.login("gudang", "tokojojo123")
            advanceUntilIdle()
            assertEquals(Location.STORE, second.uiState.value.defaultLocation)
        }

    @Test
    fun `biometric login reopens the last user when enabled`() =
        runTest {
            val preferences = FakeStockPreferences()
            val first =
                StockViewModel(
                    repository = MockStockRepository(),
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )
            first.login("gudang", "tokojojo123")
            advanceUntilIdle()
            first.setBiometricEnabled(true)
            first.logout()

            val second =
                StockViewModel(
                    repository = MockStockRepository(),
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )
            second.loginWithBiometric()
            advanceUntilIdle()

            assertEquals(
                "Hendra Saputra",
                second.uiState.value.session
                    ?.name,
            )
        }

    @Test
    fun `biometric login fails without enabling or a prior user`() =
        runTest {
            val vm = viewModel(this)
            vm.loginWithBiometric()
            assertEquals("Biometrik belum diaktifkan di Pengaturan.", vm.uiState.value.loginError)

            val preferences = FakeStockPreferences()
            val enabled =
                StockViewModel(
                    repository = MockStockRepository(),
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )
            enabled.setBiometricEnabled(true)
            enabled.loginWithBiometric()
            assertEquals("Belum ada akun untuk dibuka dengan biometrik.", enabled.uiState.value.loginError)
        }

    @Test
    fun `logout clears the stock cache`() =
        runTest {
            val repository = RecordingStockRepository()
            val vm = StockViewModel(scope = this, repository = repository, authRepository = FakeAuthRepository(), delayMillis = 0)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.logout()
            advanceUntilIdle()

            assertTrue(repository.cacheClears > 0)
        }

    @Test
    fun `revoked device clears the stock cache`() =
        runTest {
            val repository = RecordingStockRepository()
            val auth = FakeAuthRepository().apply { nextResult = AuthResult.DeviceRevoked }
            val vm = StockViewModel(scope = this, repository = repository, authRepository = auth, delayMillis = 0)

            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(repository.cacheClears > 0)
            assertNull(vm.uiState.value.session)
        }

    @Test
    fun `user disabled clears the stock cache`() =
        runTest {
            val repository = RecordingStockRepository()
            val auth = FakeAuthRepository().apply { nextResult = AuthResult.Failure(AppError.UserDisabled) }
            val vm = StockViewModel(scope = this, repository = repository, authRepository = auth, delayMillis = 0)

            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(repository.cacheClears > 0)
            assertNull(vm.uiState.value.session)
        }

    @Test
    fun `unauthenticated stock read clears the cache`() =
        runTest {
            val repository = UnauthenticatedStockRepository()
            val vm = StockViewModel(scope = this, repository = repository, authRepository = FakeAuthRepository(), delayMillis = 0)

            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertTrue(repository.cacheClears > 0)
            assertNull(vm.uiState.value.session)
        }

    @Test
    fun `pending approval from auth is exposed as a pending device`() =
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
            val vm =
                StockViewModel(
                    repository = MockStockRepository(),
                    authRepository = auth,
                    scope = this,
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertNotNull(vm.uiState.value.session)
            assertEquals(DeviceStatus.PENDING, vm.uiState.value.device.status)
        }

    @Test
    fun `revoked device clears the auth session`() =
        runTest {
            val auth = FakeAuthRepository().apply { nextResult = AuthResult.DeviceRevoked }
            val vm =
                StockViewModel(
                    repository = MockStockRepository(),
                    authRepository = auth,
                    scope = this,
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertNull(vm.uiState.value.session)
            assertTrue(
                vm.uiState.value.loginError
                    .orEmpty()
                    .contains("dicabut"),
            )
        }

    @Test
    fun `failed refresh retains drafts for the same user and device`() =
        runTest {
            val drafts = FakeStockDraftStore()
            drafts.save(draft("draft-refresh"))
            val vm =
                StockViewModel(
                    repository = UnauthenticatedStockRepository(),
                    draftStore = drafts,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
            assertTrue(
                vm.uiState.value.loginError
                    .orEmpty()
                    .contains("Sesi sudah berakhir"),
            )
        }

    @Test
    fun `user disabled wipes drafts and shows a warning`() =
        runTest {
            val drafts = FakeStockDraftStore()
            drafts.save(draft("draft-disabled"))
            val auth = FakeAuthRepository().apply { nextResult = AuthResult.Failure(AppError.UserDisabled) }
            val vm =
                StockViewModel(
                    repository = MockStockRepository(),
                    draftStore = drafts,
                    authRepository = auth,
                    scope = this,
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(0, drafts.drafts.size)
            assertTrue(
                vm.uiState.value.loginError
                    .orEmpty()
                    .contains("Draft yang belum terkirim telah dihapus"),
            )
        }

    @Test
    fun `logged out session keeps drafts on disk`() =
        runTest {
            val drafts = FakeStockDraftStore()
            drafts.save(draft("draft-expired"))
            val auth = FakeAuthRepository().apply { nextResult = AuthResult.LoggedOut }
            val vm =
                StockViewModel(
                    repository = MockStockRepository(),
                    draftStore = drafts,
                    authRepository = auth,
                    scope = this,
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(1, drafts.drafts.size)
        }

    @Test
    fun `revoked device wipes drafts`() =
        runTest {
            val drafts = FakeStockDraftStore()
            drafts.save(draft("draft-revoked"))
            val auth = FakeAuthRepository().apply { nextResult = AuthResult.DeviceRevoked }
            val vm =
                StockViewModel(
                    repository = MockStockRepository(),
                    draftStore = drafts,
                    authRepository = auth,
                    scope = this,
                    delayMillis = 0,
                )
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(0, drafts.drafts.size)
        }

    private fun draft(id: String) =
        StockDraft(
            localDraftId = id,
            userId = "user-1",
            deviceId = "device-1",
            operation = StockDraftOperation.RECEIVE,
            clientRequestId = "key-$id",
            payloadJson = "{}",
            notes = null,
            reason = null,
            step = StockDraftStep.CREATE,
            state = StockDraftState.UNKNOWN_OUTCOME,
            createdAt = 1L,
            updatedAt = 1L,
        )

    @Test
    fun `three consecutive signing failures show the re-enroll message`() =
        runTest {
            val auth = FakeAuthRepository().apply { nextResult = AuthResult.Failure(AppError.DeviceKeySigning) }
            val vm = StockViewModel(repository = MockStockRepository(), authRepository = auth, scope = this, delayMillis = 0)

            repeat(3) {
                vm.login("gudang", "tokojojo123")
                advanceUntilIdle()
            }

            assertTrue(
                vm.uiState.value.loginError
                    .orEmpty()
                    .contains("Daftarkan ulang perangkat atau hubungi admin"),
            )
        }

    @Test
    fun `pending device status is exposed to the app`() =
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
            val vm = StockViewModel(repository = MockStockRepository(), authRepository = auth, scope = this, delayMillis = 0)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            assertEquals(DeviceStatus.PENDING, vm.uiState.value.device.status)
            assertNotNull(vm.uiState.value.message)
        }
}

private class FakeStockPreferences(
    private var theme: ThemeMode? = null,
    private var textSize: TextSize? = null,
    private var scannerSound: Boolean? = null,
    private var scannerVibrate: Boolean? = null,
    private var location: Location? = null,
    private var biometric: Boolean? = null,
    private var username: String? = null,
) : StockPreferences {
    override fun themeMode(): ThemeMode? = theme

    override fun textSize(): TextSize? = textSize

    override fun scannerSound(): Boolean? = scannerSound

    override fun scannerVibrate(): Boolean? = scannerVibrate

    override fun defaultLocation(): Location? = location

    override fun biometricEnabled(): Boolean? = biometric

    override fun lastUsername(): String? = username

    override fun setThemeMode(mode: ThemeMode) {
        theme = mode
    }

    override fun setTextSize(size: TextSize) {
        textSize = size
    }

    override fun setScannerSound(enabled: Boolean) {
        scannerSound = enabled
    }

    override fun setScannerVibrate(enabled: Boolean) {
        scannerVibrate = enabled
    }

    override fun setDefaultLocation(location: Location) {
        this.location = location
    }

    override fun setBiometricEnabled(enabled: Boolean) {
        biometric = enabled
    }

    override fun setLastUsername(username: String) {
        this.username = username
    }
}

private class ProductQueryRecordingRepository(
    private val delegate: StockRepository = FakeStockServerRepository(),
) : StockRepository by delegate {
    val queries: MutableList<ProductQuery> = mutableListOf()

    override suspend fun loadProducts(
        session: StockSession,
        query: ProductQuery,
    ): StockResult<Paged<StockProduct>> {
        queries += query
        return delegate.loadProducts(session, query)
    }
}

private class RecordingStockRepository(
    private val delegate: StockRepository = MockStockRepository(),
) : StockRepository by delegate {
    var cacheClears: Int = 0
        private set

    override suspend fun clearCache() {
        cacheClears += 1
    }
}

private class UnauthenticatedStockRepository(
    private val delegate: StockRepository = MockStockRepository(),
) : StockRepository by delegate {
    var cacheClears: Int = 0
        private set

    override suspend fun loadProducts(
        session: StockSession,
        query: ProductQuery,
    ): StockResult<Paged<StockProduct>> = StockResult.Failure(AppError.Unauthenticated)

    override suspend fun clearCache() {
        cacheClears += 1
    }
}

private class SlowAuthRepository : AuthRepository by FakeAuthRepository() {
    var loginCalls: Int = 0
        private set

    override suspend fun login(
        username: String,
        password: String,
    ): AuthResult {
        loginCalls += 1
        delay(1_000)
        return AuthResult.Failure(AppError.Unauthenticated)
    }
}
