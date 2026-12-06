package dev.hasino.tokojojo.stock.data

import androidx.room.testing.MigrationTestHelper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class StockCacheMigrationTest {
    @get:Rule
    val helper =
        MigrationTestHelper(
            InstrumentationRegistry.getInstrumentation(),
            StockCacheDatabase::class.java,
        )

    private val databaseName = "migration-test-${UUID.randomUUID()}.db"

    @After
    fun cleanUp() {
        InstrumentationRegistry.getInstrumentation().targetContext.deleteDatabase(databaseName)
    }

    @Test
    fun migratesVersion2DraftToVersion3WithNullableResultNumber() {
        helper.createDatabase(databaseName, 2).use { database ->
            database.execSQL(
                """
                INSERT INTO stock_drafts (
                    localDraftId, userId, deviceId, operation, clientRequestId,
                    payloadJson, notes, reason, step, state, createdAt, updatedAt,
                    lastErrorCode, resultId
                ) VALUES (
                    'draft-v2', 'user-1', 'device-1', 'RECEIVE', 'key-v2',
                    '{}', NULL, NULL, 'CREATE', 'UNKNOWN_OUTCOME', 1, 1,
                    'PROCESS_INTERRUPTED', 'purchase-1'
                )
                """.trimIndent(),
            )
        }

        helper
            .runMigrationsAndValidate(
                databaseName,
                3,
                true,
                StockCacheDatabase.MIGRATION_2_3,
            ).use { database ->
                database.query("SELECT step, state, resultId, resultNumber FROM stock_drafts").use { cursor ->
                    assertEquals(1, cursor.count)
                    cursor.moveToFirst()
                    assertEquals("CREATE", cursor.getString(0))
                    assertEquals("UNKNOWN_OUTCOME", cursor.getString(1))
                    assertEquals("purchase-1", cursor.getString(2))
                    assertNull(cursor.getString(3))
                }
            }
    }
}
