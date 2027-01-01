package cn.wgylove.together.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import cn.wgylove.together.Api
import cn.wgylove.together.ApiError
import cn.wgylove.together.AppState
import cn.wgylove.together.Prefs
import cn.wgylove.together.TogetherState
import cn.wgylove.together.service.BgLocationWorker
import cn.wgylove.together.service.ShareService
import kotlinx.coroutines.delay

/**
 * 根流程（0.3.0 强制手机号登录）：
 *  无 consent → 同意页
 *  无账号登录态（token 空 / accountId 空；旧版升级用户只有 legacyToken）→ 登录页（强制）
 *  已登录且未配对（/state paired:false）→ 配对页 → 等待页（pending）→ 主页
 *  已登录且已配对 → 主页
 *
 * 401（会话失效/被解除）→ 停服务、清登录态与配对缓存、回登录页并按「是否曾配对」给提示。
 * 退出登录 / 注销账号 → 清本地登录态 → 回登录页（注销成功提示「账号已注销」）。
 */
@Composable
fun TogetherRoot() {
    val appCtx = LocalContext.current.applicationContext
    var consent by remember { mutableStateOf(Prefs.consent) }
    var token by remember { mutableStateOf(Prefs.token) }
    var accountId by remember { mutableStateOf(Prefs.accountId) }
    var notice by remember { mutableStateOf<String?>(null) }
    var pairNotice by remember { mutableStateOf<String?>(null) }

    val clearLocal: () -> Unit = {
        runCatching { ShareService.stop(appCtx) }
        AppState.myFix.value = null
        Prefs.clearSession()
    }

    if (!consent) {
        ConsentScreen(onAgree = {
            Prefs.consent = true
            consent = true
            // F-2：同意后才安排「关闭 App 后后台更新」周期任务（未同意时 schedule 会取消任务）
            runCatching { BgLocationWorker.schedule(appCtx) }
        })
        return
    }

    val t = token
    if (t.isNullOrBlank() || accountId.isBlank()) {
        // 未登录（含旧版升级：token 已搬进 legacyToken，强制登录绑定）→ 登录页；确保前台共享服务已停
        LaunchedEffect(Unit) { runCatching { ShareService.stop(appCtx) } }
        LoginScreen(
            legacyToken = Prefs.legacyToken,
            notice = notice,
            onLoggedIn = { r, masked ->
                val hadLegacy = !Prefs.legacyToken.isNullOrBlank()
                Prefs.token = r.accountToken
                Prefs.accountId = r.accountId
                Prefs.phoneMasked = masked
                Prefs.legacyToken = null
                // boundLegacy=true → 保留原配对/共享意图/昵称；否则旧配对已不可恢复 → 清配对缓存
                if (!r.boundLegacy) {
                    Prefs.coupleCode = ""
                    Prefs.sharingOn = false
                }
                pairNotice = if (!r.boundLegacy && hadLegacy && !r.paired) "原来的配对已经不在了；登录后重新配对吧。" else null
                notice = null
                accountId = r.accountId
                token = r.accountToken
            },
        )
    } else {
        MainScreen(
            token = t,
            initialNotice = pairNotice,
            onSessionExpired = { m ->
                clearLocal()
                accountId = ""
                token = null
                pairNotice = null
                notice = m
            },
            onLoggedOut = { m ->
                clearLocal()
                accountId = ""
                token = null
                pairNotice = null
                notice = m
            },
        )
    }
}

/**
 * 已登录壳：轮询 /state → 未配对（配对页）/ 等待对方加入 / 主页；统一处理 401 与解除配对。
 * 0.3.0：路由按 couple 是否存在判断——/state 未配对时返回 {paired:false, couple:null} → 配对页（不会因 couple 为 null 崩溃）；
 * 待对方加入（couple.pending）→ 等待页；已加入 → 主页。这样即使服务端对 pending 的 paired 字段口径不同也不会走错页。
 */
