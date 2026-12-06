package dev.hasino.tokojojo.stock.data

import dev.hasino.tokojojo.stock.auth.AppError
import java.math.BigDecimal

interface StockRepository {
    val products: List<Product>
    val movements: Map<String, List<StockMovement>>
    val suppliers: List<Supplier>
    val receipts: List<Receipt>
    val adjustments: List<Adjustment>
    val transfers: List<Transfer>
    val opnames: List<Opname>

    suspend fun loadProducts(
        session: StockSession,
        query: ProductQuery,
    ): StockResult<Paged<StockProduct>> {
        val page = query.normalizedPage()
        val filtered =
            products
                .filter { product ->
                    query.barcode?.let { barcode ->
                        product.barcode.equals(barcode, ignoreCase = true) ||
                            product.units.any { it.barcode.equals(barcode, ignoreCase = true) }
                    } ?: true
                }.filter { product ->
                    query.search?.let { search -> searchProducts(listOf(product), search).isNotEmpty() } ?: true
                }.filter { product ->
                    query.categoryId?.let { it == product.category } ?: true
                }.filter { product ->
                    query.isActive?.let { it } ?: true
                }.sortedWith(productComparator(query.sort))
        return StockResult.Success(
            Paged(
                items = filtered.drop((page.page - 1) * page.pageSize).take(page.pageSize).map { it.toStockProduct() },
                pageInfo = pageInfo(page, filtered.size),
            ),
        )
    }

    suspend fun loadProduct(
        session: StockSession,
        id: String,
    ): StockResult<StockProduct?> = StockResult.Success(products.firstOrNull { it.id == id }?.toStockProduct())

    suspend fun findProductByBarcode(
        session: StockSession,
        barcode: String,
    ): StockResult<StockProduct?> {
        val match = resolveScan(products, barcode)
        return StockResult.Success(match?.product?.toStockProduct())
    }

    suspend fun loadStockBalances(
        session: StockSession,
        query: StockBalanceQuery,
    ): StockResult<Paged<StockBalanceData>> {
        val page = query.normalizedPage()
        val rows =
            products
                .filter { query.productId?.let { id -> it.id == id } ?: true }
                .filter { query.search?.let { search -> searchProducts(listOf(it), search).isNotEmpty() } ?: true }
                .flatMap { product ->
                    (if (query.location == null) Location.entries else listOf(query.location))
                        .map { location -> product.balanceAt(location, query) }
                }.filter { balance ->
                    query.status?.let { it == balance.status } ?: true
                }.filter { balance ->
                    query.belowMinimum?.let { below ->
                        val min = balance.minQty ?: BigDecimal.ZERO
                        if (below) balance.qty <= min else balance.qty > min
                    } ?: true
                }.sortedWith(balanceComparator(query.sort))
        return StockResult.Success(
            Paged(
                items = rows.drop((page.page - 1) * page.pageSize).take(page.pageSize),
                pageInfo = pageInfo(page, rows.size),
            ),
        )
    }

    suspend fun loadStockMovements(
        session: StockSession,
        query: StockMovementQuery,
    ): StockResult<Paged<StockMovementData>> {
        val page = query.normalizedPage()
        val rows =
            movements
                .flatMap { (productId, list) ->
                    list.map { movement ->
                        StockMovementData(
                            id = "$productId-${movement.time}-${movement.type}",
                            productId = productId,
                            time = movement.time,
                            type = movement.type,
                            location = movement.location,
                            quantity = movement.quantity,
                            reference = movement.reference,
                            flagged = false,
                        )
                    }
                }.filter { query.productId?.let { id -> it.productId == id } ?: true }
                .filter { query.location?.let { location -> it.location == location } ?: true }
                .filter { query.movementType?.let { type -> it.type == type } ?: true }
                .filter { query.flagged?.let { flagged -> it.flagged == flagged } ?: true }
        return StockResult.Success(
            Paged(
                items = rows.drop((page.page - 1) * page.pageSize).take(page.pageSize),
                pageInfo = pageInfo(page, rows.size),
            ),
        )
    }

    suspend fun loadLowStock(
        session: StockSession,
        location: Location?,
    ): StockResult<List<StockBalanceData>> {
        val rows =
            products
                .filter { stockStatus(it) != StockStatus.AMAN }
                .flatMap { product ->
                    (if (location == null) Location.entries else listOf(location))
                        .map { product.balanceAt(it, StockBalanceQuery()) }
                }.filter { it.status != StockStatus.AMAN }
        return StockResult.Success(rows)
    }

