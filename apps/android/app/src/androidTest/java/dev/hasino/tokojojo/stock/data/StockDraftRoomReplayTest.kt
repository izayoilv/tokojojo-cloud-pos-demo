package dev.hasino.tokojojo.stock.data

import androidx.room.Room
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.hasino.tokojojo.stock.auth.AuthDevice
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.AuthSession
import dev.hasino.tokojojo.stock.auth.AuthTokens
import dev.hasino.tokojojo.stock.auth.AuthUser
import dev.hasino.tokojojo.stock.ui.StockViewModel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class StockDraftRoomReplayTest {
    private val databaseName = "draft-replay-${UUID.randomUUID()}.db"
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @After
    fun cleanUp() {
        context.deleteDatabase(databaseName)
    }

    @Test
    fun draftKeyAndPayloadSurviveDatabaseReopenBeforeResend() =
        runBlocking {
            val request =
                ReceiveStockRequest(
                    clientRequestId = "key-recreate-1",
                    supplierId = "SUP-01",
                    supplierInvoiceNo = "INV-ROOM",
                    location = "WAREHOUSE",
                    notes = "catatan",
                    items =
                        listOf(
                            ReceiveStockItemRequest(
                                productId = "PRD-001",
                                productUnitId = "U-001",
                                qty = "1.000",
                                unitCost = "642.00",
                            ),
                        ),
                )
            val draft =
                StockDraft(
                    localDraftId = "draft-recreate-1",
                    userId = "user-1",
                    deviceId = "device-1",
                    operation = StockDraftOperation.RECEIVE,
                    clientRequestId = request.clientRequestId,
                    payloadJson = StockDraftPayloadCodec.encode(request),
                    notes = request.notes,
                    reason = null,
                    step = StockDraftStep.CREATE,
                    state = StockDraftState.DRAFT,
                    createdAt = 1L,
                    updatedAt = 1L,
                )

            val first =
                Room
                    .databaseBuilder(context, StockCacheDatabase::class.java, databaseName)
                    .allowMainThreadQueries()
                    .build()
            try {
                RoomStockDraftStore(first.draftDao()).save(draft)
            } finally {
                first.close()
            }

            val reopened =
                Room
                    .databaseBuilder(context, StockCacheDatabase::class.java, databaseName)
                    .allowMainThreadQueries()
                    .build()
            try {
                val store = RoomStockDraftStore(reopened.draftDao())
                val persisted = requireNotNull(store.get(draft.localDraftId))
                assertEquals(draft.clientRequestId, persisted.clientRequestId)
                assertEquals(draft.payloadJson, persisted.payloadJson)

                val repository = RecordingReceiveRepository()
                val vm =
                    StockViewModel(
                        repository = repository,
                        authRepository = RoomAuthRepository(),
                        draftStore = store,
                        scope = this,
                        delayMillis = 0,
                    )
                vm.login("gudang", "tokojojo123")
                withTimeout(5_000) {
                    vm.uiState.first { state ->
                        state.session != null && state.drafts.any { it.localDraftId == draft.localDraftId }
                    }
                }

                vm.resendDraft(draft.localDraftId)
                withTimeout(5_000) {
                    vm.uiState.first { state ->
                        state.drafts.any { it.localDraftId == draft.localDraftId && it.state == StockDraftState.SENT }
                    }
                }

                val sent = requireNotNull(repository.lastRequest)
                assertEquals(draft.clientRequestId, sent.clientRequestId)
                assertEquals(request.supplierId, sent.supplierId)
                assertEquals(request.notes, sent.notes)
                assertEquals(request.items.single(), sent.items.single())
            } finally {
                reopened.close()
            }
        }

    private class RecordingReceiveRepository : StockRepository {
        override val products: List<Product> = emptyList()
        override val movements: Map<String, List<StockMovement>> = emptyMap()
        override val suppliers: List<Supplier> = emptyList()
        override val receipts: List<Receipt> = emptyList()
        override val adjustments: List<Adjustment> = emptyList()
        override val transfers: List<Transfer> = emptyList()
        override val opnames: List<Opname> = emptyList()

        @Volatile
        var lastRequest: ReceiveStockRequest? = null

        override suspend fun receiveStock(
            session: StockSession,
            request: ReceiveStockRequest,
        ): StockResult<Receipt> {
            lastRequest = request
            return StockResult.Success(
                Receipt(
                    id = "purchase-room-1",
                    number = "PB-ROOM-1",
                    supplierName = "Supplier",
                    time = "2026-12-07T00:00:00Z",
                    total = 64_200,
                    status = "RECEIVED",
                    notes = request.notes,
                ),
            )
        }
    }

    private class RoomAuthRepository : AuthRepository {
        override suspend fun login(
            username: String,
            password: String,
        ): AuthResult = AuthResult.Authenticated(SESSION)

        override suspend fun enrollDevice(
            username: String,
            password: String,
        ): AuthResult = login(username, password)

        override suspend fun restore(): AuthResult = AuthResult.Authenticated(SESSION)

        override suspend fun logout() = Unit

        override suspend fun refresh(observedAccessToken: String): AuthResult = AuthResult.Authenticated(SESSION)

        override fun resetDeviceIdentity() = Unit

        companion object {
            private val SESSION =
                AuthSession(
                    user = AuthUser("user-1", "Hendra Saputra", "gudang", "WAREHOUSE"),
                    device = AuthDevice("device-1", "Pixel test", "APPROVED"),
                    tokens = AuthTokens("access-test", "refresh-test", null, null),
                    serverTime = "2026-12-07T00:00:00Z",
                    keySet = emptyList(),
                )
        }
    }
}
