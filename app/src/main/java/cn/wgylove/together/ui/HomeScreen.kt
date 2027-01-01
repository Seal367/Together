package cn.wgylove.together.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.compose.LocalLifecycleOwner
import cn.wgylove.together.Api
import cn.wgylove.together.ApiError
import cn.wgylove.together.AppState
import cn.wgylove.together.PartnerInfo
import cn.wgylove.together.Prefs
import cn.wgylove.together.TogetherState
import cn.wgylove.together.service.BgLocationWorker
import cn.wgylove.together.service.ShareService
import cn.wgylove.together.util.Fmt
import cn.wgylove.together.util.Updater
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.File
import kotlin.math.cos
import kotlin.math.sin

/**
 * 主界面（0.4.0 方向 A「朝夕」）：全屏地图（高德 / 插画预览 / 失败三态）+ 顶部品牌/设置/共享状态 +
 * 单层底部面板（对方状态/距离/地址/详情展开/共享开关/停止共享）。主界面技术词=0。
 *
 * 保留 0.2.x–0.3.0 全部行为（本次只改视觉/布局，不改逻辑）：
 *  - 暂停 fail-closed（点暂停 → 停服务 + 立刻把 sharing=false 落到服务器；失败重试，不谎称已暂停）；
 *  - 本地意图 ↔ 服务器状态对齐（每 4s 轮询）；共享默认关闭，只有用户点开关才开；
 *  - 权限/通知撤回自动暂停；暂停清位置；恢复不露旧坐标；
 *  - 行程推测双开关对等（分析 TA / 允许 TA 分析我；失败回滚）；行程推测默认关、仅参考；
 *  - 关闭 App 后后台更新（默认可调可关）；应用内更新（G1/G2：稍后不再弹、同版本保留下载/安装状态；onResume 检查）；
 *  - 设置全屏二级页（SettingsScreen，签名不变）；401 → 回登录页；解除 → 回配对页。
 *
 * 新增（本任务）：
 *  - 顶部共享态：开启时「● 正在共享位置 · 停止共享」可点（走 requestPause，不可绕过）；暂停中显示「正在暂停…」；
 *  - 底部面板单层 + 可滚动 + 高度上限；「详情/收起」可点（地址行尾，仅当有行程推测时显示，避免死控件）；
 *    折叠/展开 240ms ease-out；行程推测仅在展开态显示（原来进主页即可见 → 有意改为点「详情」一次，见 HOME-IMPLEMENTATION.md）；
 *  - 显式「停止共享」按钮：共享中折叠/展开都显示（同样走 requestPause，fail-closed，不可绕过）；
 *  - 预览态诚实标识「地图预览 · 仅示意，非真实地图」（共享/暂停中收为面板上方小胶囊「地图预览 · 仅示意」），失败态不显示；
 *  - 「显示两人」仅在地图可用且我方/TA 两图钉都存在时显示（重置取景/图钉）；仅 TA 图钉（如 05）或失败态不显示。
 */
