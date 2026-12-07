package dev.hasino.tokojojo.stock.ui.components

import org.junit.Assert.assertEquals
import org.junit.Test
import java.math.BigDecimal

class QuantityFormatTest {
    @Test
    fun `display quantity trims trailing zeros and uses a comma`() {
        assertEquals("0,5", formatQuantityDisplay(BigDecimal("0.500")))
        assertEquals("12,25", formatQuantityDisplay(BigDecimal("12.250")))
        assertEquals("3", formatQuantityDisplay(BigDecimal("3.000")))
        assertEquals("0", formatQuantityDisplay(BigDecimal.ZERO))
    }

    @Test
    fun `display quantity keeps up to three decimals`() {
        assertEquals("0,125", formatQuantityDisplay(BigDecimal("0.125")))
        assertEquals("1,001", formatQuantityDisplay(BigDecimal("1.001")))
    }
}
