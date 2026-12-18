import org.gradle.api.DefaultTask
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.tasks.InputDirectory
import org.gradle.api.tasks.TaskAction
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.net.URI
import java.util.zip.ZipFile

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.apollo)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.metro)
    alias(libs.plugins.ksp)
}

fun validatedDebugApiBaseUrl(): String {
    val value =
        providers
            .gradleProperty("TOKOJOJO_DEBUG_API_BASE_URL")
            .orNull
            ?.trim()
            .orEmpty()
    if (value.isEmpty()) {
        throw GradleException(
            "TOKOJOJO_DEBUG_API_BASE_URL must not be blank; omit it for the emulator default.",
        )
    }
    val uri =
        runCatching { URI(value) }.getOrNull()
            ?: throw GradleException("TOKOJOJO_DEBUG_API_BASE_URL must be a valid URL.")
    if (uri.scheme !in setOf("http", "https") ||
        uri.host.isNullOrBlank() ||
        uri.userInfo != null ||
        uri.query != null ||
        uri.fragment != null
    ) {
        throw GradleException(
            "TOKOJOJO_DEBUG_API_BASE_URL must be a plain http(s):// host URL without " +
                "credentials, query, or fragment.",
        )
    }
    return value.trimEnd('/')
}

fun validatedReleaseApiBaseUrl(): String {
    val value =
        providers
            .gradleProperty("TOKOJOJO_API_BASE_URL")
            .orNull
            ?.trim()
            .orEmpty()
    if (value.isEmpty()) {
        throw GradleException(
            "TOKOJOJO_API_BASE_URL is required for release builds. " +
                "Pass -PTOKOJOJO_API_BASE_URL=https://your-api-host.",
        )
    }
    val uri =
        runCatching { URI(value) }.getOrNull()
            ?: throw GradleException("TOKOJOJO_API_BASE_URL must be a valid URL.")
    if (uri.scheme != "https" ||
        uri.host.isNullOrBlank() ||
        uri.userInfo != null ||
        uri.query != null ||
        uri.fragment != null ||
        value.contains("api.tokojojo.example")
    ) {
        throw GradleException(
            "TOKOJOJO_API_BASE_URL must be a plain https:// host URL without " +
                "credentials, query, fragment, or the example placeholder.",
        )
    }
    return value.trimEnd('/')
}

val releaseApiBaseUrl =
    if (providers.gradleProperty("TOKOJOJO_API_BASE_URL").isPresent) {
        validatedReleaseApiBaseUrl()
    } else {
        "https://api.tokojojo.example"
    }

val debugApiBaseUrl =
    if (providers.gradleProperty("TOKOJOJO_DEBUG_API_BASE_URL").isPresent) {
        validatedDebugApiBaseUrl()
    } else {
        "http://10.0.2.2:3000"
    }

fun signingValue(name: String): String? =
    providers
        .gradleProperty(name)
        .orNull
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: providers
            .environmentVariable(name)
            .orNull
            ?.trim()
            ?.takeIf { it.isNotEmpty() }

val releaseSigning =
    mapOf(
        "path" to signingValue("TOKOJOJO_ANDROID_KEYSTORE_PATH"),
        "storePassword" to signingValue("TOKOJOJO_ANDROID_KEYSTORE_PASSWORD"),
        "alias" to signingValue("TOKOJOJO_ANDROID_KEY_ALIAS"),
        "keyPassword" to signingValue("TOKOJOJO_ANDROID_KEY_PASSWORD"),
    )
val releaseSigningConfigured = releaseSigning.values.any { it != null }
if (releaseSigningConfigured && releaseSigning.values.any { it == null }) {
    throw GradleException(
        "Release signing requires all four TOKOJOJO_ANDROID_KEYSTORE_PATH, " +
            "TOKOJOJO_ANDROID_KEYSTORE_PASSWORD, TOKOJOJO_ANDROID_KEY_ALIAS, " +
            "and TOKOJOJO_ANDROID_KEY_PASSWORD properties or environment variables.",
    )
}

