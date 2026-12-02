package dev.hasino.tokojojo.stock.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthSession
import dev.hasino.tokojojo.stock.data.Adjustment
import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.DeviceInfo
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.MockStockRepository
import dev.hasino.tokojojo.stock.data.NoOpStockPreferences
import dev.hasino.tokojojo.stock.data.Opname
import dev.hasino.tokojojo.stock.data.PendingReceipt
import dev.hasino.tokojojo.stock.data.Product
import dev.hasino.tokojojo.stock.data.Receipt
import dev.hasino.tokojojo.stock.data.ReceiveDraft
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.StockMovement
import dev.hasino.tokojojo.stock.data.StockPreferences
import dev.hasino.tokojojo.stock.data.StockRepository
import dev.hasino.tokojojo.stock.data.Supplier
import dev.hasino.tokojojo.stock.data.TextSize
import dev.hasino.tokojojo.stock.data.ThemeMode
import dev.hasino.tokojojo.stock.data.Transfer
import dev.hasino.tokojojo.stock.data.TransferLine
import dev.hasino.tokojojo.stock.data.UserSession
import dev.hasino.tokojojo.stock.data.baseQuantity
import dev.hasino.tokojojo.stock.data.receiptTotal
import dev.hasino.tokojojo.stock.data.transferBaseQuantity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class StockUiState(
    val session: UserSession? = null,
    val device: DeviceInfo = DeviceInfo("Pixel 8 · Android 16", DeviceStatus.APPROVED, "24 Nov 2026, 14:30 WIB"),
    val connection: ConnectionState = ConnectionState.ONLINE,
    val loginLoading: Boolean = false,
    val loginError: String? = null,
    val products: List<Product> = emptyList(),
    val movements: Map<String, List<StockMovement>> = emptyMap(),
    val suppliers: List<Supplier> = emptyList(),
    val receipts: List<Receipt> = emptyList(),
    val pendingReceipts: List<PendingReceipt> = emptyList(),
    val receiveDraft: ReceiveDraft? = null,
    val adjustments: List<Adjustment> = emptyList(),
    val transfers: List<Transfer> = emptyList(),
    val opnames: List<Opname> = emptyList(),
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val textSize: TextSize = TextSize.NORMAL,
    val scannerSound: Boolean = true,
    val scannerVibrate: Boolean = true,
    val defaultLocation: Location = Location.WAREHOUSE,
    val biometricEnabled: Boolean = false,
    val lastUsername: String? = null,
    val loading: Boolean = false,
    val error: String? = null,
    val lastSync: String = "24 Nov 2026, 14:30 WIB",
    val message: String? = null,
)

