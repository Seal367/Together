import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.Properties

// 在一起（Together）Android App（cn.wgylove.together / 0.3.0 → 0.4.0 本地视觉升级测试版）—— 应用模块构建脚本。
// 0.4.0 = 0.3.0 + 方向 A「朝夕」UI/UX 视觉升级（设计系统/地图首页/详情面板/统一二级屏）；本地测试版，不发布、不部署。
// 0.3.0 = 0.2.2 + 强制手机号验证码登录（账号/退出/注销）+ 旧 token 绑定迁移 + 界面/文案重构（去 AI 味、无 emoji 图标、主界面技术词=0）。
// 0.2.x = 高德地图/Key/mock 拒绝 + 应用内更新 + GPS-only + 后台定时更新 + 服务端行程推断（规则+统计）。
// 签名：**release** 用 keystore/together-release.jks（安全码 SHA1 见 README；高德 Key 绑这个）；
//       **debug** 用 AGP 默认 debug 签名（独立证书；仅本地联调/占位地图，严禁分发；真机/高德验证用 release 包）。
// 高德：SDK 由 tools/setup-amap.mjs 拆成 app/libs/*.jar（类）+ src/main/jniLibs（.so）+ src/main/assets；
//       Key 来自 local.properties 的 amap.api.key（缺省为空 → 地图占位、定位回退系统定位）。
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val localProps = Properties().apply {
    val f = rootProject.file("local.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val amapKey = (localProps.getProperty("amap.api.key") ?: "").trim()
// 联调可用 -PapiBase=http://127.0.0.1:3101/api（配 adb reverse tcp:3101 tcp:3101）；默认走线上 HTTPS。
val apiBase = (findProperty("apiBase") as String?)?.takeIf { it.isNotBlank() } ?: "https://wgylove.cn/together/api"

// 地图预览：仅 x86 模拟器/无高德时用于视觉验收的「插画预览地图」（模拟器无法加载高德 arm .so）。
// debug 默认 true（可用 -PmapPreview=false 关，用于验收地图失败态）；release 恒 false（真机走高德；不可用→地图暂时不可用）。
// 预览态带「地图预览 · 仅示意，非真实地图」徽标，不伪造真实地图/定位；真机高德出图仍未真机验证。
val mapPreview = (findProperty("mapPreview") as String?)?.toBoolean() ?: true

val keystoreDir = rootProject.file("keystore")
val keystoreProps = Properties().apply {
    val f = File(keystoreDir, "keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val hasKeystore = File(keystoreDir, "keystore.properties").exists()

android {
    namespace = "cn.wgylove.together"
    compileSdk = 36

    defaultConfig {
        applicationId = "cn.wgylove.together"
        minSdk = 26
        targetSdk = 34
        versionCode = 11
        versionName = "0.4.2"
        vectorDrawables { useSupportLibrary = true }
        manifestPlaceholders["amapApiKey"] = amapKey
        buildConfigField("String", "AMAP_KEY", "\"$amapKey\"")
        buildConfigField("String", "API_BASE", "\"$apiBase\"")
    }

    signingConfigs {
        if (hasKeystore) {
            create("release") {
                storeFile = File(keystoreDir, keystoreProps.getProperty("storeFile", "together-release.jks"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias", "together")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            buildConfigField("boolean", "MAP_PREVIEW", mapPreview.toString())
            // 评审 M8：debug 用独立 debug 签名（AGP 自动生成 debug keystore），不再复用发布签名；
            // debug 包可调试、允许明文（仅本地 adb reverse 联调），严禁分发。真机/高德验证一律用 release 包。
            // 0.4.0 视觉验收：debug 默认启用插画预览地图（MAP_PREVIEW），仅用于模拟器/无高德时对照设计稿。
        }
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            buildConfigField("boolean", "MAP_PREVIEW", "false")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (hasKeystore) signingConfig = signingConfigs.getByName("release")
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

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
            excludes += "/META-INF/DEPENDENCIES"
        }
        // 高德 SDK 需要解压 .so（等价 extractNativeLibs=true）
        jniLibs { useLegacyPackaging = true }
    }

    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2025.07.00")
    implementation(composeBom)

    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")

    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.0")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    // 0.2.0：关闭 App 后后台定时更新位置（WorkManager 周期任务；系统调度，不常驻前台）
    implementation("androidx.work:work-runtime-ktx:2.10.0")

    // 高德 SDK（地图 + 定位 + 搜索合包；类在 jar，.so/assets 已拆到 src/main）
    implementation(files("libs/amap-3dmap-location-search-11.3.300_loc11.3.300_sea9.8.1.jar"))

    debugImplementation("androidx.compose.ui:ui-tooling")
}
