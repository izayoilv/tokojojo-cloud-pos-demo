package dev.hasino.tokojojo.stock.ui.components

import android.Manifest
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.view.GestureDetector
import android.view.ScaleGestureDetector
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.camera2.interop.Camera2CameraInfo
import androidx.camera.camera2.interop.ExperimentalCamera2Interop
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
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
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import dev.hasino.tokojojo.stock.data.clampZoom
import dev.hasino.tokojojo.stock.data.isValidEan
import dev.hasino.tokojojo.stock.ui.icons.TokoIcons
import dev.hasino.tokojojo.stock.ui.theme.Dimens
import dev.hasino.tokojojo.stock.ui.theme.LocalTokoColors
import dev.hasino.tokojojo.stock.ui.theme.PlusJakarta
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import android.util.Size as AndroidSize

private class CameraHandle {
    var camera: Camera? = null
}

@androidx.annotation.OptIn(ExperimentalCamera2Interop::class)
private fun Camera.supportsAutoFocus(): Boolean =
    runCatching {
        Camera2CameraInfo
            .from(cameraInfo)
            .getCameraCharacteristic(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)
            ?.any { mode -> mode != CameraCharacteristics.CONTROL_AF_MODE_OFF } == true
    }.getOrDefault(false)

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
    paused: Boolean = false,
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
    val cameraHandle = remember { CameraHandle() }
    var zoomRatio by remember { mutableStateOf(1f) }
    var hasAutoFocus by remember { mutableStateOf(true) }
    val isPaused = rememberUpdatedState(paused)

    fun setZoom(target: Float) {
        val camera = cameraHandle.camera ?: return
        val state = camera.cameraInfo.zoomState.value ?: return
        val next = target.coerceIn(state.minZoomRatio, state.maxZoomRatio)
        camera.cameraControl.setZoomRatio(next)
        zoomRatio = next
    }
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
        val camera = camera ?: return@LaunchedEffect
        if (camera.cameraInfo.hasFlashUnit()) {
            camera.cameraControl.enableTorch(torch)
        }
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
                .setResolutionSelector(
                    ResolutionSelector
                        .Builder()
                        .setResolutionStrategy(
                            ResolutionStrategy(
                                AndroidSize(1280, 720),
                                ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER,
                            ),
                        ).build(),
                ).setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
        val scanner =
            BarcodeScanning.getClient(
                BarcodeScannerOptions
                    .Builder()
                    .setBarcodeFormats(
                        Barcode.FORMAT_EAN_13,
                        Barcode.FORMAT_EAN_8,
                        Barcode.FORMAT_UPC_A,
                        Barcode.FORMAT_UPC_E,
                    ).build(),
            )
        val executor = Executors.newSingleThreadExecutor()
        var lastValue: String? = null
        var candidateValue: String? = null
        var candidateCount = 0

        analysis.setAnalyzer(executor) { proxy ->
            if (isPaused.value) {
                proxy.close()
                return@setAnalyzer
            }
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

                    if (value.isEmpty() || !isValidEan(value)) {
                        candidateValue = null
                        candidateCount = 0
                    } else {
                        if (value == candidateValue) {
                            candidateCount += 1
                        } else {
                            candidateValue = value
                            candidateCount = 1
                        }

                        if (candidateCount >= 2 && value != lastValue) {
                            lastValue = value
                            previewView.post { onBarcode(value) }
                        }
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
            cameraHandle.camera = bound
            hasAutoFocus = bound.supportsAutoFocus()
            bound.cameraInfo.zoomState.value?.let { state ->
                val initial = 1f.coerceIn(state.minZoomRatio, state.maxZoomRatio)
                bound.cameraControl.setZoomRatio(initial)
                zoomRatio = initial
            }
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
            cameraHandle.camera = null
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
                .background(colors.cameraBackdrop)
                .semantics {
                    contentDescription =
                        "Pratinjau kamera. Arahkan barcode ke tengah kotak."
                },
        contentAlignment = Alignment.Center,
    ) {
        if (permissionGranted) {
            AndroidView(
                modifier = Modifier.fillMaxSize().clipToBounds(),
                factory = {
                    previewView.apply {
                        implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                        scaleType = PreviewView.ScaleType.FILL_CENTER

                        val scaleDetector =
                            ScaleGestureDetector(
                                context,
                                object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
                                    override fun onScale(detector: ScaleGestureDetector): Boolean {
                                        val camera = cameraHandle.camera ?: return false
                                        val state = camera.cameraInfo.zoomState.value ?: return false
                                        val next =
                                            clampZoom(
                                                state.zoomRatio,
                                                detector.scaleFactor,
                                                state.minZoomRatio,
                                                state.maxZoomRatio,
                                            )
                                        camera.cameraControl.setZoomRatio(next)
                                        zoomRatio = next
                                        return true
                                    }
                                },
                            )
                        val gestureDetector =
                            GestureDetector(
                                context,
                                object : GestureDetector.SimpleOnGestureListener() {
                                    override fun onDown(event: android.view.MotionEvent): Boolean = true

                                    override fun onSingleTapConfirmed(event: android.view.MotionEvent): Boolean {
                                        val camera = cameraHandle.camera ?: return false
                                        if (!camera.supportsAutoFocus()) return false
                                        val point =
                                            meteringPointFactory.createPoint(
                                                event.x,
                                                event.y,
                                            )
                                        camera.cameraControl.startFocusAndMetering(
                                            FocusMeteringAction
                                                .Builder(
                                                    point,
                                                    FocusMeteringAction.FLAG_AF or
                                                        FocusMeteringAction.FLAG_AE,
                                                ).setAutoCancelDuration(3, TimeUnit.SECONDS)
                                                .build(),
                                        )
                                        return true
                                    }

                                    override fun onDoubleTap(event: android.view.MotionEvent): Boolean {
                                        setZoom(1f)
                                        return true
                                    }
                                },
                            )
                        setOnTouchListener { _, event ->
                            scaleDetector.onTouchEvent(event)
                            gestureDetector.onTouchEvent(event)
                            true
                        }
                    }
                },
            )

            Box(Modifier.fillMaxSize()) {
                val frameWidthFraction = 0.78f
                val frameHeightFraction = 0.62f

                Canvas(Modifier.fillMaxSize()) {
                    val frameWidth = size.width * frameWidthFraction
                    val frameHeight = size.height * frameHeightFraction
                    val left = (size.width - frameWidth) / 2f
                    val top = (size.height - frameHeight) / 2f
                    val dim = Color.Black.copy(alpha = 0.35f)

                    drawRect(dim, Offset.Zero, Size(size.width, top))
                    drawRect(
                        dim,
                        Offset(0f, top + frameHeight),
                        Size(size.width, size.height - top - frameHeight),
                    )
                    drawRect(dim, Offset(0f, top), Size(left, frameHeight))
                    drawRect(
                        dim,
                        Offset(left + frameWidth, top),
                        Size(size.width - left - frameWidth, frameHeight),
                    )
                    drawRoundRect(
                        color = colors.accent.copy(alpha = 0.95f),
                        topLeft = Offset(left, top),
                        size = Size(frameWidth, frameHeight),
                        cornerRadius = CornerRadius(12.dp.toPx()),
                        style = Stroke(width = 2.dp.toPx()),
                    )
                }

                Text(
                    text = "Arahkan barcode memenuhi kotak",
                    color = Color.White,
                    fontFamily = PlusJakarta,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier =
                        Modifier
                            .align(Alignment.BottomCenter)
                            .padding(bottom = 10.dp)
                            .background(
                                Color.Black.copy(alpha = 0.55f),
                                RoundedCornerShape(999.dp),
                            ).padding(horizontal = 10.dp, vertical = 4.dp),
                )

                if (zoomRatio > 1.05f) {
                    Text(
                        text = String.format("%.1f×", zoomRatio),
                        color = Color.White,
                        fontFamily = PlusJakarta,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        modifier =
                            Modifier
                                .align(Alignment.TopEnd)
                                .padding(10.dp)
                                .background(
                                    Color.Black.copy(alpha = 0.55f),
                                    RoundedCornerShape(999.dp),
                                ).padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }

                if (!hasAutoFocus) {
                    Text(
                        text = "Fokus tetap — atur jarak barcode",
                        color = Color.White,
                        fontFamily = PlusJakarta,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier =
                            Modifier
                                .align(Alignment.TopStart)
                                .padding(10.dp)
                                .background(
                                    Color.Black.copy(alpha = 0.55f),
                                    RoundedCornerShape(999.dp),
                                ).padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }

                Row(
                    modifier =
                        Modifier
                            .align(Alignment.BottomStart)
                            .padding(start = 10.dp, bottom = 48.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (preset in listOf(1f, 2f, 3f)) {
                        val active = kotlin.math.abs(zoomRatio - preset) < 0.05f
                        Box(
                            modifier =
                                Modifier
                                    .height(40.dp)
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(
                                        if (active) {
                                            colors.accent
                                        } else {
                                            Color.Black.copy(alpha = 0.55f)
                                        },
                                    ).clickable { setZoom(preset) }
                                    .padding(horizontal = 10.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = "${preset.toInt()}×",
                                color = if (active) Color.Black else Color.White,
                                fontFamily = PlusJakarta,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Bold,
                            )
                        }
                    }
                }

                if (paused) {
                    Text(
                        text = "Barcode terbaca",
                        color = Color.White,
                        fontFamily = PlusJakarta,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        modifier =
                            Modifier
                                .align(Alignment.TopCenter)
                                .padding(top = 10.dp)
                                .background(
                                    colors.success.copy(alpha = 0.9f),
                                    RoundedCornerShape(999.dp),
                                ).padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                }
            }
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