class StockViewModel(
    private val preferences: StockPreferences = NoOpStockPreferences,
    private val repository: StockRepository = MockStockRepository(),
    private val authRepository: AuthRepository? = null,
    private val scope: CoroutineScope? = null,
    private val delayMillis: Long = 300,
) : ViewModel() {
    private val workScope: CoroutineScope
        get() = scope ?: viewModelScope

    private val _uiState =
        MutableStateFlow(
            StockUiState(
                themeMode = preferences.themeMode() ?: ThemeMode.SYSTEM,
                textSize = preferences.textSize() ?: TextSize.NORMAL,
                scannerSound = preferences.scannerSound() ?: true,
                scannerVibrate = preferences.scannerVibrate() ?: true,
                defaultLocation = preferences.defaultLocation() ?: Location.WAREHOUSE,
                biometricEnabled = preferences.biometricEnabled() ?: false,
                lastUsername = preferences.lastUsername(),
            ),
        )
    val uiState: StateFlow<StockUiState> = _uiState.asStateFlow()

    fun login(
        username: String,
        password: String,
    ) {
        val auth = authRepository
        if (auth == null) {
            _uiState.update {
                it.copy(loginError = "Integrasi API tidak tersedia.")
            }
            return
        }
        if (_uiState.value.connection != ConnectionState.ONLINE) {
            _uiState.update {
                it.copy(
                    loginError = "Koneksi terputus. Coba lagi.",
                    loginLoading = false,
                )
            }
            return
        }

        _uiState.update { it.copy(loginLoading = true, loginError = null) }
        workScope.launch {
            applyAuthResult(auth.login(username, password))
        }
    }

    fun loginWithBiometric() {
        val auth = authRepository
        if (auth == null) {
            _uiState.update {
                it.copy(loginError = "Integrasi API tidak tersedia.")
            }
            return
        }
        if (!_uiState.value.biometricEnabled) {
            _uiState.update { it.copy(loginError = "Biometrik belum diaktifkan di Pengaturan.") }
            return
        }
        if (_uiState.value.lastUsername == null) {
            _uiState.update { it.copy(loginError = "Belum ada akun untuk dibuka dengan biometrik.") }
            return
        }
        if (_uiState.value.connection != ConnectionState.ONLINE) {
            _uiState.update { it.copy(loginError = "Koneksi terputus. Coba lagi.") }
            return
        }

        _uiState.update { it.copy(loginLoading = true, loginError = null) }
        workScope.launch {
            applyAuthResult(auth.restore())
        }
    }

    private fun applyAuthResult(result: AuthResult) {
        when (result) {
            is AuthResult.Authenticated -> {
                preferences.setLastUsername(result.session.user.username)
                applyLogin(result.session.toUserSession(), result.session.toDeviceInfo())
            }

            is AuthResult.PendingApproval -> {
                preferences.setLastUsername(result.user.username)
                applyPendingApproval(result)
            }

            AuthResult.DeviceRevoked -> {
                clearLocalSession()
                _uiState.update {
                    it.copy(
                        loginError = "Perangkat ini dicabut. Hubungi admin.",
                        loginLoading = false,
                    )
                }
            }

            AuthResult.DeviceKeyLost -> {
                clearLocalSession()
                _uiState.update {
                    it.copy(
                        loginError = "Kunci perangkat hilang. Daftarkan ulang perangkat.",
                        loginLoading = false,
                    )
                }
            }

            AuthResult.LoggedOut -> {
                clearLocalSession()
                _uiState.update {
                    it.copy(loginLoading = false, loginError = "Sesi sudah berakhir. Masuk lagi.")
                }
            }

            is AuthResult.Failure -> {
                _uiState.update {
                    it.copy(
                        loginLoading = false,
                        loginError = result.error.toLoginMessage(),
                    )
                }
            }
        }
    }

    private fun applyPendingApproval(result: AuthResult.PendingApproval) {
        _uiState.update {
            it.copy(
                session =
                    UserSession(
                        name = result.user.name,
                        username = result.user.username,
                        role = result.user.role,
                        location = it.defaultLocation,
                    ),
                device =
                    result.device.toDeviceInfo(),
                loginLoading = false,
                loginError = null,
                products = emptyList(),
                movements = emptyMap(),
                suppliers = emptyList(),
                receipts = emptyList(),
                adjustments = emptyList(),
                transfers = emptyList(),
                opnames = emptyList(),
                pendingReceipts = emptyList(),
                receiveDraft = null,
                lastUsername = result.user.username,
                message = "Perangkat menunggu persetujuan admin.",
            )
        }
    }

    private fun applyLogin(
        user: UserSession,
        device: DeviceInfo? = null,
    ) {
        _uiState.update {
            it.copy(
                session = user,
                device = device ?: it.device,
                loginLoading = false,
                loginError = null,
                products = repository.products,
                movements = repository.movements,
                suppliers = repository.suppliers,
                receipts = repository.receipts,
                adjustments = repository.adjustments,
                transfers = repository.transfers,
                opnames = repository.opnames,
                pendingReceipts = emptyList(),
                receiveDraft = null,
                lastUsername = user.username,
                message = null,
            )
        }
    }

    private fun clearLocalSession() {
        _uiState.update {
            it.copy(
                session = null,
                products = emptyList(),
                movements = emptyMap(),
                suppliers = emptyList(),
                receipts = emptyList(),
                adjustments = emptyList(),
                transfers = emptyList(),
                opnames = emptyList(),
                pendingReceipts = emptyList(),
                receiveDraft = null,
                message = null,
            )
        }
    }

    fun logout() {
        clearLocalSession()
        _uiState.update {
            it.copy(
                loginError = null,
                loginLoading = false,
            )
        }
        workScope.launch {
            authRepository?.logout()
        }
    }

    fun refresh() {
        _uiState.update { it.copy(loading = true, error = null) }
        workScope.launch {
            delay(delayMillis)
            when (_uiState.value.connection) {
                ConnectionState.ERROR -> {
                    _uiState.update {
                        it.copy(
                            loading = false,
                            error = "Koneksi terputus. Data mungkin tertinggal.",
                        )
                    }
                }

                ConnectionState.OFFLINE -> {
                    _uiState.update {
                        it.copy(
                            loading = false,
                            message = "Masih offline. Data terakhir tetap ditampilkan.",
                        )
                    }
                }

                ConnectionState.ONLINE -> {
                    _uiState.update { current ->
                        if (current.pendingReceipts.isNotEmpty()) {
                            flushPendingReceipts(
                                current.copy(loading = false, error = null),
                            )
                        } else {
                            current.copy(
                                loading = false,
                                error = null,
                                lastSync = "25 Nov 2026, 08:30 WIB",
                                message = "Data diperbarui.",
                            )
                        }
                    }
                }
            }
        }
    }

    fun setConnection(state: ConnectionState) {
        _uiState.update { current ->
            val next =
                current.copy(
                    connection = state,
                    error =
                        if (state == ConnectionState.ERROR) {
                            "Koneksi terputus. Data mungkin tertinggal."
                        } else {
                            null
                        },
                    message =
                        when (state) {
                            ConnectionState.ONLINE -> "Koneksi pulih."
                            ConnectionState.OFFLINE -> "Mode offline — draft disimpan di perangkat."
                            ConnectionState.ERROR -> "Mode error — coba lagi untuk memulihkan."
                        },
                )
            if (state == ConnectionState.ONLINE) {
                flushPendingReceipts(next)
            } else {
                next
            }
        }
    }

    fun setTheme(mode: ThemeMode) {
        preferences.setThemeMode(mode)
        _uiState.update { it.copy(themeMode = mode) }
    }

    fun setTextSize(size: TextSize) {
        preferences.setTextSize(size)
        _uiState.update { it.copy(textSize = size) }
    }

    fun setScannerSound(enabled: Boolean) {
        preferences.setScannerSound(enabled)
        _uiState.update { it.copy(scannerSound = enabled) }
    }

    fun setScannerVibrate(enabled: Boolean) {
        preferences.setScannerVibrate(enabled)
        _uiState.update { it.copy(scannerVibrate = enabled) }
    }

    fun setDefaultLocation(location: Location) {
        preferences.setDefaultLocation(location)
        _uiState.update { it.copy(defaultLocation = location) }
    }

    fun setBiometricEnabled(enabled: Boolean) {
        preferences.setBiometricEnabled(enabled)
        _uiState.update { it.copy(biometricEnabled = enabled) }
    }

    fun setDeviceStatus(status: DeviceStatus) {
        _uiState.update {
            it.copy(
                device = it.device.copy(status = status),
                message =
                    when (status) {
                        DeviceStatus.APPROVED -> "Perangkat disetujui (demo)."
                        DeviceStatus.PENDING -> "Perangkat menunggu persetujuan admin."
                        DeviceStatus.REVOKED -> "Perangkat dicabut. Hubungi admin."
                    },
            )
        }
    }

    fun submitReceipt(
        supplierId: String,
        reference: String,
        notes: String,
        lines: List<ReceiveLine>,
    ) {
        val supplier = repository.suppliers.firstOrNull { it.id == supplierId }
        if (supplier == null) {
            _uiState.update { it.copy(message = "Supplier wajib dipilih.") }
            return
        }
        if (lines.isEmpty()) {
            _uiState.update { it.copy(message = "Tambahkan minimal satu baris barang.") }
            return
        }
        if (lines.any { it.quantity <= 0 }) {
            _uiState.update { it.copy(message = "Jumlah setiap baris harus lebih dari nol.") }
            return
        }
        if (lines.any { it.unitCost <= 0 }) {
            _uiState.update { it.copy(message = "Harga satuan wajib diisi.") }
            return
        }

        workScope.launch {
            delay(delayMillis)
            val queued = _uiState.value.connection != ConnectionState.ONLINE
            val receipt =
                Receipt(
                    id = "RCV-${_uiState.value.receipts.size + 1}",
                    number = "PB/2026/11/${String.format("%03d", _uiState.value.receipts.size + 17)}",
                    supplierName = supplier.name,
                    time = "25 Nov 2026, 08:42 WIB",
                    total = receiptTotal(lines),
                    status = if (queued) "Draft lokal" else "Tersinkron",
                    queued = queued,
                )
            val pending =
                PendingReceipt(
                    receiptId = receipt.id,
                    supplierName = supplier.name,
                    reference = reference.ifBlank { receipt.number },
                    notes = notes,
                    lines = lines,
                    time = receipt.time,
                )

            _uiState.update { state ->
                if (queued) {
                    state.copy(
                        receipts = listOf(receipt) + state.receipts,
                        pendingReceipts = state.pendingReceipts + pending,
                        receiveDraft = null,
                        message = "Draft penerimaan tersimpan. Stok berubah setelah sinkronisasi.",
                    )
                } else {
                    val applied = applyReceipt(state, pending)
                    applied.copy(
                        receipts = listOf(receipt) + applied.receipts,
                        receiveDraft = null,
                        message = "Penerimaan ${receipt.number} tersimpan.",
                    )
                }
            }
        }
    }

    private fun applyReceipt(
        state: StockUiState,
        pending: PendingReceipt,
    ): StockUiState {
        var products = state.products
        val movements = state.movements.toMutableMap()

        pending.lines.forEach { line ->
            val product =
                products.find { it.id == line.productId } ?: return@forEach
            val received = baseQuantity(product, line)
            products =
                products.map {
                    if (it.id == product.id) {
                        it.copy(warehouseStock = it.warehouseStock + received)
                    } else {
                        it
                    }
                }
            movements[product.id] =
                listOf(
                    StockMovement(
                        time = pending.time,
                        type = "PURCHASE",
                        location = Location.WAREHOUSE,
                        quantity = received,
                        reference = pending.reference,
                    ),
                ) + (movements[product.id] ?: emptyList())
        }

        return state.copy(products = products, movements = movements)
    }

    internal fun flushPendingReceipts(state: StockUiState): StockUiState {
        if (state.session == null || state.products.isEmpty()) return state
        if (state.pendingReceipts.isEmpty()) return state
        var next = state
        state.pendingReceipts.forEach { next = applyReceipt(next, it) }
        val ids = state.pendingReceipts.map { it.receiptId }.toSet()

        return next.copy(
            receipts =
                next.receipts.map { receipt ->
                    if (receipt.id in ids) {
                        receipt.copy(status = "Tersinkron", queued = false)
                    } else {
                        receipt
                    }
                },
            pendingReceipts = emptyList(),
            lastSync = "25 Nov 2026, 08:30 WIB",
            message = "Sinkronisasi selesai. Draft penerimaan diterapkan.",
        )
    }

    fun saveReceiveDraft(draft: ReceiveDraft) {
        _uiState.update { it.copy(receiveDraft = draft, message = "Draft penerimaan disimpan untuk sesi ini.") }
    }

    fun clearReceiveDraft() {
        _uiState.update { it.copy(receiveDraft = null) }
    }

    fun submitAdjustment(
        productId: String,
        location: Location,
        physicalQty: Int,
        reason: String,
    ) {
        val product = _uiState.value.products.firstOrNull { it.id == productId }
        if (product == null) {
            _uiState.update { it.copy(message = "Produk wajib dipilih.") }
            return
        }
        if (physicalQty < 0) {
            _uiState.update { it.copy(message = "Stok fisik tidak boleh negatif.") }
            return
        }
        if (reason.isBlank()) {
            _uiState.update { it.copy(message = "Alasan penyesuaian wajib diisi.") }
            return
        }

        val systemQty =
            if (location == Location.WAREHOUSE) product.warehouseStock else product.storeStock
        val adjustment =
            Adjustment(
                id = "ADJ-${_uiState.value.adjustments.size + 1}",
                productId = product.id,
                productName = product.name,
                location = location,
                systemQty = systemQty,
                physicalQty = physicalQty,
                reason = reason.trim(),
                time = "25 Nov 2026, 08:45 WIB",
            )

        _uiState.update {
            it.copy(
                adjustments = listOf(adjustment) + it.adjustments,
                message = "Menunggu persetujuan OWNER/ADMIN.",
            )
        }
    }

    fun createTransfer(
        from: Location,
        to: Location,
        lines: List<TransferLine>,
    ): Boolean {
        if (from == to) {
            _uiState.update { it.copy(message = "Lokasi asal dan tujuan harus berbeda.") }
            return false
        }
        if (lines.isEmpty()) {
            _uiState.update { it.copy(message = "Tambahkan minimal satu barang.") }
            return false
        }

        if (lines.map { it.productId }.toSet().size != lines.size) {
            _uiState.update { it.copy(message = "Produk tidak boleh duplikat dalam satu mutasi.") }
            return false
        }

        for (line in lines) {
            if (line.quantity <= 0) {
                _uiState.update { it.copy(message = "Jumlah setiap barang harus lebih dari nol.") }
                return false
            }
            val product = _uiState.value.products.find { it.id == line.productId }
            if (product == null) {
                _uiState.update { it.copy(message = "Produk tidak ditemukan.") }
                return false
            }
            val available =
                if (from == Location.WAREHOUSE) {
                    product.warehouseStock
                } else {
                    product.storeStock
                }
            if (transferBaseQuantity(product, line) > available) {
                _uiState.update {
                    it.copy(
                        message =
                            if (from == Location.WAREHOUSE) {
                                "Stok gudang tidak cukup."
                            } else {
                                "Stok toko tidak cukup."
                            },
                    )
                }
                return false
            }
        }

        val transfer =
            Transfer(
                id = "TRF-${_uiState.value.transfers.size + 1}",
                number = "MUT/2026/11/${String.format("%03d", _uiState.value.transfers.size + 14)}",
                from = from,
                to = to,
                status = "PENDING",
                createdBy = _uiState.value.session?.name ?: "Hendra Saputra",
                time = "25 Nov 2026, 08:47 WIB",
                lines = lines,
            )

        _uiState.update {
            it.copy(
                transfers = listOf(transfer) + it.transfers,
                message = "Mutasi dibuat — menunggu serah terima.",
            )
        }
        return true
    }

    fun completeTransfer(id: String) {
        val state = _uiState.value
        if (state.connection != ConnectionState.ONLINE) {
            _uiState.update { it.copy(message = "Selesaikan mutasi saat online.") }
            return
        }
        val transfer = state.transfers.firstOrNull { it.id == id } ?: return
        if (transfer.status == "COMPLETED") return

        for (line in transfer.lines) {
            val product = state.products.find { it.id == line.productId } ?: return
            val available =
                if (transfer.from == Location.WAREHOUSE) {
                    product.warehouseStock
                } else {
                    product.storeStock
                }
            if (transferBaseQuantity(product, line) > available) {
                _uiState.update {
                    it.copy(
                        message =
                            if (transfer.from == Location.WAREHOUSE) {
                                "Stok gudang tidak cukup."
                            } else {
                                "Stok toko tidak cukup."
                            },
                    )
                }
                return
            }
        }

        var products = state.products
        val movements = state.movements.toMutableMap()
        transfer.lines.forEach { line ->
            val product = products.find { it.id == line.productId } ?: return@forEach
            val moved = transferBaseQuantity(product, line)
            products =
                products.map {
                    if (it.id != product.id) {
                        it
                    } else if (transfer.from == Location.WAREHOUSE) {
                        it.copy(
                            warehouseStock = it.warehouseStock - moved,
                            storeStock = it.storeStock + moved,
                        )
                    } else {
                        it.copy(
                            warehouseStock = it.warehouseStock + moved,
                            storeStock = it.storeStock - moved,
                        )
                    }
                }
            movements[product.id] =
                listOf(
                    StockMovement(
                        time = transfer.time,
                        type = "TRANSFER_OUT",
                        location = transfer.from,
                        quantity = -moved,
                        reference = transfer.number,
                    ),
                    StockMovement(
                        time = transfer.time,
                        type = "TRANSFER_IN",
                        location = transfer.to,
                        quantity = moved,
                        reference = transfer.number,
                    ),
                ) + (movements[product.id] ?: emptyList())
        }

        _uiState.update {
            it.copy(
                products = products,
                movements = movements,
                transfers =
                    it.transfers.map { item ->
                        if (item.id == id) item.copy(status = "COMPLETED") else item
                    },
                message = "Mutasi selesai. Stok dan pergerakan tercatat.",
            )
        }
    }

    fun createOpname(
        location: Location,
        items: List<dev.hasino.tokojojo.stock.data.OpnameItem>,
    ): Boolean {
        if (items.isEmpty()) {
            _uiState.update { it.copy(message = "Tambahkan minimal satu produk.") }
            return false
        }
        if (items.map { it.productId }.toSet().size != items.size) {
            _uiState.update { it.copy(message = "Produk tidak boleh duplikat dalam satu opname.") }
            return false
        }
        if (items.any { it.physicalQty < 0 }) {
            _uiState.update { it.copy(message = "Jumlah fisik harus nol atau lebih.") }
            return false
        }
        if (items.any { item -> _uiState.value.products.none { it.id == item.productId } }) {
            _uiState.update { it.copy(message = "Produk opname tidak ditemukan.") }
            return false
        }

        val opname =
            Opname(
                id = "OPN-${_uiState.value.opnames.size + 1}",
                number = "OPN/2026/11/${String.format("%03d", _uiState.value.opnames.size + 2)}",
                location = location,
                status = "PENDING_REVIEW",
                createdBy = _uiState.value.session?.name ?: "Hendra Saputra",
                time = "25 Nov 2026, 08:50 WIB",
                items = items,
            )

        _uiState.update {
            it.copy(
                opnames = listOf(opname) + it.opnames,
                message = "Opname terkirim — menunggu persetujuan OWNER/ADMIN.",
            )
        }
        return true
    }

    fun submitOpname(id: String) {
        _uiState.update {
            it.copy(
                opnames =
                    it.opnames.map { opname ->
                        if (opname.id == id) opname.copy(status = "PENDING_REVIEW") else opname
                    },
                message = "Opname terkirim untuk persetujuan.",
            )
        }
    }

    fun clearMessage() {
        _uiState.update { it.copy(message = null) }
    }

    fun clearError() {
        _uiState.update { it.copy(error = null) }
    }
}

