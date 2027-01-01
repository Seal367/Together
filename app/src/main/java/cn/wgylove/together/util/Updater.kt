package cn.wgylove.together.util

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import cn.wgylove.together.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * 0.2.0 应用内更新（热更新）：检查 `update.json` → 弹窗说明 → 下载 APK → **sha256 校验** → 引导安装（同签名覆盖）。
 *
 * 安全约束：
 *  - 只从 https 的 `update.json` 取地址（与 API 同站：https://wgylove.cn/together/update.json）；APK 地址必须 https；
 *  - 下载后校验 sha256 + 大小，不符直接丢弃；APK 由系统安装器校验签名（与当前 App 同一 release 签名才能覆盖安装）；
 *  - 不静默安装：必须用户在系统安装界面点「安装」；不收集设备标识（只发一个普通 GET 检查版本）。
 */
object Updater {
    const val APK_MIME = "application/vnd.android.package-archive"
    private const val CONNECT_TIMEOUT = 10_000
    private const val READ_TIMEOUT = 20_000

    data class Info(
        val versionCode: Int,
        val versionName: String,
        val apkUrl: String,
        val sha256: String,
        val size: Long,
        val notes: String,
        val force: Boolean,
    )

    private fun updateUrl(): String {
        val base = BuildConfig.API_BASE.trimEnd('/')
        val root = if (base.endsWith("/api")) base.dropLast(4) else base
        return "$root/update.json?t=${System.currentTimeMillis()}"
    }

    /** 检查更新结果：failed=true 表示网络/服务异常（与「已是最新」区分，便于给用户提示）；info=null 且 failed=false = 已是最新。 */
    data class CheckResult(val info: Info?, val failed: Boolean)

    /** 检查更新；网络失败/格式不对 → failed=true（不再静默成「已是最新」）；仅当 versionCode 比当前大才返回 info。 */
    suspend fun check(): CheckResult = withContext(Dispatchers.IO) {
        try {
            val conn = (URL(updateUrl()).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT
                readTimeout = READ_TIMEOUT
                useCaches = false
                instanceFollowRedirects = false
                setRequestProperty("Accept", "application/json")
            }
            try {
                if (conn.responseCode != 200) return@withContext CheckResult(null, true)
                val text = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                val j = JSONObject(text)
                val info = Info(
                    versionCode = j.optInt("versionCode", 0),
                    versionName = j.optString("versionName", ""),
                    apkUrl = j.optString("apkUrl", ""),
                    sha256 = j.optString("sha256", "").lowercase(),
                    size = j.optLong("size", 0L),
                    notes = j.optString("notes", ""),
                    force = j.optBoolean("force", false),
                )
                if (info.versionCode <= 0 || info.versionName.isBlank()) return@withContext CheckResult(null, true)
                if (!info.apkUrl.startsWith("https://") || info.sha256.length != 64) return@withContext CheckResult(null, true)
                CheckResult(if (info.versionCode > BuildConfig.VERSION_CODE) info else null, false)
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            CheckResult(null, true)
        }
    }

    fun updatesDir(ctx: Context): File = File(ctx.filesDir, "updates").also { runCatching { it.mkdirs() } }

    fun apkFile(ctx: Context, info: Info): File = File(updatesDir(ctx), "together-${info.versionName}-${info.versionCode}.apk")

    /** 下载并校验 sha256；返回本地文件；失败抛异常。onProgress(0..100)。 */
    suspend fun download(ctx: Context, info: Info, onProgress: (Int) -> Unit = {}): File = withContext(Dispatchers.IO) {
        val dest = apkFile(ctx, info)
        if (dest.exists() && (info.size <= 0L || dest.length() == info.size) && sha256(dest) == info.sha256) {
            onProgress(100)
            return@withContext dest
        }
        val tmp = File(dest.parentFile, dest.name + ".part")
        val conn = (URL(info.apkUrl).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = CONNECT_TIMEOUT
            readTimeout = 30_000
            useCaches = false
            instanceFollowRedirects = false
        }
        try {
            if (conn.responseCode != 200) throw IllegalStateException("下载失败，请稍后再试")
            val total = conn.contentLengthLong.takeIf { it > 0L } ?: info.size
            var got = 0L
            var lastPct = -1
            conn.inputStream.use { input ->
                FileOutputStream(tmp).use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        got += n
                        if (total > 0L) {
                            val pct = ((got * 100) / total).toInt().coerceIn(0, 100)
                            if (pct != lastPct) {
                                lastPct = pct
                                onProgress(pct)
                            }
                        }
                    }
                }
            }
            if (info.size > 0L && tmp.length() != info.size) throw IllegalStateException("安装包不完整，重新下载一次吧。")
            if (sha256(tmp) != info.sha256) throw IllegalStateException("安装包核对没通过，已经删掉了；重新下载一次吧。")
            if (dest.exists()) dest.delete()
            if (!tmp.renameTo(dest)) {
                tmp.copyTo(dest, overwrite = true)
                tmp.delete()
            }
            onProgress(100)
            dest
        } finally {
            conn.disconnect()
            runCatching { if (tmp.exists()) tmp.delete() }
        }
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /** 是否已允许「安装未知应用」；未允许时引导去系统设置（REQUEST_INSTALL_PACKAGES）。 */
    fun canInstall(ctx: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.packageManager.canRequestPackageInstalls() else true

    fun installSettingsIntent(ctx: Context): Intent =
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    /** 唤起系统安装界面（FileProvider 授权读；同签名覆盖安装；用户点「安装」才生效）。 */
    fun installIntent(ctx: Context, file: File): Intent {
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
        return Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, APK_MIME)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
}
