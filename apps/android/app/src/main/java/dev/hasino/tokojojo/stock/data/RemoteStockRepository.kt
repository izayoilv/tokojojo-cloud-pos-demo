package dev.hasino.tokojojo.stock.data

import com.apollographql.apollo.ApolloClient
import com.apollographql.apollo.api.Optional
import com.apollographql.apollo.api.Query
import com.apollographql.apollo.api.http.HttpHeader
import com.apollographql.apollo.exception.ApolloException
import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.TokenStore
import dev.hasino.tokojojo.stock.graphql.DashboardSummaryQuery
import dev.hasino.tokojojo.stock.graphql.LowStockProductsQuery
import dev.hasino.tokojojo.stock.graphql.ProductsQuery
import dev.hasino.tokojojo.stock.graphql.StockBalancesQuery
import dev.hasino.tokojojo.stock.graphql.StockMovementsQuery
import dev.hasino.tokojojo.stock.graphql.StockSummaryQuery
import dev.hasino.tokojojo.stock.graphql.SuppliersQuery
import dev.hasino.tokojojo.stock.graphql.fragment.PageInfoFields
import dev.hasino.tokojojo.stock.graphql.fragment.StockBalanceFields
import dev.hasino.tokojojo.stock.graphql.fragment.StockProductFields
import dev.hasino.tokojojo.stock.graphql.type.PageInput
import dev.hasino.tokojojo.stock.graphql.type.ProductFilter
import dev.hasino.tokojojo.stock.graphql.type.SortDirection
import dev.hasino.tokojojo.stock.graphql.type.SortInput
import dev.hasino.tokojojo.stock.graphql.type.StockBalanceFilter
import dev.hasino.tokojojo.stock.graphql.type.StockMovementFilter
import dev.hasino.tokojojo.stock.graphql.type.SupplierFilter
import java.io.IOException
import java.math.BigDecimal
import java.time.Clock
import java.time.Instant
import dev.hasino.tokojojo.stock.graphql.ProductQuery as ProductByIdQuery
import dev.hasino.tokojojo.stock.graphql.type.MovementReferenceType as GqlMovementReferenceType
import dev.hasino.tokojojo.stock.graphql.type.StockLocation as GqlStockLocation
import dev.hasino.tokojojo.stock.graphql.type.StockMovementType as GqlStockMovementType
import dev.hasino.tokojojo.stock.graphql.type.StockStatus as GqlStockStatus

