// 在一起（Together）Android App —— 根构建脚本（Kotlin + Jetpack Compose）
// 版本组合沿用 DSH Guard：Gradle 8.14 + AGP 8.11.1 + Kotlin 2.2.20（均已缓存/可用）。
plugins {
    id("com.android.application") version "8.11.1" apply false
    id("org.jetbrains.kotlin.android") version "2.2.20" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.20" apply false
}
