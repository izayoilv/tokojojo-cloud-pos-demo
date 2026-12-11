package dev.hasino.tokojojo.stock.data

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Upsert
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Entity(
    tableName = "stock_cache",
    primaryKeys = ["userId", "deviceId", "cacheKey"],
)
data class StockCacheEntity(
    val userId: String,
    val deviceId: String,
    val cacheKey: String,
    val payload: String,
    val asOfEpochMs: Long,
)

@Dao
interface StockCacheDao {
    @Query(
        "SELECT * FROM stock_cache " +
            "WHERE userId = :userId AND deviceId = :deviceId AND cacheKey = :cacheKey LIMIT 1",
    )
    suspend fun read(
        userId: String,
        deviceId: String,
        cacheKey: String,
    ): StockCacheEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun write(entity: StockCacheEntity)

    @Query("DELETE FROM stock_cache")
    suspend fun wipe()

    @Query("DELETE FROM stock_cache WHERE userId != :userId OR deviceId != :deviceId")
    suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    )
}

@Entity(
    tableName = "stock_drafts",
    indices = [
        Index(
            value = ["userId", "deviceId", "operation", "clientRequestId"],
            unique = true,
        ),
    ],
)
data class StockDraftEntity(
    @androidx.room.PrimaryKey
    val localDraftId: String,
    val userId: String,
    val deviceId: String,
    val operation: String,
    val clientRequestId: String,
    val payloadJson: String,
    val notes: String?,
    val reason: String?,
    val step: String,
    val state: String,
    val createdAt: Long,
    val updatedAt: Long,
    val lastErrorCode: String?,
    val resultId: String?,
    val resultNumber: String?,
)

@Dao
interface StockDraftDao {
    @Query("SELECT * FROM stock_drafts WHERE localDraftId = :localDraftId LIMIT 1")
    suspend fun get(localDraftId: String): StockDraftEntity?

    @Query("SELECT * FROM stock_drafts WHERE userId = :userId AND deviceId = :deviceId ORDER BY createdAt DESC")
    suspend fun list(
        userId: String,
        deviceId: String,
    ): List<StockDraftEntity>

    @Upsert
    suspend fun save(entity: StockDraftEntity)

    @Query("DELETE FROM stock_drafts WHERE localDraftId = :localDraftId")
    suspend fun delete(localDraftId: String)

    @Query(
        "UPDATE stock_drafts SET state = 'UNKNOWN_OUTCOME', " +
            "lastErrorCode = 'PROCESS_INTERRUPTED', updatedAt = :now WHERE state = 'SENDING'",
    )
    suspend fun recoverSending(now: Long)

    @Query(
        "UPDATE stock_drafts SET state = 'UNKNOWN_OUTCOME', " +
            "lastErrorCode = 'PROCESS_INTERRUPTED', updatedAt = :now " +
            "WHERE state = 'SENDING' AND localDraftId NOT IN (:excludedIds)",
    )
    suspend fun recoverSendingExcept(
        now: Long,
        excludedIds: List<String>,
    )

    @Query(
        "UPDATE stock_drafts SET state = :state, lastErrorCode = :code, " +
            "updatedAt = :now WHERE localDraftId = :localDraftId",
    )
    suspend fun updateState(
        localDraftId: String,
        state: String,
        code: String?,
        now: Long,
    )

    @Query(
        "UPDATE stock_drafts SET step = 'SUBMIT', resultId = :resultId, " +
            "resultNumber = :resultNumber, state = 'SENDING', lastErrorCode = NULL, " +
            "updatedAt = :now WHERE localDraftId = :localDraftId",
    )
    suspend fun prepareSubmit(
        localDraftId: String,
        resultId: String,
        resultNumber: String?,
        now: Long,
    )

    @Query(
        "UPDATE stock_drafts SET state = 'SENT', resultId = :resultId, " +
            "resultNumber = :resultNumber, lastErrorCode = NULL, " +
            "updatedAt = :now WHERE localDraftId = :localDraftId",
    )
    suspend fun updateSent(
        localDraftId: String,
        resultId: String?,
        resultNumber: String?,
        now: Long,
    )

    @Query("DELETE FROM stock_drafts")
    suspend fun wipe()

    @Query("DELETE FROM stock_drafts WHERE userId != :userId OR deviceId != :deviceId")
    suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    )
}

@Database(
    entities = [StockCacheEntity::class, StockDraftEntity::class],
    version = 3,
    exportSchema = true,
)
abstract class StockCacheDatabase : RoomDatabase() {
    abstract fun dao(): StockCacheDao

    abstract fun draftDao(): StockDraftDao