@Composable
fun HomeScreen(
    state: TogetherState,
    token: String,
    netError: String?,
    onUnpaired: (String) -> Unit,
    onSessionExpired: (String) -> Unit,
    onLoggedOut: (String?) -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val myFixLive by AppState.myFix.collectAsState()
    val locErr by AppState.locationError.collectAsState()

    var sharing by remember { mutableStateOf(false) }
    var awaitingFix by remember { mutableStateOf(!Prefs.sharingOn) }
    LaunchedEffect(myFixLive, sharing) {
        if (sharing && myFixLive != null) awaitingFix = false
    }
    var pauseSyncing by remember { mutableStateOf(false) }
    var fitKey by remember { mutableStateOf(0) }
    var msg by remember { mutableStateOf<String?>(null) }
    var showSettings by remember { mutableStateOf(false) }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    // 最近一次「暂停已确认」所依据的轮询时间：只有 serverTime 比它新的 state 才当作现状（防旧 state 触发对账忙等，评审 N2）
    var pauseAckAt by remember { mutableStateOf(0L) }
    val stateRef by rememberUpdatedState(state)
    // 详情面板展开态（默认折叠；点「详情」/「收起」切换）
    var expanded by remember { mutableStateOf(false) }
    // 高德初始化异常 → 降级失败态（隐藏「显示两人」等地图相关控件）
    var amapUnavailable by remember { mutableStateOf(false) }

    // 0.2.0：行程推测开关（服务端状态为准；本地乐观更新，失败回滚）
    var aOn by remember { mutableStateOf(state.me.analysisOn) }
    var aAllow by remember { mutableStateOf(state.me.analysisAllow) }
    LaunchedEffect(state.me.analysisOn, state.me.analysisAllow) {
        aOn = state.me.analysisOn
        aAllow = state.me.analysisAllow
    }
    val setAnalysisOn: (Boolean) -> Unit = { v ->
        val prev = aOn
        aOn = v
        scope.launch {
            try {
                Api.setAnalysis(token, on = v)
            } catch (e: Exception) {
                aOn = prev
                if (e is ApiError && e.status == 401) {
                    onSessionExpired("登录已过期，重新登录后再看 TA。")
                } else {
                    msg = "没保存上，检查一下网络再试。"
                }
            }
        }
    }
    val setAnalysisAllow: (Boolean) -> Unit = { v ->
        val prev = aAllow
        aAllow = v
        scope.launch {
            try {
                Api.setAnalysis(token, allow = v)
            } catch (e: Exception) {
                aAllow = prev
                if (e is ApiError && e.status == 401) {
                    onSessionExpired("登录已过期，重新登录后再看 TA。")
                } else {
                    msg = "没保存上，检查一下网络再试。"
                }
            }
        }
    }

    // 0.2.0：关闭 App 后后台更新位置（本地设置；默认开、6 小时；4/6/12/24 可选；实际生效需「始终允许」定位）
    var bgOn by remember { mutableStateOf(Prefs.bgUpdateOn) }
    var bgHours by remember { mutableStateOf(Prefs.bgUpdateHours) }
    val bgPermOk = BgLocationWorker.hasFineLocation(ctx) && BgLocationWorker.hasBackgroundLocation(ctx)
    val openAppSettings: () -> Unit = {
        runCatching {
            ctx.startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
        msg = "在「权限 → 位置信息」里选「始终允许」，回来后台更新才会生效。"
    }
    val setBgOn: (Boolean) -> Unit = { v ->
        bgOn = v
        Prefs.bgUpdateOn = v
        BgLocationWorker.schedule(ctx)
        if (v && !bgPermOk) msg = "需要把定位权限设为「始终允许」"
    }
    val setBgHours: (Int) -> Unit = { h ->
        bgHours = h
        Prefs.bgUpdateHours = h
        BgLocationWorker.schedule(ctx)
    }

    // 0.2.0：应用内更新（检查 update.json → 下载 → 校验 → 引导安装）
    var showUpdate by remember { mutableStateOf(false) }
    var updateInfo by remember { mutableStateOf<Updater.Info?>(null) }
    var updateBusy by remember { mutableStateOf(false) }
    var updatePct by remember { mutableStateOf(0) }
    var updateErr by remember { mutableStateOf<String?>(null) }
    var updateReady by remember { mutableStateOf<String?>(null) }
    val startDownload: (Updater.Info) -> Unit = { info ->
        updateBusy = true
        updatePct = 0
        updateErr = null
        updateReady = null
        scope.launch {
            try {
                val f = Updater.download(ctx, info) { p -> updatePct = p }
                updateReady = f.absolutePath
                updateBusy = false
            } catch (e: Exception) {
                updateBusy = false
                updateErr = e.message ?: "下载失败，请稍后再试。"
            }
        }
    }
    val startInstall: () -> Unit = {
        val path = updateReady
        if (path == null) {
            updateErr = "安装包还没下载好，请先点「立即更新」"
        } else {
            val f = File(path)
            if (!f.exists()) {
                updateErr = "安装包不见了，请重新下载"
                updateReady = null
            } else if (!Updater.canInstall(ctx)) {
                msg = "请先允许「安装未知应用」，允许后回到这里再点「安装」"
                runCatching { ctx.startActivity(Updater.installSettingsIntent(ctx)) }
            } else {
                runCatching { ctx.startActivity(Updater.installIntent(ctx, f)) }
                    .onFailure { msg = "打不开安装界面，请检查是否允许「安装未知应用」。" }
            }
        }
    }
    var checking by remember { mutableStateOf(false) }
    var lastChecked by remember { mutableStateOf<Long?>(null) }
    val checkUpdate: (Boolean) -> Unit = check@{ manual ->
        if (checking || updateBusy) {
            if (manual) msg = if (checking) "正在检查更新…" else "正在下载更新…"
            return@check
        }
        val elapsed = android.os.SystemClock.elapsedRealtime()
        if (!manual && lastChecked?.let { elapsed - it < 15 * 60_000L } == true) return@check
        checking = true
        scope.launch {
            val r = try { Updater.check() } finally { checking = false }
            if (!r.failed) lastChecked = android.os.SystemClock.elapsedRealtime()
            if (updateBusy) return@launch
            val info = r.info
            if (info == null) {
                if (manual) msg = if (r.failed) "检查更新失败，请稍后再试。" else "已是最新版本（$APP_VERSION）"
            } else {
                // G2：非手动检查时，同一版本点过「稍后」不再自动弹（强制更新除外）；手动「检查更新」仍会弹。
                if (!manual && !info.force && info.versionCode == Prefs.skippedUpdateCode) return@launch
                // G1：弹窗已在处理同一版本（下载中/已下载待安装）时不重置状态——
                // 例如从「安装未知应用」系统设置返回（onResume）时，保留「安装」状态而不是回到「立即更新」。
                if (updateInfo == info && updateReady != null) {
                    updateInfo = info
                    showUpdate = true
                    return@launch
                }
                updateInfo = info
                updateBusy = false
                updatePct = 0
                updateErr = null
                updateReady = null
                showUpdate = true
            }
        }
    }

    /** 把「暂停」落到服务器并保持重试，直到成功或用户重新打开共享。 */
    val requestPause: () -> Unit = {
        Prefs.sharingOn = false
        AppState.locationError.value = null
        awaitingFix = true
        sharing = false
        pauseSyncing = true
        // 展示层一致性（P1，display-only）：暂停即清掉本地最后定位，面板距离/地图图钉不残留旧位置；
        // 不改定位采集/上报/服务端；重新开启共享后等新定位到达再显示距离（恢复不露旧坐标）。
        AppState.myFix.value = null
        ShareService.stop(ctx)
    }

    // Only explicit user input enables sharing. Reconciliation owns the server write.
    val enableShare: () -> Unit = enable@{
        if (Prefs.token != token || !Prefs.consent) return@enable
        val reason = ShareService.blockedReason(ctx)
        if (reason != null) {
            requestPause()
            Prefs.pauseFor(reason)
            AppState.locationError.value = reason
            return@enable
        }
        AppState.locationError.value = null
        Prefs.sharingOn = true
        sharing = true
        pauseSyncing = false
        msg = null
        ShareService.start(ctx)
    }

    val notifLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            enableShare()
        } else {
            requestPause()
            msg = "通知没开，没法一直显示「正在共享位置」；到系统设置里打开通知后再试。"
        }
    }
    val locLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { res ->
        val ok = res[Manifest.permission.ACCESS_FINE_LOCATION] == true || res[Manifest.permission.ACCESS_COARSE_LOCATION] == true
        if (!ok) {
            requestPause()
            msg = "要共享位置，得先允许定位（只用来把你的位置发给 TA）。"
        } else if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            enableShare()
        }
    }
    val onToggleShare: (Boolean) -> Unit = { on ->
        if (on) {
            val locOk = ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
            val notifOk = Build.VERSION.SDK_INT < 33 ||
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            if (!locOk) {
                locLauncher.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
            } else if (!notifOk) {
                notifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                enableShare()
            }
        } else {
            requestPause()
        }
    }

    // Reconcile on every foreground return, including when the activity survived
    // but the foreground service was reclaimed. Never opt a paused user back in.
    val lifecycleOwner = LocalLifecycleOwner.current
    var resumeCount by remember { mutableStateOf(0) }
    LaunchedEffect(token, resumeCount) {
        if (resumeCount == 0 || !AppState.visible || Prefs.token != token || !Prefs.consent) return@LaunchedEffect
        if (!Prefs.sharingOn) {
            if (sharing) {
                awaitingFix = true
                sharing = false
                AppState.myFix.value = null
                ShareService.stop(ctx)
            }
            if (stateRef.me.sharing && stateRef.serverTime > pauseAckAt) pauseSyncing = true
            return@LaunchedEffect
        }
        val reason = ShareService.blockedReason(ctx)
        if (reason == ShareService.CHECK_FAILED) {
            AppState.locationError.value = reason
            ShareService.stop(ctx)
            return@LaunchedEffect
        }
        if (reason != null) {
            requestPause()
            Prefs.pauseFor(reason)
            AppState.locationError.value = reason
            return@LaunchedEffect
        }
        sharing = true
        pauseSyncing = false
        ShareService.start(ctx)
    }

    // 暂停重试环：直到服务器确认 sharing=false 或用户重新打开共享（H1：不静默放弃）
    LaunchedEffect(pauseSyncing, token) {
        if (!pauseSyncing) return@LaunchedEffect
        var attempt = 0
        while (pauseSyncing) {
            try {
                Api.setShare(token, false)
                // 记下「暂停已确认」时最新 state 的 serverTime：旧 state 的 me.sharing=true 不再触发对账（N2）
                pauseAckAt = stateRef.serverTime + 1
                pauseSyncing = false
            } catch (e: Exception) {
                if (e is ApiError && e.status == 401) {
                    onSessionExpired("登录已过期，重新登录后再看 TA。")
                    return@LaunchedEffect
                }
                attempt += 1
                delay(if (attempt <= 3) 1500L else 3000L)
            }
        }
    }

    // 本地意图 ↔ 服务器状态对齐（每 4s 轮询拿到新 state 时触发）：
    //  - 服务因定位/通知被撤而自行停止（它会把 Prefs.sharingOn 置 false）→ 本地 UI 对齐为「已暂停」
    //  - 本地开着但服务器说暂停（启用请求丢了/被在途暂停覆盖）→ 重新 setShare(true)
    //  - 本地暂停且已同步完，但服务器还是 sharing=true（暂停请求没落上）→ 重新进入暂停重试
    LaunchedEffect(sharing, pauseSyncing, state) {
        if (sharing && !Prefs.sharingOn) {
            awaitingFix = true
            sharing = false
            pauseSyncing = true
            // 服务因定位/通知被撤而自行停止：同样清掉本地最后定位（展示层，防残留旧位置/旧距离）
            AppState.myFix.value = null
            ShareService.stop(ctx)
            return@LaunchedEffect
        }
        if (sharing && AppState.visible && !state.me.sharing && Prefs.consent && Prefs.token == token &&
            ShareService.blockedReason(ctx) == null) {
            try {
                Api.setShare(token, true)
            } catch (e: Exception) {
                if (e is ApiError && e.status == 401) {
                    onSessionExpired("登录已过期，重新登录后再看 TA。")
                    return@LaunchedEffect
                }
            }
            return@LaunchedEffect
        }
        // 只有「比暂停确认更新的 state」才说明服务器真的还在共享（否则旧 state 会触发忙等循环，N2）
        if (!sharing && !pauseSyncing && state.me.sharing && !Prefs.sharingOn && state.serverTime > pauseAckAt) {
            pauseSyncing = true
        }
    }

    LaunchedEffect(msg) {
        val m = msg
        if (!m.isNullOrBlank()) {
            Toast.makeText(ctx, m, Toast.LENGTH_LONG).show()
            msg = null
        }
    }
    LaunchedEffect(Unit) {
        while (true) {
            delay(5000)
            now = System.currentTimeMillis()
        }
    }

    // 进入主页与回到前台时检查更新（G2：同一版本点过「稍后」不再自动弹；手动「检查更新」仍会弹）
    DisposableEffect(lifecycleOwner, token) {
        val obs = object : DefaultLifecycleObserver {
            override fun onResume(owner: LifecycleOwner) {
                resumeCount++
                checkUpdate(false)
            }
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose { lifecycleOwner.lifecycle.removeObserver(obs) }
    }

    // 设置（全屏二级页）——所有 effect 已注册完毕，这里只切换界面。
    if (showSettings) {
        SettingsScreen(
            phoneMasked = Prefs.phoneMasked.ifBlank { state.me.phoneMasked.orEmpty() },
            coupleCode = state.couple?.code.orEmpty(),
            token = token,
            aOn = aOn,
            aAllow = aAllow,
            onAnalysisOn = setAnalysisOn,
            onAnalysisAllow = setAnalysisAllow,
            bgOn = bgOn,
            bgHours = bgHours,
            bgPermOk = bgPermOk,
            onBgOn = setBgOn,
            onBgHours = setBgHours,
            onOpenAppSettings = openAppSettings,
            onCheckUpdate = {
                showSettings = false
                checkUpdate(true)
            },
            onBack = { showSettings = false },
            onUnpaired = onUnpaired,
            onSessionExpired = onSessionExpired,
            onLoggedOut = onLoggedOut,
        )
        return
    }

    val partner = state.partner
    // 展示层门控（P1，display-only）：只有「共享中」才用本地/服务端最后定位算距离与画我的图钉；
    // 暂停/关闭/暂停中不拿 myFix → 距离弱化为「—」，不残留旧位置（DESIGN §8/§11；不改定位/上报/服务端）。
    val myFix = if (sharing) (myFixLive ?: state.me.location?.takeUnless { awaitingFix }) else null
    val partnerFix = partner?.location
    val partnerName = partner?.name?.trim().orEmpty().ifBlank { "TA" }
    // 我的昵称：优先本地记住的配对昵称，其次 /state 的 me.name；未填昵称时服务端给「TA」→ 按「未填」处理，界面用「我」
    val myNameRaw = Prefs.myName.ifBlank { state.me.name }.trim()
    val myName = if (myNameRaw == "TA") "" else myNameRaw
    val distText: String? = if (myFix != null && partnerFix != null) {
        Fmt.distanceText(Fmt.distanceMeters(myFix.lat, myFix.lng, partnerFix.lat, partnerFix.lng))
    } else {
        null
    }
    // >7 天未更新位置会被服务端隐藏（M2）；此时不要一直显示「正在获取…」，区分「已过期/失联」（评审 N4）
    val staleDays = partner?.lastSeenAt?.takeIf { it > 0 }?.let { ((now - it) / 86_400_000L).toInt() } ?: 0
    val locExpired = partner != null && partner.sharing && partner.location == null && !partner.online && staleDays >= 1
    val statusLine: String = when {
        partner == null -> "等 TA 加入…"
        !partner.sharing -> "对方已关闭共享"
        partner.location == null -> if (locExpired) "TA 已经 $staleDays 天没更新位置了" else "正在获取 TA 的位置…"
        partner.updatedAt != null -> "位置更新于 ${Fmt.agoText(partner.updatedAt, now)}"
        else -> "最后在线 ${Fmt.agoText(partner.lastSeenAt ?: partner.updatedAt, now)}"
    }
    // 地址行：有 TA 的真实地址时用「TA 在：<地址>」；其他状态沿用原句（语义不变）
    val hasAddr = partner != null && partner.sharing && partnerFix != null && partnerFix.address.isNotBlank()
    val addrBody: String = when {
        partner == null -> "TA 还没加入"
        !partner.sharing -> "对方开启共享后，位置会显示在这里"
        partnerFix == null -> if (locExpired) "等对方重新定位后再看" else "还没收到位置"
        partnerFix.address.isNotBlank() -> partnerFix.address
        else -> "已收到位置，暂无地址"
    }
    val offline = !netError.isNullOrBlank()

    // 行程推测（默认关；双方都开启才显示；只是参考，不是事实）——仅「详情」展开态显示；无推测时不显示「详情」（避免死控件）
    val inference = state.inference
    val hasInfer = inference != null && (state.me.analysisOn || inference.available)
    LaunchedEffect(hasInfer) {
        if (!hasInfer) expanded = false
    }

    // 地图三态 + 防残留：我在共享且有位置才画我的图钉；TA 有位置才画 TA 的图钉；双方都有位置才画连线/距离
    val baseMode = currentMapMode()
    val mapMode = if (baseMode == MapMode.AMAP && amapUnavailable) MapMode.FAILURE else baseMode
    val showMyPin = sharing && myFix != null
    val showPartnerPin = partnerFix != null
    val showFit = mapMode != MapMode.FAILURE && showMyPin && showPartnerPin
    // 预览态诚实标识：非共享时在第二行左侧完整显示；共享/暂停中收为面板上方小胶囊（始终可见「地图预览 / 仅示意」）
    val showFullBadge = mapMode == MapMode.PREVIEW && !sharing && !pauseSyncing
    val showCompactBadge = mapMode == MapMode.PREVIEW && (sharing || pauseSyncing)
    val compactBadge = LocalDensity.current.fontScale > 1.25f

    BoxWithConstraints(Modifier.fillMaxSize().background(Bg)) {
        // 面板高度上限 = 内容区高度 × 42%（Lead 复核 P1：大字体 1.5× 展开时面板不能顶到「我 小满」图钉/名字牌与预览徽标上方）。
        // 实测 1080×2400@420（内容区约 862dp）：
        //  - 正常字号展开（07）：内容约 336dp（883px）< 0.42×862≈362dp → 完整显示（含停止按钮、底部留白），不滚动；
        //  - 大字体展开（15）：内容约 438dp（1151px）> 362dp → 面板内滚动；面板顶 ≈ 56.7%（1365px），
        //    浮钮行顶 ≈ 1232px，低于我的图钉容器底（≈1217px）/名字牌底（≈1215px）→ 不压图钉/名字牌/徽标；
        //    首屏显示到头像/地址/推测/共享行，停止按钮需面板内上滑（顶部「正在共享位置 · 停止共享」胶囊始终可点）。
        //  注：0.45（Lead 初估）实测面板顶 ≈ 53.6%（1288px），浮钮行顶 ≈ 1157px 仍压住图钉尾/名字牌约 55–60px，故取 0.42。
        val maxSheetHeight = (maxHeight * 0.42f).coerceAtLeast(240.dp)

        MapPanel(
            modifier = Modifier.fillMaxSize(),
            myFix = myFix,
            partnerFix = partnerFix,
            partnerName = partnerName,
            fitKey = fitKey,
            myName = myName,
            partnerOnline = partner?.online == true,
            showMyLocation = sharing,
            distText = distText,
            onAmapUnavailable = { amapUnavailable = true },
        )

        // 顶部浮层：品牌 + 设置；第二行：共享/暂停胶囊 或 预览徽标（不遮住地图关键信息）
        Column(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .padding(horizontal = Space.mapInset)
                .padding(top = 8.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Row(
                    modifier = Modifier
                        .shadow(8.dp, RPill, ambientColor = HomeWarmShadow, spotColor = HomeWarmShadow)
                        .clip(RPill)
                        .background(Color.White.copy(alpha = 0.94f))
                        .border(1.dp, Line, RPill)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    BrandCapsule()
                }
                Spacer(Modifier.weight(1f))
                PressablePill(onClick = { showSettings = true }) {
                    GearGlyph(14.dp, Ink2)
                    Spacer(Modifier.width(5.dp))
                    Text("设置", style = TogetherType.BodySm.copy(fontWeight = FontWeight.SemiBold, color = Ink), maxLines = 1)
                }
            }
            Spacer(Modifier.height(8.dp))
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                when {
                    sharing -> ShareStatusPill(onClick = requestPause)
                    pauseSyncing -> PausingPill()
                    showFullBadge -> PreviewBadge(compact = false)
                }
                Spacer(Modifier.weight(1f))
            }
        }

        // 底部：面板上方浮钮（预览小胶囊 + 显示两人）+ 单层面板
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(horizontal = 12.dp)
                .padding(bottom = 10.dp),
        ) {
            if (showCompactBadge || showFit) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (showCompactBadge) PreviewBadge(compact = compactBadge)
                    Spacer(Modifier.weight(1f))
                    if (showFit) {
                        PressablePill(onClick = { fitKey += 1 }) {
                            TwoDotsGlyph(14.dp, Ink2)
                            Spacer(Modifier.width(5.dp))
                            Text("显示两人", style = TogetherType.BodySm.copy(fontWeight = FontWeight.SemiBold, color = Ink), maxLines = 1)
                        }
                    }
                }
                Spacer(Modifier.height(8.dp))
            }

            // 单层底部面板（白纸 + 细边线 + 暖投影；内容可滚动，高度上限 = 屏高 − 顶部安全区）
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .shadow(14.dp, R24, ambientColor = Color(0x338C5440), spotColor = Color(0x338C5440))
                    .clip(R24)
                    .background(Paper.copy(alpha = 0.975f))
                    .border(1.dp, Line, R24),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = maxSheetHeight)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp)
                        .padding(top = 8.dp, bottom = 14.dp),
                ) {
                    // 抓手
                    Box(
                        modifier = Modifier
                            .align(Alignment.CenterHorizontally)
                            .size(32.dp, 4.dp)
                            .clip(RPill)
                            .background(Color(0xFFEAD6C9)),
                    )
                    Spacer(Modifier.height(10.dp))

                    // 对方：头像 / 昵称 + 在线态 / 更新时间；相距大数字（空值弱化）
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .background(Brush.linearGradient(listOf(Color(0xFFFCE7DA), Color(0xFFF8D8C6))))
                                .border(2.dp, Color(0xFFFFFDFB), CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            // 头像首字与图钉同规则：中文取最后一字（阿哲→哲 / 小满→满）、拉丁取首字母、空/「TA」显示 TA
                            val avatarText = if (partnerName == "TA") "TA" else pinInitial(partnerName, "TA")
                            Text(
                                avatarText,
                                color = CoralDeep,
                                fontWeight = FontWeight.Bold,
                                fontSize = if (avatarText.length > 1) 13.sp else 17.sp,
                                lineHeight = 19.sp,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    partnerName,
                                    style = TogetherType.H2,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                Spacer(Modifier.width(6.dp))
                                PartnerStatusPill(partner)
                            }
                            Spacer(Modifier.height(2.dp))
                            Text(statusLine, style = TogetherType.Caption, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                        Spacer(Modifier.width(8.dp))
                        if (distText != null) Column(horizontalAlignment = Alignment.End) {
                            Text("相距", style = TogetherType.Label.copy(letterSpacing = 1.6.sp), maxLines = 1)
                            Spacer(Modifier.height(1.dp))
                            DistanceValue(distText)
                        }
                    }

                    // 地址行（图钉图标 + 文案 + 详情/收起；不再内嵌卡片）
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        PinGlyph(Modifier.size(16.dp), tint = if (hasAddr) CoralDeep else Muted)
                        Spacer(Modifier.width(6.dp))
                        Text(
                            addrBody,
                            style = TogetherType.BodySm.copy(
                                color = if (hasAddr) Ink else Ink2,
                                fontWeight = if (hasAddr) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            modifier = Modifier.weight(1f),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        // 详情/收起：仅当有行程推测时可展开（无推测时不显示，避免死按钮）
                        if (hasInfer) {
                            Spacer(Modifier.width(6.dp))
                            DetailToggle(expanded = expanded, onClick = { expanded = !expanded })
                        }
                    }

                    if (offline) {
                        Spacer(Modifier.height(8.dp))
                        NoticeBanner("暂时无法刷新，位置可能已过时", danger = true)
                    }

                    // 行程推测：仅展开态显示（「详情」→ 展开；设计 04/09 + 任务卡「展开态显示行程推测」；保留既有文案语义）
                    AnimatedVisibility(
                        visible = expanded && hasInfer,
                        enter = fadeIn(tween(Motion.Base, easing = Motion.EaseOut)) +
                            expandVertically(tween(Motion.Base, easing = Motion.EaseOut), expandFrom = Alignment.Top),
                        exit = fadeOut(tween(Motion.Fast)) +
                            shrinkVertically(tween(Motion.Fast, easing = Motion.Standard), shrinkTowards = Alignment.Top),
                    ) {
                        if (inference != null) {
                            Box(Modifier.padding(top = 10.dp)) {
                                InferenceCard(
                                    text = when {
                                        offline -> "暂时连不上，恢复后再看。"
                                        inference.available -> inference.text
                                        inference.reason == "stale" -> "位置太久没更新了。"
                                        inference.reason == "partner_not_allowing" -> "对方还没开启行程推测权限。"
                                        inference.reason == "partner_not_sharing" -> "对方已关闭位置共享。"
                                        inference.reason == "uncertain" -> "定位不稳定，等位置更准确再看。"
                                        else -> "还在等连续的定位记录。"
                                    },
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(10.dp))
                    ThinDivider()
                    Spacer(Modifier.height(10.dp))

                    // 共享行：标题 + 开关 + 状态提示（语义与原文案保留）
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.weight(1f)) {
                            Text("共享我的位置", style = TogetherType.H3.copy(fontWeight = FontWeight.Bold), maxLines = 1)
                            Spacer(Modifier.height(3.dp))
                            Text(
                                if (sharing && !bgPermOk) buildAnnotatedString {
                                    append("仅使用时更新，回来后自动继续。")
                                } else rememberShareHint(sharing, pauseSyncing),
                                style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        CoralSwitch(checked = sharing, onCheckedChange = onToggleShare)
                    }

                    // 显式「停止共享」按钮：仅共享中显示（折叠态 06 与展开态 07 都显示；走同一 requestPause，fail-closed 不可绕过）
                    AnimatedVisibility(
                        visible = sharing,
                        enter = fadeIn(tween(Motion.Base, easing = Motion.EaseOut)) +
                            expandVertically(tween(Motion.Base, easing = Motion.EaseOut), expandFrom = Alignment.Top),
                        exit = fadeOut(tween(Motion.Fast)) +
                            shrinkVertically(tween(Motion.Fast, easing = Motion.Standard), shrinkTowards = Alignment.Top),
                    ) {
                        StopShareButton(onClick = requestPause)
                    }

                    val warning = if (sharing || locErr == ShareService.CHECK_FAILED) locErr else Prefs.pauseReason
                    if (!warning.isNullOrBlank()) {
                        Spacer(Modifier.height(8.dp))
                        NoticeBanner(warning, danger = true)
                    }
                }
            }
        }
    }

    // 应用内更新弹窗（检查 update.json → 下载 → 核对安装包 → 引导安装；不静默安装）
    val uInfo = updateInfo
    if (showUpdate && uInfo != null) {
        AlertDialog(
            onDismissRequest = {
                if (!uInfo.force && !updateBusy) {
                    showUpdate = false
                    Prefs.skippedUpdateCode = uInfo.versionCode
                }
            },
            shape = R24,
            containerColor = Color.White,
            tonalElevation = 0.dp,
            title = { Text("发现新版本 ${uInfo.versionName}", fontWeight = FontWeight.Bold, fontSize = 18.sp, color = Ink) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    Text(
                        "当前 $APP_VERSION → ${uInfo.versionName}" + if (uInfo.size > 0) "（约 ${"%.1f".format(uInfo.size / 1048576.0)} MB）" else "",
                        fontSize = 12.5.sp,
                        color = Muted,
                    )
                    Spacer(Modifier.height(8.dp))
                    Text("更新内容", fontSize = 12.5.sp, color = Muted, fontWeight = FontWeight.Medium)
                    Spacer(Modifier.height(3.dp))
                    Text(uInfo.notes.ifBlank { "修复了几个小问题。" }, fontSize = 14.sp, color = Ink, lineHeight = 21.sp)
                    updateErr?.let { e ->
                        Spacer(Modifier.height(8.dp))
                        Text(e, fontSize = 12.5.sp, color = Danger)
                    }
                    if (updateBusy) {
                        Spacer(Modifier.height(8.dp))
                        Text(if (updatePct in 0..99) "正在下载 $updatePct%…" else "正在下载…", fontSize = 12.5.sp, color = Muted)
                    }
                    if (updateReady != null) {
                        Spacer(Modifier.height(8.dp))
                        Text("安装包已校验，点「安装」继续。", fontSize = 13.sp, color = Ink, lineHeight = 20.sp)
                    }
                    Spacer(Modifier.height(8.dp))
                    Text("下载后需你确认安装。", fontSize = 12.sp, color = Muted)
                }
            },
            confirmButton = {
                when {
                    updateBusy -> TextButton(onClick = {}, enabled = false) { Text("下载中…", color = Muted) }
                    updateReady != null -> TextButton(onClick = { startInstall() }) { Text("安装", color = RoseDark, fontWeight = FontWeight.SemiBold) }
                    else -> TextButton(onClick = { startDownload(uInfo) }) { Text("立即更新", color = RoseDark, fontWeight = FontWeight.SemiBold) }
                }
            },
            dismissButton = {
                if (!uInfo.force) {
                    TextButton(
                        onClick = {
                            showUpdate = false
                            Prefs.skippedUpdateCode = uInfo.versionCode
                        },
                        enabled = !updateBusy,
                    ) { Text("稍后", color = Muted) }
                }
            },
        )
    }
}

