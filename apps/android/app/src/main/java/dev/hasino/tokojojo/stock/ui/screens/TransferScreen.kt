package dev.hasino.tokojojo.stock.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.Transfer
import dev.hasino.tokojojo.stock.data.TransferLine
import dev.hasino.tokojojo.stock.ui.StockUiState
import dev.hasino.tokojojo.stock.ui.TransferActionKind
import dev.hasino.tokojojo.stock.ui.components.EmptyState
import dev.hasino.tokojojo.stock.ui.components.FieldLabel
import dev.hasino.tokojojo.stock.ui.components.InfoBanner
import dev.hasino.tokojojo.stock.ui.components.PrimaryButton
import dev.hasino.tokojojo.stock.ui.components.QuantityStepper
import dev.hasino.tokojojo.stock.ui.components.SecondaryButton
import dev.hasino.tokojojo.stock.ui.components.SegmentedControl
import dev.hasino.tokojojo.stock.ui.components.TextBadge
import dev.hasino.tokojojo.stock.ui.components.TokoCard
import dev.hasino.tokojojo.stock.ui.components.formatQuantityDisplay
import dev.hasino.tokojojo.stock.ui.components.quantityInputError
import dev.hasino.tokojojo.stock.ui.icons.TokoIcons
import dev.hasino.tokojojo.stock.ui.theme.Dimens
import dev.hasino.tokojojo.stock.ui.theme.IbmPlexMono
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta
import java.math.BigDecimal

internal fun transferAddLineQuantityError(raw: String): String? = quantityInputError(raw, allowZero = false)

internal data class TransferActionButtonState(
    val completeLoading: Boolean,
    val completeEnabled: Boolean,
    val cancelLoading: Boolean,
    val cancelEnabled: Boolean,
)

internal fun transferActionButtonState(
    canWrite: Boolean,
    submittingAction: TransferActionKind?,
): TransferActionButtonState {
    val locked = submittingAction != null
    return TransferActionButtonState(
        completeLoading = submittingAction == TransferActionKind.COMPLETE,
        completeEnabled = canWrite && !locked,
        cancelLoading = submittingAction == TransferActionKind.CANCEL,
        cancelEnabled = canWrite && !locked,
    )
}

@Composable
fun TransferScreen(
    state: StockUiState,
    onCreate: (Location, Location, List<TransferLine>) -> Boolean,
    onComplete: (String) -> Unit,
    onCancel: (String) -> Unit,
    onResendDraft: (String) -> Unit,
    onEditDraft: (String) -> Unit,
    onDiscardDraft: (String) -> Unit,
) {
    val colors = LocalTokoColors.current
    var showCreate by remember { mutableStateOf(false) }

    if (showCreate) {
        TransferCreateDialog(
            state = state,
            onDismiss = { showCreate = false },
            onCreate = { from, to, lines ->
                val created = onCreate(from, to, lines)
                if (created) {
                    showCreate = false
                }
                created
            },
        )
    }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        InfoBanner(
            title = "Mutasi stok",
            body = "Pindahkan stok dari Gudang Belakang ke Area Toko. Stok tujuan diperiksa ulang saat mutasi diselesaikan.",
            tone = dev.hasino.tokojojo.stock.ui.components.BannerTone.INFO,
        )
        DraftActions(
            operation = StockDraftOperation.TRANSFER_CREATE,
            drafts = state.drafts,
            submittingDraftIds = state.submittingDraftIds,
            userId = state.userId,
            deviceId = state.deviceId,
            onResend = onResendDraft,
            onEdit = onEditDraft,
            onDiscard = onDiscardDraft,
        )
        PrimaryButton(text = "Buat Mutasi", onClick = { showCreate = true }, enabled = state.canWriteStock)
        Text("Riwayat mutasi", color = colors.ink, fontFamily = PlusJakarta, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        if (state.transfers.isEmpty()) {
            TokoCard { EmptyState(title = "Belum ada mutasi", body = "Buat mutasi pertama dari gudang ke area toko.") }
        } else {
            state.transfers.forEach { transfer ->
                TransferRow(
                    transfer = transfer,
                    canWrite = state.canWriteStock,
                    submittingAction = state.submittingTransferActions[transfer.id],
                    onComplete = { onComplete(transfer.id) },
                    onCancel = { onCancel(transfer.id) },
                )
            }
        }
    }
}

