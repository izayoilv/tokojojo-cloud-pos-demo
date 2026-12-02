package dev.hasino.tokojojo.stock.data

import java.math.BigDecimal
import java.math.RoundingMode
import java.util.Locale

fun totalStock(product: Product): BigDecimal = product.warehouseStock + product.storeStock

fun stockAt(
    product: Product,
    location: Location,
): BigDecimal =
    when (location) {
        Location.WAREHOUSE -> product.warehouseStock
        Location.STORE -> product.storeStock
    }

fun minimumAt(
    product: Product,
    location: Location,
): BigDecimal =
    when (location) {
        Location.WAREHOUSE -> product.minWarehouse
        Location.STORE -> product.minStore
    }

fun stockStatus(product: Product): StockStatus =
    when {
        totalStock(product).compareTo(BigDecimal.ZERO) == 0 -> StockStatus.HABIS
        product.warehouseStock <= product.minWarehouse -> StockStatus.MENIPIS
        product.storeStock <= product.minStore -> StockStatus.MENIPIS
        else -> StockStatus.AMAN
    }

fun lowStockProducts(products: List<Product>): List<Product> = products.filter { stockStatus(it) != StockStatus.AMAN }

fun inventoryValue(products: List<Product>): Long? {
    if (products.any { it.cost == null }) return null
    return products
        .fold(BigDecimal.ZERO) { total, product ->
            total + totalStock(product) * (product.cost ?: 0).toBigDecimal()
        }.setScale(0, RoundingMode.HALF_UP)
        .toLong()
}

fun retailValue(products: List<Product>): Long =
    products
        .fold(BigDecimal.ZERO) { total, product -> total + totalStock(product) * product.price.toBigDecimal() }
        .setScale(0, RoundingMode.HALF_UP)
        .toLong()

fun unitFor(
    product: Product,
    unitId: String,
): ProductUnit = product.units.firstOrNull { it.id == unitId } ?: product.baseUnit

fun baseQuantity(
    product: Product,
    line: ReceiveLine,
): BigDecimal = line.quantity.toBigDecimal() * unitFor(product, line.unitId).conversionQty

fun lineSubtotal(line: ReceiveLine): Long = line.quantity.toLong() * line.unitCost

fun convertUnitCost(
    unitCost: Long,
    conversionQty: BigDecimal,
): Long = (unitCost.toBigDecimal() * conversionQty).setScale(0, RoundingMode.HALF_UP).toLong()

fun receiptTotal(lines: List<ReceiveLine>): Long = lines.sumOf(::lineSubtotal)

fun transferBaseQuantity(
    product: Product,
    line: TransferLine,
): BigDecimal = line.quantity.toBigDecimal() * unitFor(product, line.unitId).conversionQty

fun stockVariance(
    system: BigDecimal,
    physical: Int,
): BigDecimal = physical.toBigDecimal() - system

fun adjustmentValue(
    variance: BigDecimal,
    unitCost: Long,
): Long = (variance * unitCost.toBigDecimal()).setScale(0, RoundingMode.HALF_UP).toLong()

data class ScanMatch(
    val product: Product,
    val unit: ProductUnit,
)

fun resolveScan(
    products: List<Product>,
    code: String,
): ScanMatch? {
    val needle = code.trim()
    if (needle.isEmpty()) return null

    for (product in products) {
        val unit = product.units.firstOrNull { it.barcode.equals(needle, ignoreCase = true) }
        if (unit != null) return ScanMatch(product, unit)
    }

    val byProductBarcode =
        products.firstOrNull { it.barcode.equals(needle, ignoreCase = true) }
    if (byProductBarcode != null) return ScanMatch(byProductBarcode, byProductBarcode.baseUnit)

    val bySku = products.firstOrNull { it.sku.equals(needle, ignoreCase = true) }
    return bySku?.let { ScanMatch(it, it.baseUnit) }
}

fun searchProducts(
    products: List<Product>,
    query: String,
): List<Product> {
    val needle = query.trim().lowercase(Locale.ROOT)
    if (needle.isEmpty()) return products

    return products.filter { product ->
        product.name.lowercase(Locale.ROOT).contains(needle) ||
            product.sku.lowercase(Locale.ROOT).contains(needle) ||
            product.barcode.contains(needle) ||
            product.units.any { it.barcode.contains(needle) }
    }
}

fun formatThousands(value: Long): String = String.format(Locale.US, "%,d", value).replace(',', '.')

fun formatQuantity(value: BigDecimal): String = value.setScale(3, RoundingMode.HALF_UP).toPlainString()

fun formatQuantity(
    value: BigDecimal,
    unit: String,
): String = "${formatQuantity(value)} $unit"

fun catalogCountLabel(
    loaded: Int,
    total: Int,
): String = if (total > loaded) "Menampilkan $loaded dari $total produk" else "$loaded produk"

fun formatStockValue(value: BigDecimal?): String =
    value?.let { formatRupiah(it.setScale(0, RoundingMode.HALF_UP).toLong()) } ?: "Tidak tersedia"

fun formatRupiah(value: Long): String {
    val grouped = String.format(Locale.US, "%,d", kotlin.math.abs(value)).replace(',', '.')
    return if (value < 0) "-Rp $grouped" else "Rp $grouped"
}

fun formatCompactRupiah(value: Long): String {
    val absolute = kotlin.math.abs(value)
    val prefix = if (value < 0) "-" else ""
    return when {
        absolute >= 1_000_000_000 -> {
            "${prefix}Rp ${String.format(Locale("id", "ID"), "%.1f", absolute / 1_000_000_000.0)} M"
        }

        absolute >= 1_000_000 -> {
            "${prefix}Rp ${String.format(Locale("id", "ID"), "%.1f", absolute / 1_000_000.0)} jt"
        }

        else -> {
            formatRupiah(value)
        }
    }
}

fun formatPercent(value: Double): String = "${String.format(Locale("id", "ID"), "%.1f", value)}%"

fun filterStockProducts(
    products: List<Product>,
    query: String,
    statusFilter: String,
    location: Location,
): List<Product> =
    searchProducts(products, query).filter { product ->
        val status = stockStatus(product)
        val statusMatch =
            when (statusFilter) {
                "MENIPIS" -> status == StockStatus.MENIPIS
                "HABIS" -> status == StockStatus.HABIS
                else -> true
            }
        // Status filters are global, so do not hide low/empty products behind
        // a location that happens to be at zero. The location filter still
        // narrows the default list and keeps negative balances visible.
        val locationMatch = statusFilter != "SEMUA" || stockAt(product, location).compareTo(BigDecimal.ZERO) != 0
        statusMatch && locationMatch
    }
