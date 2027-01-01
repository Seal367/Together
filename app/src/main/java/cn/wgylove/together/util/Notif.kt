package cn.wgylove.together.util

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import cn.wgylove.together.MainActivity
import cn.wgylove.together.R

/** 通知：只有「正在共享位置」这一条常驻通知（透明提示，不隐藏）。 */
object Notif {
    const val CHANNEL_ID = "sharing"
    const val NOTIF_ID = 1001

    fun ensureChannel(ctx: Context) {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            val ch = NotificationChannel(CHANNEL_ID, "共享位置", NotificationManager.IMPORTANCE_LOW)
            ch.description = "共享时通知栏一直提示"
            ch.setShowBadge(false)
            nm.createNotificationChannel(ch)
        }
    }

    fun buildSharing(ctx: Context): Notification {
        ensureChannel(ctx)
        val pi = PendingIntent.getActivity(
            ctx, 0, Intent(ctx, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notif)
            .setContentTitle("在一起 · 正在共享位置")
            .setContentText("TA 可以看到你的位置；点开 App 可随时暂停")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(pi)
            .build()
    }
}
