package dev.hasino.tokojojo.stock.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.Opname
import dev.hasino.tokojojo.stock.data.OpnameItem
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.isReviewPending
import dev.hasino.tokojojo.stock.data.parseQuantity
import dev.hasino.tokojojo.stock.data.stockAt
import dev.hasino.tokojojo.stock.ui.StockUiState
import dev.hasino.tokojojo.stock.ui.components.EmptyState
import dev.hasino.tokojojo.stock.ui.components.FieldLabel
import dev.hasino.tokojojo.stock.ui.components.InfoBanner
import dev.hasino.tokojojo.stock.ui.components.PrimaryButton
import dev.hasino.tokojojo.stock.ui.components.SecondaryButton
import dev.hasino.tokojojo.stock.ui.components.SegmentedControl
import dev.hasino.tokojojo.stock.ui.components.TextBadge
import dev.hasino.tokojojo.stock.ui.components.TokoCard
import dev.hasino.tokojojo.stock.ui.components.formatQuantityDisplay
import dev.hasino.tokojojo.stock.ui.components.quantityActionError
import dev.hasino.tokojojo.stock.ui.components.quantityFieldError
import dev.hasino.tokojojo.stock.ui.components.tokoFieldColors
import dev.hasino.tokojojo.stock.ui.icons.TokoIcons
import dev.hasino.tokojojo.stock.ui.theme.Dimens
import dev.hasino.tokojojo.stock.ui.theme.IbmPlexMono
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta
import java.math.BigDecimal

@Composable
fun OpnameScreen(
    state: StockUiState,
    onCreate: (Location, List<OpnameItem>) -> Boolean,
    onResendDraft: (String) -> Unit,
    onEditDraft: (String) -> Unit,
    onDiscardDraft: (String) -> Unit,
) {
    val colors = LocalTokoColors.current
    var showCreate by remember { mutableStateOf(false) }

    if (showCreate) {
        OpnameCreateDialog(
            state = state,
            onDismiss = { showCreate = false },
            onCreate = { location, items ->
                val created = onCreate(location, items)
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
            title = "Opname",
            body = "Hitung stok fisik lalu kirim untuk persetujuan OWNER/ADMIN di Admin Web. Item opname terkunci setelah dikirim.",
            tone = dev.hasino.tokojojo.stock.ui.components.BannerTone.INFO,
        )
        DraftActions(
            operation = StockDraftOperation.OPNAME_CREATE,
            drafts = state.drafts,
            submittingDraftIds = state.submittingDraftIds,
            userId = state.userId,
            deviceId = state.deviceId,
            onResend = onResendDraft,
            onEdit = onEditDraft,
            onDiscard = onDiscardDraft,
        )
        PrimaryButton(text = "Buat Opname", onClick = { showCreate = true }, enabled = state.canWriteStock)
        Text("Sesi opname", color = colors.ink, fontFamily = PlusJakarta, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        if (state.opnames.isEmpty()) {
            TokoCard { EmptyState(title = "Belum ada opname", body = "Buat sesi hitung fisik pertama.") }
        } else {
            state.opnames.forEach { OpnameRow(it) }
        }
    }
}

@Composable
private fun OpnameRow(opname: Opname) {
    val colors = LocalTokoColors.current
    TokoCard {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    opname.number,
                    color = colors.ink,
                    fontFamily = IbmPlexMono,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.weight(1f),
                )
                val badge =
                    when {
                        opname.status == "APPROVED" -> "DISETUJUI" to (colors.success to colors.successSoft)
                        opname.status == "REJECTED" -> "DITOLAK" to (colors.danger to colors.dangerSoft)
                        opname.isReviewPending -> "MENUNGGU REVIEW" to (colors.warning to colors.warningSoft)
                        opname.status == "PENDING" -> "DRAFT" to (colors.inkMuted to colors.subtle)
                        else -> opname.status to (colors.warning to colors.warningSoft)
                    }
                TextBadge(
                    label = badge.first,
                    foreground = badge.second.first,
                    background = badge.second.second,
                )
            }
            Text(
                "${opname.location.label} · ${opname.items.size} produk · ${opname.createdBy}",
                color = colors.inkSecondary,
                fontFamily = PlusJakarta,
                fontSize = 14.sp,
                modifier = Modifier.padding(top = 4.dp),
            )
            Text(opname.time, color = colors.inkMuted, fontFamily = PlusJakarta, fontSize = 14.sp)
        }
    }
}

