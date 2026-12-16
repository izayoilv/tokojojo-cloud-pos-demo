package dev.hasino.tokojojo.stock.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

class AndroidGraphqlScopeTest {
    @Test
    fun `android operations do not select sales payables or offline tokens`() {
        val directory = File(repositoryRoot(), "packages/graphql/operations/android")
        val operations =
            directory
                .listFiles { file -> file.isFile && file.extension == "graphql" }
                .orEmpty()
                .sortedBy { it.name }
        assertTrue("No Android GraphQL operations found in $directory", operations.isNotEmpty())

        val hits = operations.flatMap { file -> forbiddenTokenHits(file.name, file.readText()) }
        if (hits.isNotEmpty()) {
            fail("Forbidden Android GraphQL tokens: ${hits.joinToString()}")
        }
    }

    @Test
    fun `forbidden token guard detects an injected sales field`() {
        val hits = forbiddenTokenHits("injected.graphql", "query Bad { dashboardSummary { salesTotal } }")
        assertEquals(listOf("injected.graphql: salesTotal"), hits)
    }

    internal companion object {
        private val forbiddenTokens =
            listOf(
                "salesTotal",
                "cogsTotal",
                "grossProfit",
                "marginPercent",
                "salesSeries",
                "payablesDue",
                "recentSales",
                "receivable",
                "payable",
                "createSale",
                "openShift",
                "closeShift",
                "syncOfflineBatch",
                "upgradeOfflineSession",
                "approveOpname",
                "rejectOpname",
                "updateOpname",
            )

        fun forbiddenTokenHits(
            fileName: String,
            contents: String,
        ): List<String> =
            forbiddenTokens
                .filter { token -> contents.contains(token, ignoreCase = true) }
                .map { token -> "$fileName: $token" }

        private fun repositoryRoot(): File {
            val workingDirectory =
                System.getProperty("user.dir")
                    ?: error("user.dir is not set")
            var directory = File(workingDirectory).canonicalFile
            while (true) {
                if (File(directory, "packages/graphql/operations/android").isDirectory) {
                    return directory
                }
                directory =
                    directory.parentFile
                        ?: error("Could not locate repository root from $workingDirectory")
            }
        }
    }
}
