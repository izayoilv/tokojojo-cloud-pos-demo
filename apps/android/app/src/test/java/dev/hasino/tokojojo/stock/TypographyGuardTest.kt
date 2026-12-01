package dev.hasino.tokojojo.stock

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class TypographyGuardTest {
    @Test
    fun `essential text is never below twelve sp`() {
        val pattern = Regex("""fontSize\s*=\s*(\d+)\.sp""")
        val offenders =
            File("src/main/java")
                .walkTopDown()
                .filter { it.isFile && it.extension == "kt" }
                .flatMap { file ->
                    pattern
                        .findAll(file.readText())
                        .filter { it.groupValues[1].toInt() < 12 }
                        .map { "${file.path}:${it.value}" }
                }.toList()

        assertTrue("Found text below 12sp: $offenders", offenders.isEmpty())
    }
}
