package dev.hasino.tokojojo.stock.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hasino.tokojojo.stock.data.Product
import dev.hasino.tokojojo.stock.data.ProductUnit
import dev.hasino.tokojojo.stock.data.ReceiveDraft
import dev.hasino.tokojojo.stock.data.ReceiveLine
import dev.hasino.tokojojo.stock.data.ScanMatch
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.baseQuantity
import dev.hasino.tokojojo.stock.data.convertUnitCost
import dev.hasino.tokojojo.stock.data.formatRupiah
import dev.hasino.tokojojo.stock.data.formatThousands
import dev.hasino.tokojojo.stock.data.lineSubtotal
import dev.hasino.tokojojo.stock.data.parseQuantity
import dev.hasino.tokojojo.stock.data.parseUnitCost
import dev.hasino.tokojojo.stock.data.receiptTotal
import dev.hasino.tokojojo.stock.data.unitFor
import dev.hasino.tokojojo.stock.ui.StockUiState
import dev.hasino.tokojojo.stock.ui.components.BannerTone
import dev.hasino.tokojojo.stock.ui.components.EmptyState
import dev.hasino.tokojojo.stock.ui.components.FieldLabel
import dev.hasino.tokojojo.stock.ui.components.InfoBanner
import dev.hasino.tokojojo.stock.ui.components.PrimaryButton
import dev.hasino.tokojojo.stock.ui.components.ProductAvatar
import dev.hasino.tokojojo.stock.ui.components.SecondaryButton
import dev.hasino.tokojojo.stock.ui.components.SectionHeader
import dev.hasino.tokojojo.stock.ui.components.TokoCard
import dev.hasino.tokojojo.stock.ui.components.formatQuantityDisplay
import dev.hasino.tokojojo.stock.ui.components.quantityInputError
import dev.hasino.tokojojo.stock.ui.components.tokoFieldColors
import dev.hasino.tokojojo.stock.ui.icons.TokoIcons
import dev.hasino.tokojojo.stock.ui.theme.Dimens
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta
import java.math.BigDecimal

