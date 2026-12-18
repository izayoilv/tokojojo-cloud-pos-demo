# ML Kit discovers ComponentRegistrar implementations by name from manifest
# meta-data (MlKitComponentDiscoveryService) and instantiates them reflectively.
# firebase-components:16.1.0 only keeps the class, so R8 strips the no-arg
# constructor in optimized release builds. Without it ML Kit fails to register
# its barcode scanner components and BarcodeScanning.getClient() crashes with a
# NullPointerException when the scanner screen opens.
-keep class * implements com.google.firebase.components.ComponentRegistrar {
    <init>();
}