@Composable
private fun OpnameCreateDialog(
    state: StockUiState,
    onDismiss: () -> Unit,
    onCreate: (Location, List<OpnameItem>) -> Boolean,
) {
    val colors = LocalTokoColors.current
    val focusManager = LocalFocusManager.current
    val density = LocalDensity.current
    val imeVisible = WindowInsets.ime.getBottom(density) > 0
    val activeProducts = state.products.filter { it.isActive }
    var location by remember { mutableStateOf(state.defaultLocation) }
    var productId by remember {
        mutableStateOf(
            activeProducts
                .firstOrNull()
                ?.id
                .orEmpty(),
        )
    }
    var productMenu by remember { mutableStateOf(false) }
    var physicalText by remember { mutableStateOf("") }
    var physicalFocused by remember { mutableStateOf(false) }
    var physicalTouched by remember { mutableStateOf(false) }
    var items by remember { mutableStateOf(emptyList<OpnameItem>()) }
    var error by remember { mutableStateOf<String?>(null) }
    var submitting by remember { mutableStateOf(false) }
    val operationSubmitting = StockDraftOperation.OPNAME_CREATE in state.submittingOperations
    val isSubmitting = submitting || operationSubmitting
    val product = activeProducts.firstOrNull { it.id == productId }
    val systemQty = product?.let { stockAt(it, location) } ?: java.math.BigDecimal.ZERO

    fun addItem() {
        val selected =
            product ?: run {
                error = "Pilih produk terlebih dahulu."
                return
            }
        val physical = parseQuantity(physicalText, allowZero = true)
        if (physical == null) {
            physicalTouched = true
            error = quantityActionError(physicalText, allowZero = true)
            return
        }
        items =
            if (items.any { it.productId == selected.id }) {
                items.map {
                    if (it.productId == selected.id) {
                        it.copy(systemQty = systemQty, physicalQty = physical)
                    } else {
                        it
                    }
                }
            } else {
                items + OpnameItem(selected.id, systemQty, physical)
            }
        physicalText = ""
        physicalTouched = false
        error = null
    }

    Dialog(onDismissRequest = onDismiss) {
        TokoCard {
            Column(modifier = Modifier.padding(16.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        "Buat Opname",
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
                FieldLabel("Lokasi")
                SegmentedControl(
                    options =
                        listOf(
                            Location.STORE to "Toko",
                            Location.WAREHOUSE to "Gudang",
                        ),
                    selected = location,
                    onSelect = { next ->
                        location = next
                        items =
                            items.map { item ->
                                val itemProduct = state.products.firstOrNull { it.id == item.productId }
                                item.copy(systemQty = itemProduct?.let { stockAt(it, next) } ?: item.systemQty)
                            }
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
                    activeProducts.forEach { item ->
                        DropdownMenuItem(
                            text = { Text(item.name, fontFamily = PlusJakarta, fontSize = 14.sp) },
                            onClick = {
                                productId = item.id
                                productMenu = false
                                error = null
                            },
                        )
                    }
                }
                Text(
                    "Stok sistem: ${formatQuantityDisplay(systemQty)} ${product?.baseUnit?.name.orEmpty()}",
                    color = colors.inkMuted,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                    modifier = Modifier.padding(top = 6.dp),
                )
                FieldLabel("Stok fisik")
                OutlinedTextField(
                    value = physicalText,
                    onValueChange = {
                        physicalText = it.filter { char -> char.isDigit() || char == '.' || char == ',' }
                        physicalTouched = true
                        error = null
                    },
                    modifier =
                        Modifier
                            .fillMaxWidth()
                            .onFocusChanged { focusState ->
                                if (physicalFocused && !focusState.isFocused) {
                                    physicalTouched = true
                                    parseQuantity(physicalText, allowZero = true)?.let {
                                        physicalText = formatQuantityDisplay(it)
                                    }
                                }
                                physicalFocused = focusState.isFocused
                            },
                    singleLine = true,
                    placeholder = { Text("0", fontSize = 14.sp) },
                    isError =
                        quantityFieldError(
                            physicalText,
                            allowZero = true,
                            touched = physicalTouched,
                            focused = physicalFocused,
                            imeVisible = imeVisible,
                        ) != null,
                    supportingText =
                        quantityFieldError(
                            physicalText,
                            allowZero = true,
                            touched = physicalTouched,
                            focused = physicalFocused,
                            imeVisible = imeVisible,
                        )?.let { message -> { Text(message, color = colors.danger, fontSize = 14.sp) } },
                    shape = RoundedCornerShape(Dimens.radiusSm),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { focusManager.clearFocus() }),
                    colors = tokoFieldColors(),
                )
                SecondaryButton(
                    text = "Tambah hitungan",
                    onClick = ::addItem,
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
                if (items.isNotEmpty()) {
                    Column(modifier = Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        items.forEach { item ->
                            val itemProduct = state.products.firstOrNull { it.id == item.productId }
                            val diff = item.physicalQty - item.systemQty
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    "${itemProduct?.name ?: item.productId} · sistem ${formatQuantityDisplay(
                                        item.systemQty,
                                    )} · fisik ${formatQuantityDisplay(item.physicalQty)} (${formatQuantityDisplay(diff)})",
                                    color = colors.inkSecondary,
                                    fontFamily = PlusJakarta,
                                    fontSize = 14.sp,
                                    modifier = Modifier.weight(1f),
                                )
                                IconButton(
                                    onClick = { items = items.filter { it !== item } },
                                ) {
                                    Icon(
                                        TokoIcons.Rounded.Delete,
                                        contentDescription = "Hapus ${itemProduct?.name ?: "baris"}",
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
                        text = "Kirim",
                        onClick = {
                            if (!submitting && !operationSubmitting) {
                                if (items.isEmpty()) {
                                    error = "Tambahkan minimal satu produk."
                                } else {
                                    submitting = true
                                    if (!onCreate(location, items)) {
                                        submitting = false
                                        error = "Opname belum dapat dikirim. Periksa data lalu coba lagi."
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
