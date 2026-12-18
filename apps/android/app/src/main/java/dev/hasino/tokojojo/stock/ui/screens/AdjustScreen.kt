package dev.hasino.tokojojo.stock.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hasino.tokojojo.stock.data.Adjustment
import dev.hasino.tokojojo.stock.data.Location
import dev.hasino.tokojojo.stock.data.Product
import dev.hasino.tokojojo.stock.data.StockDraftOperation
import dev.hasino.tokojojo.stock.data.adjustmentValue
import dev.hasino.tokojojo.stock.data.formatRupiah
import dev.hasino.tokojojo.stock.data.isReviewPending
import dev.hasino.tokojojo.stock.data.parseQuantity
import dev.hasino.tokojojo.stock.data.stockAt
import dev.hasino.tokojojo.stock.data.stockVariance
import dev.hasino.tokojojo.stock.ui.StockUiState
import dev.hasino.tokojojo.stock.ui.components.BannerTone
import dev.hasino.tokojojo.stock.ui.components.EmptyState
import dev.hasino.tokojojo.stock.ui.components.FieldLabel
import dev.hasino.tokojojo.stock.ui.components.InfoBanner
import dev.hasino.tokojojo.stock.ui.components.PrimaryButton
import dev.hasino.tokojojo.stock.ui.components.ProductAvatar
import dev.hasino.tokojojo.stock.ui.components.SectionHeader
import dev.hasino.tokojojo.stock.ui.components.SegmentedControl
import dev.hasino.tokojojo.stock.ui.components.TokoCard
import dev.hasino.tokojojo.stock.ui.components.formatQuantityDisplay
import dev.hasino.tokojojo.stock.ui.components.quantityFieldError
import dev.hasino.tokojojo.stock.ui.components.tokoFieldColors
import dev.hasino.tokojojo.stock.ui.icons.TokoIcons
import dev.hasino.tokojojo.stock.ui.theme.Dimens
import dev.hasino.tokojojo.stock.ui.theme.IbmPlexMono
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta
import java.math.BigDecimal