    companion object {
        @Volatile
        private var instance: StockCacheDatabase? = null

        val MIGRATION_1_2 =
            object : Migration(1, 2) {
                override fun migrate(db: SupportSQLiteDatabase) {
                    db.execSQL(
                        """
                        CREATE TABLE IF NOT EXISTS `stock_drafts` (
                            `localDraftId` TEXT NOT NULL,
                            `userId` TEXT NOT NULL,
                            `deviceId` TEXT NOT NULL,
                            `operation` TEXT NOT NULL,
                            `clientRequestId` TEXT NOT NULL,
                            `payloadJson` TEXT NOT NULL,
                            `notes` TEXT,
                            `reason` TEXT,
                            `step` TEXT NOT NULL,
                            `state` TEXT NOT NULL,
                            `createdAt` INTEGER NOT NULL,
                            `updatedAt` INTEGER NOT NULL,
                            `lastErrorCode` TEXT,
                            `resultId` TEXT,
                            PRIMARY KEY(`localDraftId`)
                        )
                        """.trimIndent(),
                    )
                    db.execSQL(
                        """
                        CREATE UNIQUE INDEX IF NOT EXISTS
                        `index_stock_drafts_userId_deviceId_operation_clientRequestId`
                        ON `stock_drafts` (`userId`, `deviceId`, `operation`, `clientRequestId`)
                        """.trimIndent(),
                    )
                }
            }

        val MIGRATION_2_3 =
            object : Migration(2, 3) {
                override fun migrate(db: SupportSQLiteDatabase) {
                    db.execSQL("ALTER TABLE `stock_drafts` ADD COLUMN `resultNumber` TEXT")
                }
            }

        fun create(context: Context): StockCacheDatabase =
            instance ?: synchronized(this) {
                instance ?: Room
                    .databaseBuilder(
                        context.applicationContext,
                        StockCacheDatabase::class.java,
                        "stock-cache.db",
                    ).addMigrations(MIGRATION_1_2, MIGRATION_2_3)
                    .build()
                    .also { instance = it }
            }
    }
}

class RoomStockDraftStore(
    private val dao: StockDraftDao,
) : StockDraftStore {
    override suspend fun save(draft: StockDraft) {
        dao.save(
            StockDraftEntity(
                localDraftId = draft.localDraftId,
                userId = draft.userId,
                deviceId = draft.deviceId,
                operation = draft.operation.name,
                clientRequestId = draft.clientRequestId,
                payloadJson = draft.payloadJson,
                notes = draft.notes,
                reason = draft.reason,
                step = draft.step.name,
                state = draft.state.name,
                createdAt = draft.createdAt,
                updatedAt = draft.updatedAt,
                lastErrorCode = draft.lastErrorCode,
                resultId = draft.resultId,
                resultNumber = draft.resultNumber,
            ),
        )
    }

    override suspend fun get(localDraftId: String): StockDraft? = dao.get(localDraftId)?.toDomain()

    override suspend fun delete(localDraftId: String) {
        dao.delete(localDraftId)
    }

    override suspend fun recoverSending() {
        val now = System.currentTimeMillis()
        val inFlight = StockDraftInFlightRegistry.snapshot().toList()
        if (inFlight.isEmpty()) {
            dao.recoverSending(now)
        } else {
            dao.recoverSendingExcept(now, inFlight)
        }
    }

    override suspend fun updateState(
        localDraftId: String,
        state: StockDraftState,
        lastErrorCode: String?,
    ) {
        dao.updateState(localDraftId, state.name, lastErrorCode, System.currentTimeMillis())
    }

    override suspend fun prepareSubmit(
        localDraftId: String,
        resultId: String,
        resultNumber: String?,
    ) {
        dao.prepareSubmit(localDraftId, resultId, resultNumber, System.currentTimeMillis())
    }

    override suspend fun updateSent(
        localDraftId: String,
        resultId: String?,
        resultNumber: String?,
    ) {
        dao.updateSent(localDraftId, resultId, resultNumber, System.currentTimeMillis())
    }

    override suspend fun list(
        userId: String,
        deviceId: String,
    ): List<StockDraft> = dao.list(userId, deviceId).map(StockDraftEntity::toDomain)

    override suspend fun wipe() {
        dao.wipe()
    }

    override suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    ) {
        dao.wipeExcept(userId, deviceId)
    }
}

private fun StockDraftEntity.toDomain(): StockDraft =
    StockDraft(
        localDraftId = localDraftId,
        userId = userId,
        deviceId = deviceId,
        operation = StockDraftOperation.valueOf(operation),
        clientRequestId = clientRequestId,
        payloadJson = payloadJson,
        notes = notes,
        reason = reason,
        step = StockDraftStep.valueOf(step),
        state = StockDraftState.valueOf(state),
        createdAt = createdAt,
        updatedAt = updatedAt,
        lastErrorCode = lastErrorCode,
        resultId = resultId,
        resultNumber = resultNumber,
    )

class RoomStockCache(
    private val dao: StockCacheDao,
) : StockCacheStore {
    override suspend fun read(
        userId: String,
        deviceId: String,
        key: String,
    ): StockCacheEntry? =
        dao.read(userId, deviceId, key)?.let {
            StockCacheEntry(it.payload, it.asOfEpochMs)
        }

    override suspend fun write(
        userId: String,
        deviceId: String,
        key: String,
        entry: StockCacheEntry,
    ) {
        dao.write(
            StockCacheEntity(
                userId = userId,
                deviceId = deviceId,
                cacheKey = key,
                payload = entry.payload,
                asOfEpochMs = entry.asOfEpochMs,
            ),
        )
    }

    override suspend fun wipe() {
        dao.wipe()
    }

    override suspend fun wipeExcept(
        userId: String,
        deviceId: String,
    ) {
        dao.wipeExcept(userId, deviceId)
    }
}
