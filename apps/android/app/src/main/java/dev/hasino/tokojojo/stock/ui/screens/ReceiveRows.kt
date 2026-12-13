package dev.hasino.tokojojo.stock.ui.screens

import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.ui.components.formatQuantityDisplay
import dev.hasino.tokojojo.stock.ui.components.quantityInputError

internal data class ReceiveRow(
    val id: Long,
    val line: ReceiveLine,
)

internal data class ReceiveRowsState(
    val rows: List<ReceiveRow> = emptyList(),
    val nextId: Long = 0,
    val quantityTexts: Map<Long, String> = emptyMap(),
) {
    val lines: List<ReceiveLine>
        get() = rows.map { it.line }

    fun quantityText(row: ReceiveRow): String = quantityTexts[row.id] ?: formatQuantityDisplay(row.line.quantity)

    fun setText(
        rowId: Long,
        text: String,
    ): ReceiveRowsState = copy(quantityTexts = quantityTexts + (rowId to text))

    fun addOrIncrement(line: ReceiveLine): ReceiveRowsState {
        val existing =
            rows.firstOrNull {
                it.line.productId == line.productId && it.line.unitId == line.unitId
            }
        return if (existing == null) {
            copy(
                rows = rows + ReceiveRow(nextId, line),
                nextId = nextId + 1,
            )
        } else {
            copy(
                rows =
                    rows.map {
                        if (it.id == existing.id) {
                            it.copy(line = it.line.copy(quantity = it.line.quantity + line.quantity))
                        } else {
                            it
                        }
                    },
                quantityTexts = quantityTexts - existing.id,
            )
        }
    }

    fun update(
        rowId: Long,
        updated: ReceiveLine,
    ): ReceiveRowsState {
        if (rows.none { it.id == rowId }) return this
        val duplicate =
            rows.firstOrNull {
                it.id != rowId &&
                    it.line.productId == updated.productId &&
                    it.line.unitId == updated.unitId
            }
        return if (duplicate == null) {
            copy(
                rows =
                    rows.map {
                        if (it.id == rowId) it.copy(line = updated) else it
                    },
            )
        } else {
            val merged =
                duplicate.line.copy(
                    quantity = duplicate.line.quantity + updated.quantity,
                )
            copy(
                rows =
                    rows
                        .filter { it.id != rowId }
                        .map {
                            if (it.id == duplicate.id) it.copy(line = merged) else it
                        },
                quantityTexts = quantityTexts - rowId - duplicate.id,
            )
        }
    }

    fun remove(rowId: Long): ReceiveRowsState =
        copy(
            rows = rows.filter { it.id != rowId },
            quantityTexts = quantityTexts - rowId,
        )

    fun quantityError(): String? =
        rows.firstNotNullOfOrNull { row ->
            quantityInputError(quantityText(row), allowZero = false)
        }

    companion object {
        fun fromLines(lines: List<ReceiveLine>): ReceiveRowsState =
            ReceiveRowsState(
                rows = lines.mapIndexed { index, line -> ReceiveRow(index.toLong(), line) },
                nextId = lines.size.toLong(),
            )
    }
}
