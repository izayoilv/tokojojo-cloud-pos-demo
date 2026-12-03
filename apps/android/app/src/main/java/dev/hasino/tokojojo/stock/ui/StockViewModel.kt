package dev.hasino.tokojojo.stock.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthSession
import dev.hasino.tokojojo.stock.data.Adjustment
import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.DashboardData
import dev.hasino.tokojojo.stock.data.DeviceInfo
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.MockStockRepository
import dev.hasino.tokojojo.stock.data.NoOpStockPreferences
import dev.hasino.tokojojo.stock.data.Opname
import dev.hasino.tokojojo.stock.data.Paged
import dev.hasino.tokojojo.stock.data.PendingReceipt
import dev.hasino.tokojojo.stock.data.Product
import dev.hasino.tokojojo.stock.data.ProductQuery
import dev.hasino.tokojojo.stock.data.Receipt
import dev.hasino.tokojojo.stock.data.ReceiveDraft
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.ScanMatch
import dev.hasino.tokojojo.stock.data.StockBalanceData
import dev.hasino.tokojojo.stock.data.StockMovement
import dev.hasino.tokojojo.stock.data.StockMovementData
import dev.hasino.tokojojo.stock.data.StockMovementQuery
import dev.hasino.tokojojo.stock.data.StockPreferences
import dev.hasino.tokojojo.stock.data.StockRepository
import dev.hasino.tokojojo.stock.data.StockResult
import dev.hasino.tokojojo.stock.data.StockSession
import dev.hasino.tokojojo.stock.data.StockSummaryData
import dev.hasino.tokojojo.stock.data.Supplier
import dev.hasino.tokojojo.stock.data.SupplierData
import dev.hasino.tokojojo.stock.data.SupplierQuery
import dev.hasino.tokojojo.stock.data.TextSize
import dev.hasino.tokojojo.stock.data.ThemeMode
import dev.hasino.tokojojo.stock.data.Transfer
import dev.hasino.tokojojo.stock.data.TransferLine
import dev.hasino.tokojojo.stock.data.UserSession
import dev.hasino.tokojojo.stock.data.baseQuantity
import dev.hasino.tokojojo.stock.data.receiptTotal
import dev.hasino.tokojojo.stock.data.toUiProduct
import dev.hasino.tokojojo.stock.data.transferBaseQuantity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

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
    val stockSummary: StockSummaryData? = null,
    val lowStock: List<StockBalanceData> = emptyList(),
    val dashboard: DashboardData? = null,
    val staleData: Boolean = false,
    val catalogTotal: Int? = null,
)

private const val SERVER_WRITE_UNAVAILABLE =
    "Belum tersambung ke server. Penerimaan, penyesuaian, mutasi, dan opname belum tersedia."