@Composable
fun AdjustScreen(
    state: StockUiState,
    initialProductId: String?,
    onLookup: suspend (String) -> dev.hasino.tokojojo.stock.data.ScanMatch?,
    onSubmit: (productId: String, location: Location, physicalQty: BigDecimal, reason: String) -> Unit,
    onResendDraft: (String) -> Unit,
    onEditDraft: (String) -> Unit,
    onDiscardDraft: (String) -> Unit,
) {
    val colors = LocalTokoColors.current
    val focusManager = LocalFocusManager.current
    val density = LocalDensity.current
    val imeVisible = WindowInsets.ime.getBottom(density) > 0
    var productId by remember { mutableStateOf(initialProductId) }
    var location by remember { mutableStateOf(state.defaultLocation) }
    var physicalText by remember { mutableStateOf("") }
    var physicalFocused by remember { mutableStateOf(false) }
    var physicalTouched by remember { mutableStateOf(false) }
    var reason by remember { mutableStateOf("") }
    var scannerOpen by remember { mutableStateOf(false) }
    var productMenu by remember { mutableStateOf(false) }
    var submitted by remember { mutableStateOf(false) }
    var lastHandledResetVersion by remember { mutableStateOf(state.adjustFormResetVersion) }

    val submitting = StockDraftOperation.ADJUST in state.submittingOperations
    val activeProducts = state.products.filter { it.isActive }
    val product = activeProducts.firstOrNull { it.id == productId }
    val systemQty = product?.let { stockAt(it, location) } ?: java.math.BigDecimal.ZERO
    val physicalQty = parseQuantity(physicalText, allowZero = true)
    val physicalError =
        quantityFieldError(
            physicalText,
            allowZero = true,
            touched = physicalTouched,
            focused = physicalFocused,
            imeVisible = imeVisible,
        )
    val variance = physicalQty?.let { stockVariance(systemQty, it) }

    LaunchedEffect(productId, location, state.adjustFormResetVersion) {
        if (state.adjustFormResetVersion > lastHandledResetVersion) {
            lastHandledResetVersion = state.adjustFormResetVersion
            productId = null
            physicalText = ""
            physicalTouched = false
            physicalFocused = false
            reason = ""
            productMenu = false
            scannerOpen = false
            focusManager.clearFocus()
            submitted = true
            return@LaunchedEffect
        }
        if (product != null) {
            physicalText = formatQuantityDisplay(stockAt(product, location))
            physicalTouched = false
        }
    }

    if (scannerOpen) {
        ScannerDialog(
            products = activeProducts,
            onLookup = onLookup,
            onDismiss = { scannerOpen = false },
            onProductPicked = {
                submitted = false
                productId = it.product.id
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
            title = "Sesuaikan stok",
            body = "Ajukan selisih untuk persetujuan OWNER/ADMIN. Stok tidak berubah sebelum disetujui.",
            tone = BannerTone.INFO,
        )
        if (submitted) {
            InfoBanner(
                title = "Penyesuaian terkirim",
                body = "Menunggu persetujuan OWNER/ADMIN.",
                tone = BannerTone.SUCCESS,
            )
        }
        DraftActions(
            operation = StockDraftOperation.ADJUST,
            drafts = state.drafts,
            submittingDraftIds = state.submittingDraftIds,
            userId = state.userId,
            deviceId = state.deviceId,
            onResend = onResendDraft,
            onEdit = onEditDraft,
            onDiscard = onDiscardDraft,
        )

        FieldLabel("Lokasi")
        SegmentedControl(
            options = listOf(Location.WAREHOUSE to "Gudang", Location.STORE to "Area Toko"),
            selected = location,
            onSelect = {
                submitted = false
                location = it
            },
        )

        SectionHeader(
            title = "Produk",
            actionLabel = "Scan",
            onAction = {
                submitted = false
                scannerOpen = true
            },
        )
        if (product == null) {
            TokoCard {
                EmptyState(
                    title = "Belum ada produk",
                    body = "Scan barcode atau pilih produk dari daftar.",
                )
            }
        } else {
            TokoCard {
                Row(
                    modifier = Modifier.padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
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
                            "${product.sku} · ${product.baseUnit.name}",
                            color = colors.inkMuted,
                            fontFamily = IbmPlexMono,
                            fontSize = 14.sp,
                        )
                    }
                }
            }
        }
        Box {
            OutlinedButton(
                onClick = { productMenu = true },
                modifier = Modifier.fillMaxWidth().height(Dimens.controlHeight),
                shape = RoundedCornerShape(Dimens.radiusSm),
                border = BorderStroke(1.dp, colors.lineControl),
                colors = ButtonDefaults.outlinedButtonColors(containerColor = colors.surface, contentColor = colors.inkSecondary),
            ) {
                Text("Pilih produk dari daftar", modifier = Modifier.weight(1f), fontFamily = PlusJakarta, fontSize = 14.sp)
                Icon(TokoIcons.Rounded.ArrowDropDown, contentDescription = null, tint = colors.inkMuted)
            }
            DropdownMenu(expanded = productMenu, onDismissRequest = { productMenu = false }) {
                activeProducts.forEach { item ->
                    DropdownMenuItem(
                        text = { Text(item.name, fontFamily = PlusJakarta, fontSize = 14.sp) },
                        onClick = {
                            submitted = false
                            productId = item.id
                            productMenu = false
                        },
                    )
                }
            }
        }

        SectionHeader("Hitung fisik")
        TokoCard {
            Column(modifier = Modifier.padding(14.dp)) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Column {
                        Text(
                            "Stok sistem",
                            color = colors.inkMuted,
                            fontFamily = PlusJakarta,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            text = "${formatQuantityDisplay(systemQty)} ${product?.baseUnit?.name.orEmpty()}",
                            color = if (systemQty < java.math.BigDecimal.ZERO) colors.danger else colors.ink,
                            fontFamily = PlusJakarta,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.ExtraBold,
                        )
                        if (systemQty < java.math.BigDecimal.ZERO) {
                            Text(
                                "Stok sistem negatif — jangan di-clamp.",
                                color = colors.danger,
                                fontFamily = PlusJakarta,
                                fontSize = 14.sp,
                            )
                        }
                    }
                    Column(horizontalAlignment = Alignment.End) {
                        Text("Selisih", color = colors.inkMuted, fontFamily = PlusJakarta, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                        Text(
                            text =
                                variance?.let {
                                    if (it > java.math.BigDecimal.ZERO) "+${formatQuantityDisplay(it)}" else formatQuantityDisplay(it)
                                }
                                    ?: "—",
                            color =
                                when {
                                    variance == null || variance.compareTo(java.math.BigDecimal.ZERO) == 0 -> colors.inkMuted
                                    variance > java.math.BigDecimal.ZERO -> colors.success
                                    else -> colors.danger
                                },
                            fontFamily = PlusJakarta,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.ExtraBold,
                        )
                    }
                }

                FieldLabel("Stok fisik")
                OutlinedTextField(
                    value = physicalText,
                    onValueChange = {
                        submitted = false
                        physicalText = it.filter { char -> char.isDigit() || char == '.' || char == ',' }
                        physicalTouched = true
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
                    enabled = product != null,
                    isError = physicalError != null,
                    supportingText =
                        physicalError?.let { message -> { Text(message, color = colors.danger, fontSize = 14.sp) } },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { focusManager.clearFocus() }),
                    shape = RoundedCornerShape(Dimens.radiusSm),
                    colors = tokoFieldColors(),
                )

                if (variance != null && product != null) {
                    Row(modifier = Modifier.fillMaxWidth().padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        dev.hasino.tokojojo.stock.ui.components.TextBadge(
                            label =
                                when {
                                    variance.compareTo(java.math.BigDecimal.ZERO) == 0 -> "SESUAI"
                                    variance > java.math.BigDecimal.ZERO -> "LEBIH ${formatQuantityDisplay(variance)}"
                                    else -> "KURANG ${formatQuantityDisplay(-variance)}"
                                },
                            foreground =
                                when {
                                    variance.compareTo(java.math.BigDecimal.ZERO) == 0 -> colors.success
                                    variance > java.math.BigDecimal.ZERO -> colors.info
                                    else -> colors.danger
                                },
                            background =
                                when {
                                    variance.compareTo(java.math.BigDecimal.ZERO) == 0 -> colors.successSoft
                                    variance > java.math.BigDecimal.ZERO -> colors.infoSoft
                                    else -> colors.dangerSoft
                                },
                        )
                        dev.hasino.tokojojo.stock.ui.components.TextBadge(
                            label =
                                "Nilai ${
                                    product.cost?.let { formatRupiah(adjustmentValue(variance, it)) } ?: "—"
                                }",
                            foreground = colors.inkSecondary,
                            background = colors.subtle,
                        )
                    }
                }
            }
        }

        FieldLabel("Alasan penyesuaian", required = true)
        OutlinedTextField(
            value = reason,
            onValueChange = {
                submitted = false
                reason = it
            },
            modifier = Modifier.fillMaxWidth(),
            minLines = 2,
            placeholder = { Text("cth: kemasan sobek, salah hitung, barang rusak...", fontSize = 14.sp) },
            shape = RoundedCornerShape(Dimens.radiusSm),
            colors = tokoFieldColors(),
        )

        PrimaryButton(
            text = "Kirim untuk persetujuan",
            onClick = {
                if (!submitting && !submitted) {
                    product?.let { onSubmit(it.id, location, physicalQty ?: BigDecimal.ZERO, reason) }
                }
            },
            enabled = state.canWriteStock && product != null && physicalQty != null && reason.isNotBlank() && !submitted,
            loading = submitting,
        )

        if (state.adjustments.isNotEmpty()) {
            SectionHeader("Pengajuan terakhir")
            state.adjustments.take(3).forEach { adjustment ->
                AdjustmentRow(adjustment)
            }
        }
    }
}

