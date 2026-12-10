import javax.inject.Inject
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.FileSystemOperations
import org.gradle.api.tasks.InputDirectory
import org.gradle.api.tasks.Internal
import org.gradle.api.tasks.Optional
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

abstract class SyncPhoneWebAssetsTask : DefaultTask() {
    @get:InputDirectory
    @get:Optional
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sourceDir: DirectoryProperty

    @get:Internal
    abstract val legacyAssetsDir: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val fileSystemOperations: FileSystemOperations

    @TaskAction
    fun syncAssets() {
        val legacyDir = legacyAssetsDir.orNull?.asFile
        if (legacyDir != null && legacyDir.isDirectory) {
            val stale = listOf("capacitor.config.json", "capacitor.plugins.json", "public/cordova.js")
                .filter { legacyDir.resolve(it).exists() }
            if (stale.isNotEmpty()) {
                throw GradleException(
                    "Stale Capacitor/Cordova files remain under ${legacyDir.path}: $stale. Remove app/src/main/assets before building.",
                )
            }
        }
        val src = sourceDir.orNull?.asFile
        val indexHtml = src?.resolve("index.html")
        val outRoot = outputDir.get().asFile
        if (src == null || !src.isDirectory || indexHtml == null || !indexHtml.isFile) {
            fileSystemOperations.delete { delete(outRoot) }
            throw GradleException(
                "Missing web-app/dist-phone/index.html. Run `npm run build:phone` in pamet first.",
            )
        }
        fileSystemOperations.sync {
            from(src)
            into(outRoot.resolve("web"))
        }
    }
}

val webDistDir = layout.projectDirectory.dir("../../../web-app/dist-phone")
val legacyAssetsDirProp = layout.projectDirectory.dir("src/main/assets")

android {
    namespace = "com.sivkit.pamet_phone"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.sivkit.pamet_phone"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlin {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }

    androidResources {
        ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!picasa.ini:!*~"
    }
}

androidComponents {
    onVariants { variant ->
        val taskName = "sync${variant.name.replaceFirstChar { it.uppercaseChar() }}PhoneWebAssets"
        val syncTask = tasks.register<SyncPhoneWebAssetsTask>(taskName) {
            description = "Syncs built web-app/dist-phone/ into generated Android assets/web/."
            legacyAssetsDir.set(legacyAssetsDirProp)
            if (webDistDir.asFile.isDirectory) {
                sourceDir.set(webDistDir)
            }
        }
        variant.sources.assets?.addGeneratedSourceDirectory(
            syncTask,
            SyncPhoneWebAssetsTask::outputDir,
        )
    }
}

dependencies {
    implementation(libs.sivkit.webview)
    implementation(libs.androidx.core.ktx)
}
