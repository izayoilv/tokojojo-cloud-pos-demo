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

    @Test
    fun `trailing separator is hidden only while focused with keyboard visible`() {
        assertNull(quantityFieldError("1,", allowZero = true, touched = true, focused = true))
        assertNull(quantityFieldError("1.", allowZero = true, touched = true, focused = true))
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityFieldError("1,", allowZero = true, touched = true, focused = false),
        )
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityFieldError("1.", allowZero = true, touched = true, focused = false),
        )
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityFieldError("1,", allowZero = true, touched = true, focused = true, imeVisible = false),
        )
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityFieldError("1.", allowZero = true, touched = true, focused = true, imeVisible = false),
        )
        assertNull(quantityFieldError("1,5", allowZero = true, touched = true, focused = true))
        assertNull(quantityFieldError("1,", allowZero = true, touched = false, focused = true))
    }

    @Test
    fun `clearly malformed focused input still shows error`() {
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityFieldError("1,2,3", allowZero = true, touched = true, focused = true),
        )
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityFieldError(",", allowZero = true, touched = true, focused = true),
        )
        assertEquals(
            "Gunakan angka dengan koma atau titik.",
            quantityFieldError("1,,", allowZero = true, touched = true, focused = true),
        )
        assertEquals(
            "Jumlah harus lebih dari nol.",
            quantityFieldError("0", allowZero = false, touched = true, focused = true),
        )
    }

    @Test
    fun `add action rejects trailing separator even while field is focused`() {
        assertNull(quantityFieldError("1,", allowZero = true, touched = true, focused = true))
        assertNull(quantityFieldError("1.", allowZero = true, touched = true, focused = true))
        assertEquals("Gunakan angka dengan koma atau titik.", quantityActionError("1,", allowZero = true))
        assertEquals("Gunakan angka dengan koma atau titik.", quantityActionError("1.", allowZero = true))
        assertEquals("Jumlah wajib diisi.", quantityActionError("", allowZero = true))
        assertNull(quantityActionError("1,5", allowZero = true))
    }

    @Test
    fun `submit validation still rejects trailing separator`() {
        assertEquals("Gunakan angka dengan koma atau titik.", quantityInputError("1,", allowZero = true))
        assertEquals("Gunakan angka dengan koma atau titik.", quantityInputError("1.", allowZero = true))
    }
}
