package dev.hasino.tokojojo.stock

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.lifecycle.viewmodel.compose.viewModel
import dev.hasino.tokojojo.stock.ui.AppGraph
import dev.hasino.tokojojo.stock.ui.StockViewModelFactory
import dev.hasino.tokojojo.stock.ui.TokoJojoApp
import dev.zacsweers.metro.createGraphFactory

class MainActivity : ComponentActivity() {
    private val graph: AppGraph by lazy {
        createGraphFactory<AppGraph.Factory>().create(applicationContext)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContent {
            TokoJojoApp(
                viewModel = viewModel(factory = StockViewModelFactory(graph)),
            )
        }
    }
}