@Composable
fun ReceiveScreen(
    state: StockUiState,
    onLookup: suspend (String) -> dev.hasino.tokojojo.stock.data.ScanMatch?,
    onSubmit: (supplierId: String, reference: String, notes: String, lines: List<ReceiveLine>) -> Unit,
    onSaveDraft: (ReceiveDraft) -> Unit,
    onClearDraft: () -> Unit,
    onResendDraft: (String) -> Unit,
    onEditDraft: (String) -> Unit,
    onDiscardDraft: (String) -> Unit,
) {
    val colors = LocalTokoColors.current
    var supplierId by remember {
        mutableStateOf(
            state.receiveDraft?.supplierId
                ?: state.suppliers
                    .firstOrNull()
                    ?.id
                    .orEmpty(),
        )
    }
    var supplierMenu by remember { mutableStateOf(false) }
    var scannerOpen by remember { mutableStateOf(false) }
    var rowsState by remember {
        mutableStateOf(ReceiveRowsState.fromLines(state.receiveDraft?.lines ?: emptyList()))
    }
    var reference by remember { mutableStateOf(state.receiveDraft?.reference ?: "INV-SR-2026-1124") }
    var notes by remember { mutableStateOf(state.receiveDraft?.notes ?: "") }
    var unitMenuRow by remember { mutableStateOf<Long?>(null) }
    var draftSaved by remember { mutableStateOf(false) }
    var validation by remember { mutableStateOf<String?>(null) }
    var baselineReceipts by remember { mutableStateOf(state.receipts.size) }

    val quantityError = rowsState.quantityError()
    val submitting = StockDraftOperation.RECEIVE in state.submittingOperations

    LaunchedEffect(state.receipts.size) {
        if (state.receipts.size > baselineReceipts) {
            rowsState = ReceiveRowsState()
            unitMenuRow = null
            reference = ""
            notes = ""
            draftSaved = false
            onClearDraft()
            baselineReceipts = state.receipts.size
        }
    }

    val activeProducts = state.products.filter { it.isActive }

    fun addProduct(match: ScanMatch) {
        val product = match.product
        if (!product.isActive) return
        val unit = match.unit
        rowsState =
            rowsState.addOrIncrement(
                ReceiveLine(
                    productId = product.id,
                    unitId = unit.id,
                    quantity = BigDecimal.ONE,
                    unitCost =
                        product.cost?.let {
                            convertUnitCost(it, unit.conversionQty)
                        } ?: 0,
                    unitCostText = if (product.cost == null) "" else null,
                ),
            )
        validation = null
    }

    if (scannerOpen) {
        ScannerDialog(
            products = activeProducts,
            onLookup = onLookup,
            onDismiss = { scannerOpen = false },
            onProductPicked = {
                addProduct(it)
                scannerOpen = false
            },
            soundEnabled = state.scannerSound,
            vibrateEnabled = state.scannerVibrate,
        )
    }

    Column(
        modifier =
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        InfoBanner(
            title = "Penerimaan barang",
            body = "Pastikan supplier, satuan, dan jumlah sesuai faktur supplier.",
            tone = BannerTone.INFO,
        )
        DraftActions(
            operation = StockDraftOperation.RECEIVE,
            drafts = state.drafts,
            submittingDraftIds = state.submittingDraftIds,
            userId = state.userId,
            deviceId = state.deviceId,
            onResend = onResendDraft,
            onEdit = onEditDraft,
            onDiscard = onDiscardDraft,
        )

        FieldLabel("Supplier", required = true)
        Box {
            OutlinedButton(
                onClick = { supplierMenu = true },
                modifier = Modifier.fillMaxWidth().height(Dimens.controlHeight),
                shape = RoundedCornerShape(Dimens.radiusSm),
                border = BorderStroke(1.dp, colors.lineControl),
                colors = ButtonDefaults.outlinedButtonColors(containerColor = colors.surface, contentColor = colors.ink),
            ) {
                Text(
                    text = state.suppliers.firstOrNull { it.id == supplierId }?.name ?: "Pilih supplier…",
                    modifier = Modifier.weight(1f),
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                )
                Icon(TokoIcons.Rounded.ArrowDropDown, contentDescription = null, tint = colors.inkMuted)
            }
            DropdownMenu(expanded = supplierMenu, onDismissRequest = { supplierMenu = false }) {
                state.suppliers.forEach { supplier ->
                    DropdownMenuItem(
                        text = { Text(supplier.name, fontFamily = PlusJakarta, fontSize = 14.sp) },
                        onClick = {
                            supplierId = supplier.id
                            supplierMenu = false
                        },
                    )
                }
            }
        }

        SectionHeader(
            title = "Baris barang",
            actionLabel = "Tambah",
            onAction = { scannerOpen = true },
        )

        if (rowsState.rows.isEmpty()) {
            TokoCard {
                EmptyState(
                    title = "Belum ada baris barang",
                    body = "Scan atau tambah produk untuk memulai penerimaan.",
                    actionLabel = "Scan produk",
                    onAction = { scannerOpen = true },
                )
            }
        } else {
            rowsState.rows.forEach { row ->
                val line = row.line
                val product = state.products.firstOrNull { it.id == line.productId }
                if (product != null) {
                    ReceiveLineCard(
                        product = product,
                        line = line,
                        quantityText = rowsState.quantityText(row),
                        quantityError = quantityInputError(rowsState.quantityText(row), allowZero = false),
                        unitMenuOpen = unitMenuRow == row.id,
                        onUnitMenuChange = { open ->
                            unitMenuRow =
                                when {
                                    open -> row.id
                                    unitMenuRow == row.id -> null
                                    else -> unitMenuRow
                                }
                        },
                        onQuantityTextChange = { raw ->
                            rowsState = rowsState.setText(row.id, raw)
                        },
                        onChange = { updated ->
                            rowsState = rowsState.update(row.id, updated)
                        },
                        onRemove = {
                            rowsState = rowsState.remove(row.id)
                            if (unitMenuRow == row.id) unitMenuRow = null
                        },
                    )
                }
            }
        }

        TokoCard {
            Row(
                modifier = Modifier.fillMaxWidth().padding(14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Total faktur", color = colors.inkSecondary, fontFamily = PlusJakarta, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                Text(
                    formatRupiah(receiptTotal(rowsState.lines)),
                    color = colors.primary,
                    fontFamily = PlusJakarta,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.ExtraBold,
                )
            }
        }

        FieldLabel("No. faktur supplier")
        OutlinedTextField(
            value = reference,
            onValueChange = { reference = it },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            placeholder = { Text("cth: INV-SR-2026-1124", fontSize = 14.sp) },
            shape = RoundedCornerShape(Dimens.radiusSm),
            colors = tokoFieldColors(),
        )

        FieldLabel("Catatan")
        OutlinedTextField(
            value = notes,
            onValueChange = { notes = it },
            modifier = Modifier.fillMaxWidth(),
            minLines = 2,
            placeholder = { Text("Opsional", fontSize = 14.sp) },
            shape = RoundedCornerShape(Dimens.radiusSm),
            colors = tokoFieldColors(),
        )

        validation?.let {
            Text(it, color = colors.danger, fontFamily = PlusJakarta, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        }
        if (draftSaved) {
            InfoBanner(
                title = "Draft tersimpan",
                body = "Draft formulir penerimaan disimpan untuk sesi ini.",
                tone = BannerTone.SUCCESS,
            )
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SecondaryButton(
                text = "Simpan draft",
                onClick = {
                    onSaveDraft(
                        ReceiveDraft(
                            supplierId = supplierId,
                            reference = reference,
                            notes = notes,
                            lines = rowsState.lines,
                        ),
                    )
                    draftSaved = true
                },
                modifier = Modifier.weight(1f),
            )
            Button(
                enabled = state.canWriteStock && !submitting,
                onClick = {
                    if (!submitting) {
                        when {
                            supplierId.isBlank() -> {
                                validation = "Supplier wajib dipilih."
                            }

                            rowsState.lines.isEmpty() -> {
                                validation = "Tambahkan minimal satu baris barang."
                            }

                            quantityError != null -> {
                                validation = quantityError
                            }

                            rowsState.lines.any { it.quantity <= BigDecimal.ZERO } -> {
                                validation = "Jumlah harus lebih dari nol."
                            }

                            rowsState.lines.any { it.unitCost <= 0 } -> {
                                validation = "Harga satuan wajib diisi."
                            }

                            else -> {
                                validation = null
                                onSubmit(supplierId, reference, notes, rowsState.lines)
                            }
                        }
                    }
                },
                modifier = Modifier.weight(1f).height(Dimens.primaryButtonHeight),
                shape = RoundedCornerShape(Dimens.radiusSm),
                colors = ButtonDefaults.buttonColors(containerColor = colors.primary, contentColor = colors.onPrimary),
            ) {
                if (submitting) {
                    CircularProgressIndicator(color = colors.onPrimary, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                } else {
                    Icon(TokoIcons.Rounded.Save, contentDescription = null, modifier = Modifier.size(18.dp))
                    Text(" Simpan", fontFamily = PlusJakarta, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Composable
private fun ReceiveLineCard(
    product: Product,
    line: ReceiveLine,
    quantityText: String,
    quantityError: String?,
    unitMenuOpen: Boolean,
    onUnitMenuChange: (Boolean) -> Unit,
    onQuantityTextChange: (String) -> Unit,
    onChange: (ReceiveLine) -> Unit,
    onRemove: () -> Unit,
) {
    val colors = LocalTokoColors.current
    val unit = unitFor(product, line.unitId)
    var quantityFocused by remember(product.id, line.unitId) { mutableStateOf(false) }
    val visibleQuantityError =
        quantityError?.takeIf {
            quantityText.isNotBlank() && !quantityText.endsWith(",") && !quantityText.endsWith(".")
        }
    TokoCard {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ProductAvatar(product.name)
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        product.name,
                        color = colors.ink,
                        fontFamily = PlusJakarta,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 2,
                    )
                    Text(
                        product.sku,
                        color = colors.inkMuted,
                        fontFamily = dev.hasino.tokojojo.stock.ui.theme.IbmPlexMono,
                        fontSize = 14.sp,
                    )
                }
                IconButton(onClick = onRemove) {
                    Icon(
                        TokoIcons.Rounded.Delete,
                        contentDescription = "Hapus baris",
                        tint = colors.danger,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }

            Row(modifier = Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(modifier = Modifier.weight(1f)) {
                    OutlinedButton(
                        onClick = { onUnitMenuChange(true) },
                        modifier = Modifier.fillMaxWidth().height(Dimens.controlHeight),
                        shape = RoundedCornerShape(Dimens.radiusSm),
                        border = BorderStroke(1.dp, colors.lineControl),
                        colors = ButtonDefaults.outlinedButtonColors(containerColor = colors.surface, contentColor = colors.ink),
                    ) {
                        Text(unit.name, modifier = Modifier.weight(1f), fontFamily = PlusJakarta, fontSize = 14.sp)
                        Icon(TokoIcons.Rounded.ArrowDropDown, contentDescription = null, tint = colors.inkMuted)
                    }
                    DropdownMenu(expanded = unitMenuOpen, onDismissRequest = { onUnitMenuChange(false) }) {
                        product.units.forEach { option ->
                            DropdownMenuItem(
                                text = {
                                    Text(
                                        "${option.name} (${formatQuantityDisplay(option.conversionQty)}x)",
                                        fontFamily = PlusJakarta,
                                        fontSize = 14.sp,
                                    )
                                },
                                onClick = {
                                    val knownCost = product.cost
                                    onChange(
                                        line.copy(
                                            unitId = option.id,
                                            unitCost =
                                                knownCost?.let {
                                                    convertUnitCost(it, option.conversionQty)
                                                } ?: 0,
                                            unitCostText =
                                                if (knownCost == null) {
                                                    ""
                                                } else {
                                                    formatThousands(
                                                        convertUnitCost(knownCost, option.conversionQty),
                                                    )
                                                },
                                        ),
                                    )
                                    onUnitMenuChange(false)
                                },
                            )
                        }
                    }
                }
                OutlinedTextField(
                    value = quantityText,
                    onValueChange = { raw ->
                        val filtered = raw.filter { it.isDigit() || it == ',' || it == '.' }
                        onQuantityTextChange(filtered)
                        parseQuantity(filtered)?.let { qty -> onChange(line.copy(quantity = qty)) }
                    },
                    modifier =
                        Modifier
                            .width(96.dp)
                            .onFocusChanged { focusState ->
                                if (quantityFocused && !focusState.isFocused) {
                                    parseQuantity(quantityText)?.let {
                                        onQuantityTextChange(formatQuantityDisplay(it))
                                    }
                                }
                                quantityFocused = focusState.isFocused
                            },
                    label = { Text("Qty", fontSize = 14.sp) },
                    singleLine = true,
                    isError = visibleQuantityError != null,
                    supportingText =
                        visibleQuantityError?.let { message ->
                            { Text(message, color = colors.danger, fontSize = 14.sp) }
                        },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                    shape = RoundedCornerShape(Dimens.radiusSm),
                    colors = tokoFieldColors(),
                )
            }

            OutlinedTextField(
                value = line.unitCostText ?: formatThousands(line.unitCost),
                onValueChange = { raw ->
                    onChange(
                        line.copy(
                            unitCost = parseUnitCost(raw) ?: 0,
                            unitCostText = raw,
                        ),
                    )
                },
                modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                label = { Text("Harga satuan (${unit.name})", fontSize = 14.sp) },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                shape = RoundedCornerShape(Dimens.radiusSm),
                colors = tokoFieldColors(),
            )

            Row(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(
                    "Subtotal ${formatRupiah(lineSubtotal(line))}",
                    color = colors.inkSecondary,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    "= ${formatQuantityDisplay(baseQuantity(product, line))} ${product.baseUnit.name}",
                    color = colors.inkMuted,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                )
            }
        }
    }
}
