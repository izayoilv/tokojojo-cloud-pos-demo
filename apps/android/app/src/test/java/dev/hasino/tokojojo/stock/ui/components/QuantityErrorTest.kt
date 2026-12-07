package dev.hasino.tokojojo.stock.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QuantityErrorTest {
    @Test
    fun `valid quantities have no error`() {
        assertNull(quantityInputError("1,5", allowZero = false))
        assertNull(quantityInputError("0.125", allowZero = false))
        assertNull(quantityInputError("0", allowZero = true))
    }

    @Test
    fun `empty and malformed quantities explain the problem`() {
        assertEquals("Jumlah wajib diisi.", quantityInputError("", allowZero = false))
        assertEquals("Jumlah wajib diisi.", quantityInputError("   ", allowZero = true))
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityInputError("1,2,3", allowZero = false),
        )
        assertEquals(
            "Jumlah tidak boleh negatif.",
            quantityInputError("-1", allowZero = true),
        )
    }

    @Test
    fun `decimal and zero rules are enforced`() {
        assertEquals(
            "Maksimal 3 angka desimal.",
            quantityInputError("1.2345", allowZero = false),
        )
        assertEquals(
            "Jumlah harus lebih dari nol.",
            quantityInputError("0", allowZero = false),
        )
        assertEquals(
            "Jumlah harus lebih dari nol.",
            quantityInputError("0,000", allowZero = false),
        )
    }
}