private fun AuthSession.toUserSession(): UserSession =
    UserSession(
        name = user.name,
        username = user.username,
        role = user.role,
        location = Location.WAREHOUSE,
    )

private fun AuthSession.toDeviceInfo(): DeviceInfo = device.toDeviceInfo()

private fun dev.hasino.tokojojo.stock.auth.AuthDevice.toDeviceInfo(): DeviceInfo =
    DeviceInfo(
        name = name,
        status =
            when (status) {
                "PENDING" -> DeviceStatus.PENDING
                "REVOKED" -> DeviceStatus.REVOKED
                else -> DeviceStatus.APPROVED
            },
        lastChecked = "Baru saja",
    )

private fun AppError.toLoginMessage(): String =
    when (this) {
        AppError.Unauthenticated -> "Username atau password salah."

        AppError.UserDisabled -> "Akun ini dinonaktifkan."

        AppError.Forbidden -> "Akun ini tidak dapat memakai aplikasi stok Android."

        is AppError.RateLimited -> "Terlalu banyak percobaan. Coba lagi nanti."

        AppError.DevicePending -> "Perangkat menunggu persetujuan admin."

        AppError.DeviceRevoked -> "Perangkat ini dicabut. Hubungi admin."

        AppError.InvalidNonce,
        AppError.ClockSkew,
        AppError.InvalidSignature,
        -> "Verifikasi perangkat gagal. Coba lagi."

        AppError.ValidationFailed -> "Data tidak valid."

        AppError.Conflict -> "Data sudah berubah."

        AppError.NotFound -> "Data tidak ditemukan."

        AppError.PendingApproval -> "Perangkat menunggu persetujuan admin."

        AppError.DeviceKeyLost -> "Kunci perangkat hilang. Daftarkan ulang perangkat."

        AppError.DeviceKeySigning -> "Tanda tangan perangkat gagal. Coba lagi."

        is AppError.Unknown -> "Tidak dapat terhubung ke server."
    }
