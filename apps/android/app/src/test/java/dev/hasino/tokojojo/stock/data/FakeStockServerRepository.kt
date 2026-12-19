package dev.hasino.tokojojo.stock.data

import dev.hasino.tokojojo.stock.auth.AppError
import kotlinx.coroutines.CompletableDeferred
import java.math.BigDecimal

class FakeStockServerRepository : StockRepository {
    override var products: List<Product> = MockData.products
    override var movements: Map<String, List<StockMovement>> = MockData.movements
    override var suppliers: List<Supplier> = MockData.suppliers
    override var receipts: List<Receipt> = MockData.receipts
    override var adjustments: List<Adjustment> = MockData.adjustments
    override var transfers: List<Transfer> = MockData.transfers
    override var opnames: List<Opname> = MockData.opnames

    var receiveError: AppError? = null
    var receiveThrowable: Throwable? = null
    var receiveFailAfterCommit: Boolean = false
    var adjustError: AppError? = null
    var adjustThrowable: Throwable? = null
    var blockAdjust: CompletableDeferred<Unit>? = null
    var blockComplete: CompletableDeferred<Unit>? = null
    var blockCancel: CompletableDeferred<Unit>? = null
    var transferError: AppError? = null
    var transferThrowable: Throwable? = null
    var opnameError: AppError? = null
    var opnameCreateThrowable: Throwable? = null
    var completeError: AppError? = null
    var cancelError: AppError? = null
    var submitConflict: Boolean = false
    var submitConflictOpname: Opname? = null
    var conflictAfterApproval: Boolean = false
    var submitOpnameError: AppError? = null
    var submitOpnameThrowable: Throwable? = null

    var receiveCalls: Int = 0
        private set
    var lastReceiveRequest: ReceiveStockRequest? = null
        private set
    var lastAdjustRequest: AdjustStockRequest? = null
        private set
    var lastTransferRequest: CreateTransferRequest? = null
        private set
    var lastOpnameRequest: CreateOpnameRequest? = null
        private set
    var lastSubmittedOpnameId: String? = null
        private set
    val sentOperations: MutableList<String> = mutableListOf()

    private val ledger = mutableMapOf<String, Pair<Any, String>>()
    private var sequence = 0

    override suspend fun receiveStock(
        session: StockSession,
        request: ReceiveStockRequest,
    ): StockResult<Receipt> {
        sentOperations += "receiveStock"
        receiveCalls += 1
        lastReceiveRequest = request
        receiveThrowable?.let { throw it }
        receiveError?.let { throw it }
        replay("RECEIVE", request.clientRequestId, request) { id ->
            receipts.firstOrNull { it.id == id }
        }?.let { return StockResult.Success(it) }

        val receiptId = nextId("RCV")
        var total = BigDecimal.ZERO
        val receiptLines =
            request.items.map { item ->
                val product = products.firstOrNull { it.id == item.productId } ?: throw AppError.NotFound
                val unit = product.units.firstOrNull { it.id == item.productUnitId } ?: throw AppError.NotFound
                val qty = BigDecimal(item.qty)
                val base = qty * unit.conversionQty
                products = products.map { if (it.id == product.id) it.copy(warehouseStock = it.warehouseStock + base) else it }
                total += qty * BigDecimal(item.unitCost)
                "${product.name} ${qty.toPlainString()} ${unit.name}"
            }
        val receipt =
            Receipt(
                id = receiptId,
                number = "PB-FAKE-${++sequence}",
                supplierName = suppliers.firstOrNull { it.id == request.supplierId }?.name ?: "Supplier",
                time = "2026-12-06T10:00:00Z",
                total = total.setScale(0, java.math.RoundingMode.HALF_UP).toLong(),
                status = "RECEIVED",
                notes = request.notes,
            )
        receipts = listOf(receipt) + receipts
        ledger[key("RECEIVE", request.clientRequestId)] = request to receiptId
        check(receiptLines.isNotEmpty())
        if (receiveFailAfterCommit) throw AppError.Unknown()
        return StockResult.Success(receipt)
    }

