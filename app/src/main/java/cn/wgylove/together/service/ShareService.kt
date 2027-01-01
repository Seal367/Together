package cn.wgylove.together.service

import android.Manifest
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.LocationManager
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import cn.wgylove.together.Api
import cn.wgylove.together.AppState
import android.os.SystemClock
import cn.wgylove.together.Prefs
import cn.wgylove.together.UserFix
import cn.wgylove.together.util.AmapSupport
import cn.wgylove.together.util.Notif
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * 前台服务（位置型）：开启「共享位置」时持续获取定位并上报到后端。
 *  - 定位来源：有高德 Key 且 arm 设备 → 高德定位；否则/失败 → 系统定位。
 *  - 常驻通知「在一起 · 正在共享位置」（不隐藏；用户关闭共享或解除配对即停）。
 *  - 只上报最新位置（不存本地历史）。
 */
class ShareService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var amap: AmapSource? = null
    private var android: AndroidSource? = null
    private var lastPostAt = 0L
    private var stopping = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        // START_STICKY 进程重启（无 Activity）时也要能读 Prefs（评审 H5）
        runCatching { Prefs.init(applicationContext) }
        Notif.ensureChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        runCatching { Prefs.init(applicationContext) }
        val token = try {
            Prefs.token
        } catch (_: Throwable) {
            null
        }
        if (token.isNullOrBlank()) {
            stopSelf()
            return START_NOT_STICKY
        }
        // safety 0.2.1 复核 L1：未同意当前版本隐私政策 → 不启动共享（清共享意图 + 尽力同步暂停 + 停服）。
        // 防未来再 bump POLICY_VERSION 后、旧进程/START_STICKY 重启且用户尚未重新同意时继续上报。
        if (!Prefs.consent) {
            Prefs.sharingOn = false
            CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                runCatching { Api.setShare(token, false) }
            }
            stopSelf()
            return START_NOT_STICKY
        }
        // 用户已是暂停态（sharingOn=false）→ START_STICKY 重启/外部拉起也不得继续定位上报（评审 D-4）：
        // 尽力把暂停同步到服务器，然后停服。
        val sharingWanted = try {
            Prefs.sharingOn
        } catch (_: Throwable) {
            false
        }
        if (!sharingWanted) {
            CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                runCatching { Api.setShare(token, false) }
            }
            stopSelf()
            return START_NOT_STICKY
        }
        val fgOk = try {
            startForeground(Notif.NOTIF_ID, Notif.buildSharing(this))
            true
        } catch (t: Throwable) {
            Log.w(TAG, "startForeground failed: ${t.message}")
            false
        }
        if (!fgOk) {
            // 前台服务没起来 → 不定位、不上报（不能「没有常驻通知还在共享」；评审 M12）
            stopSelf()
            return START_NOT_STICKY
        }
        stopping = false
        AppState.serviceSharing.value = true
        AppState.locationError.value = null
        startLocation()
        // 运行期自检（RL-2/R-05）：定位权限被撤 / 通知被关 → 停止共享并向服务器同步暂停，不「无通知偷偷上报」
        scope.launch {
            while (true) {
                kotlinx.coroutines.delay(5_000)
                // 评审 V3：token 丢失（如后台 worker 收到 401 已清配对）或本地已关共享 → 立即停服，不残留通知
                val tokOk = runCatching { !Prefs.token.isNullOrBlank() && Prefs.sharingOn }.getOrDefault(false)
                if (!tokOk) {
                    Log.w(TAG, "token missing or sharing off -> stop sharing")
                    stopSelf()
                    break
                }
                if (!sharingAllowed()) {
                    stopForPermission()
                    break
                }
                // 系统定位恢复后自动重试（评审 N3）：无 provider 早退时 started 不置位 → 这里重新注册
                runCatching {
                    android?.let { if (!it.isListening()) it.start() }
                }
            }
        }
        return START_STICKY
    }

    /**
     * 共享的前提（RL-1/RL-2）：定位权限 + App 通知可用 + 「共享位置」渠道未被单独关闭 + 系统定位总开关开着。
     * 任一项失效 → 自动停共享并向服务器同步暂停，不「无通知偷偷上报」。
     */
    private fun sharingAllowed(): Boolean {
        val loc = ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val notif = runCatching { NotificationManagerCompat.from(this).areNotificationsEnabled() }.getOrDefault(true)
        // 渠道级被单独关闭（「共享位置」渠道 importance=NONE）也算通知不可用（评审 D-3）
        val channelOk = runCatching {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            val ch = nm?.getNotificationChannel(Notif.CHANNEL_ID)
            ch == null || ch.importance != NotificationManager.IMPORTANCE_NONE
        }.getOrDefault(true)
        return loc && notif && channelOk && systemLocationOn()
    }

    /** 系统定位总开关（评审 D-3②/N3）：关定位 → 不再「共享中」，自动暂停并在 UI 提示。 */
    private fun systemLocationOn(): Boolean {
        return try {
            val lm = getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return true
            if (Build.VERSION.SDK_INT >= 28) {
                lm.isLocationEnabled
            } else {
                Settings.Secure.getInt(contentResolver, Settings.Secure.LOCATION_MODE, Settings.Secure.LOCATION_MODE_OFF) != Settings.Secure.LOCATION_MODE_OFF
            }
        } catch (_: Throwable) {
            true
        }
    }

    /** 权限/通知被关闭 → 停共享 + 尽力把 sharing=false 落到服务器（独立协程，不随服务销毁被取消）。 */
    private fun stopForPermission() {
        if (stopping) return
        stopping = true
        Log.w(TAG, "location or notification unavailable -> stop sharing")
        AppState.locationError.value = "定位或通知被关闭，共享已暂停"
        runCatching { Prefs.sharingOn = false }
        val token = runCatching { Prefs.token }.getOrNull()
        if (!token.isNullOrBlank()) {
            CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                runCatching { Api.setShare(token, false) }
            }
        }
        stopSelf()
    }

    private fun startLocation() {
        if (amap != null || android != null) return
        if (AmapSupport.usable) {
            try {
                val src = AmapSource(
                    applicationContext,
                    onFix = { fix -> onFix(fix) },
                    onFail = { msg ->
                        Log.w(TAG, "amap fallback: $msg")
                        if (!stopping) {
                            AppState.locationError.value = null
                            switchToAndroid()
                        }
                    },
                )
                amap = src
                src.start()
                return
            } catch (t: Throwable) {
                Log.w(TAG, "amap init failed: ${t.message}")
            }
        }
        startAndroid()
    }

    private fun startAndroid() {
        if (android != null) return
        try {
            val src = AndroidSource(
                applicationContext,
                onError = { m -> AppState.locationError.value = m },
            ) { fix -> onFix(fix) }
            android = src
            src.start()
        } catch (t: Throwable) {
            Log.w(TAG, "android location failed: ${t.message}")
            AppState.locationError.value = "定位不可用，请检查手机定位开关与定位权限"
        }
    }

    private fun switchToAndroid() {
        try {
            amap?.stop()
        } catch (_: Throwable) {
        }
        amap = null
        startAndroid()
    }

    private fun onFix(fix: UserFix) {
        if (!Prefs.sharingOn) return
        AppState.myFix.value = fix
        AppState.locationError.value = null
        val token = Prefs.token ?: return
        val now = SystemClock.elapsedRealtime()
        if (lastPostAt != 0L && now - lastPostAt < 8_000L) return
        lastPostAt = now
        scope.launch {
            try {
                Api.postLocation(token, fix)
            } catch (e: Exception) {
                Log.w(TAG, "post location failed: ${e.message}")
            }
        }
    }

    override fun onDestroy() {
        stopping = true
        try {
            amap?.stop()
        } catch (_: Throwable) {
        }
        amap = null
        try {
            android?.stop()
        } catch (_: Throwable) {
        }
        android = null
        scope.cancel()
        AppState.serviceSharing.value = false
        super.onDestroy()
    }

    companion object {
        private const val TAG = "TogetherShare"

        fun start(ctx: Context) {
            try {
                ctx.startForegroundService(Intent(ctx.applicationContext, ShareService::class.java))
            } catch (t: Throwable) {
                Log.w(TAG, "start service failed: ${t.message}")
            }
        }

        fun stop(ctx: Context) {
            try {
                ctx.stopService(Intent(ctx.applicationContext, ShareService::class.java))
            } catch (_: Throwable) {
            }
        }
    }
}
