package dev.hasino.tokojojo.stock.data

import dev.hasino.tokojojo.stock.auth.AppError
import java.math.BigDecimal
import java.math.RoundingMode

data class StockSession(
    val userId: String,
    val deviceId: String,
    val role: String,
)

data class PageInfo(
    val page: Int,
    val pageSize: Int,
    val total: Int,
    val totalPages: Int,
)

data class Paged<T>(
    val items: List<T>,
    val pageInfo: PageInfo,
)

data class StockUnit(
    val id: String,
    val name: String,
    val conversionQty: BigDecimal,
    val sellingPrice: BigDecimal,
    val barcode: String?,
)

data class StockThreshold(
    val location: Location,
    val minQty: BigDecimal,
)

data class StockProduct(
    val id: String,
    val sku: String,
    val name: String,
    val categoryId: String,
    val categoryName: String,
    val baseUnit: String,
    val avgCost: BigDecimal?,
    val isActive: Boolean,
    val units: List<StockUnit>,
    val thresholds: List<StockThreshold>,
    val warehouseQty: BigDecimal = BigDecimal.ZERO,
    val storeQty: BigDecimal = BigDecimal.ZERO,
    val warehouseMin: BigDecimal? = null,
    val storeMin: BigDecimal? = null,
    val warehouseNegative: Boolean = false,
    val storeNegative: Boolean = false,
    val serverStatus: StockStatus? = null,
)

data class StockBalanceData(
    val productId: String,
    val location: Location,
    val qty: BigDecimal,
    val minQty: BigDecimal?,
    val isNegative: Boolean,
    val status: StockStatus,
    val product: StockProduct,
)

data class StockMovementData(
    val id: String,
    val productId: String,
    val time: String,
    val type: String,
    val location: Location,
    val quantity: BigDecimal,
    val reference: String,
    val flagged: Boolean,
)

data class StockLocationSummary(
    val location: Location,
    val totalQty: BigDecimal,
    val value: BigDecimal?,
)

data class StockSummaryData(
    val asOf: String,
    val okCount: Int,
    val lowCount: Int,
    val outCount: Int,
    val negativeCount: Int,
    val totalValue: BigDecimal?,
    val byLocation: List<StockLocationSummary>,
)

data class DashboardSalesPoint(
    val date: String,
    val saleCount: Int,
    val total: BigDecimal,
)

data class DashboardData(
    val asOf: String,
    val stockStatus: Map<StockStatus, Int>,
    val lowStock: List<StockBalanceData>,
    val salesTotal: BigDecimal,
    val cogsTotal: BigDecimal?,
    val grossProfit: BigDecimal?,
    val marginPercent: BigDecimal?,
    val salesSeries: List<DashboardSalesPoint>,
    val payablesCount: Int,
    val recentSalesCount: Int,
    val pendingTransferIds: List<String>,
    val pendingOpnameIds: List<String>,
)

data class SupplierData(
    val id: String,
    val name: String,
    val phone: String?,
    val address: String?,
    val notes: String?,
    val isActive: Boolean,
)

enum class ProductSortField(
    val wire: String,
) {
    NAME("name"),
    SKU("sku"),
    CREATED_AT("createdAt"),
    UPDATED_AT("updatedAt"),
    AVG_COST("avgCost"),
}

data class ProductSort(
    val field: ProductSortField = ProductSortField.NAME,
    val descending: Boolean = false,
)

data class ProductQuery(
    val page: Int = 1,
    val pageSize: Int = 20,
    val search: String? = null,
    val barcode: String? = null,
    val categoryId: String? = null,
    val isActive: Boolean? = null,
    val location: Location? = null,
    val sort: ProductSort = ProductSort(),
)

enum class StockBalanceSortField(
    val wire: String,
) {
    PRODUCT_NAME("productName"),
    QTY("qty"),
    LOCATION("location"),
    STATUS("status"),
}

data class StockBalanceSort(
    val field: StockBalanceSortField = StockBalanceSortField.PRODUCT_NAME,
    val descending: Boolean = false,
)

data class StockBalanceQuery(
    val page: Int = 1,
    val pageSize: Int = 20,
    val productId: String? = null,
    val search: String? = null,
    val location: Location? = null,
    val status: StockStatus? = null,
    val belowMinimum: Boolean? = null,
    val sort: StockBalanceSort = StockBalanceSort(),
)

enum class StockMovementSortField(
    val wire: String,
) {
    CREATED_AT("createdAt"),
    QTY_CHANGE("qtyChange"),
    MOVEMENT_TYPE("movementType"),
}