    suspend fun loadStockSummary(
        session: StockSession,
        location: Location?,
    ): StockResult<StockSummaryData> {
        val selected =
            if (location == null) {
                products
            } else {
                products.filter { product ->
                    if (location ==
                        Location.WAREHOUSE
                    ) {
                        product.warehouseStock.compareTo(BigDecimal.ZERO) != 0
                    } else {
                        product.storeStock.compareTo(BigDecimal.ZERO) !=
                            0
                    }
                }
            }
        return StockResult.Success(
            StockSummaryData(
                asOf = "",
                okCount = selected.count { stockStatus(it) == StockStatus.AMAN },
                lowCount = selected.count { stockStatus(it) == StockStatus.MENIPIS },
                outCount = selected.count { stockStatus(it) == StockStatus.HABIS },
                negativeCount = selected.count { it.warehouseStock < BigDecimal.ZERO || it.storeStock < BigDecimal.ZERO },
                totalValue = inventoryValue(selected)?.toBigDecimal(),
                byLocation =
                    Location.entries.map { loc ->
                        StockLocationSummary(
                            location = loc,
                            totalQty = selected.fold(BigDecimal.ZERO) { total, product -> total + stockAt(product, loc) },
                            value = inventoryValue(selected)?.toBigDecimal(),
                        )
                    },
            ),
        )
    }

    suspend fun loadDashboard(
        session: StockSession,
        location: Location?,
    ): StockResult<DashboardData> {
        val low = (loadLowStock(session, location) as? StockResult.Success)?.data.orEmpty()
        val summary = (loadStockSummary(session, location) as? StockResult.Success)?.data
        return StockResult.Success(
            DashboardData(
                asOf = "",
                stockStatus =
                    mapOf(
                        StockStatus.AMAN to (summary?.okCount ?: 0),
                        StockStatus.MENIPIS to (summary?.lowCount ?: 0),
                        StockStatus.HABIS to (summary?.outCount ?: 0),
                    ),
                lowStock = low,
                salesTotal = BigDecimal.ZERO,
                cogsTotal = null,
                grossProfit = null,
                marginPercent = null,
                salesSeries = emptyList(),
                payablesCount = 0,
                recentSalesCount = 0,
                pendingTransferIds = emptyList(),
                pendingOpnameIds = emptyList(),
            ),
        )
    }

    suspend fun loadSuppliers(
        session: StockSession,
        query: SupplierQuery,
    ): StockResult<Paged<SupplierData>> {
        val page = query.normalizedPage()
        val rows =
            suppliers
                .filter { query.search?.let { search -> it.name.contains(search, ignoreCase = true) } ?: true }
                .sortedWith(supplierComparator(query.sort))
                .map {
                    SupplierData(
                        id = it.id,
                        name = it.name,
                        phone = it.phone.ifBlank { null },
                        address = null,
                        notes = null,
                        isActive = true,
                    )
                }
        return StockResult.Success(
            Paged(
                items = rows.drop((page.page - 1) * page.pageSize).take(page.pageSize),
                pageInfo = pageInfo(page, rows.size),
            ),
        )
    }

    suspend fun loadTransfers(
        session: StockSession,
        query: TransferQuery,
    ): StockResult<Paged<Transfer>> {
        val page = query.page.coerceAtLeast(1)
        val size = query.pageSize.coerceIn(1, MAX_PAGE_SIZE)
        val rows =
            transfers
                .filter { query.search?.let { search -> it.number.contains(search, ignoreCase = true) } ?: true }
                .filter { query.status?.let { status -> it.status == status } ?: true }
                .filter { query.location?.let { location -> it.from == location || it.to == location } ?: true }
        return StockResult.Success(
            Paged(
                items = rows.drop((page - 1) * size).take(size),
                pageInfo = PageInfo(page, size, rows.size, pages(rows.size, size)),
            ),
        )
    }

    suspend fun loadTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer?> = StockResult.Success(transfers.firstOrNull { it.id == id })

    suspend fun loadOpnames(
        session: StockSession,
        query: OpnameQuery,
    ): StockResult<Paged<Opname>> {
        val page = query.page.coerceAtLeast(1)
        val size = query.pageSize.coerceIn(1, MAX_PAGE_SIZE)
        val rows =
            opnames
                .filter { query.search?.let { search -> it.number.contains(search, ignoreCase = true) } ?: true }
                .filter { query.status?.let { status -> it.status == status } ?: true }
                .filter { query.location?.let { location -> it.location == location } ?: true }
        return StockResult.Success(
            Paged(
                items = rows.drop((page - 1) * size).take(size),
                pageInfo = PageInfo(page, size, rows.size, pages(rows.size, size)),
            ),
        )
    }

    suspend fun loadOpname(
        session: StockSession,
        id: String,
    ): StockResult<Opname?> = StockResult.Success(opnames.firstOrNull { it.id == id })

    suspend fun receiveStock(
        session: StockSession,
        request: ReceiveStockRequest,
    ): StockResult<Receipt> = StockResult.Failure(AppError.Unknown())

    suspend fun adjustStock(
        session: StockSession,
        request: AdjustStockRequest,
    ): StockResult<Adjustment> = StockResult.Failure(AppError.Unknown())

    suspend fun createTransfer(
        session: StockSession,
        request: CreateTransferRequest,
    ): StockResult<Transfer> = StockResult.Failure(AppError.Unknown())