    override suspend fun adjustStock(
        session: StockSession,
        request: AdjustStockRequest,
    ): StockResult<Adjustment> {
        sentOperations += "adjustStock"
        blockAdjust?.await()
        lastAdjustRequest = request
        adjustThrowable?.let { throw it }
        adjustError?.let { throw it }
        replay("ADJUST", request.clientRequestId, request) { id ->
            adjustments.firstOrNull { it.id == id }
        }?.let { return StockResult.Success(it) }

        val product = products.firstOrNull { it.id == request.productId } ?: throw AppError.NotFound
        val id = nextId("ADJ")
        val opnameNumber = "OPN-ADJ-${++sequence}"
        val adjustment =
            Adjustment(
                id = id,
                productId = product.id,
                productName = product.name,
                location = Location.valueOf(request.location),
                systemQty = request.systemQty?.let(::BigDecimal) ?: BigDecimal.ZERO,
                physicalQty = BigDecimal(request.physicalQty),
                reason = request.reason,
                time = "2026-12-06T10:00:00Z",
                status = "PENDING",
                submittedAt = null,
                number = opnameNumber,
            )
        adjustments = listOf(adjustment) + adjustments
        opnames =
            listOf(
                Opname(
                    id = id,
                    number = opnameNumber,
                    location = adjustment.location,
                    status = "PENDING",
                    createdBy = "Hendra Saputra",
                    time = adjustment.time,
                    items =
                        listOf(
                            OpnameItem(
                                productId = product.id,
                                systemQty = adjustment.systemQty,
                                physicalQty = adjustment.physicalQty,
                                productName = product.name,
                            ),
                        ),
                    reason = adjustment.reason,
                    submittedAt = null,
                ),
            ) + opnames
        ledger[key("ADJUST", request.clientRequestId)] = request to id
        return StockResult.Success(adjustment)
    }

    override suspend fun createTransfer(
        session: StockSession,
        request: CreateTransferRequest,
    ): StockResult<Transfer> {
        sentOperations += "createTransfer"
        lastTransferRequest = request
        transferThrowable?.let { throw it }
        transferError?.let { throw it }
        replay("TRANSFER", request.clientRequestId, request) { id ->
            transfers.firstOrNull { it.id == id }
        }?.let { return StockResult.Success(it) }

        val id = nextId("TRF")
        val transfer =
            Transfer(
                id = id,
                number = "MUT-FAKE-${++sequence}",
                from = Location.valueOf(request.fromLocation),
                to = Location.valueOf(request.toLocation),
                status = "PENDING",
                createdBy = "Hendra Saputra",
                time = "2026-12-06T10:00:00Z",
                lines =
                    request.items.map {
                        TransferLine(
                            productId = it.productId,
                            unitId = it.productUnitId,
                            quantity = BigDecimal(it.qty),
                        )
                    },
            )
        transfers = listOf(transfer) + transfers
        ledger[key("TRANSFER", request.clientRequestId)] = request to id
        return StockResult.Success(transfer)
    }

    override suspend fun completeTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer> {
        sentOperations += "completeTransfer"
        blockComplete?.await()
        completeError?.let { throw it }
        val transfer = transfers.firstOrNull { it.id == id } ?: throw AppError.NotFound
        if (transfer.status == "COMPLETED") return StockResult.Success(transfer)
        if (transfer.status != "PENDING") throw AppError.Conflict
        val updated = transfer.copy(status = "COMPLETED")
        transfers = transfers.map { if (it.id == id) updated else it }
        return StockResult.Success(updated)
    }

    override suspend fun cancelTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer> {
        sentOperations += "cancelTransfer"
        blockCancel?.await()
        cancelError?.let { throw it }
        val transfer = transfers.firstOrNull { it.id == id } ?: throw AppError.NotFound
        if (transfer.status == "CANCELLED") return StockResult.Success(transfer)
        if (transfer.status != "PENDING") throw AppError.Conflict
        val updated = transfer.copy(status = "CANCELLED")
        transfers = transfers.map { if (it.id == id) updated else it }
        return StockResult.Success(updated)
    }

    override suspend fun createOpname(
        session: StockSession,
        request: CreateOpnameRequest,
    ): StockResult<Opname> {
        sentOperations += "createOpname"
        lastOpnameRequest = request
        opnameCreateThrowable?.let { throw it }
        opnameError?.let { throw it }
        replay("OPNAME", request.clientRequestId, request) { id ->
            opnames.firstOrNull { it.id == id }
        }?.let { return StockResult.Success(it) }

        val id = nextId("OPN")
        val opname =
            Opname(
                id = id,
                number = "OPN-FAKE-${++sequence}",
                location = Location.valueOf(request.location),
                status = "PENDING",
                createdBy = "Hendra Saputra",
                time = "2026-12-06T10:00:00Z",
                items =
                    request.items.map {
                        val product = products.firstOrNull { p -> p.id == it.productId } ?: throw AppError.NotFound
                        OpnameItem(
                            productId = it.productId,
                            systemQty =
                                if (Location.valueOf(request.location) == Location.WAREHOUSE) {
                                    product.warehouseStock
                                } else {
                                    product.storeStock
                                },
                            physicalQty = BigDecimal(it.physicalQty),
                            productName = product.name,
                        )
                    },
                submittedAt = null,
            )
        opnames = listOf(opname) + opnames
        ledger[key("OPNAME", request.clientRequestId)] = request to id
        return StockResult.Success(opname)
    }

