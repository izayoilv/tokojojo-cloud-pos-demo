package dev.hasino.tokojojo.stock.data

import java.math.BigDecimal

enum class Location(
    val label: String,
) {
    WAREHOUSE("Gudang Belakang"),
    STORE("Area Toko"),
}

enum class StockStatus {
    AMAN,
    MENIPIS,
    HABIS,
}

enum class ConnectionState {
    ONLINE,
    OFFLINE,
    ERROR,
}

enum class ThemeMode {
    LIGHT,
    DARK,
    SYSTEM,
}

enum class TextSize {
    NORMAL,
    LARGE,
}

enum class DeviceStatus {
    APPROVED,
    PENDING,
    REVOKED,
}

data class ProductUnit(
    val id: String,
    val name: String,
    val conversionQty: BigDecimal,
    val sellingPrice: Long,
    val barcode: String,
)

data class Product(
    val id: String,
    val sku: String,
    val barcode: String,
    val name: String,
    val category: String,
    val units: List<ProductUnit>,
    val cost: Long?,
    val price: Long,
    val warehouseStock: BigDecimal,
    val storeStock: BigDecimal,
    val minWarehouse: BigDecimal,
    val minStore: BigDecimal,
    val isNegative: Boolean = false,
    val serverStatus: StockStatus? = null,
    val isActive: Boolean = true,
) {
    val baseUnit: ProductUnit
        get() = units.firstOrNull { it.conversionQty.compareTo(BigDecimal.ONE) == 0 } ?: units.first()
}

data class StockMovement(
    val time: String,
    val type: String,
    val location: Location,
    val quantity: BigDecimal,
    val reference: String,
)

data class Supplier(
    val id: String,
    val name: String,
    val phone: String,
)

data class ReceiveLine(
    val productId: String,
    val unitId: String,
    val quantity: BigDecimal,
    val unitCost: Long,
    /** Raw input text; null means show the numeric value. Empty means unknown. */
    val unitCostText: String? = null,
)

data class ReceiveDraft(
    val supplierId: String,
    val reference: String,
    val notes: String,
    val lines: List<ReceiveLine>,
)

data class Receipt(
    val id: String,
    val number: String,
    val supplierName: String,
    val time: String,
    val total: Long,
    val status: String,
    val notes: String? = null,
)

data class Adjustment(
    val id: String,
    val productId: String,
    val productName: String,
    val location: Location,
    val systemQty: BigDecimal,
    val physicalQty: BigDecimal,
    val reason: String,
    val time: String,
    val status: String = "PENDING",
    val submittedAt: String? = null,
    val number: String = "",
)

data class TransferLine(
    val productId: String,
    val unitId: String,
    val quantity: BigDecimal,
)

data class Transfer(
    val id: String,
    val number: String,
    val from: Location,
    val to: Location,
    val status: String,
    val createdBy: String,
    val time: String,
    val lines: List<TransferLine>,
)

data class OpnameItem(
    val productId: String,
    val systemQty: BigDecimal,
    val physicalQty: BigDecimal,
    val productName: String = "",
)

data class Opname(
    val id: String,
    val number: String,
    val location: Location,
    val status: String,
    val createdBy: String,
    val time: String,
    val items: List<OpnameItem>,
    val reason: String? = null,
    val submittedAt: String? = null,
)

val Opname.isReviewPending: Boolean
    get() = status == "PENDING" && submittedAt != null

val Adjustment.isReviewPending: Boolean
    get() = status == "PENDING" && submittedAt != null

data class UserSession(
    val name: String,
    val username: String,
    val role: String,
    val location: Location,
)

data class DeviceInfo(
    val name: String,
    val status: DeviceStatus,
    val lastChecked: String,
)