@Composable
private fun MainScreen(
    token: String,
    initialNotice: String?,
    onSessionExpired: (String) -> Unit,
    onLoggedOut: (String?) -> Unit,
) {
    val appCtx = LocalContext.current.applicationContext
    var state by remember { mutableStateOf<TogetherState?>(null) }
    var netError by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf(initialNotice) }
    var tick by remember { mutableStateOf(0) }

    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(token, tick, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            var failures = 0
            while (true) {
                try {
                    val fresh = Api.getState(token)
                    val prev = state
                    val freshHasCouple = fresh.couple != null
                    val prevHadCouple = prev?.couple != null
                    // 以 couple 是否存在判断「有没有配对」：待对方加入（pending）也算已有配对（走等待页）。
                    if (prevHadCouple && !freshHasCouple) {
                        // 配对被对方解除（或服务端认为已解除）：停服务、清配对缓存，配对页给提示
                        runCatching { ShareService.stop(appCtx) }
                        AppState.myFix.value = null
                        Prefs.clearPairing()
                        if (notice == null) notice = "已解除配对，重新配对吧。"
                    }
                    failures = 0
                    state = fresh
                    netError = null
                    // 记下当前配对码（只作「曾配对/已配对」提示用；401 时区分提示文案）
                    val code = fresh.couple?.code.orEmpty()
                    if (freshHasCouple && code.isNotBlank() && Prefs.coupleCode != code) Prefs.coupleCode = code
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (e: ApiError) {
                    if (e.status == 401) {
                        val hadPair = Prefs.coupleCode.isNotBlank()
                        onSessionExpired(if (hadPair) "登录已过期，重新登录后再看 TA。" else "登录已过期，重新登录一下。")
                        return@repeatOnLifecycle
                    }
                    netError = e.message
                } catch (_: Exception) {
                    netError = "网络好像不通，检查一下网络。"
                }
                if (netError != null) failures = (failures + 1).coerceAtMost(4)
                delay(4000L shl (failures - 1).coerceAtLeast(0))
            }
        }
    }

    // 解除配对成功（自己解除 / 取消等待）：停服务、清配对缓存，回配对页并提示
    val onUnpaired: (String) -> Unit = { m ->
        runCatching { ShareService.stop(appCtx) }
        AppState.myFix.value = null
        Prefs.clearPairing()
        notice = m
        tick += 1
    }

    val st = state
    when {
        st == null -> LoadingView(netError)
        // 未配对（账号还没有 member；server 返回 paired:false, couple:null）→ 配对页（不崩）
        st.couple == null -> PairScreen(
            token = token,
            notice = notice,
            onPaired = {
                notice = null
                tick += 1
            },
            onSessionExpired = onSessionExpired,
            onLoggedOut = onLoggedOut,
        )
        st.couple?.pending == true -> WaitingScreen(
            state = st,
            token = token,
            onUnpaired = onUnpaired,
            onSessionExpired = onSessionExpired,
        )
        else -> HomeScreen(
            state = st,
            token = token,
            netError = netError,
            onUnpaired = onUnpaired,
            onSessionExpired = onSessionExpired,
            onLoggedOut = onLoggedOut,
        )
    }
}

/**
 * 加载/连接页（仅样式；路由与 401/登出逻辑在 TogetherRoot/MainScreen，不变）：
 * 暖白底 + 底部山坡；品牌标/字标 + 珊瑚转圈 +「正在连接…」；网络错误用浅红提示条（Danger 6.19:1）。
 */
@Composable
private fun LoadingView(error: String?) {
    Box(Modifier.fillMaxSize().background(Bg)) {
        WarmBackdrop(Modifier.matchParentSize(), hills = true)
        Column(
            modifier = Modifier.fillMaxSize().padding(horizontal = 32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            BrandMark(48.dp)
            Spacer(Modifier.height(10.dp))
            BrandWordmark()
            Spacer(Modifier.height(28.dp))
            CircularProgressIndicator(
                color = CoralBtn,
                strokeWidth = 2.5.dp,
                modifier = Modifier.size(26.dp),
            )
            Spacer(Modifier.height(14.dp))
            Text("正在连接…", style = TogetherType.BodySm.copy(color = Muted))
            if (!error.isNullOrBlank()) {
                Spacer(Modifier.height(14.dp))
                NoticeBanner(error, danger = true)
            }
        }
    }
}
