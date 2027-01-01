package cn.wgylove.together.util

import android.os.Build
import cn.wgylove.together.BuildConfig

/**
 * 高德 SDK 可用性判断：
 *  - 没填 Key（local.properties 的 amap.api.key 为空）→ 地图显示占位面板、定位回退系统定位；
 *  - 高德 SDK 只带 arm 原生库（armeabi-v7a / arm64-v8a）→ x86_64 模拟器不可用，同样回退。
 */
object AmapSupport {
    val keyPresent: Boolean get() = BuildConfig.AMAP_KEY.isNotBlank()

    val abiSupported: Boolean
        get() = Build.SUPPORTED_ABIS.any { it == "arm64-v8a" || it == "armeabi-v7a" }

    val usable: Boolean get() = keyPresent && abiSupported
}
