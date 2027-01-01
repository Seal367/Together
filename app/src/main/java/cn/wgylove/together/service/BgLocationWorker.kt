package cn.wgylove.together.service

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import cn.wgylove.together.Api
import cn.wgylove.together.ApiError
import cn.wgylove.together.AppState
import cn.wgylove.together.Prefs
import cn.wgylove.together.UserFix
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

/**
 * 0.2.0：关闭 App 后按设定间隔（默认 6 小时；可选 4/6/12/24；可关）取一次 **GPS** 定位并上报。
 *
 * 规则（老板 2026-12-31 要求 + 隐私约束）：
 *  - 只在「共享开关=开」+「后台更新=开」+ 有精确位置权限 + 有「始终允许」后台定位权限 时才运行；
 *    权限不够就什么也不做（不偷偷定位）；
 *  - **只接受 GPS**（GPS_PROVIDER；mock / 精度 >150m 忽略）；不做基站/WiFi 粗定位；
 *  - 不常驻前台、不启动前台服务：由 WorkManager 系统定时任务触发（Doze/厂商省电可能延后）；
 *  - 失败（网络/超时）→ Result.retry()；401 → 清配对并返回 success；
 *  - 上报走与前台相同的 POST /location（只存最新位置；AI 分析窗口仅内存）。
 */
