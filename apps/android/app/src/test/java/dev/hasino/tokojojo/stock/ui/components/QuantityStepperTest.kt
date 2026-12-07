package dev.hasino.tokojojo.stock.ui.components

import org.junit.Assert.assertEquals
import org.junit.Test
import java.math.BigDecimal

class QuantityStepperTest {
    @Test
    fun `stepper adds and subtracts half units`() {
        assertEquals(BigDecimal("2.000"), stepQuantity(BigDecimal("1.500"), 1))
        assertEquals(BigDecimal("1.000"), stepQuantity(BigDecimal("1.500"), -1))
    }

    @Test
    fun `stepper keeps typed fractions and never goes below zero`() {
        assertEquals(BigDecimal("0.625"), stepQuantity(BigDecimal("0.125"), 1))
        assertEquals(BigDecimal("0.000"), stepQuantity(BigDecimal("0.125"), -1))
        assertEquals(BigDecimal("0.000"), stepQuantity(BigDecimal("0.000"), -1))
    }
}
