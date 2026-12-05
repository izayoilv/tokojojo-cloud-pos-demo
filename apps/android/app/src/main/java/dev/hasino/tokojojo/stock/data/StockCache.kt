package dev.hasino.tokojojo.stock.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.math.BigDecimal

data class StockCacheEntry(
    val payload: String,
    val asOfEpochMs: Long,
)

interface StockCacheStore {
    suspend fun read(
        userId: String,
        deviceId: String,
        key: String,
    ): StockCacheEntry?

    suspend fun write(
        userId: String,
        deviceId: String,
        key: String,
        entry: StockCacheEntry,
    )

    suspend fun wipe()

    suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    )
}

object NoopStockCache : StockCacheStore {
    override suspend fun read(
        userId: String,
        deviceId: String,
        key: String,
    ): StockCacheEntry? = null

    override suspend fun write(
        userId: String,
        deviceId: String,
        key: String,
        entry: StockCacheEntry,
    ) = Unit

    override suspend fun wipe() = Unit

    override suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    ) = Unit
}

@Serializable
data class CachedPageInfo(
    val page: Int,
    val pageSize: Int,
    val total: Int,
    val totalPages: Int,
)

@Serializable
data class CachedUnit(
    val id: String,
    val name: String,
    val conversionQty: String,
    val sellingPrice: String,
    val barcode: String?,
)

@Serializable
data class CachedThreshold(
    val location: String,
    val minQty: String,
)

@Serializable
data class CachedProduct(
    val id: String,
    val sku: String,
    val name: String,
    val categoryId: String,
    val categoryName: String,
    val baseUnit: String,
    val avgCost: String?,
    val isActive: Boolean,
    val units: List<CachedUnit>,
    val thresholds: List<CachedThreshold>,
    val warehouseQty: String,
    val storeQty: String,
    val warehouseMin: String?,
    val storeMin: String?,
    val warehouseNegative: Boolean,
    val storeNegative: Boolean,
    val serverStatus: String?,
)

@Serializable
data class CachedProductPage(
    val items: List<CachedProduct>,
    val pageInfo: CachedPageInfo,
)

@Serializable
data class CachedBalance(
    val productId: String,
    val location: String,
    val qty: String,
    val minQty: String?,
    val isNegative: Boolean,
    val status: String,
    val product: CachedProduct,
)

@Serializable
data class CachedBalancePage(
    val items: List<CachedBalance>,
    val pageInfo: CachedPageInfo,
)

@Serializable
data class CachedLocationSummary(
    val location: String,
    val totalQty: String,
    val value: String?,
)

@Serializable
data class CachedSummary(
    val asOf: String,
    val okCount: Int,
    val lowCount: Int,
    val outCount: Int,
    val negativeCount: Int,
    val totalValue: String?,
    val byLocation: List<CachedLocationSummary>,
)

object StockCacheCodec {
    private val json =
        Json {
            ignoreUnknownKeys = true
            encodeDefaults = true
        }

    fun encodeProduct(product: StockProduct): String = json.encodeToString(CachedProduct.serializer(), product.toCache())

    fun decodeProduct(payload: String): StockProduct = json.decodeFromString(CachedProduct.serializer(), payload).toDomain()

    fun encodeProductPage(page: Paged<StockProduct>): String =
        json.encodeToString(
            CachedProductPage.serializer(),
            CachedProductPage(page.items.map { it.toCache() }, page.pageInfo.toCache()),
        )

    fun decodeProductPage(payload: String): Paged<StockProduct> =
        json.decodeFromString(CachedProductPage.serializer(), payload).let { page ->
            Paged(page.items.map { it.toDomain() }, page.pageInfo.toDomain())
        }

    fun encodeBalancePage(page: Paged<StockBalanceData>): String =
        json.encodeToString(
            CachedBalancePage.serializer(),
            CachedBalancePage(page.items.map { it.toCache() }, page.pageInfo.toCache()),
        )

    fun decodeBalancePage(payload: String): Paged<StockBalanceData> =
        json.decodeFromString(CachedBalancePage.serializer(), payload).let { page ->
            Paged(page.items.map { it.toDomain() }, page.pageInfo.toDomain())
        }

    fun encodeBalances(items: List<StockBalanceData>): String =
        json.encodeToString(
            kotlinx.serialization.builtins.ListSerializer(CachedBalance.serializer()),
            items.map { it.toCache() },
        )

