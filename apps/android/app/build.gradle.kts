import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.metro)
}

android {
    namespace = "dev.hasino.tokojojo.stock"
    compileSdk =
        libs.versions.androidCompileSdk
            .get()
            .toInt()
    compileSdkMinor =
        libs.versions.androidCompileSdkMinor
            .get()
            .toInt()
    buildToolsVersion = libs.versions.androidBuildTools.get()

    defaultConfig {
        applicationId = "dev.hasino.tokojojo.stock"
        minSdk =
            libs.versions.androidMinSdk
                .get()
                .toInt()
        targetSdk =
            libs.versions.androidTargetSdk
                .get()
                .toInt()
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(25))
    }
}

kotlin {
    jvmToolchain(25)
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(libs.core.ktx)
    implementation(libs.activity.compose)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.navigation3.runtime)
    implementation(libs.navigation3.ui)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.coroutines.android)
    implementation(libs.metro.runtime)
    implementation(libs.mlkit.barcode)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.view)
    debugImplementation(libs.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.paseto)
    testImplementation(libs.bouncycastle)
    testImplementation(libs.turbine)
    testImplementation(libs.kotlinx.coroutines.test)

    androidTestImplementation(libs.androidx.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.paseto)
    androidTestImplementation(libs.bouncycastle)
}

tasks.register("verifyReleaseDemoStrings") {
    dependsOn("assembleRelease")
    notCompatibleWithConfigurationCache("Reads the generated release APK")
    doLast {
        val apk =
            layout.buildDirectory
                .file("outputs/apk/release/app-release-unsigned.apk")
                .get()
                .asFile
        check(apk.exists()) { "Release APK not found: ${apk.path}" }

        val bytes =
            zipTree(apk)
                .matching { include("classes*.dex") }
                .files
                .fold(ByteArray(0)) { acc, file -> acc + file.readBytes() }
        val text = bytes.toString(Charsets.ISO_8859_1)
        val forbidden =
            listOf(
                "tokojojo123",
                "Akun demo",
                "Isi demo",
                "Setujui perangkat",
                "Simulasi",
                "gudang / tokojojo123",
            )
        val found = forbidden.filter { text.contains(it) }
        check(found.isEmpty()) { "Demo strings found in release APK: $found" }
    }
}