data class StockMovementSort(
    val field: StockMovementSortField = StockMovementSortField.CREATED_AT,
    val descending: Boolean = true,
)

data class StockMovementQuery(
    val page: Int = 1,
    val pageSize: Int = 20,
    val productId: String? = null,
    val location: Location? = null,
    val movementType: String? = null,
    val referenceType: String? = null,
    val flagged: Boolean? = null,
    val sort: StockMovementSort = StockMovementSort(),
)

enum class SupplierSortField(
    val wire: String,
) {
    NAME("name"),
    CREATED_AT("createdAt"),
    UPDATED_AT("updatedAt"),
}

data class SupplierSort(
    val field: SupplierSortField = SupplierSortField.NAME,
    val descending: Boolean = false,
)

data class SupplierQuery(
    val page: Int = 1,
    val pageSize: Int = 20,
    val search: String? = null,
    val isActive: Boolean? = null,
    val sort: SupplierSort = SupplierSort(),
)

data class TransferQuery(
    val page: Int = 1,
    val pageSize: Int = 50,
    val search: String? = null,
    val status: String? = null,
    val location: Location? = null,
)

data class OpnameQuery(
    val page: Int = 1,
    val pageSize: Int = 50,
    val search: String? = null,
    val status: String? = null,
    val location: Location? = null,
)

sealed interface StockResult<out T> {
    data class Success<T>(
        val data: T,
        val asOf: String? = null,
    ) : StockResult<T>

    data class Stale<T>(
        val data: T,
        val asOf: String,
    ) : StockResult<T>

    data class Failure(
        val error: AppError,
    ) : StockResult<Nothing>
}

fun BigDecimal.toRupiahLong(): Long = setScale(0, RoundingMode.HALF_UP).toLong()

fun String?.toDecimalOrNull(): BigDecimal? = this?.trim()?.takeIf { it.isNotEmpty() }?.let(::BigDecimal)

fun StockProduct.toUiProduct(): Product {
    val base =
        units.firstOrNull { it.conversionQty.compareTo(BigDecimal.ONE) == 0 }
            ?: units.firstOrNull()
            ?: StockUnit(
                id = "base-$id",
                name = baseUnit,
                conversionQty = BigDecimal.ONE,
                sellingPrice = BigDecimal.ZERO,
                barcode = null,
            )
    return Product(
        id = id,
        sku = sku,
        barcode = units.firstOrNull { !it.barcode.isNullOrBlank() }?.barcode.orEmpty(),
        name = name,
        category = categoryName,
        units =
            units
                .map {
                    ProductUnit(
                        id = it.id,
                        name = it.name,
                        conversionQty = it.conversionQty.max(BigDecimal.ONE),
                        sellingPrice = it.sellingPrice.toRupiahLong(),
                        barcode = it.barcode.orEmpty(),
                    )
                }.ifEmpty { listOf(ProductUnit(base.id, base.name, BigDecimal.ONE, 0, "")) },
        cost = avgCost?.toRupiahLong(),
        price = base.sellingPrice.toRupiahLong(),
        warehouseStock = warehouseQty,
        storeStock = storeQty,
        minWarehouse = warehouseMin ?: BigDecimal.ZERO,
        minStore = storeMin ?: BigDecimal.ZERO,
        isNegative = warehouseNegative || storeNegative,
    )
}

fun Product.toStockProduct(): StockProduct =
    StockProduct(
        id = id,
        sku = sku,
        name = name,
        categoryId = "",
        categoryName = category,
        baseUnit = baseUnit.name,
        avgCost = cost?.toBigDecimal(),
        isActive = true,
        units =
            units.map {
                StockUnit(
                    id = it.id,
                    name = it.name,
                    conversionQty = it.conversionQty,
                    sellingPrice = it.sellingPrice.toBigDecimal(),
                    barcode = it.barcode.ifBlank { null },
                )
            },
        thresholds =
            listOf(
                StockThreshold(Location.WAREHOUSE, minWarehouse),
                StockThreshold(Location.STORE, minStore),
            ),
        warehouseQty = warehouseStock,
        storeQty = storeStock,
        warehouseMin = minWarehouse,
        storeMin = minStore,
        warehouseNegative = warehouseStock.compareTo(BigDecimal.ZERO) < 0,
        storeNegative = storeStock.compareTo(BigDecimal.ZERO) < 0,
        serverStatus = stockStatus(this),
    )