    fun decodeBalances(payload: String): List<StockBalanceData> =
        json
            .decodeFromString(
                kotlinx.serialization.builtins.ListSerializer(CachedBalance.serializer()),
                payload,
            ).map { it.toDomain() }

    fun encodeSummary(summary: StockSummaryData): String =
        json.encodeToString(
            CachedSummary.serializer(),
            CachedSummary(
                asOf = summary.asOf,
                okCount = summary.okCount,
                lowCount = summary.lowCount,
                outCount = summary.outCount,
                negativeCount = summary.negativeCount,
                totalValue = summary.totalValue?.toPlainString(),
                byLocation =
                    summary.byLocation.map {
                        CachedLocationSummary(
                            it.location.name,
                            it.totalQty.toPlainString(),
                            it.value?.toPlainString(),
                        )
                    },
            ),
        )

    fun decodeSummary(payload: String): StockSummaryData =
        json.decodeFromString(CachedSummary.serializer(), payload).let { cached ->
            StockSummaryData(
                asOf = cached.asOf,
                okCount = cached.okCount,
                lowCount = cached.lowCount,
                outCount = cached.outCount,
                negativeCount = cached.negativeCount,
                totalValue = cached.totalValue.toDecimalOrNull(),
                byLocation =
                    cached.byLocation.map {
                        StockLocationSummary(
                            location = Location.valueOf(it.location),
                            totalQty = it.totalQty.toDecimal(),
                            value = it.value.toDecimalOrNull(),
                        )
                    },
            )
        }

    private fun StockProduct.toCache(): CachedProduct =
        CachedProduct(
            id = id,
            sku = sku,
            name = name,
            categoryId = categoryId,
            categoryName = categoryName,
            baseUnit = baseUnit,
            avgCost = avgCost?.toPlainString(),
            isActive = isActive,
            units =
                units.map {
                    CachedUnit(
                        it.id,
                        it.name,
                        it.conversionQty.toPlainString(),
                        it.sellingPrice.toPlainString(),
                        it.barcode,
                    )
                },
            thresholds = thresholds.map { CachedThreshold(it.location.name, it.minQty.toPlainString()) },
            warehouseQty = warehouseQty.toPlainString(),
            storeQty = storeQty.toPlainString(),
            warehouseMin = warehouseMin?.toPlainString(),
            storeMin = storeMin?.toPlainString(),
            warehouseNegative = warehouseNegative,
            storeNegative = storeNegative,
            serverStatus = serverStatus?.name,
        )

    private fun CachedProduct.toDomain(): StockProduct =
        StockProduct(
            id = id,
            sku = sku,
            name = name,
            categoryId = categoryId,
            categoryName = categoryName,
            baseUnit = baseUnit,
            avgCost = avgCost.toDecimalOrNull(),
            isActive = isActive,
            units =
                units.map {
                    StockUnit(
                        it.id,
                        it.name,
                        it.conversionQty.toDecimal(),
                        it.sellingPrice.toDecimal(),
                        it.barcode,
                    )
                },
            thresholds = thresholds.map { StockThreshold(Location.valueOf(it.location), it.minQty.toDecimal()) },
            warehouseQty = warehouseQty.toDecimal(),
            storeQty = storeQty.toDecimal(),
            warehouseMin = warehouseMin.toDecimalOrNull(),
            storeMin = storeMin.toDecimalOrNull(),
            warehouseNegative = warehouseNegative,
            storeNegative = storeNegative,
            serverStatus = serverStatus?.let { StockStatus.valueOf(it) },
        )

    private fun StockBalanceData.toCache(): CachedBalance =
        CachedBalance(
            productId = productId,
            location = location.name,
            qty = qty.toPlainString(),
            minQty = minQty?.toPlainString(),
            isNegative = isNegative,
            status = status.name,
            product = product.toCache(),
        )

    private fun CachedBalance.toDomain(): StockBalanceData =
        StockBalanceData(
            productId = productId,
            location = Location.valueOf(location),
            qty = qty.toDecimal(),
            minQty = minQty.toDecimalOrNull(),
            isNegative = isNegative,
            status = StockStatus.valueOf(status),
            product = product.toDomain(),
        )

    private fun PageInfo.toCache(): CachedPageInfo = CachedPageInfo(page, pageSize, total, totalPages)

    private fun CachedPageInfo.toDomain(): PageInfo = PageInfo(page, pageSize, total, totalPages)

    private fun String.toDecimal(): BigDecimal = BigDecimal(this)
}