class RemoteStockRepository(
    private val apollo: ApolloClient,
    private val tokenStore: TokenStore,
    private val authRepository: AuthRepository,
    private val cache: StockCacheStore = NoopStockCache,
    private val clock: Clock = Clock.systemUTC(),
) : StockRepository {
    @Volatile
    private var productSnapshot: List<Product> = emptyList()

    @Volatile
    private var movementSnapshot: Map<String, List<StockMovement>> = emptyMap()

    @Volatile
    private var supplierSnapshot: List<Supplier> = emptyList()

    override val products: List<Product>
        get() = productSnapshot

    override val movements: Map<String, List<StockMovement>>
        get() = movementSnapshot

    override val suppliers: List<Supplier>
        get() = supplierSnapshot

    override val receipts: List<Receipt> = emptyList()

    override val adjustments: List<Adjustment> = emptyList()

    override val transfers: List<Transfer> = emptyList()

    override val opnames: List<Opname> = emptyList()

    override suspend fun loadProducts(
        session: StockSession,
        query: ProductQuery,
    ): StockResult<Paged<StockProduct>> {
        val page = query.normalized()
        if (query.sort.field == ProductSortField.AVG_COST && !session.canReadCost()) {
            throw AppError.Forbidden
        }
        return cached(
            session = session,
            key = page.cacheKey(),
            encode = StockCacheCodec::encodeProductPage,
            decode = StockCacheCodec::decodeProductPage,
        ) {
            val productPage =
                withAuth(session) { token ->
                    execute(
                        token,
                        ProductsQuery(
                            filter = Optional.present(page.toFilter()),
                            page =
                                Optional.present(
                                    PageInput(page = Optional.present(page.page), pageSize = Optional.present(page.pageSize)),
                                ),
                            sort = Optional.present(page.toSort()),
                        ),
                    ).products
                }
            val balances = fetchBalances(session, page.location, null)
            val byProduct = balances.groupBy { it.productId }.mapValues { it.value.toProductDomain() }
            val items =
                productPage.items.map { item ->
                    item.stockProductFields.toDomain(byProduct[item.stockProductFields.id])
                }
            productSnapshot = items.map { it.toUiProduct() }
            Paged(items, productPage.pageInfo.pageInfoFields.toDomain())
        }
    }

    override suspend fun loadProduct(
        session: StockSession,
        id: String,
    ): StockResult<StockProduct?> =
        cached(
            session = session,
            key = "product:$id",
            encode = { product -> product?.let(StockCacheCodec::encodeProduct).orEmpty() },
            decode = { payload -> payload.takeIf { it.isNotEmpty() }?.let(StockCacheCodec::decodeProduct) },
        ) {
            val product =
                withAuth(session) { token ->
                    execute(token, ProductByIdQuery(id = id)).product?.stockProductFields
                } ?: return@cached null
            val balances = fetchBalances(session, null, id)
            product.toDomain(balances.groupBy { it.productId }[id].toProductDomain())
        }

    override suspend fun findProductByBarcode(
        session: StockSession,
        barcode: String,
    ): StockResult<StockProduct?> =
        cached(
            session = session,
            key = "product:barcode:${barcode.trim()}",
            encode = { product -> product?.let(StockCacheCodec::encodeProduct).orEmpty() },
            decode = { payload -> payload.takeIf { it.isNotEmpty() }?.let(StockCacheCodec::decodeProduct) },
        ) {
            val product =
                withAuth(session) { token ->
                    execute(
                        token,
                        ProductsQuery(
                            filter = Optional.present(ProductFilter(barcode = Optional.present(barcode.trim()))),
                            page = Optional.present(PageInput(page = Optional.present(1), pageSize = Optional.present(1))),
                            sort = Optional.Absent,
                        ),
                    ).products.items.firstOrNull()?.stockProductFields
                } ?: return@cached null
            val balances = fetchBalances(session, null, product.id)
            product.toDomain(balances.groupBy { it.productId }[product.id].toProductDomain())
        }

    override suspend fun loadStockBalances(
        session: StockSession,
        query: StockBalanceQuery,
    ): StockResult<Paged<StockBalanceData>> {
        val page = query.normalized()
        return cached(
            session = session,
            key = page.cacheKey(),
            encode = StockCacheCodec::encodeBalancePage,
            decode = StockCacheCodec::decodeBalancePage,
        ) {
            withAuth(session) { token ->
                val result =
                    execute(
                        token,
                        StockBalancesQuery(
                            filter = Optional.present(page.toFilter()),
                            page =
                                Optional.present(
                                    PageInput(page = Optional.present(page.page), pageSize = Optional.present(page.pageSize)),
                                ),
                            sort = Optional.present(page.toSort()),
                        ),
                    ).stockBalances
                Paged(result.items.map { it.stockBalanceFields.toDomain() }, result.pageInfo.pageInfoFields.toDomain())
            }
        }
    }

    override suspend fun loadStockMovements(
        session: StockSession,
        query: StockMovementQuery,
    ): StockResult<Paged<StockMovementData>> {
        val page = query.normalized()
        return withAuth(session) { token ->
            val result =
                execute(
                    token,
                    StockMovementsQuery(
                        filter = Optional.present(page.toFilter()),
                        page = Optional.present(PageInput(page = Optional.present(page.page), pageSize = Optional.present(page.pageSize))),
                        sort = Optional.present(page.toSort()),
                    ),
                ).stockMovements
            val items =
                result.items.map {
                    StockMovementData(
                        id = it.id,
                        productId = it.productId,
                        time = it.createdAt,
                        type = it.movementType.name,
                        location = it.location.toDomain(),
                        quantity = BigDecimal(it.qtyChange),
                        reference = it.referenceId ?: it.referenceType.name,
                        flagged = it.flagged,
                    )
                }
            movementSnapshot =
                items
                    .groupBy { it.productId }
                    .mapValues { (_, rows) ->
                        rows.map {
                            StockMovement(
                                time = it.time,
                                type = it.type,
                                location = it.location,
                                quantity = it.quantity,
                                reference = it.reference,
                            )
                        }
                    }
            StockResult.Success(Paged(items, result.pageInfo.pageInfoFields.toDomain()))
        }
    }

    override suspend fun loadLowStock(
        session: StockSession,
        location: Location?,
    ): StockResult<List<StockBalanceData>> =
        cached(
            session = session,
            key = "low-stock:${location?.name ?: "ALL"}",
            encode = StockCacheCodec::encodeBalances,
            decode = StockCacheCodec::decodeBalances,
        ) {
            withAuth(session) { token ->
                execute(
                    token,
                    LowStockProductsQuery(location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent),
                ).lowStockProducts.map { it.stockBalanceFields.toDomain() }
            }
        }

    override suspend fun loadStockSummary(
        session: StockSession,
        location: Location?,
    ): StockResult<StockSummaryData> =
        cached(
            session = session,
            key = "stock-summary:${location?.name ?: "ALL"}",
            encode = StockCacheCodec::encodeSummary,
            decode = StockCacheCodec::decodeSummary,
        ) {
            withAuth(session) { token ->
                execute(
                    token,
                    StockSummaryQuery(location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent),
                ).stockSummary.toDomain()
            }
        }

    override suspend fun loadDashboard(
        session: StockSession,
        location: Location?,
    ): StockResult<DashboardData> =
        withAuth(session) { token ->
            val dashboard =
                execute(
                    token,
                    DashboardSummaryQuery(location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent),
                ).dashboardSummary
            StockResult.Success(
                DashboardData(
                    asOf = dashboard.asOf,
                    stockStatus =
                        mapOf(
                            dev.hasino.tokojojo.stock.data.StockStatus.AMAN to dashboard.stockStatus.ok,
                            dev.hasino.tokojojo.stock.data.StockStatus.MENIPIS to dashboard.stockStatus.low,
                            dev.hasino.tokojojo.stock.data.StockStatus.HABIS to dashboard.stockStatus.out,
                        ),
                    lowStock = dashboard.lowStock.map { it.stockBalanceFields.toDomain() },
                    salesTotal = dashboard.salesTotal.toDecimalOrZero(),
                    cogsTotal = dashboard.cogsTotal.toDecimalOrNull(),
                    grossProfit = dashboard.grossProfit.toDecimalOrNull(),
                    marginPercent = dashboard.marginPercent.toDecimalOrNull(),
                    salesSeries =
                        dashboard.salesSeries.map {
                            DashboardSalesPoint(it.date, it.saleCount, it.total.toDecimalOrZero())
                        },
                    payablesCount = dashboard.payablesDue.size,
                    recentSalesCount = dashboard.recentSales.size,
                    pendingTransferIds = dashboard.pendingTransfers.map { it.id },
                    pendingOpnameIds = dashboard.pendingOpnames.map { it.id },
                ),
                dashboard.asOf,
            )
        }

    override suspend fun loadSuppliers(
        session: StockSession,
        query: SupplierQuery,
    ): StockResult<Paged<SupplierData>> {
        val page = query.normalized()
        return withAuth(session) { token ->
            val result =
                execute(
                    token,
                    SuppliersQuery(
                        filter = Optional.present(page.toFilter()),
                        page = Optional.present(PageInput(page = Optional.present(page.page), pageSize = Optional.present(page.pageSize))),
                        sort = Optional.present(page.toSort()),
                    ),
                ).suppliers
            supplierSnapshot =
                result.items.map {
                    Supplier(
                        id = it.id,
                        name = it.name,
                        phone = it.phone.orEmpty(),
                    )
                }
            StockResult.Success(
                Paged(
                    result.items.map {
                        SupplierData(
                            id = it.id,
                            name = it.name,
                            phone = it.phone,
                            address = it.address,
                            notes = it.notes,
                            isActive = it.isActive,
                        )
                    },
                    result.pageInfo.pageInfoFields.toDomain(),
                ),
            )
        }
    }

    override suspend fun clearCache() {
        cache.wipe()
        productSnapshot = emptyList()
        movementSnapshot = emptyMap()
        supplierSnapshot = emptyList()
    }

    private suspend fun fetchBalances(
        session: StockSession,
        location: Location?,
        productId: String?,
    ): List<StockBalanceFields> =
        withAuth(session) { token ->
            val rows = mutableListOf<StockBalanceFields>()
            var page = 1
            var totalPages: Int
            do {
                val result =
                    execute(
                        token,
                        StockBalancesQuery(
                            filter =
                                Optional.present(
                                    StockBalanceFilter(
                                        location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent,
                                        productId = productId?.let { Optional.present(it) } ?: Optional.Absent,
                                    ),
                                ),
                            page = Optional.present(PageInput(page = Optional.present(page), pageSize = Optional.present(MAX_PAGE_SIZE))),
                            sort = Optional.present(SortInput(direction = SortDirection.ASC, field = "productName")),
                        ),
                    ).stockBalances
                rows += result.items.map { it.stockBalanceFields }
                totalPages = result.pageInfo.pageInfoFields.totalPages
                page += 1
            } while (page <= totalPages)
            rows
        }

    private suspend fun <T> withAuth(
        session: StockSession,
        block: suspend (String) -> T,
    ): T {
        val token = tokenStore.load()?.accessToken ?: throw AppError.Unauthenticated
        return try {
            block(token)
        } catch (error: AppError) {
            if (error !== AppError.Unauthenticated) throw error
            when (val refreshed = authRepository.refresh(token)) {
                is AuthResult.Authenticated -> block(refreshed.session.tokens.accessToken)
                AuthResult.LoggedOut -> throw AppError.Unauthenticated
                AuthResult.DeviceRevoked -> throw AppError.DeviceRevoked
                AuthResult.DeviceKeyLost -> throw AppError.DeviceKeyLost
                is AuthResult.PendingApproval -> throw AppError.DevicePending
                is AuthResult.Failure -> throw refreshed.error
            }
        }
    }

    private suspend fun <T> cached(
        session: StockSession,
        key: String,
        encode: (T) -> String,
        decode: (String) -> T,
        fetch: suspend () -> T,
    ): StockResult<T> {
        runCatching { cache.wipeExcept(session.userId, session.deviceId) }
        val cached =
            runCatching {
                cache.read(session.userId, session.deviceId, key)
            }.getOrNull()
        return try {
            val value = fetch()
            val now = clock.millis()
            runCatching {
                cache.write(
                    session.userId,
                    session.deviceId,
                    key,
                    StockCacheEntry(encode(value), now),
                )
            }
            StockResult.Success(value, Instant.ofEpochMilli(now).toString())
        } catch (error: AppError) {
            throw error
        } catch (error: Throwable) {
            if (!error.isOfflineFailure()) throw AppError.Unknown(cause = error)
            val entry = cached ?: throw AppError.Unknown(cause = error)
            StockResult.Stale(
                decode(entry.payload),
                Instant.ofEpochMilli(entry.asOfEpochMs).toString(),
            )
        }
    }

    private suspend fun <D : Query.Data> execute(
        token: String,
        query: Query<D>,
    ): D {
        val response =
            apollo
                .query(query)
                .httpHeaders(
                    listOf(
                        HttpHeader("X-Client-Platform", "ANDROID"),
                        HttpHeader("Authorization", "Bearer $token"),
                    ),
                ).execute()
        response.errors?.firstOrNull()?.let { error ->
            throw AppError.fromCode(error.extensions?.get("code") as? String)
        }
        response.exception?.let { throw it }
        return response.data ?: throw AppError.Unknown()
    }

    private fun ProductQuery.normalized(): ProductQuery =
        copy(
            page = page.coerceAtLeast(1),
            pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
        )

    private fun StockBalanceQuery.normalized(): StockBalanceQuery =
        copy(
            page = page.coerceAtLeast(1),
            pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
        )

    private fun StockMovementQuery.normalized(): StockMovementQuery =
        copy(
            page = page.coerceAtLeast(1),
            pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
        )

    private fun SupplierQuery.normalized(): SupplierQuery =
        copy(
            page = page.coerceAtLeast(1),
            pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
        )

    private fun ProductQuery.cacheKey(): String =
        "products:$page:$pageSize:${search.orEmpty()}:${barcode.orEmpty()}:${categoryId.orEmpty()}:" +
            "${isActive ?: "all"}:${location?.name ?: "ALL"}:${sort.field.wire}:${sort.descending}"

    private fun StockBalanceQuery.cacheKey(): String =
        "balances:$page:$pageSize:${productId.orEmpty()}:${search.orEmpty()}:${location?.name ?: "ALL"}:" +
            "${status?.name ?: "ALL"}:${belowMinimum ?: "all"}:${sort.field.wire}:${sort.descending}"

    private fun ProductQuery.toFilter(): ProductFilter =
        ProductFilter(
            barcode = barcode?.let { Optional.present(it) } ?: Optional.Absent,
            categoryId = categoryId?.let { Optional.present(it) } ?: Optional.Absent,
            isActive = isActive?.let { Optional.present(it) } ?: Optional.Absent,
            location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent,
            search = search?.let { Optional.present(it) } ?: Optional.Absent,
        )

    private fun ProductQuery.toSort(): SortInput =
        SortInput(
            direction = if (sort.descending) SortDirection.DESC else SortDirection.ASC,
            field = sort.field.wire,
        )

    private fun StockBalanceQuery.toFilter(): StockBalanceFilter =
        StockBalanceFilter(
            belowMinimum = belowMinimum?.let { Optional.present(it) } ?: Optional.Absent,
            location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent,
            productId = productId?.let { Optional.present(it) } ?: Optional.Absent,
            search = search?.let { Optional.present(it) } ?: Optional.Absent,
            status = status?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent,
        )

    private fun StockBalanceQuery.toSort(): SortInput =
        SortInput(
            direction = if (sort.descending) SortDirection.DESC else SortDirection.ASC,
            field = sort.field.wire,
        )

    private fun StockMovementQuery.toFilter(): StockMovementFilter =
        StockMovementFilter(
            flagged = flagged?.let { Optional.present(it) } ?: Optional.Absent,
            location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent,
            movementType = movementType?.let { Optional.present(it.toMovementType()) } ?: Optional.Absent,
            productId = productId?.let { Optional.present(it) } ?: Optional.Absent,
            referenceType = referenceType?.let { Optional.present(it.toReferenceType()) } ?: Optional.Absent,
        )

    private fun String.toMovementType(): GqlStockMovementType =
        GqlStockMovementType.entries.firstOrNull { it.name == this }
            ?: throw AppError.ValidationFailed

    private fun String.toReferenceType(): GqlMovementReferenceType =
        GqlMovementReferenceType.entries.firstOrNull { it.name == this }
            ?: throw AppError.ValidationFailed

    private fun StockMovementQuery.toSort(): SortInput =
        SortInput(
            direction = if (sort.descending) SortDirection.DESC else SortDirection.ASC,
            field = sort.field.wire,
        )

    private fun SupplierQuery.toFilter(): SupplierFilter =
        SupplierFilter(
            isActive = isActive?.let { Optional.present(it) } ?: Optional.Absent,
            search = search?.let { Optional.present(it) } ?: Optional.Absent,
        )

    private fun SupplierQuery.toSort(): SortInput =
        SortInput(
            direction = if (sort.descending) SortDirection.DESC else SortDirection.ASC,
            field = sort.field.wire,
        )

    private fun Location.toGraphQL(): GqlStockLocation =
        when (this) {
            Location.WAREHOUSE -> GqlStockLocation.WAREHOUSE
            Location.STORE -> GqlStockLocation.STORE
        }

    private fun GqlStockLocation.toDomain(): Location =
        when (this) {
            GqlStockLocation.WAREHOUSE -> Location.WAREHOUSE
            GqlStockLocation.STORE -> Location.STORE
            else -> throw AppError.Unknown()
        }

    private fun dev.hasino.tokojojo.stock.data.StockStatus.toGraphQL(): GqlStockStatus =
        when (this) {
            dev.hasino.tokojojo.stock.data.StockStatus.AMAN -> GqlStockStatus.OK
            dev.hasino.tokojojo.stock.data.StockStatus.MENIPIS -> GqlStockStatus.LOW
            dev.hasino.tokojojo.stock.data.StockStatus.HABIS -> GqlStockStatus.OUT
        }

    private fun GqlStockStatus.toDomain(): dev.hasino.tokojojo.stock.data.StockStatus =
        when (this) {
            GqlStockStatus.OK -> dev.hasino.tokojojo.stock.data.StockStatus.AMAN
            GqlStockStatus.LOW -> dev.hasino.tokojojo.stock.data.StockStatus.MENIPIS
            GqlStockStatus.OUT -> dev.hasino.tokojojo.stock.data.StockStatus.HABIS
            else -> throw AppError.Unknown()
        }

    private fun StockProductFields.toDomain(balances: List<StockBalanceFields>?): StockProduct {
        val warehouse = balances?.firstOrNull { it.location == GqlStockLocation.WAREHOUSE }
        val store = balances?.firstOrNull { it.location == GqlStockLocation.STORE }
        val warehouseThreshold = thresholds.firstOrNull { it.location == GqlStockLocation.WAREHOUSE }
        val storeThreshold = thresholds.firstOrNull { it.location == GqlStockLocation.STORE }
        return StockProduct(
            id = id,
            sku = sku,
            name = name,
            categoryId = categoryId,
            categoryName = category.name,
            baseUnit = baseUnit,
            avgCost = avgCost.toDecimalOrNull(),
            isActive = isActive,
            units =
                units.map {
                    StockUnit(
                        id = it.id,
                        name = it.unitName,
                        conversionQty = BigDecimal(it.conversionQty),
                        sellingPrice = BigDecimal(it.sellingPrice),
                        barcode = it.barcode,
                    )
                },
            thresholds =
                thresholds.map {
                    StockThreshold(it.location.toDomain(), BigDecimal(it.minQty))
                },
            warehouseQty = warehouse?.qty.toDecimalOrZero(),
            storeQty = store?.qty.toDecimalOrZero(),
            warehouseMin = warehouseThreshold?.minQty.toDecimalOrNull(),
            storeMin = storeThreshold?.minQty.toDecimalOrNull(),
            warehouseNegative = warehouse?.isNegative ?: false,
            storeNegative = store?.isNegative ?: false,
            serverStatus =
                balances
                    ?.map { it.status.toDomain() }
                    ?.minByOrNull {
                        when (it) {
                            dev.hasino.tokojojo.stock.data.StockStatus.HABIS -> 0
                            dev.hasino.tokojojo.stock.data.StockStatus.MENIPIS -> 1
                            dev.hasino.tokojojo.stock.data.StockStatus.AMAN -> 2
                        }
                    },
        )
    }

    private fun StockBalanceFields.toDomain(): StockBalanceData =
        StockBalanceData(
            productId = productId,
            location = location.toDomain(),
            qty = BigDecimal(qty),
            minQty = minQty.toDecimalOrNull(),
            isNegative = isNegative,
            status = status.toDomain(),
            product = product.stockProductFields.toDomain(listOf(this)),
        )

    private fun StockSummaryQuery.StockSummary.toDomain(): StockSummaryData =
        StockSummaryData(
            asOf = asOf,
            okCount = okCount,
            lowCount = lowCount,
            outCount = outCount,
            negativeCount = negativeCount,
            totalValue = totalValue.toDecimalOrNull(),
            byLocation =
                byLocation.map {
                    StockLocationSummary(
                        location = it.location.toDomain(),
                        totalQty = BigDecimal(it.totalQty),
                        value = it.value.toDecimalOrNull(),
                    )
                },
        )

    private fun PageInfoFields.toDomain(): PageInfo = PageInfo(page, pageSize, total, totalPages)

    private fun List<StockBalanceFields>?.toProductDomain(): List<StockBalanceFields> = orEmpty()

    private fun String?.toDecimalOrZero(): BigDecimal = toDecimalOrNull() ?: BigDecimal.ZERO

    private fun StockSession.canReadCost(): Boolean = role == "OWNER" || role == "ADMIN" || role == "WAREHOUSE"

    private fun Throwable.isOfflineFailure(): Boolean {
        var current: Throwable? = this
        while (current != null) {
            if (current is IOException || current is ApolloException) return true
            current = current.cause
        }
        return false
    }

    private companion object {
        const val MAX_PAGE_SIZE = 100
    }
}
