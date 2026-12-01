package dev.hasino.tokojojo.stock.data

import org.junit.Assert.assertEquals
import org.junit.Test

class CameraMathTest {
    @Test
    fun `validates EAN and UPC checksums`() {
        assertEquals(true, isValidEan("8992761164546"))
        assertEquals(false, isValidEan("8992761164547"))
        assertEquals(false, isValidEan("(90)MD200910055032(91)270823"))
    }

    @Test
    fun `clamps zoom between the camera limits`() {
        assertEquals(1.5f, clampZoom(1f, 1.5f, 1f, 8f), 0.001f)
        assertEquals(1f, clampZoom(0.5f, 0.5f, 1f, 8f), 0.001f)
        assertEquals(8f, clampZoom(6f, 2f, 1f, 8f), 0.001f)
    }
}
