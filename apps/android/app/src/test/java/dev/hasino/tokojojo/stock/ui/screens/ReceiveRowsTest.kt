package dev.hasino.tokojojo.stock.ui.screens

import dev.hasino.tokojojo.stock.data.ReceiveLine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigDecimal

class ReceiveRowsTest {
    private fun line(
        productId: String,
        unitId: String,
        quantity: String,
    ) = ReceiveLine(
        productId = productId,
        unitId = unitId,
        quantity = BigDecimal(quantity),
        unitCost = 1_000,
    )

    @Test
    fun `unit change without a duplicate keeps the row id and text`() {
        val state =
            ReceiveRowsState
                .fromLines(
                    listOf(
                        line("PRD-001", "pcs", "5"),
                        line("PRD-001", "box", "1"),
                    ),
                ).setText(1, "7")

        val updated = state.update(1, line("PRD-001", "kg", "1"))
        val row = updated.rows.first { it.id == 1L }

        assertEquals(2, updated.rows.size)
        assertEquals("kg", row.line.unitId)
        assertEquals("7", updated.quantityText(row))
    }

    @Test
    fun `unit change to an existing product unit merges rows and clears their text`() {
        val state =
            ReceiveRowsState
                .fromLines(
                    listOf(
                        line("PRD-001", "pcs", "5"),
                        line("PRD-001", "box", "1"),
                    ),
                ).setText(1, "9")

        val updated = state.update(1, line("PRD-001", "pcs", "1"))

        assertEquals(1, updated.rows.size)
        assertEquals(0L, updated.rows.single().id)
        assertEquals("6", updated.quantityText(updated.rows.single()))
        assertFalse(updated.quantityTexts.containsKey(0L))
        assertFalse(updated.quantityTexts.containsKey(1L))
    }

    @Test
    fun `editing one row does not change another row text`() {
        val state =
            ReceiveRowsState
                .fromLines(
                    listOf(
                        line("PRD-001", "pcs", "1"),
                        line("PRD-001", "box", "1"),
                    ),
                ).setText(0, "5")

        val updated = state.update(1, line("PRD-001", "box", "2"))

        assertEquals("5", updated.quantityText(updated.rows.first { it.id == 0L }))
        assertEquals("2", updated.quantityText(updated.rows.first { it.id == 1L }))
        assertTrue(updated.quantityTexts.containsKey(0L))
    }
}