class BgLocationWorker(private val ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        Prefs.init(ctx)
        // F-2（safety 0.2.0 复核）：没有当前版本（2027-01-01）的隐私同意 → 什么也不做。
        // 防旧版（0.1.2/0.2.2，sharingOn=true）升级到 0.3.0 后、用户还没重新同意前被后台任务上报。
        // 0.3.0 升级迁移后旧 token 在 legacyToken、token 为空 → 登录前也不会后台定位/上报。
        if (!Prefs.consent) {
            Log.i(TAG, "bg update skipped: no current consent")
            return Result.success()
        }
        val token = Prefs.token ?: return Result.success()
        if (!Prefs.sharingOn || !Prefs.bgUpdateOn) return Result.success()
        if (!hasFineLocation(ctx) || !hasBackgroundLocation(ctx) || ShareService.blockedReason(ctx) != null) {
            Log.i(TAG, "bg update skipped: missing location permission (fine/background)")
            return Result.success()
        }
        val fix = withTimeoutOrNull(90_000L) { getGpsFix(ctx) } ?: run {
            Log.i(TAG, "bg update: no GPS fix within 90s (skipped)")
            return Result.success()
        }
        // A user may pause, sign out or revoke permissions during the GPS wait.
        if (isStopped || Prefs.token != token || !Prefs.consent || !Prefs.sharingOn ||
            !Prefs.bgUpdateOn || !hasFineLocation(ctx) || !hasBackgroundLocation(ctx) ||
            ShareService.blockedReason(ctx) != null) return Result.success()
        return try {
            Api.postLocation(token, fix)
            Log.i(TAG, "bg update: reported GPS fix acc=${fix.accuracy}")
            Result.success()
        } catch (e: ApiError) {
            if (e.status == 401) {
                // 评审 V3 + 0.3.0：会话失效 / token 被撤销 → 清本地登录态与配对缓存 + 停前台共享服务/通知
                // （否则通知可能残留到用户手动处理；UI 轮询到 401 会回登录页）。
                // G3（reviewer 0.2.1 复核）：只清「本次上报所用 token 仍有效」的登录态；
                // 若 GPS 等待/上报期间 token 已被轮换/换了新账号，旧 token 的 401 不能误清新登录态。
                if (Prefs.token == token) {
                    Log.i(TAG, "bg update: 401 -> clear session & stop sharing")
                    Prefs.clearSession()
                    runCatching { ShareService.stop(ctx) }
                    AppState.myFix.value = null
                } else {
                    Log.i(TAG, "bg update: 401 for a stale token -> ignore")
                }
                Result.success()
            } else if (e.status == 409 || e.code == "not_paired") {
                // 对方已解除配对（账号仍在，token 仍有效）：清配对缓存 + 停共享；UI 轮询到 paired:false 进配对页
                if (Prefs.token == token) {
                    Log.i(TAG, "bg update: not paired -> clear pairing & stop sharing")
                    Prefs.clearPairing()
                    runCatching { ShareService.stop(ctx) }
                    AppState.myFix.value = null
                }
                Result.success()
            } else {
                Log.w(TAG, "bg update failed: ${e.message}")
                Result.retry()
            }
        } catch (e: Exception) {
            Log.w(TAG, "bg update failed: ${e.message}")
            Result.retry()
        }
    }

    companion object {
        private const val TAG = "TogetherBg"
        const val WORK_NAME = "together-bg-location"
        private const val MAX_ACCURACY_M = 150f

        /** 按当前设置安排/取消后台更新任务（App 启动、设置变化时调用；默认开、6 小时）。 */
        fun schedule(ctx: Context) {
            Prefs.init(ctx)
            val wm = WorkManager.getInstance(ctx)
            // F-2：未同意当前版本隐私政策 → 不安排后台任务（同意后再 schedule；见 TogetherRoot onAgree）
            if (!Prefs.consent || !Prefs.bgUpdateOn) {
                wm.cancelUniqueWork(WORK_NAME)
                return
            }
            val hours = Prefs.bgUpdateHours.toLong()
            val req = PeriodicWorkRequestBuilder<BgLocationWorker>(hours, TimeUnit.HOURS)
                .setConstraints(Constraints.Builder().setRequiresBatteryNotLow(false).build())
                .build()
            wm.enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.UPDATE, req)
        }

        fun hasFineLocation(ctx: Context): Boolean =
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

        /** Android 10+ 需要「始终允许」后台定位；Android 8/9 有精确位置即可在后台取。 */
        fun hasBackgroundLocation(ctx: Context): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return hasFineLocation(ctx)
            return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED
        }

        private fun isMock(l: Location): Boolean =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) l.isMock else @Suppress("DEPRECATION") l.isFromMockProvider

        /** 取一次 GPS 定位（最多等 ~90s；只用 GPS provider；mock/低精度忽略）。 */
        private suspend fun getGpsFix(ctx: Context): UserFix? = suspendCancellableCoroutine { cont ->
            val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            if (lm == null) {
                cont.resume(null)
                return@suspendCancellableCoroutine
            }
            val gpsOn = runCatching { lm.isProviderEnabled(LocationManager.GPS_PROVIDER) }.getOrDefault(false)
            if (!gpsOn) {
                cont.resume(null)
                return@suspendCancellableCoroutine
            }
            val handler = Handler(Looper.getMainLooper())
            var done = false
            var registered: LocationListener? = null
            fun finish(fix: UserFix?) {
                if (done) return
                done = true
                handler.removeCallbacksAndMessages(null)
                registered?.let { r -> runCatching { lm.removeUpdates(r) } }
                if (cont.isActive) cont.resume(fix)
            }
            val listener = object : LocationListener {
                override fun onLocationChanged(location: Location) {
                    if (isMock(location)) {
                        Log.w(TAG, "bg update: mock location ignored")
                        return
                    }
                    val acc = if (location.hasAccuracy()) location.accuracy else null
                    if (acc != null && acc > MAX_ACCURACY_M) {
                        Log.d(TAG, "bg update: low-accuracy GPS ignored (${acc.toInt()} m)")
                        return
                    }
                    val ts = if (location.time > 0L) location.time else System.currentTimeMillis()
                    finish(UserFix(location.latitude, location.longitude, acc?.toInt(), "", ts))
                }

                @Deprecated("Deprecated in Java")
                override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {
                }

                override fun onProviderEnabled(provider: String) {
                }

                override fun onProviderDisabled(provider: String) {
                }
            }
            // 3 分钟内的 GPS 已知位置可直接用（避免干等）
            val last = runCatching { lm.getLastKnownLocation(LocationManager.GPS_PROVIDER) }.getOrNull()
            if (last != null && !isMock(last)) {
                val acc = if (last.hasAccuracy()) last.accuracy else null
                if (acc != null && acc <= MAX_ACCURACY_M && System.currentTimeMillis() - last.time < 3 * 60 * 1000L) {
                    finish(UserFix(last.latitude, last.longitude, acc.toInt(), "", last.time))
                    return@suspendCancellableCoroutine
                }
            }
            registered = listener
            try {
                lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1_000L, 0f, listener, Looper.getMainLooper())
                handler.postDelayed({ finish(null) }, 88_000L) // 88s 兜底（外层 withTimeoutOrNull 90s）
            } catch (t: Throwable) {
                Log.w(TAG, "bg update: requestLocationUpdates failed: ${t.message}")
                finish(null)
            }
            cont.invokeOnCancellation {
                handler.removeCallbacksAndMessages(null)
                registered?.let { r -> runCatching { lm.removeUpdates(r) } }
            }
        }
    }
}
