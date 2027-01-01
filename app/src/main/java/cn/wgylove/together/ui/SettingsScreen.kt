package cn.wgylove.together.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.wgylove.together.Api
import cn.wgylove.together.ApiError
import cn.wgylove.together.Prefs
import kotlinx.coroutines.launch

/**
 * 设置（A 05；0.3.0 全屏二级页，分组可滚动；文案见 docs/COPY-0.3.0.md §7/§8）：
 * 账号（头像/手机号脱敏/配对码/退出登录/注销账号）→ **隐私与安全（安全与求助 + 解除配对）前置**
 * → 行程推测（默认关闭）→ 关闭 App 后更新位置 → 更多（检查更新/隐私政策/用户协议/关于与说明/联系开发者/版本）。
 * Lead 裁决：**不新增设置页共享开关**；「解除配对」从"危险操作"前移到「隐私与安全」（红行 + 二次确认不变）。
 * 所有弹窗（退出/注销/解除/安全与求助/关于）文案与 fail-closed 逻辑与 0.3.0 一致；技术词只在「关于与说明」二级弹窗与隐私政策里。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(
    phoneMasked: String,
    coupleCode: String,
    token: String,
    aOn: Boolean,
    aAllow: Boolean,
    onAnalysisOn: (Boolean) -> Unit,
    onAnalysisAllow: (Boolean) -> Unit,
    bgOn: Boolean,
    bgHours: Int,
    bgPermOk: Boolean,
    onBgOn: (Boolean) -> Unit,
    onBgHours: (Int) -> Unit,
    onOpenAppSettings: () -> Unit,
    onCheckUpdate: () -> Unit,
    onBack: () -> Unit,
    onUnpaired: (String) -> Unit,
    onSessionExpired: (String) -> Unit,
    onLoggedOut: (String?) -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var dialog by remember { mutableStateOf<String?>(null) }
    var opBusy by remember { mutableStateOf(false) }
    var opError by remember { mutableStateOf<String?>(null) }
    val masked = phoneMasked.ifBlank { Prefs.phoneMasked.ifBlank { "已登录" } }
    val avatarChar = Prefs.myName.trim().take(1).ifBlank { "在" }
    val deleteFail = "注销没成功，请稍后再试；如果一直失败，可以发邮件到 $CONTACT_EMAIL。"
    val unpairNetFail = "网络好像不通，还没解除成功；检查一下网络再试。"

    fun openDialog(tag: String) {
        opError = null
        opBusy = false
        dialog = tag
    }

    Box(Modifier.fillMaxSize().background(Bg)) {
        WarmBackdrop(Modifier.matchParentSize(), hills = false)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(bottom = 32.dp),
        ) {
            // 顶部：返回圆钮（读屏/自动化名「返回」）+ 居中标题
            Box(Modifier.fillMaxWidth().padding(horizontal = 12.dp).padding(top = 2.dp, bottom = 2.dp)) {
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .clip(CircleShape)
                        .clickable(role = Role.Button, onClick = onBack)
                        .semantics { contentDescription = "返回" }
                        .align(Alignment.CenterStart),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(Paper)
                            .border(1.dp, Line, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        BackArrowIcon(color = Ink, size = 18.dp)
                    }
                }
                Text(
                    "设置",
                    style = TogetherType.H3.copy(color = Ink, fontWeight = FontWeight.Bold, letterSpacing = 1.sp),
                    modifier = Modifier.align(Alignment.Center),
                )
            }

            Column(Modifier.padding(horizontal = Space.screen)) {
                Spacer(Modifier.height(8.dp))

                // ── 账号 ──
                SectionLabel("账号", Modifier.padding(start = 4.dp))
                Spacer(Modifier.height(4.dp))
                PaperCard(padding = PaddingValues(horizontal = 16.dp, vertical = 2.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(R12)
                                .background(Brush.linearGradient(listOf(Peach, PeachSoft))),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                avatarChar,
                                style = TogetherType.H3.copy(color = CoralDeep, fontWeight = FontWeight.Bold),
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text("手机号 $masked", style = TogetherType.H3.copy(color = Ink))
                            if (coupleCode.isNotBlank()) {
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    "配对码 $coupleCode（已配对）",
                                    style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
                                )
                            }
                        }
                    }
                    ThinDivider()
                    SettingRow("退出登录") { openDialog("logout") }
                    ThinDivider()
                    SettingRow("注销账号", danger = true) { openDialog("delete") }
                }

                // ── 隐私与安全（前置：安全与求助 + 解除配对；不新增共享开关） ──
                Spacer(Modifier.height(10.dp))
                SectionLabel("隐私与安全", Modifier.padding(start = 4.dp))
                Spacer(Modifier.height(4.dp))
                PaperCard(padding = PaddingValues(horizontal = 16.dp, vertical = 2.dp)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clickable(role = Role.Button) { openDialog("safety") }
                            .padding(vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ShieldIcon(color = CoralDeep, size = 18.dp)
                        Spacer(Modifier.width(8.dp))
                        Text("安全与求助", style = TogetherType.Body.copy(color = Ink), modifier = Modifier.weight(1f))
                        Spacer(Modifier.width(6.dp))
                        ChevronRightIcon(color = Faint, size = 16.dp)
                    }
                    ThinDivider()
                    SettingRow("解除配对", danger = true) { openDialog("unpair") }
                }

                // ── 行程推测（默认关闭） ──
                Spacer(Modifier.height(10.dp))
                SectionLabel("行程推测（默认关闭）", Modifier.padding(start = 4.dp))
                Spacer(Modifier.height(4.dp))
                PaperCard(padding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)) {
                    Text(
                        "按最近几小时的位置，猜 TA 在走路、骑车还是开车；只是参考，可能不准。你俩都打开才会显示，任一方关掉就停。",
                        style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    Spacer(Modifier.height(2.dp))
                    SwitchRow("推测 TA 的行程", "打开后，主页会显示对 TA 的推测（也要 TA 允许）", aOn, onAnalysisOn)
                    SwitchRow("允许 TA 推测我", "打开后，TA 才能看到对你的推测", aAllow, onAnalysisAllow)
                    Spacer(Modifier.height(2.dp))
                    ThinDivider()
                    SettingRow("怎么算的？", showChevron = true) { openDialog("about") }
                }

                // ── 关闭 App 后更新位置 ──
                Spacer(Modifier.height(10.dp))
                SectionLabel("关闭 App 后更新位置", Modifier.padding(start = 4.dp))
                Spacer(Modifier.height(4.dp))
                PaperCard(padding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)) {
                    SwitchRow(
                        "关闭 App 后也更新位置（默认开）",
                        "每 $bgHours 小时更新一次；共享关着就不更新。",
                        bgOn,
                        onBgOn,
                    )
                    if (bgOn) {
                        Spacer(Modifier.height(4.dp))
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            for (h in Prefs.BG_HOURS) {
                                SelectChip(
                                    text = "$h 小时",
                                    selected = bgHours == h,
                                    onClick = { onBgHours(h) },
                                )
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                        if (bgPermOk) {
                            Text(
                                "定位权限已设为「始终允许」",
                                style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
                            )
                        } else {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    "需要把定位权限设为「始终允许」",
                                    style = TogetherType.BodySm.copy(color = CoralDeep, fontWeight = FontWeight.SemiBold),
                                    modifier = Modifier.weight(1f),
                                )
                                TextLink(
                                    "去设置",
                                    onOpenAppSettings,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(
                            "系统省电或厂商后台限制可能让更新晚一点，耗电很少。",
                            style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
                        )
                    }
                }

                // ── 更多 ──
                Spacer(Modifier.height(10.dp))
                SectionLabel("更多", Modifier.padding(start = 4.dp))
                Spacer(Modifier.height(4.dp))
                PaperCard(padding = PaddingValues(horizontal = 16.dp, vertical = 2.dp)) {
                    SettingRow("检查更新") { onCheckUpdate() }
                    ThinDivider()
                    SettingRow("隐私政策") { openUrl(ctx, PRIVACY_URL) }
                    ThinDivider()
                    SettingRow("用户协议") { openUrl(ctx, TERMS_URL) }
                    ThinDivider()
                    SettingRow("关于与说明") { openDialog("about") }
                    ThinDivider()
                    SettingRow("联系开发者") { openUrl(ctx, "mailto:$CONTACT_EMAIL") }
                    ThinDivider()
                    SettingRow("版本", trailing = APP_VERSION, showChevron = false) {}
                }

                Spacer(Modifier.height(22.dp))
                Text(
                    "在一起 $APP_VERSION",
                    style = TogetherType.Caption.copy(color = Muted),
                    modifier = Modifier.fillMaxWidth(),
                    textAlign = TextAlign.Center,
                )
            }
        }
    }

    // ── 退出登录确认 ──
    if (dialog == "logout") {
        PaperDialog(
            title = "退出登录？",
            onDismiss = { if (!opBusy) dialog = null },
            confirmText = if (opBusy) "正在退出…" else "退出登录",
            onConfirm = {
                if (opBusy) return@PaperDialog
                opBusy = true
                opError = null
                scope.launch {
                    // 尽力通知服务端撤销当前 session；即使网络失败也清本地登录态（不把 token 留在本机）
                    runCatching { Api.logout(token) }
                    opBusy = false
                    onLoggedOut("已退出登录。再登录还能看到原来的配对。")
                }
            },
            confirmEnabled = !opBusy,
            dismissText = "取消",
            onDismissClick = { if (!opBusy) dialog = null },
            error = opError,
        ) {
            Text("退出后要重新用手机号登录。配对不会解除，再登录还能看到原来的配对。", style = TogetherType.Body,)
        }
    }

    // ── 注销账号（二次确认；fail-closed：没拿到服务器确认不清本地） ──
    if (dialog == "delete") {
        PaperDialog(
            title = "注销账号？",
            onDismiss = { if (!opBusy) dialog = null },
            confirmText = if (opBusy) "正在注销…" else "注销账号",
            onConfirm = {
                if (opBusy) return@PaperDialog
                opBusy = true
                opError = null
                scope.launch {
                    try {
                        Api.deleteAccount(token)
                        opBusy = false
                        onLoggedOut("账号已注销。想继续用，重新注册吧。")
                    } catch (e: ApiError) {
                        opBusy = false
                        if (e.status == 401) onSessionExpired("登录已过期，重新登录后再看 TA。") else opError = deleteFail
                    } catch (_: Exception) {
                        opBusy = false
                        opError = deleteFail
                    }
                }
            },
            confirmEnabled = !opBusy,
            confirmDanger = true,
            dismissText = "再想想",
            onDismissClick = { if (!opBusy) dialog = null },
            error = opError,
        ) {
            Text(
                "注销后：你和 TA 的配对会解除，TA 看不到你的位置；账号、手机号、位置和行程推测记录都会被删除；不能恢复。想继续用，要重新注册、重新配对。",
                style = TogetherType.Body,
            )
        }
    }

    // ── 解除配对确认（二次确认 + fail-closed；解除失败/网络失败保留弹窗与提示，不清本地） ──
    if (dialog == "unpair") {
        PaperDialog(
            title = "解除配对？",
            onDismiss = { if (!opBusy) dialog = null },
            confirmText = if (opBusy) "正在解除…" else "解除配对",
            onConfirm = {
                if (opBusy) return@PaperDialog
                opBusy = true
                opError = null
                scope.launch {
                    try {
                        Api.unpair(token)
                        opBusy = false
                        onUnpaired("已解除配对，重新配对吧。")
                    } catch (e: ApiError) {
                        opBusy = false
                        when {
                            e.status == 401 -> onSessionExpired("登录已过期，重新登录后再看 TA。")
                            e.code == "not_paired" || e.status == 409 -> onUnpaired("已解除配对，重新配对吧。")
                            else -> opError = "没成功，请稍后再试。"
                        }
                    } catch (_: Exception) {
                        opBusy = false
                        opError = unpairNetFail
                    }
                }
            },
            confirmEnabled = !opBusy,
            confirmDanger = true,
            dismissText = "再想想",
            onDismissClick = { if (!opBusy) dialog = null },
            error = opError,
        ) {
            Text(
                "解除后，你们都会看不到对方的位置，配对和位置会被删掉；想再一起看，得重新配对。",
                style = TogetherType.Body,
            )
        }
    }

    // ── 安全与求助 ──
    if (dialog == "safety") {
        PaperDialog(
            title = "安全与求助",
            onDismiss = { dialog = null },
            confirmText = "知道了",
            onConfirm = { dialog = null },
        ) {
            SafetyContent()
        }
    }

    // ── 关于与说明（二级：技术词只放这里；唯一允许出现规则/非大模型/SHA-256 的主界面入口） ──
    if (dialog == "about") {
        PaperDialog(
            title = "关于与说明",
            onDismiss = { dialog = null },
            confirmText = "关闭",
            onConfirm = { dialog = null },
        ) {
            AboutContent()
        }
    }
}

// ───────────────────────────── 弹窗基础件 ─────────────────────────────

@Composable
private fun PaperDialog(
    title: String,
    onDismiss: () -> Unit,
    confirmText: String,
    onConfirm: () -> Unit,
    confirmEnabled: Boolean = true,
    confirmDanger: Boolean = false,
    dismissText: String? = null,
    onDismissClick: (() -> Unit)? = null,
    error: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        shape = R24,
        containerColor = PureWhite,
        tonalElevation = 0.dp,
        title = { Text(title, style = TogetherType.DialogTitle) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                content()
                if (!error.isNullOrBlank()) {
                    Spacer(Modifier.height(10.dp))
                    NoticeBanner(error ?: "", danger = true)
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onConfirm, enabled = confirmEnabled) {
                Text(
                    confirmText,
                    style = TogetherType.Body.copy(
                        color = if (confirmDanger) Danger else CoralDeep,
                        fontWeight = FontWeight.SemiBold,
                    ),
                )
            }
        },
        dismissButton = if (dismissText != null) {
            {
                TextButton(
                    onClick = { if (onDismissClick != null) onDismissClick() else onDismiss() },
                    enabled = confirmEnabled,
                ) {
                    Text(dismissText, style = TogetherType.Body.copy(color = Muted))
                }
            }
        } else {
            null
        },
    )
}

@Composable
private fun SafetyContent() {
    Text("如果怀疑被跟踪或被滥用：", style = TogetherType.Body.copy(color = Ink, fontWeight = FontWeight.SemiBold))
    Spacer(Modifier.height(8.dp))
    val lines = listOf(
        "先解除配对：设置 → 解除配对。",
        "再去系统设置里关掉本应用的定位和通知权限，或者直接卸载。",
        "能留的证据留着：截图、聊天记录。",
        "紧急情况打 110 / 120；妇女维权热线 12338。也可以向网信、市场监管部门投诉，或发邮件到 $CONTACT_EMAIL。",
    )
    for (l in lines) {
        Text(l, style = TogetherType.BodySm.copy(color = Ink, lineHeight = 21.sp))
        Spacer(Modifier.height(7.dp))
    }
    Spacer(Modifier.height(4.dp))
    Text(
        "定位有误差；这个 App 只适合日常互相关心，不能替代紧急救援。",
        style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
    )
}

@Composable
private fun AboutContent() {
    val items = listOf(
        "行程推测怎么算" to "根据最近 3 小时内最多 24 个位置点，估算移动速度和停留时间。定位有误差，无法确定出行方式或目的地。",
        "关闭 App 后怎么更新" to "关掉 App 后，系统会按你选的间隔（默认 6 小时）叫醒 App 取一次 GPS 并上报，所以不会常驻通知。系统省电或厂商后台限制可能让它晚一点；共享关着就不更新。",
        "应用内更新怎么装" to "下载完会核对安装包（SHA-256）和签名，再交给系统安装界面。同签名才能覆盖安装，数据不会丢；不会静默安装。第一次需要允许「安装未知应用」。",
        "账号与登录" to "用手机号和验证码登录，首次登录会自动注册。登录后原来的配对会保留。手机号只用于登录、账号安全和找回，注销账号就删掉。验证码 5 分钟内有效，只能输错 5 次，不会写进日志。",
        "地图与定位" to "地图和定位由高德地图提供；定位优先用高德，不可用时回退到手机系统 GPS（都只用 GPS）。",
    )
    for ((k, v) in items) {
        Text(k, style = TogetherType.Body.copy(color = Ink, fontWeight = FontWeight.SemiBold))
        Spacer(Modifier.height(2.dp))
        Text(v, style = TogetherType.BodySm.copy(color = Ink2, lineHeight = 20.sp))
        Spacer(Modifier.height(10.dp))
    }
}
