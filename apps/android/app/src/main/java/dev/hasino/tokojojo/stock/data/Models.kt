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
) {
    constructor(
        id: String,
        name: String,
        conversionQty: Int,
        sellingPrice: Long,
        barcode: String,
    ) : this(id, name, conversionQty.toBigDecimal(), sellingPrice, barcode)
}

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
) {
    constructor(
        id: String,
        sku: String,
        barcode: String,
        name: String,
        category: String,
        units: List<ProductUnit>,
        cost: Long?,
        price: Long,
        warehouseStock: Int,
        storeStock: Int,
        minWarehouse: Int,
        minStore: Int,
        isNegative: Boolean = false,
        serverStatus: StockStatus? = null,
    ) : this(
        id = id,
        sku = sku,
        barcode = barcode,
        name = name,
        category = category,
        units = units,
        cost = cost,
        price = price,
        warehouseStock = warehouseStock.toBigDecimal(),
        storeStock = storeStock.toBigDecimal(),
        minWarehouse = minWarehouse.toBigDecimal(),
        minStore = minStore.toBigDecimal(),
        isNegative = isNegative,
        serverStatus = serverStatus,
    )

    val baseUnit: ProductUnit
        get() = units.firstOrNull { it.conversionQty.compareTo(BigDecimal.ONE) == 0 } ?: units.first()
}

data class StockMovement(
    val time: String,
    val type: String,
    val location: Location,
    val quantity: BigDecimal,
    val reference: String,
) {
    constructor(
        time: String,
        type: String,
        location: Location,
        quantity: Int,
        reference: String,
    ) : this(time, type, location, quantity.toBigDecimal(), reference)
}

data class Supplier(
    val id: String,
    val name: String,
    val phone: String,
)

data class ReceiveLine(
    val productId: String,
    val unitId: String,
    val quantity: Int,
    val unitCost: Long,
)

data class ReceiveDraft(
    val supplierId: String,
    val reference: String,
    val notes: String,
    val lines: List<ReceiveLine>,
)

data class PendingReceipt(
    val receiptId: String,
    val supplierName: String,
    val reference: String,
    val notes: String,
    val lines: List<ReceiveLine>,
    val time: String,
)

data class Receipt(
    val id: String,
    val number: String,
    val supplierName: String,
    val time: String,
    val total: Long,
    val status: String,
    val queued: Boolean = false,
)

data class Adjustment(
    val id: String,
    val productId: String,
    val productName: String,
    val location: Location,
    val systemQty: BigDecimal,
    val physicalQty: Int,
    val reason: String,
    val time: String,
    val status: String = "PENDING_REVIEW",
)

data class TransferLine(
    val productId: String,
    val unitId: String,
    val quantity: Int,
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
    val physicalQty: Int,
) {
    constructor(
        productId: String,
        systemQty: Int,
        physicalQty: Int,
    ) : this(productId, systemQty.toBigDecimal(), physicalQty)
}

data class Opname(
    val id: String,
    val number: String,
    val location: Location,
    val status: String,
    val createdBy: String,
    val time: String,
    val items: List<OpnameItem>,
)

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
