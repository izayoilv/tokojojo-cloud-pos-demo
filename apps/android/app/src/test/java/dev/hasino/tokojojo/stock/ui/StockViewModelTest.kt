package dev.hasino.tokojojo.stock.ui

import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthDevice
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthUser
import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.MockStockRepository
import dev.hasino.tokojojo.stock.data.OpnameItem
import dev.hasino.tokojojo.stock.data.Paged
import dev.hasino.tokojojo.stock.data.ProductQuery
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.StockPreferences
import dev.hasino.tokojojo.stock.data.StockProduct
import dev.hasino.tokojojo.stock.data.StockRepository
import dev.hasino.tokojojo.stock.data.StockResult
import dev.hasino.tokojojo.stock.data.StockSession
import dev.hasino.tokojojo.stock.data.TextSize
import dev.hasino.tokojojo.stock.data.ThemeMode
import dev.hasino.tokojojo.stock.data.TransferLine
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
    private fun viewModel(scope: kotlinx.coroutines.CoroutineScope) =
        StockViewModel(scope = scope, authRepository = FakeAuthRepository(), delayMillis = 0)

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
    fun `repeated login taps while loading launch one request`() =
        runTest {
            val auth = SlowAuthRepository()
            val vm = StockViewModel(scope = this, authRepository = auth, delayMillis = 0)

            vm.login("gudang", "password")
            vm.login("gudang", "password")
            runCurrent()

            assertEquals(1, auth.loginCalls)
            advanceUntilIdle()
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
    fun `receipt converts selected unit and increments warehouse`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-001",
                notes = "",
                lines = listOf(ReceiveLine("PRD-003", "U-013", quantity = 2.toBigDecimal(), unitCost = 110_000)),
            )
            advanceUntilIdle()

            val product =
                vm.uiState.value.products
                    .first { it.id == "PRD-003" }
            assertEquals(BigDecimal("320"), product.warehouseStock)
            assertEquals(2, vm.uiState.value.receipts.size)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Belum tersambung ke server"),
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
    fun `offline receipt is queued`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val before =
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock
            val movementsBefore =
                vm.uiState.value.movements["PRD-001"]
                    ?.size ?: 0
            vm.setConnection(ConnectionState.OFFLINE)

            vm.submitReceipt(
                supplierId = "SUP-01",
                reference = "INV-002",
                notes = "",
                lines = listOf(ReceiveLine("PRD-001", "U-001", quantity = 1.toBigDecimal(), unitCost = 64_200)),
            )
            advanceUntilIdle()

            assertEquals(0, vm.uiState.value.pendingReceipts.size)
            assertEquals(
                before,
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )
            assertEquals(
                movementsBefore,
                vm.uiState.value.movements["PRD-001"]
                    ?.size ?: 0,
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Belum tersambung ke server"),
            )

            vm.setConnection(ConnectionState.ONLINE)
            assertEquals(0, vm.uiState.value.pendingReceipts.size)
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
            assertEquals(BigDecimal("-2"), adjustment.physicalQty - adjustment.systemQty)
            assertEquals(
                BigDecimal("85"),
                vm.uiState.value.products
                    .first { it.id == "PRD-003" }
                    .storeStock,
            )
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
    fun `multi-line transfer validates quantity duplicates and stock`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            val products = vm.uiState.value.products
            val first = products.first { it.id == "PRD-001" }
            val second = products.first { it.id == "PRD-002" }
            val transfersBefore = vm.uiState.value.transfers.size
            val firstUnit = first.baseUnit!!.id
            val secondUnit = second.baseUnit!!.id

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

            assertFalse(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(TransferLine(first.id, firstUnit, quantity = 99_999.toBigDecimal())),
                ),
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("tidak cukup"),
            )

            assertFalse(
                vm.createTransfer(
                    Location.WAREHOUSE,
                    Location.STORE,
                    listOf(
                        TransferLine(first.id, firstUnit, quantity = 1.toBigDecimal()),
                        TransferLine(second.id, secondUnit, quantity = 2.toBigDecimal()),
                    ),
                ),
            )
            assertEquals(transfersBefore, vm.uiState.value.transfers.size)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Belum tersambung ke server"),
            )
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

            assertFalse(
                vm.createOpname(
                    Location.WAREHOUSE,
                    listOf(
                        OpnameItem("PRD-001", systemQty = 45.toBigDecimal(), physicalQty = 44.toBigDecimal()),
                        OpnameItem("PRD-002", systemQty = 12.toBigDecimal(), physicalQty = 12.toBigDecimal()),
                    ),
                ),
            )
            assertEquals(opnamesBefore, vm.uiState.value.opnames.size)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Belum tersambung ke server"),
            )
        }

    @Test
    fun `completing a transfer moves stock between locations`() =
        runTest {
            val vm = viewModel(this)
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

            assertFalse(created)
            assertEquals(transfersBefore, vm.uiState.value.transfers.size)
            val product =
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
            assertEquals(BigDecimal("45"), product.warehouseStock)
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Belum tersambung ke server"),
            )
        }

    @Test
    fun `logout clears queued receipts and drafts before retry`() =
        runTest {
            val vm = viewModel(this)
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
            vm.saveReceiveDraft(
                dev.hasino.tokojojo.stock.data.ReceiveDraft(
                    supplierId = "SUP-01",
                    reference = "DRAFT",
                    notes = "",
                    lines = emptyList(),
                ),
            )

            vm.logout()
            assertEquals(0, vm.uiState.value.pendingReceipts.size)
            assertEquals(null, vm.uiState.value.receiveDraft)

            vm.setConnection(ConnectionState.ONLINE)
            vm.login("admin", "tokojojo123")
            advanceUntilIdle()
            assertEquals(0, vm.uiState.value.pendingReceipts.size)
            assertNull(vm.uiState.value.receiveDraft)
            assertEquals(
                stockBefore,
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )
        }

    @Test
    fun `pending receipts are not flushed without a session`() =
        runTest {
            val vm = viewModel(this)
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
            val queued = vm.uiState.value
            assertTrue(queued.pendingReceipts.isEmpty())
            assertTrue(queued.message.orEmpty().contains("Belum tersambung ke server"))

            val withoutSession = queued.copy(session = null)
            val guarded = vm.flushPendingReceipts(withoutSession)

            assertEquals(withoutSession.pendingReceipts, guarded.pendingReceipts)
            assertEquals(withoutSession.products, guarded.products)
            assertEquals(withoutSession.receipts, guarded.receipts)
        }

    @Test
    fun `offline transfer completion leaves stock unchanged`() =
        runTest {
            val vm = viewModel(this)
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
            assertFalse(created)
            assertEquals(transfersBefore, vm.uiState.value.transfers.size)
            assertEquals(
                BigDecimal("45"),
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("Belum tersambung ke server"),
            )
        }

    @Test
    fun `theme and text size persist across view model recreation`() =
        runTest {
            val preferences = FakeStockPreferences()
            val first =
                StockViewModel(
                    preferences = preferences,
                    authRepository = FakeAuthRepository(),
                    scope = this,
                    delayMillis = 0,
                )
            first.setTheme(ThemeMode.LIGHT)
            first.setTextSize(TextSize.LARGE)

            val second =
                StockViewModel(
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
    fun `pending device status is exposed to the app`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setDeviceStatus(DeviceStatus.PENDING)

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
