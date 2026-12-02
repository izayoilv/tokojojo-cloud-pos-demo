package dev.hasino.tokojojo.stock.ui

import android.content.Context
import dev.hasino.tokojojo.stock.auth.AuthClientFactory
import dev.hasino.tokojojo.stock.auth.AuthRepository
import dev.hasino.tokojojo.stock.data.MockStockRepository
import dev.hasino.tokojojo.stock.data.SharedPreferencesStockPreferences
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
    fun provideRepository(): StockRepository = MockStockRepository()

    @Provides
    fun provideAuthRepository(context: Context): AuthRepository = AuthClientFactory.create(context)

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