gradle.taskGraph.whenReady {
    if (hasTask(":app:generateReleaseBuildConfig")) {
        validatedReleaseApiBaseUrl()
    }
}

ksp {
    arg("room.schemaLocation", "$projectDir/schemas")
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
        versionCode = 2
        versionName = "0.1.0-beta.1"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField(
            "String",
            "API_BASE_URL",
            "\"https://api.tokojojo.example\"",
        )
    }

    signingConfigs {
        if (releaseSigningConfigured) {
            create("release") {
                storeFile = file(releaseSigning.getValue("path")!!)
                storePassword = releaseSigning.getValue("storePassword")
                keyAlias = releaseSigning.getValue("alias")
                keyPassword = releaseSigning.getValue("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            buildConfigField(
                "String",
                "API_BASE_URL",
                "\"$debugApiBaseUrl\"",
            )
        }
        release {
            signingConfig = signingConfigs.findByName("release")
            buildConfigField(
                "String",
                "API_BASE_URL",
                "\"$releaseApiBaseUrl\"",
            )
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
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

    sourceSets.getByName("androidTest").assets.srcDir("$projectDir/schemas")
}

apollo {
    service("api") {
        packageName.set("dev.hasino.tokojojo.stock.graphql")
        schemaFile.set(rootProject.file("../../packages/graphql/schema.graphql"))
        srcDir(rootProject.file("../../packages/graphql/operations/android"))
        mapScalar("DateTime", "kotlin.String")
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
    implementation(libs.apollo.runtime)
    implementation(libs.room.runtime)
    implementation(libs.room.ktx)
    implementation(libs.bouncycastle)
    implementation(libs.paseto)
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
    ksp(libs.room.compiler)
    implementation(libs.metro.runtime)
    implementation(libs.mlkit.barcode)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.view)
    debugImplementation(libs.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.bouncycastle)
    testImplementation(libs.turbine)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.apollo.mockserver)

    androidTestImplementation(libs.androidx.test.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.room.testing)
    androidTestImplementation(libs.paseto)
    androidTestImplementation(libs.bouncycastle)
}

abstract class VerifyReleaseDemoStrings : DefaultTask() {
    @get:InputDirectory
    abstract val apkDirectory: DirectoryProperty

    @TaskAction
    fun verify() {
        val apks =
            apkDirectory
                .get()
                .asFile
                .listFiles { file -> file.extension == "apk" }
                .orEmpty()
        check(apks.isNotEmpty()) { "No release APK found in outputs/apk/release" }

        val forbidden =
            listOf(
                "tokojojo123",
                "Akun demo",
                "Isi demo",
                "Setujui perangkat",
                "Mode demo",
                "Simulasi",
                "gudang / tokojojo123",
                "admin / tokojojo123",
                "owner / tokojojo123",
            )
        val found = mutableListOf<String>()
        for (apk in apks) {
            ZipFile(apk).use { zip ->
                zip.entries().asSequence().filterNot { it.isDirectory }.forEach { entry ->
                    val bytes = zip.getInputStream(entry).readBytes()
                    val latin1 = bytes.toString(Charsets.ISO_8859_1)
                    val utf16 = bytes.toString(Charsets.UTF_16LE)
                    for (needle in forbidden) {
                        if (latin1.contains(needle) || utf16.contains(needle)) {
                            found += "${apk.name}:${entry.name}: $needle"
                        }
                    }
                }
            }
        }
        check(found.isEmpty()) { "Demo strings found in release APK: $found" }
    }
}

tasks.register<VerifyReleaseDemoStrings>("verifyReleaseDemoStrings") {
    dependsOn("assembleRelease")
    apkDirectory.set(layout.buildDirectory.dir("outputs/apk/release"))
}
