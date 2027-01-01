package cn.wgylove.together.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.wgylove.together.Api
import cn.wgylove.together.ApiError
import cn.wgylove.together.Prefs
import cn.wgylove.together.TogetherState
import kotlinx.coroutines.launch

/**
 * 配对页（A 02；0.3.0 逻辑不变：已用手机号登录、但还没有配对时进入；用账号 token 调 /pair/create 或 /pair/join）。
 * 成功后由 MainScreen 重新拉 /state：对方还没加入 → 等待页；已加入 → 主页。
 * 401（会话失效）→ 回登录页；不再用旧 member token。
 * 版式：品牌标/字标 →「和 TA 配对」+ 副标（含原「一个人生成配对码，另一个人输入」）→ 双人小插图
 * → 胶囊分段（创建配对码 / 我有配对码）→ 纸卡（昵称、提示、CTA）→ 底部说明/协议/退出登录。
 */
@Composable
fun PairScreen(
    token: String,
    notice: String?,
    onPaired: () -> Unit,
    onSessionExpired: (String) -> Unit,
    onLoggedOut: (String?) -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var tab by remember { mutableStateOf(0) } // 0 创建 / 1 加入
    var name by remember { mutableStateOf(Prefs.myName) }
    var code by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var loggingOut by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun handlePairError(e: ApiError, onAlreadyPaired: () -> Unit) {
        when {
            e.status == 401 -> onSessionExpired("登录已过期，重新登录一下。")
            e.code == "already_paired" -> onAlreadyPaired()
            else -> error = e.message
        }
    }

    Box(Modifier.fillMaxSize().background(Bg)) {
        WarmBackdrop(Modifier.matchParentSize(), hills = true)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = Space.screen)
                .padding(top = 40.dp, bottom = 150.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            BrandMark(40.dp)
            Spacer(Modifier.height(10.dp))
            BrandWordmark()
            Spacer(Modifier.height(14.dp))
            Text("和 TA 配对", style = TogetherType.Display, textAlign = TextAlign.Center)
            Spacer(Modifier.height(6.dp))
            Text(
                "开始互相看到位置 · 一个人生成配对码，另一个人输入",
                style = TogetherType.BodySm.copy(color = Muted),
                textAlign = TextAlign.Center,
            )

            if (!notice.isNullOrBlank()) {
                Spacer(Modifier.height(14.dp))
                NoticeBanner(notice)
            }

            PairIllustration(Modifier.padding(top = 2.dp))

            // 胶囊分段：创建配对码 / 我有配对码
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(R20)
                    .background(Chip)
                    .padding(4.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PillToggle(
                    text = "创建配对码",
                    selected = tab == 0,
                    onClick = { tab = 0; error = null },
                    modifier = Modifier.weight(1f),
                )
                PillToggle(
                    text = "我有配对码",
                    selected = tab == 1,
                    onClick = { tab = 1; error = null },
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(12.dp))

            PaperCard(padding = PaddingValues(horizontal = 16.dp, vertical = 18.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { v -> if (v.length <= 12) { name = v; error = null } },
                    label = { Text("你的昵称（TA 会看到）") },
                    placeholder = { Text("选填") },
                    singleLine = true,
                    shape = R14,
                    colors = paperFieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "留空显示「TA」，配对后不能改。",
                    style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
                    modifier = Modifier.padding(start = 2.dp, top = 6.dp),
                )
                Spacer(Modifier.height(14.dp))
                if (tab == 0) {
                    HintBox("把配对码发给对方，等对方输入就好。")
                    Spacer(Modifier.height(14.dp))
                    PrimaryButton(
                        text = "生成配对码",
                        onClick = {
                            if (busy) return@PrimaryButton
                            busy = true
                            error = null
                            scope.launch {
                                try {
                                    val r = Api.createPair(token, Prefs.deviceId, name.trim())
                                    Prefs.myName = name.trim()
                                    if (r.code.isNotBlank()) Prefs.coupleCode = r.code
                                    error = null
                                    onPaired()
                                } catch (e: ApiError) {
                                    handlePairError(e) { onPaired() }
                                } catch (_: Exception) {
                                    error = "网络好像不通，检查一下网络再试。"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                        enabled = !busy,
                        busy = busy,
                        busyText = "生成中…",
                    )
                } else {
                    OutlinedTextField(
                        value = code,
                        onValueChange = { v ->
                            code = v.uppercase().filter { it.isLetterOrDigit() }.take(6)
                            error = null
                        },
                        label = { Text("对方的 6 位配对码") },
                        placeholder = { Text("例如 K7M2Q9") },
                        singleLine = true,
                        shape = R14,
                        colors = paperFieldColors(),
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.Characters,
                            keyboardType = KeyboardType.Ascii,
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(14.dp))
                    PrimaryButton(
                        text = "加入配对",
                        onClick = {
                            if (busy || code.length != 6) return@PrimaryButton
                            busy = true
                            error = null
                            scope.launch {
                                try {
                                    val r = Api.joinPair(token, code, Prefs.deviceId, name.trim())
                                    Prefs.myName = name.trim()
                                    if (r.code.isNotBlank()) Prefs.coupleCode = r.code
                                    error = null
                                    onPaired()
                                } catch (e: ApiError) {
                                    handlePairError(e) { onPaired() }
                                } catch (_: Exception) {
                                    error = "网络好像不通，检查一下网络再试。"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                        enabled = !busy && code.length == 6,
                        busy = busy,
                        busyText = "加入中…",
                    )
                }
                if (!error.isNullOrBlank()) {
                    Spacer(Modifier.height(12.dp))
                    NoticeBanner(error ?: "", danger = true)
                }
            }

            Spacer(Modifier.height(16.dp))
            Text(
                "配对成功后，在主页打开「共享我的位置」才开始互相看到位置；随时可以关掉或解除。",
                style = TogetherType.BodySm.copy(color = Muted),
                textAlign = TextAlign.Center,
                lineHeight = 20.sp,
                modifier = Modifier.padding(horizontal = 6.dp),
            )
            Spacer(Modifier.height(4.dp))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                TextLink("《隐私政策》", { openUrl(ctx, PRIVACY_URL) }, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                TextLink("《用户协议》", { openUrl(ctx, TERMS_URL) }, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
            Spacer(Modifier.height(2.dp))
            TextLink(
                text = if (loggingOut) "正在退出…" else "退出登录",
                onClick = {
                    if (loggingOut) return@TextLink
                    loggingOut = true
                    scope.launch {
                        runCatching { Api.logout(token) }
                        onLoggedOut("已退出登录。")
                    }
                },
                color = Muted,
                fontSize = 13.sp,
                fontWeight = FontWeight.Normal,
            )
        }
    }
}

/**
 * 等待对方加入（A 07；0.3.0 逻辑不变：配对码已生成、pending）：显示 6 位配对码 + 复制 + 取消。
 * 取消 = /unpair（删 pending 配对；账号保留）→ 回配对页。取消 fail-closed 语义不变：只有服务端确认/明确未配对才提示已取消；
 * 网络失败保留原位并提示重试；401 回登录页。
 *
 * 无障碍/自动化：6 个码块视觉上是 6 个独立木牌，读屏与 UI dump 以整码（如 K7M2Q9）暴露（clearAndSetSemantics）。
 */
@Composable
fun WaitingScreen(
    state: TogetherState,
    token: String,
    onUnpaired: (String) -> Unit,
    onSessionExpired: (String) -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    val code = state.couple?.code.orEmpty()
    val chars = if (code.isBlank()) List(6) { "" } else code.take(6).padEnd(6, ' ').map { it.toString() }

    Box(Modifier.fillMaxSize().background(Bg)) {
        WarmBackdrop(Modifier.matchParentSize(), hills = true)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = Space.screen)
                .padding(top = 40.dp, bottom = 150.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            BrandMark(40.dp)
            Spacer(Modifier.height(10.dp))
            BrandWordmark()
            Spacer(Modifier.height(14.dp))
            Text("把配对码发给 TA", style = TogetherType.Display, textAlign = TextAlign.Center)
            Spacer(Modifier.height(6.dp))
            Text(
                "TA 在「在一起」里输入后，你们就能互相看到位置了",
                style = TogetherType.BodySm.copy(color = Muted),
                textAlign = TextAlign.Center,
            )

            Spacer(Modifier.height(20.dp))
            PaperCard(padding = PaddingValues(horizontal = 14.dp, vertical = 16.dp)) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        "配对码",
                        style = TogetherType.Caption.copy(
                            color = Muted,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 3.sp,
                            lineHeight = 18.sp,
                        ),
                    )
                    Spacer(Modifier.height(12.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clearAndSetSemantics {
                                // 整码暴露给读屏/UI dump（如 K7M2Q9）；readPairCode 按整码检索，不能只暴露单字符
                                this[SemanticsProperties.Text] = listOf(AnnotatedString(code))
                            },
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        for (ch in chars) {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .height(62.dp)
                                    .clip(R14)
                                    .background(Warm)
                                    .border(1.dp, Line, R14),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    ch,
                                    style = TogetherType.Code.copy(letterSpacing = 0.sp, lineHeight = 38.sp),
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                    Spacer(Modifier.height(10.dp))
                    Text("24 小时内有效，只能用一次", style = TogetherType.Caption.copy(color = Muted))
                }
            }

            Spacer(Modifier.height(16.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth(),
            ) {
                PrimaryButton(
                    text = "复制配对码",
                    onClick = { copyText(ctx, "配对码", code) },
                    modifier = Modifier.weight(1f),
                )
                GhostButton(
                    text = "取消",
                    onClick = {
                        if (busy) return@GhostButton
                        busy = true
                        err = null
                        scope.launch {
                            try {
                                Api.unpair(token)
                                onUnpaired("已取消，重新配对吧。")
                            } catch (e: ApiError) {
                                when {
                                    e.status == 401 -> onSessionExpired("登录已过期，重新登录一下。")
                                    e.code == "not_paired" || e.status == 409 -> onUnpaired("已取消，重新配对吧。")
                                    else -> err = "没成功，请稍后再试。"
                                }
                            } catch (_: Exception) {
                                err = "网络好像不通，还没取消成功；检查一下网络再试。"
                            } finally {
                                busy = false
                            }
                        }
                    },
                    enabled = !busy,
                    modifier = Modifier.width(96.dp),
                )
            }
            if (!err.isNullOrBlank()) {
                Spacer(Modifier.height(10.dp))
                NoticeBanner(err ?: "", danger = true)
            }
            Spacer(Modifier.height(20.dp))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                CircularProgressIndicator(Modifier.size(15.dp), color = CoralBtn, strokeWidth = 2.dp)
                Spacer(Modifier.width(8.dp))
                Text(
                    "等 TA 输入中…",
                    style = TogetherType.BodySm.copy(color = Ink2, fontWeight = FontWeight.SemiBold),
                )
            }
            Spacer(Modifier.height(10.dp))
            Text(
                "配对码只发给信任的人。不小心泄露了，点「取消」重新生成一个。",
                style = TogetherType.Caption.copy(color = Muted),
                textAlign = TextAlign.Center,
                lineHeight = 18.sp,
                modifier = Modifier.padding(horizontal = 8.dp),
            )
            Spacer(Modifier.height(18.dp))
            WaitDots()
        }
    }
}

/** 等待页底部三个小点装饰（A 稿 a-waitdeco；纯装饰，无信息）。 */
@Composable
private fun WaitDots() {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
        Box(Modifier.size(width = 24.dp, height = 1.5.dp).background(Line2))
        Spacer(Modifier.width(7.dp))
        Box(Modifier.size(4.dp).clip(RPill).background(Peach))
        Spacer(Modifier.width(5.dp))
        Box(Modifier.size(5.dp).clip(RPill).background(Coral))
        Spacer(Modifier.width(5.dp))
        Box(Modifier.size(4.dp).clip(RPill).background(Peach))
        Spacer(Modifier.width(7.dp))
        Box(Modifier.size(width = 24.dp, height = 1.5.dp).background(Line2))
    }
}