class StockViewModel(
    private val preferences: StockPreferences = NoOpStockPreferences,
    private val repository: StockRepository = MockStockRepository(),
    private val authRepository: AuthRepository? = null,
    private val scope: CoroutineScope? = null,
    private val delayMillis: Long = 300,
) : ViewModel() {
    private val workScope: CoroutineScope
        get() = scope ?: viewModelScope

    @Volatile
    private var authSession: AuthSession? = null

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
        if (_uiState.value.loginLoading) return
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
                authSession = result.session
                preferences.setLastUsername(result.session.user.username)
                applyLogin(result.session.toUserSession(), result.session.toDeviceInfo())
                loadStockData(result.session)
            }

            is AuthResult.PendingApproval -> {
                authSession = null
                preferences.setLastUsername(result.user.username)
                applyPendingApproval(result)
            }

            AuthResult.DeviceRevoked -> {
                authSession = null
                clearLocalSession()
                clearStockCache()
                _uiState.update {
                    it.copy(
                        loginError = "Perangkat ini dicabut. Hubungi admin.",
                        loginLoading = false,
                    )
                }
            }

            AuthResult.DeviceKeyLost -> {
                authSession = null
                clearLocalSession()
                clearStockCache()
                _uiState.update {
                    it.copy(
                        loginError = "Kunci perangkat hilang. Daftarkan ulang perangkat.",
                        loginLoading = false,
                    )
                }
            }

            AuthResult.LoggedOut -> {
                authSession = null
                clearLocalSession()
                clearStockCache()
                _uiState.update {
                    it.copy(loginLoading = false, loginError = "Sesi sudah berakhir. Masuk lagi.")
                }
            }

            is AuthResult.Failure -> {
                if (result.error == AppError.UserDisabled || result.error == AppError.Unauthenticated) {
                    authSession = null
                    clearLocalSession()
                    clearStockCache()
                }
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
                stockSummary = null,
                lowStock = emptyList(),
                dashboard = null,
                staleData = false,
                catalogTotal = null,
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
                stockSummary = null,
                lowStock = emptyList(),
                dashboard = null,
                staleData = false,
                catalogTotal = null,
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
                stockSummary = null,
                lowStock = emptyList(),
                dashboard = null,
                staleData = false,
                catalogTotal = null,
            )
        }
    }

    fun logout() {
        authSession = null
        clearLocalSession()
        clearStockCache()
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
        val session = authSession
        if (session == null) {
            refreshWithoutSession()
            return
        }
        loadStockData(session)
    }

    private fun refreshWithoutSession() {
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

    private fun loadStockData(session: AuthSession) {
        val stockSession = StockSession(session.user.id, session.device.id, session.user.role)
        _uiState.update { it.copy(loading = true, error = null) }
        workScope.launch {
            try {
                if (!applyProducts(repository.loadProducts(stockSession, ProductQuery(page = 1, pageSize = 100)))) {
                    return@launch
                }
                if (authSession !== session) return@launch
                applySummary(repository.loadStockSummary(stockSession, null))
                if (authSession !== session) return@launch
                applyLowStock(repository.loadLowStock(stockSession, null))
                if (authSession !== session) return@launch
                applyDashboard(repository.loadDashboard(stockSession, null))
                if (authSession !== session) return@launch
                applyMovements(
                    repository.loadStockMovements(
                        stockSession,
                        StockMovementQuery(page = 1, pageSize = 100),
                    ),
                )
                if (authSession !== session) return@launch
                applySuppliers(
                    repository.loadSuppliers(
                        stockSession,
                        SupplierQuery(page = 1, pageSize = 100),
                    ),
                )
            } catch (error: AppError) {
                handleStockFailure(error)
            } catch (error: Throwable) {
                handleStockFailure(AppError.Unknown(cause = error))
            } finally {
                _uiState.update { it.copy(loading = false) }
            }
        }
    }

    fun loadProductDetail(productId: String) {
        val session = authSession ?: return
        val stockSession = StockSession(session.user.id, session.device.id, session.user.role)
        workScope.launch {
            try {
                when (val result = repository.loadProduct(stockSession, productId)) {
                    is StockResult.Success -> {
                        val product = result.data ?: return@launch
                        _uiState.update { state ->
                            val products =
                                if (state.products.any { it.id == product.id }) {
                                    state.products.map { if (it.id == product.id) product.toUiProduct() else it }
                                } else {
                                    state.products + product.toUiProduct()
                                }
                            state.copy(
                                products = products,
                                lastSync = result.asOf.asOfLabel() ?: state.lastSync,
                                staleData = false,
                            )
                        }
                    }

                    is StockResult.Stale -> {
                        result.data?.let { product ->
                            _uiState.update { state ->
                                val products =
                                    if (state.products.any { it.id == product.id }) {
                                        state.products.map { if (it.id == product.id) product.toUiProduct() else it }
                                    } else {
                                        state.products + product.toUiProduct()
                                    }
                                state.copy(products = products)
                            }
                        }
                        _uiState.update {
                            it.copy(
                                connection = ConnectionState.OFFLINE,
                                staleData = true,
                                lastSync = result.asOf.asOfLabel() ?: it.lastSync,
                            )
                        }
                    }

                    is StockResult.Failure -> {
                        handleStockFailure(result.error)
                    }
                }
                when (
                    val movements =
                        repository.loadStockMovements(
                            stockSession,
                            StockMovementQuery(productId = productId, pageSize = 20),
                        )
                ) {
                    is StockResult.Success -> {
                        _uiState.update {
                            it.copy(movements = it.movements + (productId to movements.data.items.map(::toUiMovement)))
                        }
                    }

                    is StockResult.Stale -> {
                        Unit
                    }

                    is StockResult.Failure -> {
                        Unit
                    }
                }
            } catch (error: AppError) {
                handleStockFailure(error)
            } catch (error: Throwable) {
                handleStockFailure(AppError.Unknown(cause = error))
            }
        }
    }

    suspend fun lookupBarcode(code: String): ScanMatch? {
        val session = authSession ?: return null
        val stockSession = StockSession(session.user.id, session.device.id, session.user.role)
        return try {
            when (val result = repository.findProductByBarcode(stockSession, code)) {
                is StockResult.Success -> {
                    result.data?.toUiProduct()?.toScanMatch(code)
                }

                is StockResult.Stale -> {
                    result.data?.toUiProduct()?.toScanMatch(code)
                }

                is StockResult.Failure -> {
                    handleStockFailure(result.error)
                    null
                }
            }
        } catch (error: AppError) {
            handleStockFailure(error)
            null
        } catch (error: Throwable) {
            handleStockFailure(AppError.Unknown(cause = error))
            null
        }
    }

    private fun applyProducts(result: StockResult<Paged<dev.hasino.tokojojo.stock.data.StockProduct>>): Boolean =
        when (result) {
            is StockResult.Success -> {
                _uiState.update {
                    it.copy(
                        products = result.data.items.map { product -> product.toUiProduct() },
                        connection = ConnectionState.ONLINE,
                        lastSync = result.asOf.asOfLabel() ?: it.lastSync,
                        staleData = false,
                        catalogTotal = result.data.pageInfo.total,
                    )
                }
                true
            }

            is StockResult.Stale -> {
                _uiState.update {
                    it.copy(
                        products = result.data.items.map { product -> product.toUiProduct() },
                        connection = ConnectionState.OFFLINE,
                        lastSync = result.asOf.asOfLabel() ?: it.lastSync,
                        staleData = true,
                        catalogTotal = result.data.pageInfo.total,
                        message = "Data cache per ${result.asOf.asOfLabel() ?: result.asOf}.",
                    )
                }
                true
            }

            is StockResult.Failure -> {
                handleStockFailure(result.error)
                false
            }
        }

    private fun applySummary(result: StockResult<StockSummaryData>) {
        when (result) {
            is StockResult.Success -> {
                _uiState.update {
                    it.copy(
                        stockSummary = result.data,
                        connection = ConnectionState.ONLINE,
                        lastSync = result.data.asOf.asOfLabel() ?: it.lastSync,
                        staleData = false,
                    )
                }
            }

            is StockResult.Stale -> {
                _uiState.update {
                    it.copy(
                        stockSummary = result.data,
                        connection = ConnectionState.OFFLINE,
                        lastSync = result.asOf.asOfLabel() ?: it.lastSync,
                        staleData = true,
                    )
                }
            }

            is StockResult.Failure -> {
                handleStockFailure(result.error)
            }
        }
    }

    private fun applyLowStock(result: StockResult<List<StockBalanceData>>) {
        when (result) {
            is StockResult.Success -> {
                _uiState.update { it.copy(lowStock = result.data) }
            }

            is StockResult.Stale -> {
                _uiState.update {
                    it.copy(
                        lowStock = result.data,
                        connection = ConnectionState.OFFLINE,
                        staleData = true,
                    )
                }
            }

            is StockResult.Failure -> {
                handleStockFailure(result.error)
            }
        }
    }

    private fun applyDashboard(result: StockResult<DashboardData>) {
        when (result) {
            is StockResult.Success -> {
                _uiState.update { it.copy(dashboard = result.data) }
            }

            is StockResult.Stale -> {
                _uiState.update {
                    it.copy(
                        dashboard = result.data,
                        connection = ConnectionState.OFFLINE,
                        staleData = true,
                    )
                }
            }

            is StockResult.Failure -> {
                handleStockFailure(result.error)
            }
        }
    }

    private fun applyMovements(result: StockResult<Paged<StockMovementData>>) {
        when (result) {
            is StockResult.Success -> {
                _uiState.update {
                    it.copy(
                        movements =
                            result.data.items
                                .groupBy { movement ->
                                    movement.productId
                                }.mapValues { (_, rows) -> rows.map(::toUiMovement) },
                    )
                }
            }

            is StockResult.Stale -> {
                Unit
            }

            is StockResult.Failure -> {
                handleStockFailure(result.error)
            }
        }
    }

    private fun applySuppliers(result: StockResult<Paged<SupplierData>>) {
        when (result) {
            is StockResult.Success -> {
                _uiState.update {
                    it.copy(
                        suppliers =
                            result.data.items.map {
                                Supplier(id = it.id, name = it.name, phone = it.phone.orEmpty())
                            },
                    )
                }
            }

            is StockResult.Stale -> {
                Unit
            }

            is StockResult.Failure -> {
                if (result.error != AppError.Forbidden) {
                    handleStockFailure(result.error)
                }
            }
        }
    }

    private fun handleStockFailure(error: AppError) {
        when (error) {
            AppError.Unauthenticated,
            AppError.UserDisabled,
            AppError.DeviceRevoked,
            AppError.DeviceKeyLost,
            -> {
                authSession = null
                clearLocalSession()
                clearStockCache()
                workScope.launch { authRepository?.logout() }
                _uiState.update {
                    it.copy(
                        loginError =
                            if (error == AppError.Unauthenticated) {
                                "Sesi sudah berakhir. Masuk lagi."
                            } else {
                                error.toLoginMessage()
                            },
                        loginLoading = false,
                    )
                }
            }

            else -> {
                _uiState.update {
                    it.copy(
                        error = error.toStockMessage(),
                        connection = if (error is AppError.Unknown) ConnectionState.OFFLINE else it.connection,
                    )
                }
            }
        }
    }

    private fun clearStockCache() {
        workScope.launch { repository.clearCache() }
    }

    private fun Product.toScanMatch(code: String): ScanMatch {
        val unit =
            units.firstOrNull { it.barcode.equals(code.trim(), ignoreCase = true) }
                ?: baseUnit
        return ScanMatch(this, unit)
    }

    private fun toUiMovement(movement: StockMovementData): StockMovement =
        StockMovement(
            time = movement.time,
            type = movement.type,
            location = movement.location,
            quantity = movement.quantity,
            reference = movement.reference,
        )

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
        if (lines.any { it.quantity.compareTo(java.math.BigDecimal.ZERO) <= 0 }) {
            _uiState.update { it.copy(message = "Jumlah setiap baris harus lebih dari nol.") }
            return
        }
        if (lines.any { it.unitCost <= 0 }) {
            _uiState.update { it.copy(message = "Harga satuan wajib diisi.") }
            return
        }

        _uiState.update { it.copy(message = SERVER_WRITE_UNAVAILABLE) }
        return

        @Suppress("UNREACHABLE_CODE")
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
        physicalQty: java.math.BigDecimal,
        reason: String,
    ) {
        val product = _uiState.value.products.firstOrNull { it.id == productId }
        if (product == null) {
            _uiState.update { it.copy(message = "Produk wajib dipilih.") }
            return
        }
        if (physicalQty < java.math.BigDecimal.ZERO) {
            _uiState.update { it.copy(message = "Stok fisik tidak boleh negatif.") }
            return
        }
        if (reason.isBlank()) {
            _uiState.update { it.copy(message = "Alasan penyesuaian wajib diisi.") }
            return
        }

        _uiState.update { it.copy(message = SERVER_WRITE_UNAVAILABLE) }
        return

        @Suppress("UNREACHABLE_CODE")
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
            if (line.quantity.compareTo(java.math.BigDecimal.ZERO) <= 0) {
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

        _uiState.update { it.copy(message = SERVER_WRITE_UNAVAILABLE) }
        return false

        @Suppress("UNREACHABLE_CODE")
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
        _uiState.update { it.copy(message = SERVER_WRITE_UNAVAILABLE) }
        if (id.isEmpty()) return
        return

        @Suppress("UNREACHABLE_CODE")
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
        if (items.any { it.physicalQty < java.math.BigDecimal.ZERO }) {
            _uiState.update { it.copy(message = "Jumlah fisik harus nol atau lebih.") }
            return false
        }
        if (items.any { item -> _uiState.value.products.none { it.id == item.productId } }) {
            _uiState.update { it.copy(message = "Produk opname tidak ditemukan.") }
            return false
        }

        _uiState.update { it.copy(message = SERVER_WRITE_UNAVAILABLE) }
        return false

        @Suppress("UNREACHABLE_CODE")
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
        _uiState.update { it.copy(message = SERVER_WRITE_UNAVAILABLE) }
        if (id.isEmpty()) return
        return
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

private fun AppError.toStockMessage(): String =
    when (this) {
        AppError.Unauthenticated -> "Sesi sudah berakhir. Masuk lagi."

        AppError.UserDisabled -> "Akun ini dinonaktifkan."

        AppError.Forbidden -> "Akses stok ditolak."

        is AppError.RateLimited -> "Terlalu banyak permintaan. Coba lagi nanti."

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

        is AppError.Unknown -> "Data stok tidak dapat dimuat. Periksa koneksi."
    }

private val STOCK_AS_OF_FORMAT: DateTimeFormatter =
    DateTimeFormatter
        .ofPattern("d MMM yyyy, HH:mm 'WIB'", Locale.forLanguageTag("id-ID"))
        .withZone(ZoneId.of("Asia/Jakarta"))

private fun String?.asOfLabel(): String? =
    this?.let { value ->
        runCatching { Instant.parse(value) }.getOrNull()?.let(STOCK_AS_OF_FORMAT::format) ?: value
    }
