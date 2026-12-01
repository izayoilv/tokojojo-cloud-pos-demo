package dev.hasino.tokojojo.stock.ui

import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.StockPreferences
import dev.hasino.tokojojo.stock.data.TextSize
import dev.hasino.tokojojo.stock.data.ThemeMode
import dev.hasino.tokojojo.stock.data.TransferLine
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class StockViewModelTest {
    private fun viewModel(scope: kotlinx.coroutines.CoroutineScope) = StockViewModel(scope = scope, delayMillis = 0)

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
                lines = listOf(ReceiveLine("PRD-003", "U-013", quantity = 2, unitCost = 110_000)),
            )
            advanceUntilIdle()

            val product =
                vm.uiState.value.products
                    .first { it.id == "PRD-003" }
            assertEquals(400, product.warehouseStock)
            assertEquals(3, vm.uiState.value.receipts.size)
            assertEquals(
                220_000L,
                vm.uiState.value.receipts
                    .first()
                    .total,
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
                lines = listOf(ReceiveLine("PRD-001", "U-001", quantity = 1, unitCost = 0)),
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
                lines = listOf(ReceiveLine("PRD-001", "U-001", quantity = 1, unitCost = 64_200)),
            )
            advanceUntilIdle()

            assertTrue(
                vm.uiState.value.receipts
                    .first()
                    .queued,
            )
            assertEquals(1, vm.uiState.value.pendingReceipts.size)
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

            vm.setConnection(ConnectionState.ONLINE)

            assertEquals(0, vm.uiState.value.pendingReceipts.size)
            assertEquals(
                before + 1,
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )
            assertEquals(
                "PURCHASE",
                vm.uiState.value.movements["PRD-001"]
                    ?.first()
                    ?.type,
            )
            assertEquals(
                false,
                vm.uiState.value.receipts
                    .first()
                    .queued,
            )
        }

    @Test
    fun `adjustment waits for approval without changing stock`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()

            vm.submitAdjustment("PRD-003", Location.STORE, physicalQty = 83, reason = "Kemasan sobek")
            advanceUntilIdle()

            val adjustment =
                vm.uiState.value.adjustments
                    .first()
            assertEquals(-2, adjustment.physicalQty - adjustment.systemQty)
            assertEquals(
                85,
                vm.uiState.value.products
                    .first { it.id == "PRD-003" }
                    .storeStock,
            )
        }

    @Test
    fun `completing a transfer moves stock between locations`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.createTransfer(
                from = Location.WAREHOUSE,
                to = Location.STORE,
                lines = listOf(TransferLine("PRD-001", "U-001", quantity = 5)),
            )
            advanceUntilIdle()
            val created =
                vm.uiState.value.transfers
                    .first()
            vm.completeTransfer(created.id)
            advanceUntilIdle()

            val product =
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
            assertEquals(40, product.warehouseStock)
            assertEquals(17, product.storeStock)
            assertEquals(
                "TRANSFER_OUT",
                vm.uiState.value.movements["PRD-001"]
                    ?.first()
                    ?.type,
            )
        }

    @Test
    fun `offline transfer completion leaves stock unchanged`() =
        runTest {
            val vm = viewModel(this)
            vm.login("gudang", "tokojojo123")
            advanceUntilIdle()
            vm.setConnection(ConnectionState.OFFLINE)
            vm.createTransfer(
                from = Location.WAREHOUSE,
                to = Location.STORE,
                lines = listOf(TransferLine("PRD-001", "U-001", quantity = 2)),
            )
            advanceUntilIdle()
            val before =
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
            val transfer =
                vm.uiState.value.transfers
                    .first()

            vm.completeTransfer(transfer.id)

            assertEquals("PENDING", transfer.status)
            assertEquals(
                before.warehouseStock,
                vm.uiState.value.products
                    .first { it.id == "PRD-001" }
                    .warehouseStock,
            )
            assertTrue(
                vm.uiState.value.message
                    .orEmpty()
                    .contains("online"),
            )
        }

    @Test
    fun `theme and text size persist across view model recreation`() =
        runTest {
            val preferences = FakeStockPreferences()
            val first = StockViewModel(preferences = preferences, scope = this, delayMillis = 0)
            first.setTheme(ThemeMode.LIGHT)
            first.setTextSize(TextSize.LARGE)

            val second = StockViewModel(preferences = preferences, scope = this, delayMillis = 0)

            assertEquals(ThemeMode.LIGHT, second.uiState.value.themeMode)
            assertEquals(TextSize.LARGE, second.uiState.value.textSize)
        }

    @Test
    fun `scanner and location preferences persist across view model recreation`() =
        runTest {
            val preferences = FakeStockPreferences()
            val first = StockViewModel(preferences = preferences, scope = this, delayMillis = 0)
            first.setScannerSound(false)
            first.setScannerVibrate(false)
            first.setDefaultLocation(Location.STORE)

            val second = StockViewModel(preferences = preferences, scope = this, delayMillis = 0)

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
            val first = StockViewModel(preferences = preferences, scope = this, delayMillis = 0)
            first.login("gudang", "tokojojo123")
            advanceUntilIdle()
            first.setBiometricEnabled(true)
            first.logout()

            val second = StockViewModel(preferences = preferences, scope = this, delayMillis = 0)
            second.loginWithBiometric()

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
            val enabled = StockViewModel(preferences = preferences, scope = this, delayMillis = 0)
            enabled.setBiometricEnabled(true)
            enabled.loginWithBiometric()
            assertEquals("Belum ada akun untuk dibuka dengan biometrik.", enabled.uiState.value.loginError)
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