@Composable
private fun AdjustmentRow(adjustment: Adjustment) {
    val colors = LocalTokoColors.current
    TokoCard {
        Row(
            modifier = Modifier.padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier.size(34.dp).background(colors.warningSoft, RoundedCornerShape(Dimens.radiusSm)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(TokoIcons.Rounded.Edit, contentDescription = null, tint = colors.warning, modifier = Modifier.size(18.dp))
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    adjustment.productName,
                    color = colors.ink,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                )
                Text(
                    "${adjustment.location.label} · ${adjustment.time}",
                    color = colors.inkMuted,
                    fontFamily = PlusJakarta,
                    fontSize = 14.sp,
                )
            }
            val badge =
                when {
                    adjustment.status == "APPROVED" -> "DISETUJUI" to (colors.success to colors.successSoft)
                    adjustment.status == "REJECTED" -> "DITOLAK" to (colors.danger to colors.dangerSoft)
                    adjustment.isReviewPending -> "MENUNGGU PERSETUJUAN" to (colors.warning to colors.warningSoft)
                    adjustment.status == "PENDING" -> "DRAFT" to (colors.inkMuted to colors.subtle)
                    else -> adjustment.status to (colors.warning to colors.warningSoft)
                }
            dev.hasino.tokojojo.stock.ui.components.TextBadge(
                label = badge.first,
                foreground = badge.second.first,
                background = badge.second.second,
            )
        }
    }
}
