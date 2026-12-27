import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins { id("com.android.application") }

android {
    namespace = "dev.ziplogger.chat.sample"
    compileSdk = 37
    buildToolsVersion = "37.0.0"
    defaultConfig {
        applicationId = "dev.ziplogger.chat.sample"
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"
    }
    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        // The release build with the debug build's permission to talk to e2e/server.mjs, and its signature.
        create("minified") {
            initWith(getByName("release"))
            matchingFallbacks += "release"
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    sourceSets.getByName("minified") { manifest.srcFile("src/debug/AndroidManifest.xml"); res.directories.add("src/debug/res") }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    lint { informational += listOf("GradleDependency", "AndroidGradlePluginVersion", "NewerVersionAvailable") }
}

kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_11 } }

dependencies { implementation(project(":chat")) }