@Composable
private fun TransferRow(
    transfer: Transfer,
    canWrite: Boolean,
    submittingAction: TransferActionKind?,
    onComplete: () -> Unit,
    onCancel: () -> Unit,
) {
    val colors = LocalTokoColors.current
    val buttons = transferActionButtonState(canWrite, submittingAction)
    TokoCard {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    transfer.number,
                    color = colors.ink,
                    fontFamily = IbmPlexMono,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.weight(1f),
                )
                TextBadge(
                    label =
                        when (transfer.status) {
                            "COMPLETED" -> "SELESAI"
                            "CANCELLED" -> "DIBATALKAN"
                            else -> "PENDING"
                        },
                    foreground =
                        when (transfer.status) {
                            "COMPLETED" -> colors.success
                            "CANCELLED" -> colors.danger
                            else -> colors.warning
                        },
                    background =
                        when (transfer.status) {
                            "COMPLETED" -> colors.successSoft
                            "CANCELLED" -> colors.dangerSoft
                            else -> colors.warningSoft
                        },
                )
            }
            Text(
                "${transfer.from.label} → ${transfer.to.label}",
                color = colors.inkSecondary,
                fontFamily = PlusJakarta,
                fontSize = 14.sp,
                modifier = Modifier.padding(top = 4.dp),
            )
            Text(
                "${transfer.lines.size} baris · ${transfer.createdBy} · ${transfer.time}",
                color = colors.inkMuted,
                fontFamily = PlusJakarta,
                fontSize = 14.sp,
            )
            if (transfer.status == "PENDING") {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Button(
                        onClick = { if (buttons.completeEnabled) onComplete() },
                        enabled = buttons.completeEnabled,
                        modifier = Modifier.weight(1f).height(Dimens.controlHeight),
                        shape = RoundedCornerShape(Dimens.radiusSm),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.primary, contentColor = colors.onPrimary),
                    ) {
                        if (buttons.completeLoading) {
                            CircularProgressIndicator(
                                color = colors.onPrimary,
                                strokeWidth = 2.dp,
                                modifier = Modifier.size(18.dp),
                            )
                        } else {
                            Text("Selesaikan", fontFamily = PlusJakarta, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                        }
                    }
                    TransferActionSecondaryButton(
                        text = "Batalkan",
                        onClick = { if (buttons.cancelEnabled) onCancel() },
                        enabled = buttons.cancelEnabled,
                        loading = buttons.cancelLoading,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
private fun TransferActionSecondaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
) {
    val colors = LocalTokoColors.current
    OutlinedButton(
        onClick = onClick,
        enabled = enabled && !loading,
        modifier = modifier.fillMaxWidth().height(Dimens.controlHeight),
        shape = RoundedCornerShape(Dimens.radiusSm),
        border = BorderStroke(1.dp, colors.lineControl),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.ink),
    ) {
        if (loading) {
            CircularProgressIndicator(
                color = colors.ink,
                strokeWidth = 2.dp,
                modifier = Modifier.size(18.dp),
            )
        } else {
            Text(
                text,
                fontFamily = PlusJakarta,
                fontSize = 14.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun TransferCreateDialog(
    state: StockUiState,
    onDismiss: () -> Unit,
    onCreate: (Location, Location, List<TransferLine>) -> Boolean,
) {
    val colors = LocalTokoColors.current
    val density = LocalDensity.current
    val imeVisible = WindowInsets.ime.getBottom(density) > 0
    var from by remember { mutableStateOf(Location.WAREHOUSE) }
    var to by remember { mutableStateOf(Location.STORE) }
    var productId by remember {
        mutableStateOf(
            state.products
                .firstOrNull()
                ?.id
                .orEmpty(),
        )
    }
    var unitId by remember {
        mutableStateOf(
            state.products
                .firstOrNull()
                ?.baseUnit
                ?.id
                .orEmpty(),
        )
    }
    var quantity by remember { mutableStateOf(BigDecimal.ONE) }
    var quantityText by remember { mutableStateOf(formatQuantityDisplay(quantity)) }
    var productMenu by remember { mutableStateOf(false) }
    var unitMenu by remember { mutableStateOf(false) }
    var lines by remember { mutableStateOf(emptyList<TransferLine>()) }
    var error by remember { mutableStateOf<String?>(null) }
    var submitting by remember { mutableStateOf(false) }
    val operationSubmitting = StockDraftOperation.TRANSFER_CREATE in state.submittingOperations
    val isSubmitting = submitting || operationSubmitting
    val product = state.products.firstOrNull { it.id == productId }
    val unit = product?.units?.firstOrNull { it.id == unitId } ?: product?.baseUnit
    val available =
        product?.let { if (from == Location.WAREHOUSE) it.warehouseStock else it.storeStock } ?: java.math.BigDecimal.ZERO

    fun addLine() {
        if (product == null || unit == null) {
            error = "Pilih produk terlebih dahulu."
            return
        }
        transferAddLineQuantityError(quantityText)?.let {
            error = it
            return
        }
        if (lines.any { it.productId == product.id }) {
            error = "Produk sudah ditambahkan. Satu produk satu baris."
            return
        }
        lines = lines + TransferLine(product.id, unit.id, quantity)
        quantity = BigDecimal.ONE
        quantityText = formatQuantityDisplay(quantity)
        error = null
    }

    Dialog(onDismissRequest = onDismiss) {
        TokoCard {
            Column(modifier = Modifier.padding(16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        "Buat Mutasi",
                        color = colors.ink,
                        fontFamily = PlusJakarta,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(onClick = onDismiss) {
                        Icon(TokoIcons.Rounded.Close, contentDescription = "Tutup", tint = colors.inkMuted)
                    }
                }
                FieldLabel("Dari")
                SegmentedControl(
                    options = listOf(Location.WAREHOUSE to "Gudang", Location.STORE to "Toko"),
                    selected = from,
                    onSelect = {
                        from = it
                        error = null
                    },
                )
                FieldLabel("Ke")
                SegmentedControl(
                    options = listOf(Location.STORE to "Toko", Location.WAREHOUSE to "Gudang"),
                    selected = to,
                    onSelect = {
                        to = it
                        error = null
                    },
                )
                FieldLabel("Produk")
                OutlinedButton(
                    onClick = { productMenu = true },
                    modifier = Modifier.fillMaxWidth().height(Dimens.controlHeight),
                    shape = RoundedCornerShape(Dimens.radiusSm),
                    border = BorderStroke(1.dp, colors.lineControl),
                    colors = ButtonDefaults.outlinedButtonColors(containerColor = colors.surface, contentColor = colors.ink),
                ) {
                    Text(
                        product?.name ?: "Pilih produk",
                        modifier = Modifier.weight(1f),
                        fontFamily = PlusJakarta,
                        fontSize = 14.sp,
                        maxLines = 1,
                    )
                }
                DropdownMenu(expanded = productMenu, onDismissRequest = { productMenu = false }) {
                    state.products.forEach { item ->
                        DropdownMenuItem(
                            text = { Text(item.name, fontFamily = PlusJakarta, fontSize = 14.sp) },
                            onClick = {
                                productId = item.id
                                unitId = item.baseUnit.id
                                productMenu = false
                                error = null
                            },
                        )
                    }
                }
                if ((product?.units?.size ?: 0) > 1) {
                    FieldLabel("Satuan")
                    OutlinedButton(
                        onClick = { unitMenu = true },
                        modifier = Modifier.fillMaxWidth().height(Dimens.controlHeight),
                        shape = RoundedCornerShape(Dimens.radiusSm),
                        border = BorderStroke(1.dp, colors.lineControl),
                        colors = ButtonDefaults.outlinedButtonColors(containerColor = colors.surface, contentColor = colors.ink),
                    ) {
                        Text(
                            unit?.name ?: "Pilih satuan",
                            modifier = Modifier.weight(1f),
                            fontFamily = PlusJakarta,
                            fontSize = 14.sp,
                        )
                    }
                    DropdownMenu(expanded = unitMenu, onDismissRequest = { unitMenu = false }) {
                        product?.units?.forEach { item ->
                            DropdownMenuItem(
                                text = { Text(item.name, fontFamily = PlusJakarta, fontSize = 14.sp) },
                                onClick = {
                                    unitId = item.id
                                    unitMenu = false
                                    error = null
                                },
                            )
                        }
                    }
                }
                FieldLabel("Jumlah")
                QuantityStepper(
                    value = quantity,
                    onValueChange = { quantity = it },
                    imeVisible = imeVisible,
                    onTextChange = { quantityText = it },
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "Tersedia: ${formatQuantityDisplay(available)} ${product?.baseUnit?.name.orEmpty()}",
                    color = colors.inkMuted,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                    modifier = Modifier.padding(top = 6.dp),
                )
                SecondaryButton(
                    text = "Tambah barang",
                    onClick = ::addLine,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
                if (lines.isNotEmpty()) {
                    Column(modifier = Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        lines.forEach { line ->
                            val lineProduct = state.products.firstOrNull { it.id == line.productId }
                            val lineUnit = lineProduct?.units?.firstOrNull { it.id == line.unitId }
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    "${lineProduct?.name ?: line.productId} · ${formatQuantityDisplay(
                                        line.quantity,
                                    )} ${lineUnit?.name.orEmpty()}",
                                    color = colors.inkSecondary,
                                    fontFamily = PlusJakarta,
                                    fontSize = 14.sp,
                                    modifier = Modifier.weight(1f),
                                )
                                IconButton(
                                    onClick = { lines = lines.filter { it !== line } },
                                ) {
                                    Icon(
                                        TokoIcons.Rounded.Delete,
                                        contentDescription = "Hapus ${lineProduct?.name ?: "baris"}",
                                        tint = colors.danger,
                                    )
                                }
                            }
                        }
                    }
                }
                if (error != null) {
                    Text(
                        text = error!!,
                        color = colors.danger,
                        fontFamily = PlusJakarta,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(top = 8.dp),
                    )
                }
                Row(modifier = Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SecondaryButton(text = "Batal", onClick = onDismiss, modifier = Modifier.weight(1f))
                    PrimaryButton(
                        text = "Buat",
                        onClick = {
                            if (!submitting && !operationSubmitting) {
                                if (from == to) {
                                    error = "Lokasi asal dan tujuan harus berbeda."
                                } else if (lines.isEmpty()) {
                                    error = "Tambahkan minimal satu barang."
                                } else {
                                    submitting = true
                                    if (!onCreate(from, to, lines)) {
                                        submitting = false
                                        error = "Mutasi belum dapat dibuat. Periksa stok lalu coba lagi."
                                    }
                                }
                            }
                        },
                        modifier = Modifier.weight(1f),
                        enabled = state.canWriteStock,
                        loading = isSubmitting,
                    )
                }
            }
        }
    }
}
