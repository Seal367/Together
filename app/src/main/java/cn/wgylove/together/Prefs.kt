package cn.wgylove.together

import android.content.Context
import android.content.SharedPreferences
import java.security.SecureRandom

/**
 * 本地存储：设备随机标识 / 当前登录 token / 手机号脱敏 / 配对缓存 / 共享开关 / 隐私同意标记。
 * 不存历史轨迹；不读取任何系统设备标识（deviceId 为本机随机生成）；不存手机号明文（只存脱敏串）。
 *
 * 0.3.0 登录与旧 token 迁移：
 *  - `token`：当前有效 token。升级后旧版 member token 先搬进 `legacyToken`（`token` 清空、强制走登录页）；
 *    登录成功（`/auth/verify`）后 `token=accountToken`、`legacyToken` 清空。
 *  - `accountId`：账号 id（空 = 还没用手机号登录；旧版升级用户为空 → 登录页）。
 *  - `legacyToken`：仅迁移用；登录时随 `/auth/verify` 上送；成功后清空。
 */
object Prefs {
    private const val NAME = "together_prefs"
    private lateinit var prefs: SharedPreferences

    fun init(ctx: Context) {
        if (!::prefs.isInitialized) {
            prefs = ctx.applicationContext.getSharedPreferences(NAME, Context.MODE_PRIVATE)
        }
    }

    private fun sp(): SharedPreferences = prefs

    /** 随机设备标识（首次生成后固定）：dev-<24 hex>；不是 IMEI/Android ID/序列号。 */
    val deviceId: String
        get() {
            val cur = sp().getString("deviceId", null)
            if (!cur.isNullOrBlank()) return cur
            val rnd = ByteArray(12).also { SecureRandom().nextBytes(it) }
            val id = "dev-" + rnd.joinToString("") { "%02x".format(it) }
            sp().edit().putString("deviceId", id).apply()
            return id
        }

    /** 隐私政策/用户协议版本；变更时改这里 → 已同意的用户会重新看到同意页（与隐私政策「重大变更重新征得同意」一致）。 */
    const val POLICY_VERSION = "2027-01-01"

    /** 后台更新间隔可选值（小时）；默认 6。 */
    val BG_HOURS = listOf(4, 6, 12, 24)

    /** 关闭 App 后是否后台定时更新位置（0.2.0；**默认开启**；需系统定位权限为「始终允许」才实际生效；共享关闭时不上报）。 */
    var bgUpdateOn: Boolean
        get() = sp().getBoolean("bgUpdateOn", true)
        set(v) { sp().edit().putBoolean("bgUpdateOn", v).apply() }

    /** 后台更新间隔（小时；4/6/12/24；默认 6）。 */
    var bgUpdateHours: Int
        get() = sp().getInt("bgUpdateHours", 6).let { if (it in BG_HOURS) it else 6 }
        set(v) { sp().edit().putInt("bgUpdateHours", if (v in BG_HOURS) v else 6).apply() }

    /** 用户点「稍后」跳过的更新版本（同一版本不再自动弹；手动「检查更新」仍会弹）。 */
    var skippedUpdateCode: Int
        get() = sp().getInt("skippedUpdateCode", 0)
        set(v) { sp().edit().putInt("skippedUpdateCode", v).apply() }

    var consent: Boolean
        get() = sp().getString("consentVersion", null) == POLICY_VERSION
        set(v) {
            if (v) sp().edit().putString("consentVersion", POLICY_VERSION).apply()
            else sp().edit().remove("consentVersion").apply()
        }

    /** 当前 token：新账号 token（或迁移完成前的旧 token，仅短暂存在）。 */
    var token: String?
        get() = sp().getString("token", null)
        set(v) {
            if (v == null) sp().edit().remove("token").apply() else sp().edit().putString("token", v).apply()
        }

    /** 旧版本 member token（仅迁移用；登录成功后清空）。 */
    var legacyToken: String?
        get() = sp().getString("legacyToken", null)
        set(v) {
            if (v.isNullOrBlank()) sp().edit().remove("legacyToken").apply() else sp().edit().putString("legacyToken", v).apply()
        }

    /** 账号 id（空 = 未用手机号登录；旧版升级用户为空）。 */
    var accountId: String
        get() = sp().getString("accountId", "") ?: ""
        set(v) { sp().edit().putString("accountId", v).apply() }

    /** 手机号脱敏串（138****5678），设置/登录后展示用。 */
    var phoneMasked: String
        get() = sp().getString("phoneMasked", "") ?: ""
        set(v) { sp().edit().putString("phoneMasked", v).apply() }

    var coupleCode: String
        get() = sp().getString("coupleCode", "") ?: ""
        set(v) { sp().edit().putString("coupleCode", v).apply() }

    var myName: String
        get() = sp().getString("myName", "") ?: ""
        set(v) { sp().edit().putString("myName", v).apply() }

    /** 本地共享意图：**默认关闭**——配对后需要你自己打开「共享我的位置」开关才开始上报（RL-2/R-04）。 */
    var sharingOn: Boolean
        get() = sp().getBoolean("sharingOn", false)
        set(v) { sp().edit().putBoolean("sharingOn", v).remove("pauseReason").apply() }

    val pauseReason: String? get() = sp().getString("pauseReason", null)

    fun pauseFor(reason: String) {
        sp().edit().putBoolean("sharingOn", false).putString("pauseReason", reason).apply()
    }

    /**
     * 升级迁移（启动时幂等调用）：本地还是旧版 member token（没有 accountId）→ 搬进 legacyToken，
     * 清空 token → 强制走登录页；登录时作为 legacyToken 上送以保留原配对。
     * 保留 coupleCode / sharingOn 作为「曾配对/共享意图」提示；绑定成功（boundLegacy）后沿用。
     */
    fun migrateLegacyOnUpgrade() {
        val t = token
        if (accountId.isBlank() && !t.isNullOrBlank()) {
            legacyToken = t
            token = null
        } else if (accountId.isNotBlank() && !legacyToken.isNullOrBlank()) {
            // 已登录账号：遗留的旧 token 不再需要
            legacyToken = null
        }
    }

    /** 解除配对/被对方解除：只清配对相关（coupleCode、共享意图、昵称），保留登录态与同意。 */
    fun clearPairing() {
        sp().edit().remove("coupleCode").remove("sharingOn").remove("pauseReason").remove("myName").apply()
    }

    /** 退出登录 / 注销账号 / 会话失效（401）：清登录态 + 配对缓存；保留同意、deviceId、后台更新设置。 */
    fun clearSession() {
        sp().edit()
            .remove("token")
            .remove("legacyToken")
            .remove("accountId")
            .remove("phoneMasked")
            .remove("coupleCode")
            .remove("myName")
            .remove("sharingOn").remove("pauseReason")
            .apply()
    }
}
