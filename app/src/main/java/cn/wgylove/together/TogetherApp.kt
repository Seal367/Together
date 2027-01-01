package cn.wgylove.together

import android.app.Application
import cn.wgylove.together.util.Notif

class TogetherApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // 进程级初始化：START_STICKY 服务被系统单独拉起（无 Activity）时 Prefs 也必须可用（评审 H5）
        Prefs.init(this)
        // 0.3.0 旧 token 迁移：旧版 member token → legacyToken（token 清空，强制走登录页）；幂等。
        runCatching { Prefs.migrateLegacyOnUpgrade() }
        Notif.ensureChannel(this)
        // 0.2.0：安排「关闭 App 后后台定时更新位置」周期任务（默认开、6 小时；可在设置里关/调 4/6/12/24；
        // 实际只在共享开 + 有「始终允许」后台定位权限时才取 GPS 并上报；权限不够什么都不做）。
        runCatching { cn.wgylove.together.service.BgLocationWorker.schedule(this) }
        // 注意：高德 SDK 的隐私合规接口与初始化只在用户同意隐私政策后、真正用到地图/定位时才调用
        // （见 ui/MapPanel.kt 与 service/AmapSource.kt），不在 Application 启动时初始化。
    }
}
