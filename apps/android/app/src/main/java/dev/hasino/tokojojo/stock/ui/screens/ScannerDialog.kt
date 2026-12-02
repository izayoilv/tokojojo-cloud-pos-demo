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
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.hasino.tokojojo.stock.data.Product
import dev.hasino.tokojojo.stock.data.ScanMatch
import dev.hasino.tokojojo.stock.data.formatQuantity
import dev.hasino.tokojojo.stock.data.formatRupiah
import dev.hasino.tokojojo.stock.ui.components.CameraScanner
import dev.hasino.tokojojo.stock.ui.components.EmptyState
import dev.hasino.tokojojo.stock.ui.components.PrimaryButton
import dev.hasino.tokojojo.stock.ui.components.ProductAvatar
import dev.hasino.tokojojo.stock.ui.components.SecondaryButton
import dev.hasino.tokojojo.stock.ui.components.tokoFieldColors
import dev.hasino.tokojojo.stock.ui.icons.TokoIcons
import dev.hasino.tokojojo.stock.ui.theme.Dimens
import dev.hasino.tokojojo.stock.ui.theme.IbmPlexMono
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta
import kotlinx.coroutines.launch

@Composable
fun ScannerDialog(
    products: List<Product>,
    onLookup: suspend (String) -> ScanMatch?,
    onDismiss: () -> Unit,
    onProductPicked: (ScanMatch) -> Unit,
    soundEnabled: Boolean = true,
    vibrateEnabled: Boolean = true,
) {
    val colors = LocalTokoColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var code by remember { mutableStateOf("") }
    var result by remember { mutableStateOf<ScanMatch?>(null) }
    var notFound by remember { mutableStateOf(false) }
    var torch by remember { mutableStateOf(false) }
    val focusRequester = remember { FocusRequester() }

    fun feedback() {
        if (soundEnabled) {
            val tone = android.media.ToneGenerator(android.media.AudioManager.STREAM_NOTIFICATION, 80)
            tone.startTone(android.media.ToneGenerator.TONE_PROP_BEEP, 120)
            android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ tone.release() }, 250)
        }
        if (vibrateEnabled) {
            val vibrator = context.getSystemService(android.os.Vibrator::class.java)
            if (vibrator?.hasVibrator() == true) {
                vibrator.vibrate(
                    android.os.VibrationEffect.createOneShot(
                        60,
                        android.os.VibrationEffect.DEFAULT_AMPLITUDE,
                    ),
                )
            }
        }
    }

    fun lookup(value: String) {
        scope.launch {
            val match = onLookup(value)
            result = match
            notFound = match == null
            if (match != null) feedback()
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = true),
    ) {
        Box(modifier = Modifier.fillMaxSize().background(colors.canvas)) {
            Column(
                modifier =
                    Modifier
                        .fillMaxSize()
                        .statusBarsPadding()
                        .verticalScroll(rememberScrollState())
                        .padding(16.dp),
            ) {
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            "Pindai barcode",
                            color = colors.ink,
                            fontFamily = PlusJakarta,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.ExtraBold,
                        )
                        Text(
                            "Arahkan kamera ke barcode atau ketik manual",
                            color = colors.inkMuted,
                            fontFamily = PlusJakarta,
                            fontSize = 14.sp,
                        )
                    }
                    IconButton(onClick = onDismiss) {
                        Icon(TokoIcons.Rounded.Close, contentDescription = "Tutup", tint = colors.inkMuted)
                    }
                }

                CameraScanner(
                    torch = torch,
                    onBarcode = { value ->
                        code = value
                        lookup(value)
                    },
                    paused = result != null,
                    modifier = Modifier.padding(top = 14.dp),
                )

                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SecondaryButton(
                        text = if (torch) "Matikan senter" else "Senter",
                        onClick = { torch = !torch },
                        modifier = Modifier.weight(1f),
                    )
                    SecondaryButton(
                        text = "Input manual",
                        onClick = { focusRequester.requestFocus() },
                        modifier = Modifier.weight(1f),
                    )
                }

                OutlinedTextField(
                    value = code,
                    onValueChange = {
                        code = it
                        result = null
                        notFound = false
                    },
                    modifier =
                        Modifier
                            .fillMaxWidth()
                            .padding(top = 12.dp)
                            .focusRequester(focusRequester),
                    label = { Text("Barcode / SKU", fontSize = 14.sp) },
                    placeholder = { Text("Ketik barcode atau SKU...", fontSize = 14.sp) },
                    singleLine = true,
                    leadingIcon = { Icon(TokoIcons.Rounded.Keyboard, contentDescription = null) },
                    shape = RoundedCornerShape(Dimens.radiusSm),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Text),
                    colors = tokoFieldColors(),
                )

                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    PrimaryButton(
                        text = "Cari produk",
                        onClick = { lookup(code) },
                        modifier = Modifier.weight(1f),
                    )
                    if (dev.hasino.tokojojo.stock.BuildConfig.DEBUG) {
                        SecondaryButton(
                            text = "Simulasi",
                            onClick = {
                                val random = products.randomOrNull()
                                if (random != null) {
                                    code = random.barcode
                                    lookup(random.barcode)
                                }
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                if (notFound) {
                    Text(
                        text = "Barcode tidak ditemukan. Coba kode lain atau pilih produk manual.",
                        color = colors.danger,
                        fontFamily = PlusJakarta,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(top = 12.dp),
                    )
                }

                val picked = result
                if (picked != null) {
                    val product = picked.product
                    dev.hasino.tokojojo.stock.ui.components.TokoCard(modifier = Modifier.padding(top = 14.dp)) {
                        Column(modifier = Modifier.padding(14.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                ProductAvatar(product.name)
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        product.name,
                                        color = colors.ink,
                                        fontFamily = PlusJakarta,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.Bold,
                                    )
                                    Text(
                                        "${product.sku} · ${picked.unit.name}",
                                        color = colors.inkMuted,
                                        fontFamily = IbmPlexMono,
                                        fontSize = 14.sp,
                                    )
                                }
                            }
                            Text(
                                "Stok gudang ${formatQuantity(product.warehouseStock)} ${product.baseUnit.name} · ${product.cost?.let(
                                    ::formatRupiah,
                                ) ?: "—"}",
                                color = colors.inkSecondary,
                                fontFamily = PlusJakarta,
                                fontSize = 14.sp,
                                modifier = Modifier.padding(top = 8.dp),
                            )
                            PrimaryButton(
                                text = "Gunakan ${picked.unit.name}",
                                onClick = { onProductPicked(picked) },
                                modifier = Modifier.padding(top = 12.dp),
                            )
                        }
                    }
                } else if (!notFound) {
                    EmptyState(
                        title = "Belum ada hasil",
                        body = "Arahkan kamera, masukkan kode, atau pilih produk manual.",
                    )
                }
            }
        }
    }
}
