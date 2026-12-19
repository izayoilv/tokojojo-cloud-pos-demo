package dev.hasino.tokojojo.stock.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthSession
import dev.hasino.tokojojo.stock.data.AdjustStockRequest
import dev.hasino.tokojojo.stock.data.Adjustment
import dev.hasino.tokojojo.stock.data.ConnectionState
import dev.hasino.tokojojo.stock.data.CreateOpnameItemRequest
import dev.hasino.tokojojo.stock.data.CreateOpnameRequest
import dev.hasino.tokojojo.stock.data.CreateTransferItemRequest
import dev.hasino.tokojojo.stock.data.CreateTransferRequest
import dev.hasino.tokojojo.stock.data.DashboardData
import dev.hasino.tokojojo.stock.data.DeviceInfo
import dev.hasino.tokojojo.stock.data.DeviceStatus
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.NoOpStockPreferences
import dev.hasino.tokojojo.stock.data.NoopStockDraftStore
import dev.hasino.tokojojo.stock.data.Opname
import dev.hasino.tokojojo.stock.data.OpnameItem
import dev.hasino.tokojojo.stock.data.OpnameQuery
import dev.hasino.tokojojo.stock.data.Paged
import dev.hasino.tokojojo.stock.data.Product
import dev.hasino.tokojojo.stock.data.ProductQuery
import dev.hasino.tokojojo.stock.data.Receipt
import dev.hasino.tokojojo.stock.data.ReceiveDraft
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.ReceiveStockItemRequest
import dev.hasino.tokojojo.stock.data.ReceiveStockRequest
import dev.hasino.tokojojo.stock.data.ScanMatch
import dev.hasino.tokojojo.stock.data.StockBalanceData
import dev.hasino.tokojojo.stock.data.StockDraft
import dev.hasino.tokojojo.stock.data.StockDraftInFlightRegistry
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.StockDraftPayloadCodec
import dev.hasino.tokojojo.stock.data.StockDraftState
import dev.hasino.tokojojo.stock.data.StockDraftStep
import dev.hasino.tokojojo.stock.data.StockDraftStore
import dev.hasino.tokojojo.stock.data.StockMovement
import dev.hasino.tokojojo.stock.data.StockMovementData
import dev.hasino.tokojojo.stock.data.StockMovementQuery
import dev.hasino.tokojojo.stock.data.StockPreferences
import dev.hasino.tokojojo.stock.data.StockRepository
import dev.hasino.tokojojo.stock.data.StockResult
import dev.hasino.tokojojo.stock.data.StockSession
import dev.hasino.tokojojo.stock.data.StockSummaryData
import dev.hasino.tokojojo.stock.data.StockWire
import dev.hasino.tokojojo.stock.data.Supplier
import dev.hasino.tokojojo.stock.data.SupplierData
import dev.hasino.tokojojo.stock.data.SupplierQuery
import dev.hasino.tokojojo.stock.data.TextSize
import dev.hasino.tokojojo.stock.data.ThemeMode
import dev.hasino.tokojojo.stock.data.Transfer
import dev.hasino.tokojojo.stock.data.TransferLine
import dev.hasino.tokojojo.stock.data.TransferQuery
import dev.hasino.tokojojo.stock.data.UserSession
import dev.hasino.tokojojo.stock.data.parseQuantity
import dev.hasino.tokojojo.stock.data.toUiProduct
import dev.hasino.tokojojo.stock.data.transferBaseQuantity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.math.RoundingMode
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID

data class StockUiState(
    val session: UserSession? = null,
    val userId: String? = null,
    val deviceId: String? = null,
    val device: DeviceInfo = DeviceInfo("Pixel 8 · Android 16", DeviceStatus.APPROVED, "24 Nov 2026, 14:30 WIB"),
    val connection: ConnectionState = ConnectionState.ONLINE,
    val loginLoading: Boolean = false,
    val loginError: String? = null,
    val products: List<Product> = emptyList(),
    val movements: Map<String, List<StockMovement>> = emptyMap(),
    val suppliers: List<Supplier> = emptyList(),
    val receipts: List<Receipt> = emptyList(),
    val receiveDraft: ReceiveDraft? = null,
    val adjustments: List<Adjustment> = emptyList(),
    val transfers: List<Transfer> = emptyList(),
    val opnames: List<Opname> = emptyList(),
    val drafts: List<StockDraft> = emptyList(),
    val submittingOperations: Set<StockDraftOperation> = emptySet(),
    val submittingTransferIds: Set<String> = emptySet(),
    val submittingTransferActions: Map<String, TransferActionKind> = emptyMap(),
    val submittingDraftIds: Set<String> = emptySet(),
    val canWriteStock: Boolean = false,
    val logoutPrompt: Boolean = false,
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val textSize: TextSize = TextSize.NORMAL,
    val scannerSound: Boolean = true,
    val scannerVibrate: Boolean = true,
    val defaultLocation: Location = Location.WAREHOUSE,
    val biometricEnabled: Boolean = false,
    val lastUsername: String? = null,
    val loading: Boolean = false,
    val error: String? = null,
    val lastSync: String = "—",
    val message: String? = null,
    val stockSummary: StockSummaryData? = null,
    val lowStock: List<StockBalanceData> = emptyList(),
    val dashboard: DashboardData? = null,
    val staleData: Boolean = false,
    val catalogTotal: Int? = null,
)

private val STOCK_WRITE_ROLES = setOf("OWNER", "ADMIN", "WAREHOUSE")

enum class TransferActionKind {
    COMPLETE,
    CANCEL,
}

private sealed interface MutationGuardKey {
    data class DraftOperation(
        val operation: StockDraftOperation,
    ) : MutationGuardKey

    data class TransferAction(
        val id: String,
    ) : MutationGuardKey

    data class OpnameAction(
        val id: String,
    ) : MutationGuardKey
}

private data class MutationGuard(
    val key: MutationGuardKey,
    val token: Any,
)

