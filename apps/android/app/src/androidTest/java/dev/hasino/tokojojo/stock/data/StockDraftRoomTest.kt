package dev.hasino.tokojojo.stock.data

import androidx.room.Room
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class StockDraftRoomTest {
    @Test
    fun draftDaoStoresListsAndScopesByUserAndDevice() =
        runBlocking {
            val context = InstrumentationRegistry.getInstrumentation().targetContext
            val database =
                Room
                    .inMemoryDatabaseBuilder(context, StockCacheDatabase::class.java)
                    .allowMainThreadQueries()
                    .build()
            try {
                val store = RoomStockDraftStore(database.draftDao())
                val draft =
                    StockDraft(
                        localDraftId = "draft-1",
                        userId = "user-1",
                        deviceId = "device-1",
                        operation = StockDraftOperation.RECEIVE,
                        clientRequestId = "request-1",
                        payloadJson = "{}",
                        notes = null,
                        reason = null,
                        step = StockDraftStep.CREATE,
                        state = StockDraftState.DRAFT,
                        createdAt = 1L,
                        updatedAt = 1L,
                    )
                store.save(draft)

                assertEquals(draft, store.get("draft-1"))
                assertEquals(1, store.list("user-1", "device-1").size)
                assertEquals(0, store.list("user-2", "device-1").size)

                store.wipeExcept("user-2", "device-1")
                assertEquals(0, store.list("user-1", "device-1").size)
            } finally {
                database.close()
            }
        }
}
