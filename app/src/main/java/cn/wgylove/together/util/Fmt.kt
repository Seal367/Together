package cn.wgylove.together.util

import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/** 距离/时间的人话格式（界面用，不出现技术词）。 */
object Fmt {
    /** 两点球面距离（米）。 */
    fun distanceMeters(lat1: Double, lng1: Double, lat2: Double, lng2: Double): Double {
        val r = 6371000.0
        val p1 = Math.toRadians(lat1)
        val p2 = Math.toRadians(lat2)
        val dp = Math.toRadians(lat2 - lat1)
        val dl = Math.toRadians(lng2 - lng1)
        val a = sin(dp / 2).pow(2) + cos(p1) * cos(p2) * sin(dl / 2).pow(2)
        return 2 * r * asin(sqrt(a.coerceIn(0.0, 1.0)))
    }

    fun distanceText(m: Double): String = when {
        m < 1000 -> "${m.roundToInt()} 米"
        m < 100_000 -> String.format("%.1f 公里", m / 1000.0)
        else -> "${(m / 1000.0).roundToInt()} 公里"
    }

    fun agoText(ts: Long?, now: Long = System.currentTimeMillis()): String {
        if (ts == null || ts <= 0L) return "暂无"
        val sec = ((now - ts) / 1000).coerceAtLeast(0)
        return when {
            sec < 10 -> "刚刚"
            sec < 60 -> "${sec} 秒前"
            sec < 3600 -> "${sec / 60} 分钟前"
            sec < 86400 -> "${sec / 3600} 小时前"
            else -> "${sec / 86400} 天前"
        }
    }

    /** 对方在线状态：在线 / 离线 · x 分钟前。 */
    fun onlineText(online: Boolean, lastSeenAt: Long?, now: Long = System.currentTimeMillis()): String =
        if (online) "在线" else if (lastSeenAt != null && lastSeenAt > 0L) "离线 · ${agoText(lastSeenAt, now)}" else "离线"
}
