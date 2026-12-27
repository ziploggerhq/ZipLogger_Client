import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// The eyes of e2e/run.mjs on the emulator. `uiautomator dump` starts and ends an accessibility service at every look, and a web view
// that sees services come and go stops showing what is in it. This one stays, as a screen reader does.
plugins { id("com.android.application") }

android {
    namespace = "dev.ziplogger.chat.reader"
    compileSdk = 37
    buildToolsVersion = "37.0.0"
    defaultConfig {
        applicationId = "dev.ziplogger.chat.reader"
        minSdk = 33
        targetSdk = 36
        versionCode = 1
        versionName = "1"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
}

kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_11 } }
