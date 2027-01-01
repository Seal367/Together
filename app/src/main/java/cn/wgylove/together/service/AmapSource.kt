package cn.wgylove.together.service

import android.content.Context
import android.util.Log
import cn.wgylove.together.UserFix
import com.amap.api.location.AMapLocation
import com.amap.api.location.AMapLocationClient
import com.amap.api.location.AMapLocationClientOption
import com.amap.api.location.AMapLocationListener

/**
 * 高德定位（arm 设备 + 有 Key 时使用；隐私合规接口在创建 client 前调用）。
 * 连续定位，约 30 秒一次；带地址（逆地理）与精度。
 */
class AmapSource(
    private val ctx: Context,
    private val onFix: (UserFix) -> Unit,
    private val onFail: (String) -> Unit,
) {
    private var client: AMapLocationClient? = null
    private var errors = 0

    fun start() {
        try {
            // 高德 SDK 隐私合规：告知已展示隐私政策、用户已同意（只有用户在本 App 同意隐私政策后才会走到这里）
            AMapLocationClient.updatePrivacyShow(ctx, true, true)
            AMapLocationClient.updatePrivacyAgree(ctx, true)
            val c = AMapLocationClient(ctx.applicationContext)
            val opt = AMapLocationClientOption()
            opt.setLocationMode(AMapLocationClientOption.AMapLocationMode.Hight_Accuracy)
            opt.setInterval(30_000L)
            opt.setNeedAddress(true)
            opt.setOnceLocation(false)
            opt.setMockEnable(false)
            opt.setLocationCacheEnable(false)
            opt.setGpsFirst(true)
            opt.setHttpTimeOut(15_000L)
            c.setLocationOption(opt)
            c.setLocationListener(AMapLocationListener { loc -> handle(loc) })
            client = c
            c.startLocation()
        } catch (t: Throwable) {
            Log.w(TAG, "amap start failed: ${t.message}")
            onFail("高德定位启动失败")
        }
    }

    private fun handle(loc: AMapLocation?) {
        if (loc == null) return
        if (loc.errorCode != 0) {
            errors++
            Log.w(TAG, "amap error ${loc.errorCode}: ${loc.errorInfo}")
            if (errors >= 2) {
                onFail("高德定位失败（${loc.errorCode}）")
                stop()
            }
            return
        }
        errors = 0
        // 0.2.0：只用 GPS 定位（不用基站/WiFi 粗定位）。高德 locationType：1=GPS；2=前次定位；4=缓存；
        // 5=WiFi；6=基站；8=离线 —— 只接受 1（GPS），其它类型忽略并继续等高德 GPS 结果。
        if (loc.locationType != 1) {
            Log.d(TAG, "ignore non-GPS fix (type=${loc.locationType}, acc=${loc.accuracy})")
            return
        }
        // 评审 V4：与系统 GPS 源一致——精度 >150m 的 GPS 点忽略（城市峡谷/信号退化时等更好的点）
        if (loc.accuracy > MAX_ACCURACY_M) {
            Log.d(TAG, "ignore low-accuracy amap GPS fix (acc=${loc.accuracy.toInt()} m)")
            return
        }
        val ts = if (loc.time > 0L) loc.time else System.currentTimeMillis()
        onFix(
            UserFix(
                lat = loc.latitude,
                lng = loc.longitude,
                accuracy = loc.accuracy.toInt(),
                address = loc.address ?: "",
                ts = ts,
            ),
        )
    }

    fun stop() {
        try {
            client?.stopLocation()
            client?.onDestroy()
        } catch (_: Throwable) {
        }
        client = null
    }

    companion object {
        private const val TAG = "TogetherAmap"
        private const val MAX_ACCURACY_M = 150f
    }
}