    override suspend fun submitOpname(
        session: StockSession,
        id: String,
    ): StockResult<Opname> {
        sentOperations += "submitOpname"
        submitOpnameThrowable?.let { throw it }
        submitOpnameError?.let { throw it }
        lastSubmittedOpnameId = id
        submitConflictOpname?.let { approved ->
            if (approved.id == id) {
                opnames = opnames.map { if (it.id == id) approved else it }
                throw AppError.Conflict
            }
        }
        if (conflictAfterApproval) {
            val current = opnames.firstOrNull { it.id == id } ?: throw AppError.NotFound
            val approved = current.copy(status = "APPROVED", submittedAt = "2026-12-06T10:10:00Z")
            opnames = opnames.map { if (it.id == id) approved else it }
            throw AppError.Conflict
        }
        if (submitConflict) throw AppError.Conflict
        val opname = opnames.firstOrNull { it.id == id } ?: throw AppError.NotFound
        if (opname.status != "PENDING") throw AppError.Conflict
        val updated = opname.copy(submittedAt = "2026-12-06T10:05:00Z")
        opnames = opnames.map { if (it.id == id) updated else it }
        adjustments =
            adjustments.map {
                if (it.id == id) it.copy(status = updated.status, submittedAt = updated.submittedAt) else it
            }
        return StockResult.Success(updated)
    }

    private fun <T> replay(
        operation: String,
        clientRequestId: String,
        request: Any,
        find: (String) -> T?,
    ): T? {
        val saved = ledger[key(operation, clientRequestId)] ?: return null
        if (saved.first != request) throw AppError.Conflict
        return find(saved.second)
    }

    private fun key(
        operation: String,
        clientRequestId: String,
    ): String = "$operation|$clientRequestId"

    private fun nextId(prefix: String): String = "$prefix-${++sequence}"
}

class FakeStockDraftStore : StockDraftStore {
    val drafts = linkedMapOf<String, StockDraft>()
    var wipes: Int = 0
        private set
    var wipeExceptCalls: Int = 0
        private set

    override suspend fun save(draft: StockDraft) {
        drafts[draft.localDraftId] = draft
    }

    override suspend fun get(localDraftId: String): StockDraft? = drafts[localDraftId]

    override suspend fun delete(localDraftId: String) {
        drafts.remove(localDraftId)
    }

    override suspend fun recoverSending() {
        drafts.replaceAll { _, draft ->
            if (draft.state == StockDraftState.SENDING && !StockDraftInFlightRegistry.isInFlight(draft.localDraftId)) {
                draft.copy(
                    state = StockDraftState.UNKNOWN_OUTCOME,
                    lastErrorCode = "PROCESS_INTERRUPTED",
                    updatedAt = System.currentTimeMillis(),
                )
            } else {
                draft
            }
        }
    }

    override suspend fun updateState(
        localDraftId: String,
        state: StockDraftState,
        lastErrorCode: String?,
    ) {
        val draft = drafts[localDraftId] ?: return
        drafts[localDraftId] =
            draft.copy(
                state = state,
                lastErrorCode = lastErrorCode,
                updatedAt = System.currentTimeMillis(),
            )
    }

    override suspend fun prepareSubmit(
        localDraftId: String,
        resultId: String,
        resultNumber: String?,
    ) {
        val draft = drafts[localDraftId] ?: return
        drafts[localDraftId] =
            draft.copy(
                step = StockDraftStep.SUBMIT,
                resultId = resultId,
                resultNumber = resultNumber,
                state = StockDraftState.SENDING,
                lastErrorCode = null,
                updatedAt = System.currentTimeMillis(),
            )
    }

    override suspend fun updateSent(
        localDraftId: String,
        resultId: String?,
        resultNumber: String?,
    ) {
        val draft = drafts[localDraftId] ?: return
        drafts[localDraftId] =
            draft.copy(
                state = StockDraftState.SENT,
                resultId = resultId,
                resultNumber = resultNumber,
                lastErrorCode = null,
                updatedAt = System.currentTimeMillis(),
            )
    }

    override suspend fun list(
        userId: String,
        deviceId: String,
    ): List<StockDraft> = drafts.values.filter { it.userId == userId && it.deviceId == deviceId }

    override suspend fun wipe() {
        wipes += 1
        drafts.clear()
    }

    override suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    ) {
        wipeExceptCalls += 1
        drafts.entries.removeAll { it.value.userId != userId || it.value.deviceId != deviceId }
    }
}
