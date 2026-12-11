package dev.hasino.tokojojo.stock.data

import java.util.concurrent.ConcurrentHashMap

/**
 * Application-process-wide ids currently owned by a send coroutine. Recovery on
 * app start/session restore must not convert these rows to UNKNOWN_OUTCOME.
 */
object StockDraftInFlightRegistry {
    private val ids = ConcurrentHashMap.newKeySet<String>()

    fun mark(localDraftId: String) {
        ids += localDraftId
    }

    fun clear(localDraftId: String) {
        ids -= localDraftId
    }

    fun isInFlight(localDraftId: String): Boolean = localDraftId in ids

    fun snapshot(): Set<String> = ids.toSet()

    fun clearAllForTest() {
        ids.clear()
    }
}