    suspend fun completeTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer> = StockResult.Failure(AppError.Unknown())

    suspend fun cancelTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer> = StockResult.Failure(AppError.Unknown())

    suspend fun createOpname(
        session: StockSession,
        request: CreateOpnameRequest,
    ): StockResult<Opname> = StockResult.Failure(AppError.Unknown())

    suspend fun submitOpname(
        session: StockSession,
        id: String,
    ): StockResult<Opname> = StockResult.Failure(AppError.Unknown())

    suspend fun clearCache() = Unit
}

class MockStockRepository : StockRepository {
    override val products: List<Product> = MockData.products
    override val movements: Map<String, List<StockMovement>> = MockData.movements
    override val suppliers: List<Supplier> = MockData.suppliers
    override val receipts: List<Receipt> = MockData.receipts
    override val adjustments: List<Adjustment> = MockData.adjustments
    override val transfers: List<Transfer> = MockData.transfers
    override val opnames: List<Opname> = MockData.opnames
}

private fun ProductQuery.normalizedPage(): ProductQuery =
    copy(
        page = page.coerceAtLeast(1),
        pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
    )

private fun StockBalanceQuery.normalizedPage(): StockBalanceQuery =
    copy(
        page = page.coerceAtLeast(1),
        pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
    )

private fun StockMovementQuery.normalizedPage(): StockMovementQuery =
    copy(
        page = page.coerceAtLeast(1),
        pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
    )

private fun SupplierQuery.normalizedPage(): SupplierQuery =
    copy(
        page = page.coerceAtLeast(1),
        pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
    )

private fun pageInfo(
    page: ProductQuery,
    total: Int,
): PageInfo = PageInfo(page.page, page.pageSize, total, pages(total, page.pageSize))

private fun pageInfo(
    page: StockBalanceQuery,
    total: Int,
): PageInfo = PageInfo(page.page, page.pageSize, total, pages(total, page.pageSize))

private fun pageInfo(
    page: StockMovementQuery,
    total: Int,
): PageInfo = PageInfo(page.page, page.pageSize, total, pages(total, page.pageSize))

private fun pageInfo(
    page: SupplierQuery,
    total: Int,
): PageInfo = PageInfo(page.page, page.pageSize, total, pages(total, page.pageSize))

private fun pages(
    total: Int,
    pageSize: Int,
): Int = if (total == 0) 0 else (total + pageSize - 1) / pageSize

private fun productComparator(sort: ProductSort): Comparator<Product> {
    val comparator =
        when (sort.field) {
            ProductSortField.NAME -> compareBy<Product> { it.name.lowercase() }

            ProductSortField.SKU -> compareBy<Product> { it.sku.lowercase() }

            ProductSortField.CREATED_AT,
            ProductSortField.UPDATED_AT,
            -> compareBy<Product> { it.id }

            ProductSortField.AVG_COST -> compareBy<Product> { it.cost ?: Long.MAX_VALUE }
        }
    return if (sort.descending) comparator.reversed() else comparator
}

private fun balanceComparator(sort: StockBalanceSort): Comparator<StockBalanceData> {
    val comparator =
        when (sort.field) {
            StockBalanceSortField.PRODUCT_NAME -> compareBy<StockBalanceData> { it.product.name.lowercase() }
            StockBalanceSortField.QTY -> compareBy<StockBalanceData> { it.qty }
            StockBalanceSortField.LOCATION -> compareBy<StockBalanceData> { it.location.name }
            StockBalanceSortField.STATUS -> compareBy<StockBalanceData> { it.status.name }
        }
    return if (sort.descending) comparator.reversed() else comparator
}

private fun supplierComparator(sort: SupplierSort): Comparator<Supplier> {
    val comparator =
        when (sort.field) {
            SupplierSortField.NAME -> compareBy<Supplier> { it.name.lowercase() }

            SupplierSortField.CREATED_AT,
            SupplierSortField.UPDATED_AT,
            -> compareBy<Supplier> { it.id }
        }
    return if (sort.descending) comparator.reversed() else comparator
}

private fun Product.balanceAt(
    location: Location,
    query: StockBalanceQuery,
): StockBalanceData {
    val qty = if (location == Location.WAREHOUSE) warehouseStock else storeStock
    val min = if (location == Location.WAREHOUSE) minWarehouse else minStore
    return StockBalanceData(
        productId = id,
        location = location,
        qty = qty,
        minQty = min,
        isNegative = qty < BigDecimal.ZERO,
        status = balanceStatus(qty, min),
        product = toStockProduct(),
    )
}

private fun balanceStatus(
    qty: BigDecimal,
    min: BigDecimal?,
): StockStatus =
    when {
        qty <= BigDecimal.ZERO -> StockStatus.HABIS
        min != null && qty <= min -> StockStatus.MENIPIS
        else -> StockStatus.AMAN
    }

private const val MAX_PAGE_SIZE = 100
