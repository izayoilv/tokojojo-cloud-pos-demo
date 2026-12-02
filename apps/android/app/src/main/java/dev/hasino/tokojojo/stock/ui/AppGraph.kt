package dev.hasino.tokojojo.stock.ui

import android.content.Context
import dev.hasino.tokojojo.stock.auth.AuthClientFactory
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.auth.FileTokenStore
import dev.hasino.tokojojo.stock.data.RemoteStockRepository
import dev.hasino.tokojojo.stock.data.RoomStockCache
import dev.hasino.tokojojo.stock.data.SharedPreferencesStockPreferences
import dev.hasino.tokojojo.stock.data.StockCacheDatabase
import dev.hasino.tokojojo.stock.data.StockPreferences
import dev.hasino.tokojojo.stock.data.StockRepository
import dev.zacsweers.metro.DependencyGraph
import dev.zacsweers.metro.Provides

@DependencyGraph
interface AppGraph {
    val viewModel: StockViewModel

    @DependencyGraph.Factory
    fun interface Factory {
        fun create(
            @Provides context: Context,
        ): AppGraph
    }

    @Provides
    fun providePreferences(context: Context): StockPreferences = SharedPreferencesStockPreferences(context)

    @Provides
    fun provideAuthRepository(context: Context): AuthRepository = AuthClientFactory.create(context)

    @Provides
    fun provideRepository(
        context: Context,
        authRepository: AuthRepository,
    ): StockRepository =
        RemoteStockRepository(
            apollo = AuthClientFactory.createApollo(dev.hasino.tokojojo.stock.BuildConfig.API_BASE_URL),
            tokenStore = FileTokenStore(context.applicationContext),
            authRepository = authRepository,
            cache = RoomStockCache(StockCacheDatabase.create(context.applicationContext).dao()),
        )

    @Provides
    fun provideViewModel(
        preferences: StockPreferences,
        repository: StockRepository,
        authRepository: AuthRepository,
    ): StockViewModel =
        StockViewModel(
            preferences = preferences,
            repository = repository,
            authRepository = authRepository,
        )
}