class StockViewModel(
    private val preferences: StockPreferences = NoOpStockPreferences,
    private val repository: StockRepository,
    private val authRepository: AuthRepository? = null,
    private val draftStore: StockDraftStore = NoopStockDraftStore,
    private val scope: CoroutineScope? = null,
    private val delayMillis: Long = 300,
) : ViewModel() {
    private val workScope: CoroutineScope
        get() = scope ?: viewModelScope

    @Volatile
    private var authSession: AuthSession? = null

    private val sendJobs = java.util.concurrent.ConcurrentHashMap<String, Job>()

    private val mutationGuardLock = Any()
    private val activeMutationGuards = mutableMapOf<MutationGuardKey, Any>()
    private val activeTransferActions = mutableMapOf<MutationGuardKey.TransferAction, TransferActionKind>()
    private val activeDraftTokens = mutableMapOf<String, Any>()

    private var consecutiveSigningFailures: Int = 0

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

    init {
        workScope.launch { draftStore.recoverSending() }
    }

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
                consecutiveSigningFailures = 0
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
                clearDrafts()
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
                if (result.error == AppError.DeviceKeySigning) {
                    consecutiveSigningFailures += 1
                    _uiState.update {
                        it.copy(
                            loginLoading = false,
                            loginError =
                                if (consecutiveSigningFailures >= 3) {
                                    "Masalah kunci perangkat. Daftarkan ulang perangkat atau hubungi admin."
                                } else {
                                    result.error.toLoginMessage()
                                },
                        )
                    }
                    return
                }
                consecutiveSigningFailures = 0
                if (
                    result.error == AppError.UserDisabled ||
                    result.error == AppError.Unauthenticated ||
                    result.error == AppError.DeviceRevoked
                ) {
                    authSession = null
                    clearLocalSession()
                    clearStockCache()
                    if (result.error == AppError.UserDisabled || result.error == AppError.DeviceRevoked) {
                        clearDrafts()
                    }
                }
                _uiState.update {
                    it.copy(
                        loginLoading = false,
                        loginError =
                            if (result.error == AppError.UserDisabled) {
                                "Akun dinonaktifkan. Draft yang belum terkirim telah dihapus."
                            } else {
                                result.error.toLoginMessage()
                            },
                    )
                }
            }
        }
    }

    private fun applyPendingApproval(result: AuthResult.PendingApproval) {
        clearMutationGuards()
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
                userId = result.user.id,
                deviceId = result.deviceId,
                loginLoading = false,
                loginError = null,
                products = emptyList(),
                movements = emptyMap(),
                suppliers = emptyList(),
                receipts = emptyList(),
                adjustments = emptyList(),
                transfers = emptyList(),
                opnames = emptyList(),
                drafts = emptyList(),
                submittingOperations = emptySet(),
                submittingTransferIds = emptySet(),
                submittingTransferActions = emptyMap(),
                submittingDraftIds = emptySet(),
                canWriteStock = false,
                logoutPrompt = false,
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
        clearMutationGuards()
        val session = authSession
        _uiState.update {
            it.copy(
                session = user,
                device = device ?: it.device,
                userId = session?.user?.id,
                deviceId = session?.device?.id,
                loginLoading = false,
                loginError = null,
                products = repository.products,
                movements = repository.movements,
                suppliers = repository.suppliers,
                receipts = repository.receipts,
                adjustments = repository.adjustments,
                transfers = repository.transfers,
                opnames = repository.opnames,
                drafts = emptyList(),
                submittingOperations = emptySet(),
                submittingTransferIds = emptySet(),
                submittingTransferActions = emptyMap(),
                submittingDraftIds = emptySet(),
                canWriteStock = user.role in STOCK_WRITE_ROLES && (device ?: it.device).status == DeviceStatus.APPROVED,
                logoutPrompt = false,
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
        if (session == null) return
        workScope.launch {
            draftStore.recoverSending()
            draftStore.wipeExcept(session.user.id, session.device.id)
            loadDrafts()
        }
    }

    private fun clearLocalSession() {
        clearMutationGuards()
        _uiState.update {
            it.copy(
                session = null,
                userId = null,
                deviceId = null,
                products = emptyList(),
                movements = emptyMap(),
                suppliers = emptyList(),
                receipts = emptyList(),
                adjustments = emptyList(),
                transfers = emptyList(),
                opnames = emptyList(),
                drafts = emptyList(),
                submittingOperations = emptySet(),
                submittingTransferIds = emptySet(),
                submittingTransferActions = emptyMap(),
                submittingDraftIds = emptySet(),
                canWriteStock = false,
                logoutPrompt = false,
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

    fun requestLogout() {
        _uiState.update { it.copy(logoutPrompt = true) }
    }

    fun cancelLogoutConfirmation() {
        _uiState.update { it.copy(logoutPrompt = false) }
    }

    fun confirmLogout(keepDrafts: Boolean) {
        performLogout(discardDrafts = !keepDrafts)
    }

    fun logout() {
        performLogout(discardDrafts = true)
    }

    private fun performLogout(discardDrafts: Boolean) {
        val jobsToCancel = sendJobs.values.toList()
        authSession = null
        clearLocalSession()
        clearStockCache()
        _uiState.update {
            it.copy(
                loginError = null,
                loginLoading = false,
                logoutPrompt = false,
            )
        }
        workScope.launch {
            jobsToCancel.forEach { it.cancelAndJoin() }
            if (discardDrafts) draftStore.wipe()
            authRepository?.logout()
        }
    }

    fun retryPendingDeviceApproval() {
        val username = _uiState.value.session?.username ?: _uiState.value.lastUsername
        authSession = null
        clearLocalSession()
        clearStockCache()
        if (username != null) preferences.setLastUsername(username)
        _uiState.update {
            it.copy(
                loginLoading = false,
                loginError = "Perangkat sudah disetujui? Masuk lagi.",
                lastUsername = username,
            )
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
                    _uiState.update {
                        it.copy(
                            loading = false,
                            error = null,
                            message = "Data diperbarui.",
                        )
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
                if (authSession !== session) return@launch
                applyTransfers(repository.loadTransfers(stockSession, TransferQuery(page = 1, pageSize = 100)))
                if (authSession !== session) return@launch
                applyOpnames(repository.loadOpnames(stockSession, OpnameQuery(page = 1, pageSize = 100)))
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

    private fun applyTransfers(result: StockResult<Paged<Transfer>>) {
        when (result) {
            is StockResult.Success -> {
                _uiState.update { it.copy(transfers = result.data.items) }
            }

            is StockResult.Stale -> {
                _uiState.update {
                    it.copy(
                        transfers = result.data.items,
                        connection = ConnectionState.OFFLINE,
                        staleData = true,
                    )
                }
            }

            is StockResult.Failure -> {
                if (result.error != AppError.Forbidden) handleStockFailure(result.error)
            }
        }
    }

    private fun applyOpnames(result: StockResult<Paged<Opname>>) {
        when (result) {
            is StockResult.Success -> {
                _uiState.update { it.copy(opnames = result.data.items) }
            }

            is StockResult.Stale -> {
                _uiState.update {
                    it.copy(
                        opnames = result.data.items,
                        connection = ConnectionState.OFFLINE,
                        staleData = true,
                    )
                }
            }

            is StockResult.Failure -> {
                if (result.error != AppError.Forbidden) handleStockFailure(result.error)
            }
        }
    }

    private fun handleStockFailure(error: AppError) {
        when (error) {
            AppError.Unauthenticated -> {
                authSession = null
                clearLocalSession()
                clearStockCache()
                workScope.launch { authRepository?.logout() }
                _uiState.update {
                    it.copy(loginError = "Sesi sudah berakhir. Masuk lagi.", loginLoading = false)
                }
            }

            AppError.UserDisabled,
            AppError.DeviceRevoked,
            -> {
                authSession = null
                clearLocalSession()
                clearStockCache()
                clearDrafts()
                workScope.launch { authRepository?.logout() }
                _uiState.update {
                    it.copy(
                        loginError =
                            if (error == AppError.UserDisabled) {
                                "Akun dinonaktifkan. Draft yang belum terkirim telah dihapus."
                            } else {
                                error.toLoginMessage()
                            },
                        loginLoading = false,
                    )
                }
            }

            AppError.DeviceKeyLost -> {
                authSession = null
                clearLocalSession()
                clearStockCache()
                workScope.launch { authRepository?.logout() }
                _uiState.update {
                    it.copy(loginError = error.toLoginMessage(), loginLoading = false)
                }
            }

            AppError.DeviceKeySigning -> {
                consecutiveSigningFailures += 1
                _uiState.update {
                    it.copy(
                        error =
                            if (consecutiveSigningFailures >= 3) {
                                "Masalah kunci perangkat. Daftarkan ulang perangkat atau hubungi admin."
                            } else {
                                error.toStockMessage()
                            },
                    )
                }
            }

            else -> {
                consecutiveSigningFailures = 0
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

    private fun clearDrafts() {
        workScope.launch { draftStore.wipe() }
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
                        ConnectionState.OFFLINE -> "Mode offline — draft dapat dikirim saat online."
                        ConnectionState.ERROR -> "Mode error — coba lagi untuk memulihkan."
                    },
            )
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

    fun saveReceiveDraft(draft: ReceiveDraft) {
        _uiState.update { it.copy(receiveDraft = draft, message = "Draft formulir penerimaan disimpan untuk sesi ini.") }
    }

    fun clearReceiveDraft() {
        _uiState.update { it.copy(receiveDraft = null) }
    }

    fun submitReceipt(
        supplierId: String,
        reference: String,
        notes: String,
        lines: List<ReceiveLine>,
    ) {
        val session = writableSession() ?: return
        val supplier = _uiState.value.suppliers.firstOrNull { it.id == supplierId }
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

        val operation = StockDraftOperation.RECEIVE
        val guardKey = MutationGuardKey.DraftOperation(operation)
        if (isMutationGuardActive(guardKey)) return
        val clientRequestId = UUID.randomUUID().toString()
        val request =
            ReceiveStockRequest(
                clientRequestId = clientRequestId,
                supplierId = supplierId,
                supplierInvoiceNo = reference.trim().takeIf { it.isNotEmpty() },
                location = _uiState.value.defaultLocation.name,
                notes = notes.trim().takeIf { it.isNotEmpty() },
                items =
                    lines.map {
                        ReceiveStockItemRequest(
                            productId = it.productId,
                            productUnitId = it.unitId,
                            qty = StockWire.quantity(it.quantity),
                            unitCost = StockWire.money(it.unitCost),
                        )
                    },
            )
        if (guardUnknownDraft(operation) { sameReceivePayload(it, request) }) return
        val guard = acquireMutationGuard(guardKey) ?: return
        try {
            val draft =
                newDraft(
                    session = session,
                    operation = operation,
                    clientRequestId = clientRequestId,
                    payloadJson = StockDraftPayloadCodec.encode(request),
                    notes = request.notes,
                    reason = null,
                    step = StockDraftStep.CREATE,
                )
            persistAndDispatch(draft, guard)
        } catch (error: Throwable) {
            releaseMutationGuard(guard)
            throw error
        }
    }

    fun submitAdjustment(
        productId: String,
        location: Location,
        physicalQty: java.math.BigDecimal,
        reason: String,
    ) {
        val session = writableSession() ?: return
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

        val operation = StockDraftOperation.ADJUST
        val guardKey = MutationGuardKey.DraftOperation(operation)
        if (isMutationGuardActive(guardKey)) return
        val systemQty =
            if (location == Location.WAREHOUSE) product.warehouseStock else product.storeStock
        val clientRequestId = UUID.randomUUID().toString()
        val request =
            AdjustStockRequest(
                clientRequestId = clientRequestId,
                location = location.name,
                productId = productId,
                physicalQty = StockWire.quantity(physicalQty),
                systemQty = StockWire.quantity(systemQty),
                reason = reason.trim(),
            )
        if (guardUnknownDraft(operation) { sameAdjustPayload(it, request) }) return
        val guard = acquireMutationGuard(guardKey) ?: return
        try {
            val draft =
                newDraft(
                    session = session,
                    operation = operation,
                    clientRequestId = clientRequestId,
                    payloadJson = StockDraftPayloadCodec.encode(request),
                    notes = null,
                    reason = request.reason,
                    step = StockDraftStep.CREATE,
                )
            persistAndDispatch(draft, guard)
        } catch (error: Throwable) {
            releaseMutationGuard(guard)
            throw error
        }
    }

    fun createTransfer(
        from: Location,
        to: Location,
        lines: List<TransferLine>,
    ): Boolean {
        val session = writableSession() ?: return false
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
        if (lines.any { it.quantity.compareTo(java.math.BigDecimal.ZERO) <= 0 }) {
            _uiState.update { it.copy(message = "Jumlah setiap barang harus lebih dari nol.") }
            return false
        }
        if (lines.any { line -> _uiState.value.products.none { it.id == line.productId } }) {
            _uiState.update { it.copy(message = "Produk tidak ditemukan.") }
            return false
        }

        val operation = StockDraftOperation.TRANSFER_CREATE
        val guardKey = MutationGuardKey.DraftOperation(operation)
        if (isMutationGuardActive(guardKey)) return false
        val clientRequestId = UUID.randomUUID().toString()
        val request =
            CreateTransferRequest(
                clientRequestId = clientRequestId,
                fromLocation = from.name,
                toLocation = to.name,
                items =
                    lines.map {
                        CreateTransferItemRequest(
                            productId = it.productId,
                            productUnitId = it.unitId,
                            qty = StockWire.quantity(it.quantity),
                        )
                    },
            )
        if (guardUnknownDraft(operation) { sameTransferPayload(it, request) }) return false
        val guard = acquireMutationGuard(guardKey) ?: return false
        try {
            val draft =
                newDraft(
                    session = session,
                    operation = operation,
                    clientRequestId = clientRequestId,
                    payloadJson = StockDraftPayloadCodec.encode(request),
                    notes = null,
                    reason = null,
                    step = StockDraftStep.CREATE,
                )
            persistAndDispatch(draft, guard)
            return true
        } catch (error: Throwable) {
            releaseMutationGuard(guard)
            throw error
        }
    }

    fun completeTransfer(id: String) {
        val session = writableSession() ?: return
        if (id.isBlank()) return
        if (_uiState.value.connection != ConnectionState.ONLINE) {
            _uiState.update { it.copy(message = "Selesaikan mutasi saat online.") }
            return
        }
        val guard =
            acquireMutationGuard(
                MutationGuardKey.TransferAction(id),
                TransferActionKind.COMPLETE,
            ) ?: return
        launchGuardedMutation(guard) {
            try {
                when (val result = repository.completeTransfer(stockSession(session), id)) {
                    is StockResult.Success -> {
                        applyTransferResult(result.data)
                        _uiState.update { it.copy(message = "Mutasi selesai. Stok dan pergerakan tercatat.") }
                        refreshStockData(session)
                    }

                    is StockResult.Failure -> {
                        handleMutationFailure(result.error)
                    }

                    is StockResult.Stale -> {
                        handleMutationFailure(AppError.Unknown())
                    }
                }
            } catch (error: AppError) {
                handleMutationFailure(error)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                handleMutationFailure(AppError.Unknown(cause = error))
            }
        }
    }

    fun cancelTransfer(id: String) {
        val session = writableSession() ?: return
        if (id.isBlank()) return
        if (_uiState.value.connection != ConnectionState.ONLINE) {
            _uiState.update { it.copy(message = "Batalkan mutasi saat online.") }
            return
        }
        val guard =
            acquireMutationGuard(
                MutationGuardKey.TransferAction(id),
                TransferActionKind.CANCEL,
            ) ?: return
        launchGuardedMutation(guard) {
            try {
                when (val result = repository.cancelTransfer(stockSession(session), id)) {
                    is StockResult.Success -> {
                        applyTransferResult(result.data)
                        _uiState.update { it.copy(message = "Mutasi dibatalkan.") }
                        refreshStockData(session)
                    }

                    is StockResult.Failure -> {
                        handleMutationFailure(result.error)
                    }

                    is StockResult.Stale -> {
                        handleMutationFailure(AppError.Unknown())
                    }
                }
            } catch (error: AppError) {
                handleMutationFailure(error)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                handleMutationFailure(AppError.Unknown(cause = error))
            }
        }
    }

    fun createOpname(
        location: Location,
        items: List<dev.hasino.tokojojo.stock.data.OpnameItem>,
    ): Boolean {
        val session = writableSession() ?: return false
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

        val operation = StockDraftOperation.OPNAME_CREATE
        val guardKey = MutationGuardKey.DraftOperation(operation)
        if (isMutationGuardActive(guardKey)) return false
        val clientRequestId = UUID.randomUUID().toString()
        val request =
            CreateOpnameRequest(
                clientRequestId = clientRequestId,
                location = location.name,
                items =
                    items.map {
                        CreateOpnameItemRequest(
                            productId = it.productId,
                            physicalQty = StockWire.quantity(it.physicalQty),
                        )
                    },
            )
        if (guardUnknownDraft(operation) { sameOpnamePayload(it, request) }) return false
        val guard = acquireMutationGuard(guardKey) ?: return false
        try {
            val draft =
                newDraft(
                    session = session,
                    operation = operation,
                    clientRequestId = clientRequestId,
                    payloadJson = StockDraftPayloadCodec.encode(request),
                    notes = null,
                    reason = null,
                    step = StockDraftStep.CREATE,
                )
            persistAndDispatch(draft, guard)
            return true
        } catch (error: Throwable) {
            releaseMutationGuard(guard)
            throw error
        }
    }

    fun submitOpname(id: String) {
        val session = writableSession() ?: return
        if (id.isBlank()) return
        if (_uiState.value.connection != ConnectionState.ONLINE) {
            _uiState.update { it.copy(message = "Kirim opname saat online.") }
            return
        }
        val guard = acquireMutationGuard(MutationGuardKey.OpnameAction(id)) ?: return
        launchGuardedMutation(guard) {
            try {
                when (val result = repository.submitOpname(stockSession(session), id)) {
                    is StockResult.Success -> {
                        applyOpnameResult(result.data)
                        _uiState.update { it.copy(message = "Opname terkirim untuk persetujuan.") }
                        refreshStockData(session)
                    }

                    is StockResult.Failure -> {
                        handleSubmitOpnameFailure(session, id, result.error)
                    }

                    is StockResult.Stale -> {
                        handleMutationFailure(AppError.Unknown())
                    }
                }
            } catch (error: AppError) {
                handleSubmitOpnameFailure(session, id, error)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                handleMutationFailure(AppError.Unknown(cause = error))
            }
        }
    }

    private suspend fun handleSubmitOpnameFailure(
        session: AuthSession,
        id: String,
        error: AppError,
    ) {
        if (error == AppError.Conflict) {
            val current = (repository.loadOpname(stockSession(session), id) as? StockResult.Success)?.data
            if (current != null && (current.status != "PENDING" || current.submittedAt != null)) {
                applyOpnameResult(current)
                _uiState.update { it.copy(message = "Opname sudah dikirim atau direview.") }
                refreshStockData(session)
            } else {
                handleMutationFailure(error)
            }
        } else {
            handleMutationFailure(error)
        }
    }

    private fun isMutationGuardActive(key: MutationGuardKey): Boolean =
        synchronized(mutationGuardLock) {
            activeMutationGuards.containsKey(key)
        }

    private fun acquireMutationGuard(
        key: MutationGuardKey,
        transferAction: TransferActionKind? = null,
    ): MutationGuard? =
        synchronized(mutationGuardLock) {
            if (activeMutationGuards.containsKey(key)) {
                null
            } else {
                val token = Any()
                activeMutationGuards[key] = token
                if (key is MutationGuardKey.TransferAction) {
                    requireNotNull(transferAction)
                    activeTransferActions[key] = transferAction
                }
                publishMutationGuardsLocked()
                MutationGuard(key, token)
            }
        }

    private fun releaseMutationGuard(guard: MutationGuard) {
        synchronized(mutationGuardLock) {
            if (activeMutationGuards[guard.key] === guard.token) {
                activeMutationGuards.remove(guard.key)
                activeDraftTokens.entries.removeAll { it.value === guard.token }
                (guard.key as? MutationGuardKey.TransferAction)?.let { activeTransferActions.remove(it) }
                publishMutationGuardsLocked()
            }
        }
    }

    private fun clearMutationGuards() {
        synchronized(mutationGuardLock) {
            if (
                activeMutationGuards.isNotEmpty() ||
                activeTransferActions.isNotEmpty() ||
                activeDraftTokens.isNotEmpty()
            ) {
                activeMutationGuards.clear()
                activeTransferActions.clear()
                activeDraftTokens.clear()
                publishMutationGuardsLocked()
            }
        }
    }

    private fun publishMutationGuardsLocked() {
        val operations =
            activeMutationGuards.keys
                .filterIsInstance<MutationGuardKey.DraftOperation>()
                .map { it.operation }
                .toSet()
        val transferIds =
            activeMutationGuards.keys
                .filterIsInstance<MutationGuardKey.TransferAction>()
                .map { it.id }
                .toSet()
        val transferActions =
            activeTransferActions
                .filterKeys { it in activeMutationGuards }
                .mapKeys { it.key.id }
        val draftIds = activeDraftTokens.keys.toSet()
        _uiState.update {
            it.copy(
                submittingOperations = operations,
                submittingTransferIds = transferIds,
                submittingTransferActions = transferActions,
                submittingDraftIds = draftIds,
            )
        }
    }

    private fun launchGuardedMutation(
        guard: MutationGuard,
        block: suspend () -> Unit,
    ) {
        val job =
            try {
                workScope.launch {
                    try {
                        block()
                    } finally {
                        releaseMutationGuard(guard)
                    }
                }
            } catch (error: Throwable) {
                releaseMutationGuard(guard)
                throw error
            }
        job.invokeOnCompletion { releaseMutationGuard(guard) }
    }

    private fun guardUnknownDraft(
        operation: StockDraftOperation,
        samePayload: (StockDraft) -> Boolean,
    ): Boolean {
        val session = authSession ?: return false
        val drafts =
            _uiState.value.drafts.filter {
                it.userId == session.user.id && it.deviceId == session.device.id && it.operation == operation
            }
        if (drafts.any { it.state == StockDraftState.SENDING }) {
            _uiState.update { it.copy(message = "Draft operasi ini masih dikirim. Tunggu hasilnya.") }
            return true
        }
        val pending =
            drafts
                .filter {
                    it.state == StockDraftState.UNKNOWN_OUTCOME || it.state == StockDraftState.DRAFT
                }.sortedWith(
                    compareBy<StockDraft> {
                        if (it.state == StockDraftState.UNKNOWN_OUTCOME) 0 else 1
                    }.thenBy { it.createdAt }
                        .thenBy { it.localDraftId },
                )
        if (pending.isEmpty()) return false
        val matching = pending.firstOrNull(samePayload)
        if (matching != null) {
            _uiState.update { it.copy(message = "Draft yang sama dikirim ulang.") }
            resendDraft(matching.localDraftId)
        } else {
            _uiState.update {
                it.copy(
                    message =
                        if (pending.any { draft -> draft.state == StockDraftState.UNKNOWN_OUTCOME }) {
                            "Ada draft tersimpan dengan hasil belum diketahui. Kirim ulang atau buang draft itu dulu."
                        } else {
                            "Ada draft yang masih tersimpan. Kirim ulang atau buang draft itu dulu."
                        },
                )
            }
        }
        return true
    }

    private fun sameReceivePayload(
        draft: StockDraft,
        request: ReceiveStockRequest,
    ): Boolean =
        runCatching {
            StockDraftPayloadCodec.decode<ReceiveStockRequest>(draft.payloadJson).normalizedForCompare() ==
                request.normalizedForCompare()
        }.getOrDefault(false)

    private fun sameAdjustPayload(
        draft: StockDraft,
        request: AdjustStockRequest,
    ): Boolean =
        runCatching {
            StockDraftPayloadCodec.decode<AdjustStockRequest>(draft.payloadJson).normalizedForCompare() ==
                request.normalizedForCompare()
        }.getOrDefault(false)

    private fun sameTransferPayload(
        draft: StockDraft,
        request: CreateTransferRequest,
    ): Boolean =
        runCatching {
            StockDraftPayloadCodec.decode<CreateTransferRequest>(draft.payloadJson).normalizedForCompare() ==
                request.normalizedForCompare()
        }.getOrDefault(false)

    private fun sameOpnamePayload(
        draft: StockDraft,
        request: CreateOpnameRequest,
    ): Boolean =
        runCatching {
            StockDraftPayloadCodec.decode<CreateOpnameRequest>(draft.payloadJson).normalizedForCompare() ==
                request.normalizedForCompare()
        }.getOrDefault(false)

    fun resendDraft(localDraftId: String) {
        val draft = _uiState.value.drafts.firstOrNull { it.localDraftId == localDraftId } ?: return
        val guardKey = MutationGuardKey.DraftOperation(draft.operation)
        if (isMutationGuardActive(guardKey)) return
        if (draft.state != StockDraftState.DRAFT && draft.state != StockDraftState.UNKNOWN_OUTCOME) {
            _uiState.update { it.copy(message = "Draft ini tidak dapat dikirim ulang.") }
            return
        }
        if (_uiState.value.connection != ConnectionState.ONLINE) {
            _uiState.update { it.copy(message = "Masih offline. Draft tetap tersimpan dan belum dikirim.") }
            return
        }
        val guard = acquireMutationGuard(guardKey) ?: return
        launchDraftWork(localDraftId, guard) {
            sendDraft(localDraftId)
        }
    }

    private fun launchDraftWork(
        localDraftId: String,
        guard: MutationGuard,
        block: suspend () -> Unit,
    ) {
        synchronized(mutationGuardLock) {
            if (activeMutationGuards[guard.key] === guard.token) {
                activeDraftTokens[localDraftId] = guard.token
                publishMutationGuardsLocked()
            }
        }
        val job =
            try {
                workScope.launch {
                    try {
                        block()
                    } finally {
                        releaseMutationGuard(guard)
                    }
                }
            } catch (error: Throwable) {
                releaseMutationGuard(guard)
                throw error
            }
        sendJobs[localDraftId] = job
        job.invokeOnCompletion {
            sendJobs.remove(localDraftId, job)
            releaseMutationGuard(guard)
        }
    }

    fun discardDraft(localDraftId: String) {
        val draft = _uiState.value.drafts.firstOrNull { it.localDraftId == localDraftId } ?: return
        if (draft.state == StockDraftState.SENDING || draft.state == StockDraftState.SENT) {
            _uiState.update { it.copy(message = "Draft ini tidak dapat dibuang.") }
            return
        }
        workScope.launch {
            draftStore.delete(localDraftId)
            loadDrafts()
            _uiState.update { it.copy(message = "Draft dibuang.") }
        }
    }

    fun editRejectedDraft(localDraftId: String) {
        val draft = _uiState.value.drafts.firstOrNull { it.localDraftId == localDraftId } ?: return
        if (draft.state != StockDraftState.REJECTED) return
        workScope.launch {
            draftStore.delete(localDraftId)
            loadDrafts()
            _uiState.update {
                it.copy(message = "Draft lama dibuang. Kirim formulir yang sudah diubah untuk membuat key baru.")
            }
        }
    }

    private fun writableSession(): AuthSession? {
        val session = authSession
        if (session == null) {
            _uiState.update { it.copy(message = "Sesi sudah berakhir. Masuk lagi.") }
            return null
        }
        if (_uiState.value.device.status != DeviceStatus.APPROVED) {
            _uiState.update { it.copy(message = "Perangkat belum disetujui untuk menulis stok.") }
            return null
        }
        if (session.user.role !in STOCK_WRITE_ROLES) {
            _uiState.update { it.copy(message = "Akses tulis stok ditolak.", canWriteStock = false) }
            return null
        }
        return session
    }

    private fun stockSession(session: AuthSession): StockSession = StockSession(session.user.id, session.device.id, session.user.role)

    private fun newDraft(
        session: AuthSession,
        operation: StockDraftOperation,
        clientRequestId: String,
        payloadJson: String,
        notes: String?,
        reason: String?,
        step: StockDraftStep,
    ): StockDraft {
        val now = System.currentTimeMillis()
        return StockDraft(
            localDraftId = UUID.randomUUID().toString(),
            userId = session.user.id,
            deviceId = session.device.id,
            operation = operation,
            clientRequestId = clientRequestId,
            payloadJson = payloadJson,
            notes = notes,
            reason = reason,
            step = step,
            state = StockDraftState.DRAFT,
            createdAt = now,
            updatedAt = now,
        )
    }

    private fun persistAndDispatch(
        draft: StockDraft,
        guard: MutationGuard,
    ) {
        launchDraftWork(draft.localDraftId, guard) {
            draftStore.save(draft)
            loadDrafts()
            if (_uiState.value.connection == ConnectionState.ONLINE) {
                sendDraft(draft.localDraftId)
            } else {
                _uiState.update { it.copy(message = "Draft tersimpan. Kirim ulang saat online.") }
            }
        }
    }

    private suspend fun sendDraft(localDraftId: String) {
        val session = authSession ?: return
        val draft = draftStore.get(localDraftId) ?: return
        if (draft.state == StockDraftState.SENDING) return
        StockDraftInFlightRegistry.mark(localDraftId)
        try {
            draftStore.updateState(localDraftId, StockDraftState.SENDING, null)
            loadDrafts()

            when (draft.operation) {
                StockDraftOperation.RECEIVE -> {
                    val request = StockDraftPayloadCodec.decode<ReceiveStockRequest>(draft.payloadJson)
                    when (val result = repository.receiveStock(stockSession(session), request)) {
                        is StockResult.Success -> {
                            _uiState.update { state ->
                                state.copy(
                                    receipts =
                                        listOf(result.data) +
                                            state.receipts.filterNot { it.id == result.data.id },
                                )
                            }
                            markSent(draft, result.data.id, result.data.number)
                            _uiState.update { it.copy(message = "Penerimaan ${result.data.number} tersimpan.") }
                            refreshStockData(session)
                        }

                        is StockResult.Failure -> {
                            throw result.error
                        }

                        is StockResult.Stale -> {
                            throw AppError.Unknown()
                        }
                    }
                }

                StockDraftOperation.ADJUST -> {
                    if (draft.step == StockDraftStep.SUBMIT) {
                        submitOpnameDraft(draft, session)
                    } else {
                        val request = StockDraftPayloadCodec.decode<AdjustStockRequest>(draft.payloadJson)
                        when (val result = repository.adjustStock(stockSession(session), request)) {
                            is StockResult.Success -> {
                                applyAdjustmentResult(result.data)
                                handleCreatedOpname(
                                    draft,
                                    result.data.id,
                                    result.data.number,
                                    result.data.submittedAt,
                                    session,
                                )
                            }

                            is StockResult.Failure -> {
                                throw result.error
                            }

                            is StockResult.Stale -> {
                                throw AppError.Unknown()
                            }
                        }
                    }
                }

                StockDraftOperation.TRANSFER_CREATE -> {
                    val request = StockDraftPayloadCodec.decode<CreateTransferRequest>(draft.payloadJson)
                    when (val result = repository.createTransfer(stockSession(session), request)) {
                        is StockResult.Success -> {
                            applyTransferResult(result.data)
                            markSent(draft, result.data.id, result.data.number)
                            _uiState.update { it.copy(message = "Mutasi dibuat — menunggu serah terima.") }
                            refreshStockData(session)
                        }

                        is StockResult.Failure -> {
                            throw result.error
                        }

                        is StockResult.Stale -> {
                            throw AppError.Unknown()
                        }
                    }
                }

                StockDraftOperation.OPNAME_CREATE -> {
                    if (draft.step == StockDraftStep.SUBMIT) {
                        submitOpnameDraft(draft, session)
                    } else {
                        val request = StockDraftPayloadCodec.decode<CreateOpnameRequest>(draft.payloadJson)
                        when (val result = repository.createOpname(stockSession(session), request)) {
                            is StockResult.Success -> {
                                applyOpnameResult(result.data)
                                handleCreatedOpname(
                                    draft,
                                    result.data.id,
                                    result.data.number,
                                    result.data.submittedAt,
                                    session,
                                )
                            }

                            is StockResult.Failure -> {
                                throw result.error
                            }

                            is StockResult.Stale -> {
                                throw AppError.Unknown()
                            }
                        }
                    }
                }
            }
        } catch (cancelled: CancellationException) {
            withContext(NonCancellable) { handleCancelledDraft(draft) }
            throw cancelled
        } catch (error: AppError) {
            handleDraftFailure(draft, error)
        } catch (error: Throwable) {
            handleDraftFailure(draft, AppError.Unknown(cause = error))
        } finally {
            StockDraftInFlightRegistry.clear(localDraftId)
        }
    }

    private suspend fun handleCreatedOpname(
        draft: StockDraft,
        opnameId: String,
        opnameNumber: String?,
        submittedAt: String?,
        session: AuthSession,
    ) {
        if (submittedAt != null) {
            markSent(draft, opnameId, opnameNumber)
            _uiState.update { it.copy(message = "Opname sudah dikirim atau direview.") }
            refreshStockData(session)
            return
        }
        draftStore.prepareSubmit(draft.localDraftId, opnameId, opnameNumber)
        loadDrafts()
        submitOpnameDraft(
            draft.copy(
                step = StockDraftStep.SUBMIT,
                resultId = opnameId,
                resultNumber = opnameNumber,
            ),
            session,
        )
    }

    private suspend fun submitOpnameDraft(
        draft: StockDraft,
        session: AuthSession,
    ) {
        val opnameId = draft.resultId
        if (opnameId.isNullOrBlank()) {
            handleDraftFailure(draft, AppError.ValidationFailed)
            return
        }
        try {
            when (val result = repository.submitOpname(stockSession(session), opnameId)) {
                is StockResult.Success -> completeOpnameSubmit(draft, result.data, session)
                is StockResult.Failure -> handleSubmitConflictOrFailure(draft, opnameId, result.error, session)
                is StockResult.Stale -> handleDraftFailure(draft, AppError.Unknown())
            }
        } catch (error: AppError) {
            handleSubmitConflictOrFailure(draft, opnameId, error, session)
        }
    }

    private suspend fun completeOpnameSubmit(
        draft: StockDraft,
        opname: Opname,
        session: AuthSession,
    ) {
        applyOpnameResult(opname)
        if (opname.submittedAt == null) {
            handleDraftFailure(draft, AppError.ValidationFailed)
            return
        }
        markSent(draft, opname.id, opname.number)
        _uiState.update { it.copy(message = "Opname terkirim — menunggu persetujuan OWNER/ADMIN.") }
        refreshStockData(session)
    }

    private suspend fun handleSubmitConflictOrFailure(
        draft: StockDraft,
        opnameId: String,
        error: AppError,
        session: AuthSession,
    ) {
        if (error != AppError.Conflict) {
            handleDraftFailure(draft, error)
            return
        }
        val current = (repository.loadOpname(stockSession(session), opnameId) as? StockResult.Success)?.data
        if (current != null && (current.submittedAt != null || current.status != "PENDING")) {
            applyOpnameResult(current)
            markSent(draft, current.id, current.number)
            _uiState.update { it.copy(message = "Opname sudah dikirim atau direview.") }
            refreshStockData(session)
        } else {
            handleDraftFailure(draft, error)
        }
    }

    private suspend fun handleCancelledDraft(draft: StockDraft) {
        val current = draftStore.get(draft.localDraftId) ?: return
        if (current.state == StockDraftState.SENT) return
        draftStore.updateState(draft.localDraftId, StockDraftState.UNKNOWN_OUTCOME, "PROCESS_INTERRUPTED")
        loadDrafts()
    }

    private suspend fun markSent(
        draft: StockDraft,
        resultId: String? = draft.resultId,
        resultNumber: String? = draft.resultNumber,
    ) {
        draftStore.updateSent(draft.localDraftId, resultId, resultNumber)
        loadDrafts()
    }

    private suspend fun handleDraftFailure(
        draft: StockDraft,
        error: AppError,
    ) {
        if (
            error == AppError.Unauthenticated ||
            error == AppError.UserDisabled ||
            error == AppError.DeviceRevoked ||
            error == AppError.DeviceKeyLost
        ) {
            if (error == AppError.UserDisabled || error == AppError.DeviceRevoked) {
                draftStore.wipe()
            } else {
                draftStore.updateState(draft.localDraftId, StockDraftState.UNKNOWN_OUTCOME, error.code())
            }
            handleStockFailure(error)
            return
        }
        if (error == AppError.Forbidden) {
            _uiState.update { it.copy(canWriteStock = false) }
        }
        val state =
            if (error is AppError.Unknown) {
                StockDraftState.UNKNOWN_OUTCOME
            } else {
                StockDraftState.REJECTED
            }
        draftStore.updateState(draft.localDraftId, state, error.code())
        loadDrafts()
        _uiState.update {
            it.copy(
                message =
                    if (state == StockDraftState.UNKNOWN_OUTCOME) {
                        "Hasil belum diketahui. Kirim ulang draft yang sama atau simpan."
                    } else {
                        error.toStockMessage()
                    },
            )
        }
    }

    private suspend fun loadDrafts() {
        val session = authSession ?: return
        val drafts = draftStore.list(session.user.id, session.device.id)
        _uiState.update { it.copy(drafts = drafts) }
    }

    private fun applyTransferResult(transfer: Transfer) {
        _uiState.update {
            it.copy(transfers = listOf(transfer) + it.transfers.filterNot { item -> item.id == transfer.id })
        }
    }

    private fun applyAdjustmentResult(adjustment: Adjustment) {
        _uiState.update {
            it.copy(adjustments = listOf(adjustment) + it.adjustments.filterNot { item -> item.id == adjustment.id })
        }
    }

    private fun applyOpnameResult(opname: Opname) {
        _uiState.update {
            it.copy(
                opnames = listOf(opname) + it.opnames.filterNot { item -> item.id == opname.id },
                adjustments =
                    it.adjustments.map { adjustment ->
                        if (adjustment.id == opname.id) {
                            adjustment.copy(status = opname.status, submittedAt = opname.submittedAt)
                        } else {
                            adjustment
                        }
                    },
            )
        }
    }

    private fun refreshStockData(session: AuthSession) {
        loadStockData(session)
    }

    private fun handleMutationFailure(error: AppError) {
        if (
            error == AppError.Unauthenticated ||
            error == AppError.UserDisabled ||
            error == AppError.DeviceRevoked ||
            error == AppError.DeviceKeyLost
        ) {
            handleStockFailure(error)
        } else {
            _uiState.update {
                it.copy(
                    message = error.toStockMessage(),
                    canWriteStock = if (error == AppError.Forbidden) false else it.canWriteStock,
                )
            }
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

private fun AppError.code(): String =
    when (this) {
        AppError.Unauthenticated -> "UNAUTHENTICATED"
        AppError.UserDisabled -> "USER_DISABLED"
        AppError.Forbidden -> "FORBIDDEN"
        is AppError.RateLimited -> "RATE_LIMITED"
        AppError.DevicePending -> "DEVICE_PENDING"
        AppError.DeviceRevoked -> "DEVICE_REVOKED"
        AppError.InvalidNonce -> "INVALID_NONCE"
        AppError.ClockSkew -> "CLOCK_SKEW"
        AppError.InvalidSignature -> "INVALID_SIGNATURE"
        AppError.ValidationFailed -> "VALIDATION_FAILED"
        AppError.Conflict -> "CONFLICT"
        AppError.NotFound -> "NOT_FOUND"
        AppError.PendingApproval -> "PENDING_APPROVAL"
        AppError.DeviceKeyLost -> "DEVICE_KEY_LOST"
        AppError.DeviceKeySigning -> "DEVICE_KEY_SIGNING"
        is AppError.Unknown -> code ?: "UNKNOWN"
    }

private fun normalizeQuantityForPayloadComparison(raw: String): String =
    parseQuantity(raw, allowZero = true)?.let(StockWire::quantity) ?: raw.trim()

private fun normalizeMoneyForPayloadComparison(raw: String): String =
    raw
        .trim()
        .toBigDecimalOrNull()
        ?.setScale(2, RoundingMode.HALF_UP)
        ?.toPlainString() ?: raw.trim()

private fun ReceiveStockRequest.normalizedForCompare(): ReceiveStockRequest =
    copy(
        clientRequestId = "",
        supplierInvoiceNo = supplierInvoiceNo?.trim()?.takeIf { it.isNotEmpty() },
        notes = notes?.trim()?.takeIf { it.isNotEmpty() },
        items =
            items.map {
                it.copy(
                    qty = normalizeQuantityForPayloadComparison(it.qty),
                    unitCost = normalizeMoneyForPayloadComparison(it.unitCost),
                )
            },
    )

private fun AdjustStockRequest.normalizedForCompare(): AdjustStockRequest =
    copy(
        clientRequestId = "",
        physicalQty = normalizeQuantityForPayloadComparison(physicalQty),
        systemQty = systemQty?.let(::normalizeQuantityForPayloadComparison),
        reason = reason.trim(),
    )

private fun CreateTransferRequest.normalizedForCompare(): CreateTransferRequest =
    copy(
        clientRequestId = "",
        items = items.map { it.copy(qty = normalizeQuantityForPayloadComparison(it.qty)) },
    )

private fun CreateOpnameRequest.normalizedForCompare(): CreateOpnameRequest =
    copy(
        clientRequestId = "",
        items = items.map { it.copy(physicalQty = normalizeQuantityForPayloadComparison(it.physicalQty)) },
    )

private val STOCK_AS_OF_FORMAT: DateTimeFormatter =
    DateTimeFormatter
        .ofPattern("d MMM yyyy, HH:mm 'WIB'", Locale.forLanguageTag("id-ID"))
        .withZone(ZoneId.of("Asia/Jakarta"))

private fun String?.asOfLabel(): String? =
    this?.let { value ->
        runCatching { Instant.parse(value) }.getOrNull()?.let(STOCK_AS_OF_FORMAT::format) ?: value
    }
