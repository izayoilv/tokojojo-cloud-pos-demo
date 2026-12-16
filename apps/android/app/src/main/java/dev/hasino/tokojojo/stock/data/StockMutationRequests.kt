package dev.hasino.tokojojo.stock.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.math.BigDecimal
import java.math.RoundingMode

@Serializable
data class ReceiveStockItemRequest(
    val productId: String,
    val productUnitId: String,
    val qty: String,
    val unitCost: String,
)

@Serializable
data class ReceiveStockRequest(
    val clientRequestId: String,
    val supplierId: String,
    val supplierInvoiceNo: String? = null,
    val location: String,
    val notes: String? = null,
    val items: List<ReceiveStockItemRequest>,
)

@Serializable
data class AdjustStockRequest(
    val clientRequestId: String,
    val location: String,
    val productId: String,
    val physicalQty: String,
    val systemQty: String? = null,
    val reason: String,
)

@Serializable
data class CreateTransferItemRequest(
    val productId: String,
    val productUnitId: String,
    val qty: String,
)

@Serializable
data class CreateTransferRequest(
    val clientRequestId: String,
    val fromLocation: String,
    val toLocation: String,
    val items: List<CreateTransferItemRequest>,
)

@Serializable
data class CreateOpnameItemRequest(
    val productId: String,
    val physicalQty: String,
)

@Serializable
data class CreateOpnameRequest(
    val clientRequestId: String,
    val location: String,
    val items: List<CreateOpnameItemRequest>,
)

object StockWire {
    fun quantity(value: BigDecimal): String = formatQuantity(value)

    fun money(value: Long): String = BigDecimal.valueOf(value).setScale(2, RoundingMode.HALF_UP).toPlainString()
}

object StockDraftPayloadCodec {
    val json =
        Json {
            encodeDefaults = true
            ignoreUnknownKeys = true
        }

    inline fun <reified T> encode(value: T): String = json.encodeToString(value)

    inline fun <reified T> decode(value: String): T = json.decodeFromString(value)
}

enum class StockDraftOperation {
    RECEIVE,
    ADJUST,
    TRANSFER_CREATE,
    OPNAME_CREATE,
}

enum class StockDraftStep {
    CREATE,
    SUBMIT,
}

enum class StockDraftState {
    DRAFT,
    SENDING,
    SENT,
    REJECTED,
    UNKNOWN_OUTCOME,
}

data class StockDraft(
    val localDraftId: String,
    val userId: String,
    val deviceId: String,
    val operation: StockDraftOperation,
    val clientRequestId: String,
    val payloadJson: String,
    val notes: String?,
    val reason: String?,
    val step: StockDraftStep,
    val state: StockDraftState,
    val createdAt: Long,
    val updatedAt: Long,
    val lastErrorCode: String? = null,
    val resultId: String? = null,
    val resultNumber: String? = null,
)
