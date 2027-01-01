package cn.wgylove.together.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.wgylove.together.Api
import cn.wgylove.together.ApiError
import cn.wgylove.together.Prefs
import cn.wgylove.together.VerifyResult
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * 登录页（0.4.0 方向 A「朝夕」版式；业务逻辑/文案与 0.3.0 一致，见 docs/COPY-0.3.0.md §3）：
 * 手机号（11 位、数字键盘）→ 获取验证码（60s 倒计时）→ 6 位验证码 → 登录 / 注册；
 * 协议勾选（默认不勾选；未勾选点登录 → 明确提示）；test 模式仅当响应含 devCode 才自动填入并提示。
 * 旧版升级用户：本地 legacyToken 随 verify 上送以绑定原配对；登录后按 paired 进主页/配对页。
 *
 * 版式（A 01）：暖白底 + 底部暖色山坡；品牌标/字标 → 标题 → 副标 → 纸卡（手机号/验证码+获取验证码/协议/全宽主按钮）
 * → 底部三行辅助（未收到/邮箱/18+）。整页可滚；底部留 150dp 给山坡。
 */
@Composable
fun LoginScreen(
    legacyToken: String?,
    notice: String?,
    onLoggedIn: (VerifyResult, String) -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var phone by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var agree by remember { mutableStateOf(false) }
    var countdown by remember { mutableStateOf(0) }
    var sending by remember { mutableStateOf(false) }
    var sentOnce by remember { mutableStateOf(false) }
    var verifying by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var devHint by remember { mutableStateOf<String?>(null) }
    var sentHint by remember { mutableStateOf<String?>(null) }

    // 60s 重发倒计时
    LaunchedEffect(countdown) {
        if (countdown > 0) {
            delay(1000L)
            countdown -= 1
        }
    }

    val onSend: () -> Unit = {
        val p = phone.trim()
        error = null
        if (!PHONE_RE.matches(p)) {
            error = "手机号不对，检查一下是不是 11 位。"
        } else if (!sending && countdown == 0) {
            sending = true
            scope.launch {
                try {
                    val r = Api.sendCode(p)
                    countdown = 60
                    sentOnce = true
                    val d = r.devCode
                    if (!d.isNullOrBlank()) {
                        // 仅 test 模式响应会带 devCode；生产无此字段 → 不自动填、不提示
                        code = d
                        devHint = "测试模式：验证码已自动填入（5 分钟内有效）"
                        sentHint = null
                    } else {
                        devHint = null
                        sentHint = "验证码已发送，5 分钟内有效。"
                    }
                    error = null
                } catch (e: ApiError) {
                    error = e.message
                    if (e.status == 429 && e.retryAfterSec != null) countdown = e.retryAfterSec.coerceIn(1, 120)
                } catch (_: Exception) {
                    error = "网络好像不通，检查一下网络再试。"
                } finally {
                    sending = false
                }
            }
        }
    }

    val onVerify: () -> Unit = {
        val p = phone.trim()
        val c = code.trim()
        error = null
        when {
            !agree -> error = "先勾选同意《隐私政策》和《用户协议》再登录。"
            !PHONE_RE.matches(p) -> error = "手机号不对，检查一下是不是 11 位。"
            c.length != 6 || c.any { !it.isDigit() } -> error = "验证码是 6 位数字。"
            !verifying -> {
                verifying = true
                scope.launch {
                    try {
                        val r = Api.verifyCode(p, c, legacyToken, Prefs.deviceId)
                        // 手机号脱敏：优先取服务端 /auth/me；失败则本地按同一规则脱敏（不存明文）
                        val masked = runCatching { Api.me(r.accountToken).phoneMasked }.getOrNull()
                            .orEmpty().ifBlank { maskPhone(p) }
                        onLoggedIn(r, masked)
                    } catch (e: ApiError) {
                        error = e.message
                    } catch (_: Exception) {
                        error = "网络好像不通，检查一下网络再试。"
                    } finally {
                        verifying = false
                    }
                }
            }
        }
    }

    val agreeText = buildAnnotatedString {
        append("我已阅读并同意")
        withLink(
            LinkAnnotation.Url(
                PRIVACY_URL,
                TextLinkStyles(style = SpanStyle(color = CoralDeep, fontWeight = FontWeight.SemiBold)),
            ),
        ) { append("《隐私政策》") }
        append("和")
        withLink(
            LinkAnnotation.Url(
                TERMS_URL,
                TextLinkStyles(style = SpanStyle(color = CoralDeep, fontWeight = FontWeight.SemiBold)),
            ),
        ) { append("《用户协议》") }
    }

    val mailText = buildAnnotatedString {
        append("登录遇到问题？发邮件到 ")
        withStyle(SpanStyle(color = CoralDeep, fontWeight = FontWeight.SemiBold)) { append(CONTACT_EMAIL) }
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
            Row(verticalAlignment = Alignment.CenterVertically) {
                BrandMark(32.dp)
                Spacer(Modifier.width(8.dp))
                BrandWordmark()
            }
            Spacer(Modifier.height(24.dp))
            Text("手机号登录", style = TogetherType.Display, textAlign = TextAlign.Center)
            Spacer(Modifier.height(6.dp))
            Text(
                "首次登录会自动注册。",
                style = TogetherType.BodySm.copy(color = Muted),
                textAlign = TextAlign.Center,
            )

            if (!notice.isNullOrBlank()) {
                Spacer(Modifier.height(14.dp))
                NoticeBanner(notice)
            }
            if (!legacyToken.isNullOrBlank()) {
                Spacer(Modifier.height(14.dp))
                NoticeBanner("登录后会保留原来的配对。")
            }

            Spacer(Modifier.height(18.dp))
            PaperCard(padding = PaddingValues(horizontal = 16.dp, vertical = 18.dp)) {
                OutlinedTextField(
                    value = phone,
                    onValueChange = { v ->
                        phone = v.filter { it.isDigit() }.take(11)
                        error = null
                    },
                    label = { Text("手机号") },
                    placeholder = { Text("11 位手机号") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    shape = R14,
                    colors = paperFieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "手机号只用于登录、账号安全和找回；注销账号就删掉。",
                    style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp),
                    modifier = Modifier.padding(start = 2.dp, top = 6.dp),
                )
                Spacer(Modifier.height(12.dp))
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    OutlinedTextField(
                        value = code,
                        onValueChange = { v ->
                            code = v.filter { it.isDigit() }.take(6)
                            error = null
                            devHint = null
                        },
                        label = { Text("验证码") },
                        placeholder = { Text("6 位数字") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        shape = R14,
                        colors = paperFieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(10.dp))
                    TonalButton(
                        text = when {
                            countdown > 0 -> "${countdown} 秒后重新发送"
                            sending -> "发送中…"
                            sentOnce -> "重新发送"
                            else -> "获取验证码"
                        },
                        onClick = onSend,
                        enabled = countdown == 0,
                        busy = sending,
                        modifier = Modifier.widthIn(min = 104.dp),
                    )
                }
                if (!devHint.isNullOrBlank() || !sentHint.isNullOrBlank()) {
                    Spacer(Modifier.height(6.dp))
                    Text(
                        devHint ?: sentHint ?: "",
                        style = TogetherType.Caption.copy(color = CoralDeep, lineHeight = 18.sp),
                        modifier = Modifier.padding(start = 2.dp),
                    )
                }

                Spacer(Modifier.height(14.dp))
                Row(verticalAlignment = Alignment.Top, modifier = Modifier.fillMaxWidth()) {
                    CheckMark(
                        checked = agree,
                        size = 22.dp,
                        modifier = Modifier.toggleable(
                            value = agree,
                            role = Role.Checkbox,
                            onValueChange = { v ->
                                agree = v
                                if (v) error = null
                            },
                        ),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        agreeText,
                        style = TogetherType.BodySm.copy(color = Ink2, lineHeight = 20.sp),
                        modifier = Modifier.weight(1f),
                    )
                }

                if (!error.isNullOrBlank()) {
                    Spacer(Modifier.height(12.dp))
                    NoticeBanner(error ?: "", danger = true)
                }

                Spacer(Modifier.height(16.dp))
                PrimaryButton(
                    text = "登录",
                    onClick = onVerify,
                    busy = verifying,
                    busyText = "登录中…",
                )
            }

            Spacer(Modifier.height(20.dp))
            Text(
                "没收到短信？核对手机号，60 秒后可重发。",
                style = TogetherType.Caption.copy(color = Muted),
                textAlign = TextAlign.Center,
                lineHeight = 18.sp,
                modifier = Modifier.padding(horizontal = 8.dp),
            )
            Spacer(Modifier.height(8.dp))
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
                modifier = Modifier
                    .clip(R8)
                    .clickable { openUrl(ctx, "mailto:$CONTACT_EMAIL") }
                    .padding(horizontal = 6.dp, vertical = 6.dp),
            ) {
                Text(mailText, style = TogetherType.Caption.copy(color = Muted), textAlign = TextAlign.Center)
            }
            Spacer(Modifier.height(2.dp))
            Text("仅限 18 岁以上使用。", style = TogetherType.Caption.copy(color = Muted))
        }
    }
}
