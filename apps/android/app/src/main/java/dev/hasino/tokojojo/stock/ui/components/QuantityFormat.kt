package dev.hasino.tokojojo.stock.ui.components

import dev.hasino.tokojojo.stock.data.parseQuantity
import java.math.BigDecimal
import java.math.RoundingMode

private val quantityInputPattern = Regex("^\\d+([.,]\\d+)?$")

fun formatQuantityDisplay(value: BigDecimal): String =
    value
        .setScale(3, RoundingMode.HALF_UP)
        .stripTrailingZeros()
        .toPlainString()
        .replace('.', ',')

fun quantityInputError(
    raw: String,
    allowZero: Boolean,
): String? {
    val text = raw.trim()
    if (text.isEmpty()) return "Jumlah wajib diisi."
    if (text.startsWith("-")) return "Jumlah tidak boleh negatif."
    if (!quantityInputPattern.matches(text)) return "Gunakan angka dengan koma atau titik."

    val separator = text.indexOfFirst { it == ',' || it == '.' }
    if (separator >= 0 && text.length - separator - 1 > 3) {
        return "Maksimal 3 angka desimal."
    }

    if (parseQuantity(text, allowZero) == null) {
        return "Jumlah harus lebih dari nol."
    }

    return null
}

fun stepQuantity(
    value: BigDecimal,
    steps: Int,
): BigDecimal =
    (value + BigDecimal("0.5") * steps.toBigDecimal())
        .coerceAtLeast(BigDecimal.ZERO)
        .setScale(3, RoundingMode.HALF_UP)
