package dev.hasino.tokojojo.stock.data

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase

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

@Database(entities = [StockCacheEntity::class], version = 1, exportSchema = false)
abstract class StockCacheDatabase : RoomDatabase() {
    abstract fun dao(): StockCacheDao

    companion object {
        @Volatile
        private var instance: StockCacheDatabase? = null

        fun create(context: Context): StockCacheDatabase =
            instance ?: synchronized(this) {
                instance ?: Room
                    .databaseBuilder(
                        context.applicationContext,
                        StockCacheDatabase::class.java,
                        "stock-cache.db",
                    ).build()
                    .also { instance = it }
            }
    }
}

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
