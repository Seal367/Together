package cn.wgylove.together.service

import android.annotation.SuppressLint
import android.content.Context
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.util.Log
import cn.wgylove.together.UserFix

/**
 * 系统定位回退（无高德 Key / x86 模拟器 / 高德定位失败时使用）。
 *
 * 0.2.0 起：**只用 GPS（LocationManager.GPS_PROVIDER），不用基站/WiFi 粗定位**（老板 2026-12-31 要求：
 * 「定位精度提升，要用手机的 GPS 定位而不是基站定位」）。
 *  - 只注册 GPS_PROVIDER（不再注册 NETWORK_PROVIDER）；无 GPS/被关 → 提示，不偷偷回退网络定位；
 *  - 精度 >150m 的 GPS 点忽略（等更好的点）；模拟位置拒绝（mock）；
 *  - 约 20 秒一次；无地址（address 为空；地址由高德源提供逆地理）。
 * 室内/地下/隧道可能收不到 GPS —— 属 GPS 固有特性；界面会提示「等待 GPS 定位」。
 */
class AndroidSource(
    private val ctx: Context,
    private val onError: (String) -> Unit = {},
    private val onFix: (UserFix) -> Unit,
) {
    private val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private var started = false

    private val listener = object : LocationListener {
        override fun onLocationChanged(location: Location) {
            emit(location)
        }

        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {
        }

        override fun onProviderEnabled(provider: String) {
        }

        override fun onProviderDisabled(provider: String) {
            // GPS 被关 → 提示；ShareService 自检会处理「系统定位关闭 → 自动暂停」（评审 D-3②/N3）
            val gpsOn = runCatching { lm.isProviderEnabled(LocationManager.GPS_PROVIDER) }.getOrDefault(false)
            if (!gpsOn) onError("定位被关掉了，打开手机定位再试")
        }
    }

    /** 是否已成功注册定位监听（供 ShareService 自检在系统定位恢复后重试，评审 N3）。 */
    fun isListening(): Boolean = started

    /** 模拟位置检测（评审 M13/R7）：系统定位回退源此前不检查 mock；高德源已 setMockEnable(false)。 */
    private fun isMock(location: Location): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            location.isMock
        } else {
            @Suppress("DEPRECATION")
            location.isFromMockProvider
        }

    private fun emit(location: Location) {
        // 拒绝模拟位置：不把伪造坐标上报给对方（用户协议禁止伪造位置；也避免第三方 mock 注入）
        if (isMock(location)) {
            Log.w(TAG, "mock location ignored (lat/lng not reported)")
            onError("检测到模拟位置，已忽略；请关闭模拟定位后再共享")
            return
        }
        val acc = if (location.hasAccuracy()) location.accuracy else null
        // 0.2.0：GPS 精度太差的点忽略（等更好的 GPS 点；不用网络/基站定位兜底）
        if (acc != null && acc > MAX_ACCURACY_M) {
            Log.d(TAG, "low-accuracy GPS fix ignored (${acc.toInt()} m)")
            return
        }
        val ts = if (location.time > 0L) location.time else System.currentTimeMillis()
        onFix(
            UserFix(
                lat = location.latitude,
                lng = location.longitude,
                accuracy = acc?.toInt(),
                address = "",
                ts = ts,
            ),
        )
    }

    @SuppressLint("MissingPermission")
    fun start() {
        if (started) return
        // 0.2.0：只用 GPS；GPS 关着 → 明确提示（不再用 NETWORK/基站兜底）
        val gpsEnabled = runCatching { lm.isProviderEnabled(LocationManager.GPS_PROVIDER) }.getOrDefault(false)
        if (!gpsEnabled) {
            onError("定位还没打开，打开手机定位再试")
            return
        }
        try {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 20_000L, 5f, listener, Looper.getMainLooper())
        } catch (t: Throwable) {
            Log.w(TAG, "requestLocationUpdates(GPS) failed: ${t.message}")
            onError("定位不可用，请检查手机定位开关与定位权限")
            return
        }
        // 只有真正注册成功才置 started（评审 N3：失败/无 provider 后可在系统定位恢复时重试）
        started = true
        // 先用最近一次 GPS 已知位置尽快出点（10 分钟内、精度可接受、非 mock；经 emit 统一过滤）
        try {
            val last = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER)
            if (last != null && System.currentTimeMillis() - last.time < 10 * 60 * 1000L) emit(last)
        } catch (_: Throwable) {
        }
    }

    fun stop() {
        if (!started) return
        started = false
        try {
            lm.removeUpdates(listener)
        } catch (_: Throwable) {
        }
    }

    companion object {
        private const val TAG = "TogetherLoc"
        private const val MAX_ACCURACY_M = 150f
    }
}
