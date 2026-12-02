package dev.hasino.tokojojo.stock.data

fun clampZoom(
    currentRatio: Float,
    scaleFactor: Float,
    minRatio: Float,
    maxRatio: Float,
): Float = (currentRatio * scaleFactor).coerceIn(minRatio, maxRatio)

fun isValidEan(code: String): Boolean {
    if (code.length !in setOf(8, 12, 13)) return false
    if (code.any { !it.isDigit() }) return false

    val check = code.last().digitToInt()
    var sum = 0
    var weight = 3
    for (index in code.length - 2 downTo 0) {
        sum += code[index].digitToInt() * weight
        weight = 4 - weight
    }
    return (10 - sum % 10) % 10 == check
}
