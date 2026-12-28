import org.jetbrains.kotlin.gradle.dsl.ExplicitApiMode
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    id("com.android.library")
    `maven-publish`
    signing
}

group = "dev.ziplogger"
version = "0.1.0"

android {
    namespace = "dev.ziplogger.chat"
    resourcePrefix = "ziplogger"
    compileSdk = 37
    buildToolsVersion = "37.0.0"
    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
        // What an app has to compile against. Without this it is our own compileSdk; the newest thing in here is of API 33.
        aarMetadata { minCompileSdk = 34 }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    lint {
        abortOnError = true
        warningsAsErrors = true
        // A newer version of something somewhere is news, and not a fault of this code.
        informational += listOf("GradleDependency", "AndroidGradlePluginVersion", "NewerVersionAvailable")
    }
    testOptions {
        targetSdk = 36
        // For NullsTest: Android's own classes do nothing there instead of throwing.
        unitTests.isReturnDefaultValues = true
    }
    publishing { singleVariant("release") { withSourcesJar(); withJavadocJar() } }
}

kotlin {
    explicitApi = ExplicitApiMode.Strict
    // An app with an older Kotlin than this build has can still read the library.
    coreLibrariesVersion = "2.1.21"
    compilerOptions {
        jvmTarget = JvmTarget.JVM_11
        languageVersion = KotlinVersion.KOTLIN_2_1
        apiVersion = KotlinVersion.KOTLIN_2_1
        allWarningsAsErrors = true
        // Kotlin would throw into the app when Java gives a null, before anything here can catch it. See orNull().
        freeCompilerArgs.add("-Xno-param-assertions")
    }
}

dependencies {
    // Only for the tests on the JVM: Android has org.json itself.
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}

publishing {
    publications {
        register<MavenPublication>("release") {
            artifactId = "ziplogger-chat-android"
            afterEvaluate { from(components["release"]) }
            pom {
                name = "ziplogger-chat-android"
                description = "ZipLogger Engage's two-way chat in an Android app: with Android's own controls, or with the panel of the browser SDK. No dependencies except Kotlin's standard library."
                url = "https://ziplogger.ai"
                licenses {
                    license {
                        name = "MIT License"
                        url = "https://github.com/ziploggerhq/ZipLogger_Client/blob/main/LICENSE"
                        distribution = "repo"
                    }
                }
                developers {
                    developer {
                        id = "ziplogger"
                        name = "ZipLogger"
                        url = "https://ziplogger.ai"
                    }
                }
                scm {
                    connection = "scm:git:https://github.com/ziploggerhq/ZipLogger_Client.git"
                    developerConnection = "scm:git:ssh://git@github.com/ziploggerhq/ZipLogger_Client.git"
                    url = "https://github.com/ziploggerhq/ZipLogger_Client"
                }
            }
        }
    }
    // Nothing leaves this machine: a folder to look at, and what centralBundle packs.
    repositories { maven { name = "check"; url = uri(layout.buildDirectory.dir("repository")) } }
}

// Maven Central takes only signed files. Without a key, which is everywhere but in .github/workflows/publish.yml, nothing is signed.
signing {
    val key = providers.environmentVariable("MAVEN_GPG_KEY").orNull
    if (!key.isNullOrBlank()) {
        useInMemoryPgpKeys(key, providers.environmentVariable("MAVEN_GPG_PASSPHRASE").orNull ?: "")
        sign(publishing.publications["release"])
    }
}

val emptyRepository = tasks.register<Delete>("emptyRepository") { delete(layout.buildDirectory.dir("repository")) }
tasks.withType<PublishToMavenRepository>().configureEach { dependsOn(emptyRepository) }

// The file that Maven Central's portal takes: build/central/ziplogger-chat-android-<version>.zip. It uploads nothing.
tasks.register<Zip>("centralBundle") {
    dependsOn("publishReleasePublicationToCheckRepository")
    from(layout.buildDirectory.dir("repository"))
    // Central makes the metadata itself, and wants no checksums of signatures.
    exclude("**/maven-metadata*", "**/*.asc.*")
    archiveFileName = "ziplogger-chat-android-$version.zip"
    destinationDirectory = layout.buildDirectory.dir("central")
}
