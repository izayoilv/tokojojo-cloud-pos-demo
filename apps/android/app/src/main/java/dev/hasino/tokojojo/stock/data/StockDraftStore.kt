package dev.hasino.tokojojo.stock.data

interface StockDraftStore {
    suspend fun save(draft: StockDraft)

    suspend fun get(localDraftId: String): StockDraft?

    suspend fun delete(localDraftId: String)

    suspend fun recoverSending()

    suspend fun updateState(
        localDraftId: String,
        state: StockDraftState,
        lastErrorCode: String?,
    )

    suspend fun prepareSubmit(
        localDraftId: String,
        resultId: String,
        resultNumber: String?,
    )

    suspend fun updateSent(
        localDraftId: String,
        resultId: String?,
        resultNumber: String?,
    )

    suspend fun list(
        userId: String,
        deviceId: String,
    ): List<StockDraft>

    suspend fun wipe()

    suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    )
}

object NoopStockDraftStore : StockDraftStore {
    override suspend fun save(draft: StockDraft) = Unit

    override suspend fun get(localDraftId: String): StockDraft? = null

    override suspend fun delete(localDraftId: String) = Unit

    override suspend fun recoverSending() = Unit

    override suspend fun updateState(
        localDraftId: String,
        state: StockDraftState,
        lastErrorCode: String?,
    ) = Unit

    override suspend fun prepareSubmit(
        localDraftId: String,
        resultId: String,
        resultNumber: String?,
    ) = Unit

    override suspend fun updateSent(
        localDraftId: String,
        resultId: String?,
        resultNumber: String?,
    ) = Unit

    override suspend fun list(
        userId: String,
        deviceId: String,
    ): List<StockDraft> = emptyList()

    override suspend fun wipe() = Unit

    override suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    ) = Unit
}
