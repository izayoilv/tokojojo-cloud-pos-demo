package dev.hasino.tokojojo.stock

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class TypographyGuardTest {
    @Test
    fun `essential text is never below fourteen sp`() {
        val sourceRoot = File("src/main/java")
        assertTrue("Kotlin source directory is missing: ${sourceRoot.path}", sourceRoot.isDirectory)
        val sources =
            sourceRoot
                .walkTopDown()
                .filter { it.isFile && it.extension == "kt" }
                .toList()
        assertTrue("No Kotlin sources found under ${sourceRoot.path}", sources.isNotEmpty())

        val pattern = Regex("""fontSize\s*=\s*(\d+(?:\.\d+)?)\.sp""")
        val offenders =
            sources.flatMap { file ->
                pattern
                    .findAll(file.readText())
                    .filter { it.groupValues[1].toDouble() < 14.0 }
                    .map { "${file.path}:${it.value}" }
            }

        assertTrue("Found essential text below 14sp: $offenders", offenders.isEmpty())
    }
}
