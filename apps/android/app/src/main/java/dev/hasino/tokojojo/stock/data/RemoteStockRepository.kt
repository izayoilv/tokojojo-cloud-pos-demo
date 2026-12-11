package dev.hasino.tokojojo.stock.data

import com.apollographql.apollo.ApolloClient
import com.apollographql.apollo.api.Mutation
import com.apollographql.apollo.api.Optional
import com.apollographql.apollo.api.Query
import com.apollographql.apollo.api.http.HttpHeader
import com.apollographql.apollo.exception.ApolloException
import dev.hasino.tokojojo.stock.auth.AppError
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.AuthResult
import dev.hasino.tokojojo.stock.auth.TokenStore
import dev.hasino.tokojojo.stock.graphql.AdjustStockMutation
import dev.hasino.tokojojo.stock.graphql.CancelTransferMutation
import dev.hasino.tokojojo.stock.graphql.CompleteTransferMutation
import dev.hasino.tokojojo.stock.graphql.CreateOpnameMutation
import dev.hasino.tokojojo.stock.graphql.CreateTransferMutation
import dev.hasino.tokojojo.stock.graphql.DashboardSummaryQuery
import dev.hasino.tokojojo.stock.graphql.LowStockProductsQuery
import dev.hasino.tokojojo.stock.graphql.OpnamesQuery
import dev.hasino.tokojojo.stock.graphql.ProductsQuery
import dev.hasino.tokojojo.stock.graphql.ReceiveStockMutation
import dev.hasino.tokojojo.stock.graphql.StockBalancesQuery
import dev.hasino.tokojojo.stock.graphql.StockMovementsQuery
import dev.hasino.tokojojo.stock.graphql.StockSummaryQuery
import dev.hasino.tokojojo.stock.graphql.SubmitOpnameMutation
import dev.hasino.tokojojo.stock.graphql.SuppliersQuery
import dev.hasino.tokojojo.stock.graphql.TransfersQuery
import dev.hasino.tokojojo.stock.graphql.fragment.PageInfoFields
import dev.hasino.tokojojo.stock.graphql.fragment.StockBalanceFields
import dev.hasino.tokojojo.stock.graphql.fragment.StockProductFields
import dev.hasino.tokojojo.stock.graphql.type.AdjustStockInput
import dev.hasino.tokojojo.stock.graphql.type.CreateOpnameInput
import dev.hasino.tokojojo.stock.graphql.type.CreateTransferInput
import dev.hasino.tokojojo.stock.graphql.type.OpnameFilter
import dev.hasino.tokojojo.stock.graphql.type.OpnameItemInput
import dev.hasino.tokojojo.stock.graphql.type.PageInput
import dev.hasino.tokojojo.stock.graphql.type.ProductFilter
import dev.hasino.tokojojo.stock.graphql.type.ReceiveStockInput
import dev.hasino.tokojojo.stock.graphql.type.ReceiveStockItemInput
import dev.hasino.tokojojo.stock.graphql.type.SortDirection
import dev.hasino.tokojojo.stock.graphql.type.SortInput
import dev.hasino.tokojojo.stock.graphql.type.StockBalanceFilter
import dev.hasino.tokojojo.stock.graphql.type.StockMovementFilter
import dev.hasino.tokojojo.stock.graphql.type.SupplierFilter
import dev.hasino.tokojojo.stock.graphql.type.TransferFilter
import dev.hasino.tokojojo.stock.graphql.type.TransferItemInput
import java.io.IOException
import java.math.BigDecimal
import java.time.Clock
import java.time.Instant
import dev.hasino.tokojojo.stock.graphql.OpnameQuery as OpnameByIdQuery
import dev.hasino.tokojojo.stock.graphql.ProductQuery as ProductByIdQuery
import dev.hasino.tokojojo.stock.graphql.TransferQuery as TransferByIdQuery
import dev.hasino.tokojojo.stock.graphql.type.MovementReferenceType as GqlMovementReferenceType
import dev.hasino.tokojojo.stock.graphql.type.OpnameStatus as GqlOpnameStatus
import dev.hasino.tokojojo.stock.graphql.type.StockLocation as GqlStockLocation
import dev.hasino.tokojojo.stock.graphql.type.StockMovementType as GqlStockMovementType
import dev.hasino.tokojojo.stock.graphql.type.StockStatus as GqlStockStatus
import dev.hasino.tokojojo.stock.graphql.type.TransferStatus as GqlTransferStatus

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

    @Volatile
    private var receiptSnapshot: List<Receipt> = emptyList()

    @Volatile
    private var adjustmentSnapshot: List<Adjustment> = emptyList()

    @Volatile
    private var transferSnapshot: List<Transfer> = emptyList()

    @Volatile
    private var opnameSnapshot: List<Opname> = emptyList()

    override val products: List<Product>
        get() = productSnapshot

    override val movements: Map<String, List<StockMovement>>
        get() = movementSnapshot

    override val suppliers: List<Supplier>
        get() = supplierSnapshot

    override val receipts: List<Receipt>
        get() = receiptSnapshot

    override val adjustments: List<Adjustment>
        get() = adjustmentSnapshot

    override val transfers: List<Transfer>
        get() = transferSnapshot

    override val opnames: List<Opname>
        get() = opnameSnapshot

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

    override suspend fun loadTransfers(
        session: StockSession,
        query: TransferQuery,
    ): StockResult<Paged<Transfer>> {
        val page = query.normalized()
        return withAuth(session) { token ->
            val result =
                execute(
                    token,
                    TransfersQuery(
                        filter = Optional.present(page.toFilter()),
                        page =
                            Optional.present(
                                PageInput(
                                    page = Optional.present(page.page),
                                    pageSize = Optional.present(page.pageSize),
                                ),
                            ),
                        sort = Optional.present(SortInput(direction = SortDirection.DESC, field = "createdAt")),
                    ),
                ).transfers
            val items = result.items.map { it.toDomain() }
            transferSnapshot = items
            StockResult.Success(Paged(items, result.pageInfo.pageInfoFields.toDomain()))
        }
    }

    override suspend fun loadTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer?> =
        withAuth(session) { token -> StockResult.Success(execute(token, TransferByIdQuery(id)).transfer?.toDomain()) }

    override suspend fun loadOpnames(
        session: StockSession,
        query: OpnameQuery,
    ): StockResult<Paged<Opname>> {
        val page = query.normalized()
        return withAuth(session) { token ->
            val result =
                execute(
                    token,
                    OpnamesQuery(
                        filter = Optional.present(page.toFilter()),
                        page =
                            Optional.present(
                                PageInput(
                                    page = Optional.present(page.page),
                                    pageSize = Optional.present(page.pageSize),
                                ),
                            ),
                        sort = Optional.present(SortInput(direction = SortDirection.DESC, field = "createdAt")),
                    ),
                ).opnames
            val items = result.items.map { it.toDomain() }
            opnameSnapshot = items
            StockResult.Success(Paged(items, result.pageInfo.pageInfoFields.toDomain()))
        }
    }

    override suspend fun loadOpname(
        session: StockSession,
        id: String,
    ): StockResult<Opname?> = withAuth(session) { token -> StockResult.Success(execute(token, OpnameByIdQuery(id)).opname?.toDomain()) }

    override suspend fun receiveStock(
        session: StockSession,
        request: ReceiveStockRequest,
    ): StockResult<Receipt> =
        withAuth(session) { token ->
            val result =
                executeMutation(
                    token,
                    ReceiveStockMutation(
                        input =
                            ReceiveStockInput(
                                clientRequestId = request.clientRequestId,
                                supplierId = request.supplierId,
                                supplierInvoiceNo = request.supplierInvoiceNo?.let { Optional.present(it) } ?: Optional.Absent,
                                location = Optional.present(Location.valueOf(request.location).toGraphQL()),
                                notes = request.notes?.let { Optional.present(it) } ?: Optional.Absent,
                                items =
                                    request.items.map {
                                        ReceiveStockItemInput(
                                            productId = it.productId,
                                            productUnitId = it.productUnitId,
                                            qty = it.qty,
                                            unitCost = it.unitCost,
                                        )
                                    },
                            ),
                    ),
                ).receiveStock
            val purchase = result.purchase ?: throw AppError.NotFound
            val receipt =
                Receipt(
                    id = purchase.id,
                    number = purchase.purchaseNo,
                    supplierName = purchase.supplierName,
                    time = purchase.receivedAt,
                    total = purchase.totalAmount.toDecimalOrZero().toRupiahLong(),
                    status = "RECEIVED",
                    notes = purchase.notes,
                )
            receiptSnapshot = listOf(receipt) + receiptSnapshot
            StockResult.Success(receipt)
        }

    override suspend fun adjustStock(
        session: StockSession,
        request: AdjustStockRequest,
    ): StockResult<Adjustment> =
        withAuth(session) { token ->
            val opname =
                executeMutation(
                    token,
                    AdjustStockMutation(
                        input =
                            AdjustStockInput(
                                clientRequestId = request.clientRequestId,
                                location = Location.valueOf(request.location).toGraphQL(),
                                productId = request.productId,
                                physicalQty = request.physicalQty,
                                systemQty = request.systemQty?.let { Optional.present(it) } ?: Optional.Absent,
                                reason = request.reason,
                            ),
                    ),
                ).adjustStock.opname ?: throw AppError.NotFound
            val adjustment = opname.toAdjustment()
            adjustmentSnapshot = listOf(adjustment) + adjustmentSnapshot
            StockResult.Success(adjustment)
        }

    override suspend fun createTransfer(
        session: StockSession,
        request: CreateTransferRequest,
    ): StockResult<Transfer> =
        withAuth(session) { token ->
            val transfer =
                executeMutation(
                    token,
                    CreateTransferMutation(
                        input =
                            CreateTransferInput(
                                clientRequestId = request.clientRequestId,
                                fromLocation = Location.valueOf(request.fromLocation).toGraphQL(),
                                toLocation = Location.valueOf(request.toLocation).toGraphQL(),
                                items =
                                    request.items.map {
                                        TransferItemInput(
                                            productId = it.productId,
                                            productUnitId = it.productUnitId,
                                            qty = it.qty,
                                        )
                                    },
                            ),
                    ),
                ).createTransfer.toDomain()
            transferSnapshot = listOf(transfer) + transferSnapshot.filterNot { it.id == transfer.id }
            StockResult.Success(transfer)
        }

    override suspend fun completeTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer> =
        withAuth(session) { token ->
            val transfer = executeMutation(token, CompleteTransferMutation(id)).completeTransfer.toDomain()
            transferSnapshot = transferSnapshot.map { if (it.id == transfer.id) transfer else it }
            StockResult.Success(transfer)
        }

    override suspend fun cancelTransfer(
        session: StockSession,
        id: String,
    ): StockResult<Transfer> =
        withAuth(session) { token ->
            val transfer = executeMutation(token, CancelTransferMutation(id)).cancelTransfer.toDomain()
            transferSnapshot = transferSnapshot.map { if (it.id == transfer.id) transfer else it }
            StockResult.Success(transfer)
        }

    override suspend fun createOpname(
        session: StockSession,
        request: CreateOpnameRequest,
    ): StockResult<Opname> =
        withAuth(session) { token ->
            val opname =
                executeMutation(
                    token,
                    CreateOpnameMutation(
                        input =
                            CreateOpnameInput(
                                clientRequestId = request.clientRequestId,
                                location = Location.valueOf(request.location).toGraphQL(),
                                items =
                                    request.items.map {
                                        OpnameItemInput(
                                            productId = it.productId,
                                            physicalQty = it.physicalQty,
                                        )
                                    },
                            ),
                    ),
                ).createOpname.toDomain()
            opnameSnapshot = listOf(opname) + opnameSnapshot.filterNot { it.id == opname.id }
            StockResult.Success(opname)
        }

    override suspend fun submitOpname(
        session: StockSession,
        id: String,
    ): StockResult<Opname> =
        withAuth(session) { token ->
            val opname = executeMutation(token, SubmitOpnameMutation(id)).submitOpname.toDomain()
            opnameSnapshot = opnameSnapshot.map { if (it.id == opname.id) opname else it }
            StockResult.Success(opname)
        }

    override suspend fun clearCache() {
        cache.wipe()
        productSnapshot = emptyList()
        movementSnapshot = emptyMap()
        supplierSnapshot = emptyList()
        receiptSnapshot = emptyList()
        adjustmentSnapshot = emptyList()
        transferSnapshot = emptyList()
        opnameSnapshot = emptyList()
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

    private suspend fun <D : Mutation.Data> executeMutation(
        token: String,
        mutation: Mutation<D>,
    ): D {
        val response =
            apollo
                .mutation(mutation)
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

    private fun TransferQuery.normalized(): TransferQuery =
        copy(
            page = page.coerceAtLeast(1),
            pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
        )

    private fun OpnameQuery.normalized(): OpnameQuery =
        copy(
            page = page.coerceAtLeast(1),
            pageSize = pageSize.coerceIn(1, MAX_PAGE_SIZE),
        )

    private fun TransferQuery.toFilter(): TransferFilter =
        TransferFilter(
            location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent,
            search = search?.let { Optional.present(it) } ?: Optional.Absent,
            status =
                status?.let { value ->
                    Optional.present(
                        GqlTransferStatus.entries.firstOrNull { it.name == value }
                            ?: throw AppError.ValidationFailed,
                    )
                } ?: Optional.Absent,
        )

    private fun OpnameQuery.toFilter(): OpnameFilter =
        OpnameFilter(
            location = location?.let { Optional.present(it.toGraphQL()) } ?: Optional.Absent,
            search = search?.let { Optional.present(it) } ?: Optional.Absent,
            status =
                status?.let { value ->
                    Optional.present(
                        GqlOpnameStatus.entries.firstOrNull { it.name == value }
                            ?: throw AppError.ValidationFailed,
                    )
                } ?: Optional.Absent,
        )

    private fun TransfersQuery.Item.toDomain(): Transfer =
        Transfer(
            id = id,
            number = transferNo,
            from = fromLocation.toDomain(),
            to = toLocation.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            lines =
                items.map {
                    TransferLine(
                        productId = it.productId,
                        unitId = it.productUnitId,
                        quantity = BigDecimal(it.qty),
                    )
                },
        )

    private fun TransferByIdQuery.Transfer.toDomain(): Transfer =
        Transfer(
            id = id,
            number = transferNo,
            from = fromLocation.toDomain(),
            to = toLocation.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            lines =
                items.map {
                    TransferLine(
                        productId = it.productId,
                        unitId = it.productUnitId,
                        quantity = BigDecimal(it.qty),
                    )
                },
        )

    private fun CreateTransferMutation.CreateTransfer.toDomain(): Transfer =
        Transfer(
            id = id,
            number = transferNo,
            from = fromLocation.toDomain(),
            to = toLocation.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            lines =
                items.map {
                    TransferLine(
                        productId = it.productId,
                        unitId = it.productUnitId,
                        quantity = BigDecimal(it.qty),
                    )
                },
        )

    private fun CompleteTransferMutation.CompleteTransfer.toDomain(): Transfer =
        Transfer(
            id = id,
            number = transferNo,
            from = fromLocation.toDomain(),
            to = toLocation.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            lines =
                items.map {
                    TransferLine(
                        productId = it.productId,
                        unitId = it.productUnitId,
                        quantity = BigDecimal(it.qty),
                    )
                },
        )

    private fun CancelTransferMutation.CancelTransfer.toDomain(): Transfer =
        Transfer(
            id = id,
            number = transferNo,
            from = fromLocation.toDomain(),
            to = toLocation.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            lines =
                items.map {
                    TransferLine(
                        productId = it.productId,
                        unitId = it.productUnitId,
                        quantity = BigDecimal(it.qty),
                    )
                },
        )

    private fun OpnamesQuery.Item.toDomain(): Opname =
        Opname(
            id = id,
            number = opnameNo,
            location = location.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            items =
                items.map {
                    OpnameItem(
                        productId = it.productId,
                        systemQty = BigDecimal(it.systemQty),
                        physicalQty = BigDecimal(it.physicalQty),
                        productName = it.product.name,
                    )
                },
            reason = reason,
            submittedAt = submittedAt,
        )

    private fun OpnameByIdQuery.Opname.toDomain(): Opname =
        Opname(
            id = id,
            number = opnameNo,
            location = location.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            items =
                items.map {
                    OpnameItem(
                        productId = it.productId,
                        systemQty = BigDecimal(it.systemQty),
                        physicalQty = BigDecimal(it.physicalQty),
                        productName = it.product.name,
                    )
                },
            reason = reason,
            submittedAt = submittedAt,
        )

    private fun CreateOpnameMutation.CreateOpname.toDomain(): Opname =
        Opname(
            id = id,
            number = opnameNo,
            location = location.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            items =
                items.map {
                    OpnameItem(
                        productId = it.productId,
                        systemQty = BigDecimal(it.systemQty),
                        physicalQty = BigDecimal(it.physicalQty),
                        productName = it.product.name,
                    )
                },
            reason = reason,
            submittedAt = submittedAt,
        )

    private fun SubmitOpnameMutation.SubmitOpname.toDomain(): Opname =
        Opname(
            id = id,
            number = opnameNo,
            location = location.toDomain(),
            status = status.name,
            createdBy = createdBy.name,
            time = createdAt,
            items =
                items.map {
                    OpnameItem(
                        productId = it.productId,
                        systemQty = BigDecimal(it.systemQty),
                        physicalQty = BigDecimal(it.physicalQty),
                        productName = it.product.name,
                    )
                },
            reason = reason,
            submittedAt = submittedAt,
        )

    private fun AdjustStockMutation.Opname.toAdjustment(): Adjustment {
        val first = items.firstOrNull()
        return Adjustment(
            id = id,
            productId = first?.productId.orEmpty(),
            productName = first?.product?.name.orEmpty(),
            location = location.toDomain(),
            systemQty = first?.systemQty?.let(::BigDecimal) ?: BigDecimal.ZERO,
            physicalQty = first?.physicalQty?.let(::BigDecimal) ?: BigDecimal.ZERO,
            reason = reason.orEmpty(),
            time = createdAt,
            status = status.name,
            submittedAt = submittedAt,
            number = opnameNo,
        )
    }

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