/* ───────────────────────── 首页私有组件（A 方向；仅 HomeScreen 使用） ───────────────────────── */

private val HomeWarmShadow = Color(0x3DA66A50)

/** 顶栏/浮层玻璃胶囊（白底 94% + 细边 + 暖投影；A 稿浮层语言）。 */
@Composable
private fun GlassPill(modifier: Modifier = Modifier, content: @Composable RowScope.() -> Unit) {
    Row(
        modifier = modifier
            .shadow(10.dp, RPill, ambientColor = Color(0x2E966450), spotColor = Color(0x2E966450))
            .clip(RPill)
            .background(Color.White.copy(alpha = 0.94f))
            .border(1.dp, Line, RPill)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

/** 可点胶囊：按压 0.97 缩放反馈（Motion.Fast 160ms），无花哨动画。 */
@Composable
private fun PressablePill(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    bg: Color = Color.White.copy(alpha = 0.95f),
    content: @Composable RowScope.() -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed) Motion.PressedScale else 1f,
        animationSpec = tween(Motion.Fast, easing = Motion.Standard),
        label = "pillPress",
    )
    Row(
        modifier = modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .shadow(10.dp, RPill, ambientColor = Color(0x2E966450), spotColor = Color(0x2E966450))
            .clip(RPill)
            .background(bg)
            .border(1.dp, Line, RPill)
            .clickable(role = androidx.compose.ui.semantics.Role.Button, interactionSource = interaction, indication = null, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

/** 顶部共享中胶囊：「● 正在共享位置 · 停止共享」；点按走 requestPause（fail-closed 暂停，与开关/面板按钮同一逻辑）。 */
@Composable
private fun ShareStatusPill(onClick: () -> Unit) {
    PressablePill(onClick = onClick) {
        Box(Modifier.size(11.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.size(9.dp).clip(CircleShape).background(Green.copy(alpha = 0.16f)))
            Box(Modifier.size(5.dp).clip(CircleShape).background(Green))
        }
        Spacer(Modifier.width(5.dp))
        Text(
            "正在共享位置",
            style = TogetherType.BodySm.copy(fontWeight = FontWeight.Bold, color = Ink),
            maxLines = 1,
            softWrap = false,
        )
        Text(" · ", style = TogetherType.BodySm.copy(color = Muted), maxLines = 1, softWrap = false)
        Text(
            "停止共享",
            style = TogetherType.BodySm.copy(fontWeight = FontWeight.Bold, color = CoralDeep),
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** 暂停同步中胶囊（fail-closed 重试中；不可点，提示看面板/轮询状态）。 */
@Composable
private fun PausingPill() {
    GlassPill {
        Box(Modifier.size(6.dp).clip(CircleShape).background(Coral))
        Spacer(Modifier.width(6.dp))
        Text(
            "正在暂停…",
            style = TogetherType.BodySm.copy(fontWeight = FontWeight.Bold, color = Ink),
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** 预览态诚实标识：「地图预览 · 仅示意，非真实地图」；共享中收为「地图预览 · 仅示意」（始终有预览/仅示意字样）。 */
@Composable
private fun PreviewBadge(compact: Boolean) {
    GlassPill {
        MapGlyph(Modifier.size(13.dp), color = Color(0xFFA0705A))
        Spacer(Modifier.width(5.dp))
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(color = Ink, fontWeight = FontWeight.Bold)) { append("地图预览") }
                append(if (compact) " · 仅示意" else " · 仅示意，非真实地图")
            },
            style = TogetherType.Label.copy(color = Ink2, fontWeight = FontWeight.Normal, letterSpacing = 0.2.sp),
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** 对方在线态 pill：深字 + 极浅底（对比度 ≥4.5:1；四态命名保留：等待中 / 未共享 / 在线 / 离线）。 */
@Composable
private fun PartnerStatusPill(partner: PartnerInfo?) {
    val (text, fg, bg) = when {
        partner == null -> Triple("等待中", Muted, Warm)
        !partner.sharing -> Triple("未共享", CoralDeep, CoralSoft)
        partner.online -> Triple("在线", Green, GreenSoft)
        else -> Triple("离线", Ink2, Warm)
    }
    Row(
        modifier = Modifier.clip(RPill).background(bg).padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(5.dp).clip(CircleShape).background(fg))
        Spacer(Modifier.width(4.dp))
        Text(
            text,
            style = TogetherType.Label.copy(color = fg, fontWeight = FontWeight.Bold, letterSpacing = 0.2.sp),
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** 相距大数字：有距离 → 衬线大数字 + 单位（珊瑚深）；无距离 → 中性弱化「—」（不抢焦点）。 */
@Composable
private fun DistanceValue(distText: String?) {
    if (distText.isNullOrBlank()) {
        // 空值弱化：中性辅助色 + 小一号的破折号，不抢焦点（对比：有值时珊瑚深衬线大数字）
        Text(
            "—",
            style = TogetherType.Number.copy(color = Faint, fontWeight = FontWeight.Medium, fontSize = 24.sp, lineHeight = 30.sp),
            maxLines = 1,
            softWrap = false,
        )
        return
    }
    val i = distText.lastIndexOf(' ')
    val num = if (i > 0) distText.substring(0, i) else distText
    val unit = if (i > 0) distText.substring(i + 1) else null
    Row(verticalAlignment = Alignment.Bottom) {
        Text(num, style = TogetherType.Number, maxLines = 1, softWrap = false)
        if (!unit.isNullOrBlank()) {
            Spacer(Modifier.width(2.dp))
            Text(
                unit,
                style = TogetherType.Caption.copy(color = CoralDeep, fontWeight = FontWeight.Bold, fontSize = 13.sp, lineHeight = 16.sp),
                maxLines = 1,
                softWrap = false,
                modifier = Modifier.padding(bottom = 5.dp),
            )
        }
    }
}

/** 地址行尾「详情 / 收起」切换（可点；按压反馈）。 */
@Composable
private fun DetailToggle(expanded: Boolean, onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed) Motion.PressedScale else 1f,
        animationSpec = tween(Motion.Fast, easing = Motion.Standard),
        label = "detailPress",
    )
    Row(
        modifier = Modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .clip(RPill)
            .background(Warm)
            .border(1.dp, Line, RPill)
            .clickable(role = androidx.compose.ui.semantics.Role.Button, interactionSource = interaction, indication = null, onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            if (expanded) "收起" else "详情",
            style = TogetherType.Label.copy(color = CoralDeep, fontWeight = FontWeight.Bold, letterSpacing = 0.3.sp),
            maxLines = 1,
            softWrap = false,
        )
        Spacer(Modifier.width(1.dp))
        ChevronGlyph(9.dp, CoralDeep, up = expanded)
    }
}

/** 共享状态提示（原文案/语义保留；状态词加粗上色）。 */
@Composable
private fun rememberShareHint(sharing: Boolean, pauseSyncing: Boolean): AnnotatedString = remember(sharing, pauseSyncing) {
    when {
        sharing -> buildAnnotatedString {
            withStyle(SpanStyle(color = Green, fontWeight = FontWeight.Bold)) { append("正在共享位置") }
            append(" · 对方能看到你的位置")
        }
        pauseSyncing -> buildAnnotatedString {
            withStyle(SpanStyle(color = CoralDeep, fontWeight = FontWeight.Bold)) { append("正在暂停…") }
            append("（网络不好会自动重试）")
        }
        else -> buildAnnotatedString {
            withStyle(SpanStyle(color = CoralDeep, fontWeight = FontWeight.Bold)) { append("已关闭") }
            append(" · 对方看不到你的位置")
        }
    }
}

/** 行程推测卡（暖底、无边框；`行程推测 · 仅供参考` 语义保留；不可用时显示「暂时推测不了」）。 */
@Composable
private fun InferenceCard(text: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 4.dp, end = 4.dp, top = 2.dp, bottom = 4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            InferGlyph(13.dp, CoralDeep)
            Spacer(Modifier.width(5.dp))
            Text(
                "行程推测 · 仅供参考",
                style = TogetherType.Label.copy(color = CoralDeep, fontWeight = FontWeight.Bold, letterSpacing = 0.6.sp),
                maxLines = 1,
            )
        }
        Spacer(Modifier.height(4.dp))
        Text(text, style = TogetherType.BodySm.copy(color = Ink2, lineHeight = 20.sp))
    }
}

/** 展开态显式「停止共享」按钮（浅珊瑚底 + Danger 字；48dp 高；走 requestPause，fail-closed）。 */
@Composable
private fun StopShareButton(onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed) Motion.PressedScale else 1f,
        animationSpec = tween(Motion.Fast, easing = Motion.Standard),
        label = "stopPress",
    )
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 8.dp)
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .clip(R16)
            .background(Color(0xFFFBE9E6))
            .clickable(role = androidx.compose.ui.semantics.Role.Button, interactionSource = interaction, indication = null, onClick = onClick)
            .padding(vertical = 13.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            "停止共享",
            style = TogetherType.Body.copy(fontWeight = FontWeight.Bold, color = Danger, letterSpacing = 0.8.sp),
            maxLines = 1,
            softWrap = false,
        )
    }
}

/* ───────────────────────── 自绘线图标（无 emoji / 无新图标库；与 A 稿 SVG 对应） ───────────────────────── */

/** 齿轮（设置）：圆环 + 8 根短辐条。 */
@Composable
private fun GearGlyph(size: Dp, tint: Color) {
    Canvas(Modifier.size(size)) {
        val c = center
        val minD = this.size.minDimension
        val ringR = minD * 0.17f
        val sw = (minD * 0.10f).coerceAtLeast(1.2f)
        drawCircle(tint, radius = ringR, center = c, style = Stroke(width = sw))
        val r1 = minD * 0.31f
        val r2 = minD * 0.47f
        for (i in 0 until 8) {
            val a = Math.toRadians((i * 45).toDouble())
            drawLine(
                color = tint,
                start = Offset(c.x + (r1 * cos(a)).toFloat(), c.y + (r1 * sin(a)).toFloat()),
                end = Offset(c.x + (r2 * cos(a)).toFloat(), c.y + (r2 * sin(a)).toFloat()),
                strokeWidth = sw,
                cap = StrokeCap.Round,
            )
        }
    }
}

/** 地图图钉（地址行）：水滴形 + 白心。 */
@Composable
private fun PinGlyph(modifier: Modifier, tint: Color) {
    Canvas(modifier) {
        val s = size.minDimension / 48f
        val path = Path().apply {
            moveTo(24f * s, 43f * s)
            cubicTo(24f * s, 43f * s, 37f * s, 30.8f * s, 37f * s, 20.6f * s)
            cubicTo(37f * s, 13.6f * s, 31.2f * s, 8f * s, 24f * s, 8f * s)
            cubicTo(16.8f * s, 8f * s, 11f * s, 13.6f * s, 11f * s, 20.6f * s)
            cubicTo(11f * s, 30.8f * s, 24f * s, 43f * s, 24f * s, 43f * s)
            close()
        }
        drawPath(path, tint)
        drawCircle(Color(0xFFFFFDFB), radius = 5.6f * s, center = Offset(24f * s, 20.4f * s))
    }
}

/** 虚线地图小图标（预览徽标）：折页虚线 + 两圆点。 */
@Composable
private fun MapGlyph(modifier: Modifier, color: Color) {
    Canvas(modifier) {
        val s = size.minDimension / 48f
        val path = Path().apply {
            moveTo(7f * s, 12f * s)
            lineTo(18f * s, 8f * s)
            lineTo(30f * s, 12f * s)
            lineTo(41f * s, 8f * s)
            lineTo(41f * s, 36f * s)
            lineTo(30f * s, 40f * s)
            lineTo(18f * s, 36f * s)
            lineTo(7f * s, 40f * s)
            close()
        }
        drawPath(
            path,
            color,
            style = Stroke(
                width = 2.8f * s,
                join = StrokeJoin.Round,
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(4f * s, 4.6f * s), 0f),
            ),
        )
        drawCircle(color, radius = 2.6f * s, center = Offset(19f * s, 25f * s))
        drawCircle(color, radius = 2.6f * s, center = Offset(30f * s, 21f * s))
    }
}

/** 两人小图标（显示两人）：实心点 + 空心点 + 点线。 */
@Composable
private fun TwoDotsGlyph(size: Dp, color: Color) {
    Canvas(Modifier.size(size)) {
        val s = this.size.minDimension / 48f
        drawCircle(color, radius = 6.2f * s, center = Offset(13f * s, 31f * s))
        drawCircle(color, radius = 6.2f * s, center = Offset(35f * s, 17f * s), style = Stroke(width = 3.2f * s))
        drawLine(
            color = color,
            start = Offset(19f * s, 27.4f * s),
            end = Offset(30f * s, 19.6f * s),
            strokeWidth = 2.6f * s,
            cap = StrokeCap.Round,
            pathEffect = PathEffect.dashPathEffect(floatArrayOf(1f * s, 6.4f * s), 0f),
        )
    }
}

/** 小箭头（详情/收起）。 */
@Composable
private fun ChevronGlyph(size: Dp, tint: Color, up: Boolean) {
    Canvas(Modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val sw = (h * 0.36f).coerceAtLeast(1.3f)
        val path = Path().apply {
            if (up) {
                moveTo(w * 0.16f, h * 0.66f)
                lineTo(w * 0.5f, h * 0.34f)
                lineTo(w * 0.84f, h * 0.66f)
            } else {
                moveTo(w * 0.16f, h * 0.36f)
                lineTo(w * 0.5f, h * 0.66f)
                lineTo(w * 0.84f, h * 0.36f)
            }
        }
        drawPath(path, tint, style = Stroke(width = sw, cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}

/** 行程推测小花（5 点 + 白心；装饰性，语义由旁侧文字承担）。 */
@Composable
private fun InferGlyph(size: Dp, tint: Color) {
    Canvas(Modifier.size(size)) {
        val s = this.size.minDimension / 48f
        val pts = listOf(
            Triple(24f, 14f, 6f),
            Triple(14f, 22f, 6f),
            Triple(34f, 22f, 6f),
            Triple(18f, 32f, 6f),
            Triple(30f, 32f, 6f),
        )
        pts.forEachIndexed { i, (x, y, r) ->
            drawCircle(tint.copy(alpha = 0.92f - i * 0.07f), radius = r * s, center = Offset(x * s, y * s))
        }
        drawCircle(Color(0xFFFFF8F0), radius = 5f * s, center = Offset(24f * s, 23f * s))
    }
}
