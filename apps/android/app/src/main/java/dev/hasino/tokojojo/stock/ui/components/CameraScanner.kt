package dev.hasino.tokojojo.stock.ui.components

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.common.InputImage
import dev.hasino.tokojojo.stock.ui.icons.TokoIcons
import dev.hasino.tokojojo.stock.ui.theme.Dimens
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

private enum class CameraAvailability {
    REQUESTING,
    READY,
    DENIED,
    UNAVAILABLE,
}

@androidx.annotation.OptIn(androidx.camera.core.ExperimentalGetImage::class)
@Composable
fun CameraScanner(
    torch: Boolean,
    onBarcode: (String) -> Unit,
    modifier: Modifier = Modifier,
    onStatus: (String?) -> Unit = {},
) {
    val context = LocalContext.current
    val colors = LocalTokoColors.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var permissionGranted by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED,
        )
    }
    var availability by remember {
        mutableStateOf(
            if (permissionGranted) CameraAvailability.READY else CameraAvailability.REQUESTING,
        )
    }
    val previewView =
        remember(context) {
            PreviewView(context).apply {
                implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                scaleType = PreviewView.ScaleType.FILL_CENTER
            }
        }
    var camera by remember { mutableStateOf<Camera?>(null) }
    val launcher =
        rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            permissionGranted = granted
            availability = if (granted) CameraAvailability.READY else CameraAvailability.DENIED
            onStatus(if (granted) null else "Izin kamera ditolak. Masukkan barcode secara manual.")
        }

    LaunchedEffect(Unit) {
        if (!permissionGranted) launcher.launch(Manifest.permission.CAMERA)
    }

    LaunchedEffect(camera, torch) {
        camera?.cameraControl?.enableTorch(torch)
    }

    LaunchedEffect(previewView, permissionGranted, lifecycleOwner) {
        if (!permissionGranted) return@LaunchedEffect

        val provider =
            try {
                ProcessCameraProvider
                    .getInstance(context)
                    .await(ContextCompat.getMainExecutor(context))
            } catch (error: kotlinx.coroutines.CancellationException) {
                throw error
            } catch (error: Exception) {
                android.util.Log.w("CameraScanner", "Camera provider unavailable", error)
                availability = CameraAvailability.UNAVAILABLE
                onStatus("Kamera tidak tersedia. Masukkan barcode secara manual.")
                return@LaunchedEffect
            }

        val analysis =
            ImageAnalysis
                .Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
        val scanner = BarcodeScanning.getClient()
        val executor = Executors.newSingleThreadExecutor()
        var lastValue: String? = null

        analysis.setAnalyzer(executor) { proxy ->
            val mediaImage = proxy.image
            if (mediaImage == null) {
                proxy.close()
                return@setAnalyzer
            }

            val image = InputImage.fromMediaImage(mediaImage, proxy.imageInfo.rotationDegrees)
            scanner
                .process(image)
                .addOnSuccessListener { barcodes ->
                    val value =
                        barcodes
                            .firstOrNull()
                            ?.rawValue
                            ?.trim()
                            .orEmpty()
                    if (value.isNotEmpty() && value != lastValue) {
                        lastValue = value
                        previewView.post { onBarcode(value) }
                    }
                }.addOnCompleteListener {
                    proxy.close()
                }
        }

        try {
            provider.unbindAll()
            val preview =
                Preview.Builder().build().also {
                    it.surfaceProvider = previewView.surfaceProvider
                }
            val bound =
                provider.bindToLifecycle(
                    lifecycleOwner,
                    CameraSelector.DEFAULT_BACK_CAMERA,
                    preview,
                    analysis,
                )
            camera = bound
            availability = CameraAvailability.READY
            onStatus(null)
        } catch (error: Exception) {
            if (error is kotlinx.coroutines.CancellationException) throw error
            android.util.Log.w("CameraScanner", "Camera bind failed", error)
            analysis.clearAnalyzer()
            executor.shutdown()
            scanner.close()
            availability = CameraAvailability.UNAVAILABLE
            onStatus("Kamera tidak tersedia. Masukkan barcode secara manual.")
            return@LaunchedEffect
        }

        try {
            awaitCancellation()
        } finally {
            camera = null
            provider.unbindAll()
            analysis.clearAnalyzer()
            executor.shutdown()
            scanner.close()
        }
    }

    Box(
        modifier =
            modifier
                .fillMaxWidth()
                .height(210.dp)
                .clip(RoundedCornerShape(Dimens.radiusMd))
                .background(colors.cameraBackdrop),
        contentAlignment = Alignment.Center,
    ) {
        if (permissionGranted) {
            AndroidView(
                modifier = Modifier.fillMaxSize().clipToBounds(),
                factory = { previewView },
            )
        }

        if (availability != CameraAvailability.READY && camera == null) {
            Column(
                modifier = Modifier.padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    TokoIcons.Rounded.CameraAlt,
                    contentDescription = null,
                    tint = colors.onCamera,
                    modifier = Modifier.height(36.dp),
                )
                Text(
                    text =
                        when (availability) {
                            CameraAvailability.REQUESTING -> "Meminta izin kamera…"
                            CameraAvailability.DENIED -> "Izin kamera ditolak. Masukkan barcode secara manual."
                            CameraAvailability.UNAVAILABLE -> "Kamera tidak tersedia. Masukkan barcode secara manual."
                            CameraAvailability.READY -> ""
                        },
                    color = colors.onCamera,
                    fontFamily = PlusJakarta,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                if (availability == CameraAvailability.DENIED) {
                    SecondaryButton(
                        text = "Minta izin",
                        onClick = { launcher.launch(Manifest.permission.CAMERA) },
                    )
                }
            }
        }
    }
}

private suspend fun <T> com.google.common.util.concurrent.ListenableFuture<T>.await(executor: java.util.concurrent.Executor): T =
    suspendCancellableCoroutine { continuation ->
        addListener(
            {
                try {
                    continuation.resume(get())
                } catch (error: Exception) {
                    continuation.resumeWithException(error)
                }
            },
            executor,
        )
    }
