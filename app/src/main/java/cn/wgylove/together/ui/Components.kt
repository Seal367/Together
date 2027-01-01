package cn.wgylove.together.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

const val PRIVACY_URL = "https://wgylove.cn/together/privacy.html"
const val TERMS_URL = "https://wgylove.cn/together/terms.html"
val APP_VERSION = cn.wgylove.together.BuildConfig.VERSION_NAME
const val CONTACT_EMAIL = "taoxiwen59@gmail.com"

/** 大陆手机号：11 位，1[3-9] 开头（与 API 契约一致）。 */
val PHONE_RE = Regex("^1[3-9]\\d{9}$")

/** 手机号脱敏展示（138****5678）；仅展示用，不用于请求。 */
fun maskPhone(phone: String): String {
    val p = phone.trim()
    return if (p.length == 11) p.take(3) + "****" + p.takeLast(4) else p
}

/** 打开外部链接（隐私政策/用户协议/邮件）；无可用应用则 Toast 提示。 */
fun openUrl(ctx: Context, url: String) {
    try {
        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (_: Throwable) {
        Toast.makeText(ctx, "没有可用的应用打开；可手动打开：$url", Toast.LENGTH_LONG).show()
    }
}

fun copyText(ctx: Context, label: String, text: String) {
    try {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText(label, text))
        Toast.makeText(ctx, "已复制", Toast.LENGTH_SHORT).show()
    } catch (_: Throwable) {
        Toast.makeText(ctx, "复制失败，请手动抄写", Toast.LENGTH_SHORT).show()
    }
}

/**
 * 装饰插画色（仅用于认证页底部暖色山坡与「双人小插图」，不承载信息，不作为语义 token）。
 * 语义颜色一律取 Theme.kt；这些是 A 稿插画自身的一套低对比暖色（山坡/小房子/树/品牌标渐变）。
 */
private object Illus {
    val HillTop = Color(0xFFFFEFE4)
    val HillMid = Color(0xFFFBE3D6)
    val HillFront = Color(0xFFF8D9C9)
    val HillTrail = Color(0xFFFFF8F2)
    val Roof = Color(0xFFEBA98B)
    val TreeLight = Color(0xFFB9CB9F)
    val TreeDark = Color(0xFFA2B989)
    val PinPaper = Color(0xFFFFF8F1)
    val PinBorder = Color(0xFFE5C9B8)
    val PageMid = Color(0xFFFFF9F4)
    val PageBottom = Color(0xFFFFF5EE)
}

/* ───────────────────────── 认证页背景（暖白渐变 + 晨光 + 底部山坡） ───────────────────────── */

/**
 * 认证页/设置页统一暖白背景（A「朝夕」a-bg）：暖白竖向渐变 + 右上晨光 + 左下暖光；
 * [hills] = true 时在底部画暖色山坡（登录/配对/等待/同意/加载）；设置页只留渐变与晨光。
 * 纯装饰、不含信息；内容用 verticalScroll 滚动，底部留 150dp 给山坡，静态时文字不压山坡。
 */
@Composable
fun WarmBackdrop(modifier: Modifier = Modifier, hills: Boolean = true) {
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        drawRect(Brush.verticalGradient(listOf(Bg, Illus.PageMid, Illus.PageBottom)))
        // 右上晨光（桃色，极低对比；纯氛围）
        drawRect(
            Brush.radialGradient(
                colors = listOf(Peach.copy(alpha = 0.85f), Peach.copy(alpha = 0f)),
                center = Offset(w * 0.88f, -h * 0.06f),
                radius = w * 0.86f,
            )
        )
        // 左下暖光
        drawRect(
            Brush.radialGradient(
                colors = listOf(PeachSoft.copy(alpha = 0.95f), PeachSoft.copy(alpha = 0f)),
                center = Offset(-w * 0.08f, h * 0.98f),
                radius = w * 0.72f,
            )
        )
        if (hills) drawHills(w, h)
    }
}

/** 底部山坡（设计稿 1080×400 的等比缩放；贴屏幕底部 150dp 高）。 */
private fun DrawScope.drawHills(w: Float, h: Float) {
    val hillH = 150.dp.toPx().coerceAtMost(h * 0.34f)
    val top = h - hillH
    val kx = w / 1080f
    val ky = hillH / 400f
    fun px(v: Float) = v * kx
    fun py(v: Float) = top + v * ky

    // 三层山坡（由远及近）
    drawPath(
        Path().apply {
            moveTo(px(0f), py(236f))
            cubicTo(px(170f), py(166f), px(330f), py(204f), px(512f), py(174f))
            cubicTo(px(720f), py(140f), px(880f), py(184f), px(1080f), py(142f))
            lineTo(px(1080f), py(400f))
            lineTo(px(0f), py(400f))
            close()
        },
        Illus.HillTop,
    )
    drawPath(
        Path().apply {
            moveTo(px(0f), py(288f))
            cubicTo(px(220f), py(228f), px(430f), py(268f), px(650f), py(244f))
            cubicTo(px(830f), py(224f), px(960f), py(254f), px(1080f), py(228f))
            lineTo(px(1080f), py(400f))
            lineTo(px(0f), py(400f))
            close()
        },
        Illus.HillMid,
    )
    drawPath(
        Path().apply {
            moveTo(px(0f), py(342f))
            cubicTo(px(260f), py(300f), px(520f), py(332f), px(760f), py(316f))
            cubicTo(px(900f), py(306f), px(1000f), py(318f), px(1080f), py(306f))
            lineTo(px(1080f), py(400f))
            lineTo(px(0f), py(400f))
            close()
        },
        Illus.HillFront,
    )
    // 小径（点状）
    drawPath(
        Path().apply {
            moveTo(px(96f), py(300f))
            cubicTo(px(200f), py(268f), px(300f), py(286f), px(396f), py(272f))
        },
        Illus.HillTrail,
        style = Stroke(
            width = 2.dp.toPx(),
            cap = StrokeCap.Round,
            pathEffect = PathEffect.dashPathEffect(floatArrayOf(0.1f, 6.dp.toPx())),
        ),
    )
    // 两间小房子（暖赭屋顶 + 纸白墙）
    fun house(cx: Float, roofTop: Float, roofW: Float, roofH: Float, wallW: Float, wallH: Float) {
        val roof = Path().apply {
            moveTo(px(cx - roofW / 2f), py(roofTop + roofH))
            lineTo(px(cx), py(roofTop))
            lineTo(px(cx + roofW / 2f), py(roofTop + roofH))
            close()
        }
        drawPath(roof, Illus.Roof)
        drawRoundRect(
            color = Illus.HillTrail,
            topLeft = Offset(px(cx - wallW / 2f), py(roofTop + roofH - 2f)),
            size = Size(px(wallW), wallH * ky),
            cornerRadius = CornerRadius(px(5f), px(5f)),
        )
    }
    house(212f, 226f, 52f, 24f, 36f, 28f)
    house(870f, 200f, 48f, 22f, 32f, 24f)
    // 三丛小树
    fun tree(cx: Float, cy: Float, r: Float) {
        drawCircle(Illus.TreeLight, radius = px(r), center = Offset(px(cx), py(cy)))
        drawCircle(Illus.TreeDark, radius = px(r * 0.6f), center = Offset(px(cx - r * 0.55f), py(cy + r * 0.45f)))
    }
    tree(320f, 246f, 18f)
    tree(760f, 238f, 16f)
    tree(1000f, 252f, 20f)
}

/* ───────────────────────── 品牌 ───────────────────────── */

/** 品牌标记：珊瑚渐变圆角块 + 「在」字（不用爱心/emoji 当图标）。 */
@Composable
fun BrandMark(size: Dp = 56.dp) {
    val shape = RoundedCornerShape((size.value * 0.30f).dp)
    Box(
        modifier = Modifier
            .size(size)
            .shadow(elevation = 6.dp, shape = shape, clip = false, ambientColor = CoralBtn, spotColor = CoralBtn)
            .clip(shape)
            .background(Brush.linearGradient(listOf(CoralBtn, CoralDeep))),
        contentAlignment = Alignment.Center,
    ) {
        Text("在", color = PureWhite, fontSize = (size.value * 0.50f).sp, fontWeight = FontWeight.Bold)
    }
}

/** 「在一起」字标（登录/配对/等待/同意/加载页品牌列；字距放宽，像手帐题头）。 */
@Composable
fun BrandWordmark(modifier: Modifier = Modifier, fontSize: TextUnit = 16.5.sp) {
    Text(
        "在一起",
        modifier = modifier,
        style = TogetherType.H3.copy(
            color = Ink,
            fontWeight = FontWeight.Bold,
            letterSpacing = 2.sp,
            fontSize = fontSize,
            lineHeight = (fontSize.value * 1.35f).sp,
        ),
    )
}

/** 顶部品牌小胶囊（主页/弹窗标题用）：小色块 + 在一起。 */
@Composable
fun BrandCapsule() {
    Row(verticalAlignment = Alignment.CenterVertically) {
        val shape = RoundedCornerShape(8.dp)
        Box(
            modifier = Modifier
                .size(24.dp)
                .clip(shape)
                .background(Brush.linearGradient(listOf(CoralBtn, CoralDeep))),
            contentAlignment = Alignment.Center,
        ) {
            Text("在", color = PureWhite, fontSize = 12.5.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.width(7.dp))
        Text(
            "在一起",
            style = TogetherType.H3.copy(color = Ink, fontWeight = FontWeight.Bold, letterSpacing = 1.5.sp, fontSize = 15.sp, lineHeight = 20.sp),
        )
    }
}

/* ───────────────────────── 容器 / 分隔 / 小节 ───────────────────────── */

/** 纸感白卡：细边线 + 20 圆角，不用重阴影（A 稿纸卡）。 */
@Composable
fun PaperCard(
    modifier: Modifier = Modifier,
    padding: PaddingValues = PaddingValues(18.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = R20,
        color = Paper,
        border = BorderStroke(1.dp, Line),
        shadowElevation = 0.dp,
    ) {
        Column(Modifier.padding(padding), content = content)
    }
}

@Composable
fun ThinDivider(modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().height(1.dp).background(Line))
}

/** 小节标签（设置分组）：珊瑚点 + 墨色小标（A 稿 a-sec）。 */
@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Row(modifier = modifier, verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(5.dp).clip(RPill).background(Coral))
        Spacer(Modifier.width(6.dp))
        Text(
            text,
            style = TogetherType.Label.copy(color = Ink2, fontWeight = FontWeight.Bold, letterSpacing = 0.8.sp),
        )
    }
}

/* ───────────────────────── 按钮 ───────────────────────── */

/** 主按钮：CoralBtn 实底 + 白字（≥5:1），16 圆角，52 高；按压 0.97 回弹；loading 转圈并禁用。 */
@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    busy: Boolean = false,
    busyText: String = text,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val active = enabled && !busy
    val scale by animateFloatAsState(
        targetValue = if (pressed && active) Motion.PressedScale else 1f,
        animationSpec = tween(durationMillis = Motion.Fast, easing = Motion.EaseOut),
        label = "primaryPress",
    )
    Button(
        onClick = onClick,
        enabled = active,
        modifier = modifier
            .fillMaxWidth()
            .height(52.dp)
            .shadow(elevation = 8.dp, shape = R16, clip = false, ambientColor = CoralBtn, spotColor = CoralBtn)
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
            },
        shape = R16,
        colors = ButtonDefaults.buttonColors(
            containerColor = CoralBtn,
            contentColor = PureWhite,
            // 不可用：中性浅底 + 墨字（不用低对比半透明白字）；忙时仍用珊瑚底 + 白字（≥5:1）
            disabledContainerColor = if (busy) CoralBtn else Chip,
            disabledContentColor = if (busy) PureWhite else Ink2,
        ),
        elevation = ButtonDefaults.buttonElevation(defaultElevation = 0.dp, pressedElevation = 0.dp, disabledElevation = 0.dp),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 0.dp),
        interactionSource = interaction,
    ) {
        if (busy) {
            CircularProgressIndicator(Modifier.size(18.dp), color = PureWhite, strokeWidth = 2.dp)
            Spacer(Modifier.width(8.dp))
            Text(busyText, style = TogetherType.Button, maxLines = 1)
        } else {
            Text(text, style = TogetherType.Button, maxLines = 1)
        }
    }
}

/** 次按钮（获取验证码等）：浅珊瑚底 + 深珊瑚字；倒计时禁用用可读中性灰（≥4.5:1）。 */
@Composable
fun TonalButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    busy: Boolean = false,
) {
    val active = enabled && !busy
    Button(
        onClick = onClick,
        enabled = active,
        modifier = modifier.height(52.dp),
        shape = R14,
        colors = ButtonDefaults.buttonColors(
            containerColor = CoralSoft,
            contentColor = CoralDeep,
            disabledContainerColor = Chip,
            disabledContentColor = Ink2,
        ),
        elevation = ButtonDefaults.buttonElevation(defaultElevation = 0.dp, pressedElevation = 0.dp, disabledElevation = 0.dp),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 0.dp),
    ) {
        if (busy) {
            CircularProgressIndicator(Modifier.size(16.dp), color = CoralDeep, strokeWidth = 2.dp)
        } else {
            Text(
                text,
                style = TogetherType.Button.copy(
                    fontSize = 13.sp,
                    letterSpacing = 0.sp,
                    color = if (active) CoralDeep else Ink2,
                ),
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

/** 描边按钮（取消/再想想等次要操作）：纸白底 + Line2 描边 + 墨字。 */
@Composable
fun GhostButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.height(52.dp),
        shape = R16,
        border = BorderStroke(1.2.dp, if (enabled) Line2 else Line),
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = Paper,
            contentColor = Ink,
            disabledContentColor = Muted,
        ),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
    ) {
        Text(
            text,
            style = TogetherType.Button.copy(color = if (enabled) Ink else Muted, letterSpacing = 0.2.sp),
            maxLines = 1,
        )
    }
}

/** 文字链（隐私政策/用户协议/退出登录等）。 */
@Composable
fun TextLink(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    color: Color = CoralDeep,
    fontSize: TextUnit = 13.sp,
    fontWeight: FontWeight = FontWeight.Medium,
) {
    Text(
        text,
        modifier = modifier
            .clip(R8)
            .clickable { onClick() }
            .padding(horizontal = 4.dp, vertical = 6.dp),
        color = color,
        fontSize = fontSize,
        fontWeight = fontWeight,
    )
}

/* ───────────────────────── 提示条 / 小标签 ───────────────────────── */

/** 提示条：普通提示（浅珊瑚 + 深珊瑚字）/ 错误（浅红 + 危险红字），均 ≥5:1。 */
@Composable
fun NoticeBanner(text: String, modifier: Modifier = Modifier, danger: Boolean = false) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = R16,
        color = if (danger) DangerSoft else CoralSoft,
    ) {
        Text(
            text,
            style = TogetherType.BodySm.copy(
                color = if (danger) Danger else CoralDeep,
                lineHeight = 20.sp,
            ),
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp),
        )
    }
}

/** 暖色提示块（配对页说明等）：Warm 底 + Ink2 字（≥6:1），不是错误、不是警告。 */
@Composable
fun HintBox(text: String, modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = R16,
        color = Warm,
    ) {
        Text(
            text,
            style = TogetherType.BodySm.copy(color = Ink2, lineHeight = 20.sp),
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
        )
    }
}

/** 白色小胶囊按钮（浮在地图上；HomeScreen 仍会引用）。 */
@Composable
fun PillButton(text: String, onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .clip(RPill)
            .background(PureWhite.copy(alpha = 0.96f))
            .border(1.dp, Line, RPill)
            .clickable { onClick() }
            .padding(horizontal = 14.dp, vertical = 9.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, style = TogetherType.BodySm.copy(color = Ink, fontWeight = FontWeight.SemiBold), maxLines = 1)
    }
}

/** 分段选中胶囊（配对页 创建/输入 切换；外层由 PairScreen 套 Chip 分段底）。 */
@Composable
fun PillToggle(text: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .height(40.dp)
            .shadow(elevation = if (selected) 3.dp else 0.dp, shape = R16, clip = false)
            .clip(R16)
            .background(if (selected) PureWhite else Color.Transparent)
            .border(1.dp, if (selected) Line else Color.Transparent, R16)
            .clickable { onClick() },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            style = TogetherType.Body.copy(
                fontSize = 14.sp,
                color = if (selected) CoralDeep else Ink2,
                fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            ),
            maxLines = 1,
        )
    }
}

/** 设置页时长/选项胶囊（4/6/12/24 小时）。 */
@Composable
fun SelectChip(text: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .height(36.dp)
            .clip(RPill)
            .background(if (selected) CoralBtn else Chip)
            .clickable { onClick() }
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            style = TogetherType.BodySm.copy(
                color = if (selected) PureWhite else Ink2,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                letterSpacing = 0.2.sp,
            ),
            maxLines = 1,
        )
    }
}

/* ───────────────────────── 勾选 / 输入 / 开关 ───────────────────────── */

/** 勾选（Canvas 画对勾，不用 emoji/图标库）：未选纸白 + Line2 边；选中 CoralBtn + 白勾。 */
@Composable
fun CheckMark(checked: Boolean, modifier: Modifier = Modifier, size: Dp = 20.dp) {
    val shape = R8
    Box(
        modifier = modifier
            .size(size)
            .clip(shape)
            .background(if (checked) CoralBtn else PureWhite)
            .border(1.5.dp, if (checked) CoralBtn else Line2, shape),
        contentAlignment = Alignment.Center,
    ) {
        if (checked) {
            Canvas(Modifier.size(size * 0.56f)) {
                val w = this.size.width
                val h = this.size.height
                val stroke = 2.dp.toPx()
                drawLine(PureWhite, Offset(w * 0.10f, h * 0.54f), Offset(w * 0.40f, h * 0.84f), strokeWidth = stroke, cap = StrokeCap.Round)
                drawLine(PureWhite, Offset(w * 0.40f, h * 0.84f), Offset(w * 0.92f, h * 0.18f), strokeWidth = stroke, cap = StrokeCap.Round)
            }
        }
    }
}

/** 输入框统一配色：暖白底（Bg）+ 细边线 + 珊瑚聚焦边；占位/辅助 Muted（≥4.5:1）。 */
@Composable
fun paperFieldColors() = OutlinedTextFieldDefaults.colors(
    focusedBorderColor = CoralBtn,
    unfocusedBorderColor = Line2,
    disabledBorderColor = Line,
    errorBorderColor = Danger,
    focusedLabelColor = CoralDeep,
    unfocusedLabelColor = Muted,
    disabledLabelColor = Faint,
    errorLabelColor = Danger,
    cursorColor = CoralBtn,
    errorCursorColor = Danger,
    focusedTextColor = Ink,
    unfocusedTextColor = Ink,
    disabledTextColor = Muted,
    errorTextColor = Ink,
    focusedContainerColor = Bg,
    unfocusedContainerColor = Bg,
    disabledContainerColor = Bg,
    errorContainerColor = Bg,
    focusedPlaceholderColor = Muted,
    unfocusedPlaceholderColor = Muted,
    disabledPlaceholderColor = Faint,
    errorPlaceholderColor = Muted,
)

/** 珊瑚色开关（统一圆角/配色；Material3 Switch 自带 48dp 触控与 180ms 动画）。 */
@Composable
fun CoralSwitch(checked: Boolean, onCheckedChange: (Boolean) -> Unit, modifier: Modifier = Modifier) {
    Switch(
        checked = checked,
        onCheckedChange = onCheckedChange,
        modifier = modifier,
        colors = SwitchDefaults.colors(
            checkedThumbColor = PureWhite,
            checkedTrackColor = CoralBtn,
            checkedBorderColor = Color.Transparent,
            uncheckedThumbColor = PureWhite,
            uncheckedTrackColor = Line2,
            uncheckedBorderColor = Color.Transparent,
        ),
    )
}

/* ───────────────────────── 设置行 ───────────────────────── */

/** 设置行：文字 + 可选右侧说明 + 细 chevron；危险行用 Danger + 半粗。 */
@Composable
fun SettingRow(
    text: String,
    modifier: Modifier = Modifier,
    trailing: String? = null,
    danger: Boolean = false,
    showChevron: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button) { onClick() }
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text,
            style = TogetherType.Body.copy(
                color = if (danger) Danger else Ink,
                fontWeight = if (danger) FontWeight.SemiBold else FontWeight.Normal,
            ),
            modifier = Modifier.weight(1f),
        )
        if (!trailing.isNullOrBlank()) {
            Text(trailing, style = TogetherType.BodySm.copy(color = Muted), modifier = Modifier.padding(start = 8.dp))
        }
        if (showChevron) {
            Spacer(Modifier.width(6.dp))
            ChevronRightIcon(color = if (danger) Danger.copy(alpha = 0.55f) else Faint, size = 16.dp)
        }
    }
}

/** 开关行：标题 + 说明 + 开关（设置页；不整行切换，避免误触隐私/推测开关）。 */
@Composable
fun SwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(vertical = 7.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = TogetherType.Body.copy(color = Ink, fontWeight = FontWeight.SemiBold))
            Spacer(Modifier.height(3.dp))
            Text(subtitle, style = TogetherType.Caption.copy(color = Muted, lineHeight = 18.sp))
        }
        Spacer(Modifier.width(12.dp))
        CoralSwitch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

/* ───────────────────────── 自绘小图标（细线；不引图标库） ───────────────────────── */

/** 右尖括号（设置行尾）。 */
@Composable
fun ChevronRightIcon(color: Color = Faint, modifier: Modifier = Modifier, size: Dp = 16.dp) {
    Canvas(modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = 1.8.dp.toPx()
        drawPath(
            Path().apply {
                moveTo(w * 0.34f, h * 0.20f)
                lineTo(w * 0.66f, h * 0.50f)
                lineTo(w * 0.34f, h * 0.80f)
            },
            color,
            style = Stroke(width = stroke, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}

/** 返回箭头（设置页顶部圆钮）。 */
@Composable
fun BackArrowIcon(color: Color = Ink, modifier: Modifier = Modifier, size: Dp = 18.dp) {
    Canvas(modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = 2.dp.toPx()
        drawPath(
            Path().apply {
                moveTo(w * 0.62f, h * 0.20f)
                lineTo(w * 0.34f, h * 0.50f)
                lineTo(w * 0.62f, h * 0.80f)
            },
            color,
            style = Stroke(width = stroke, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}

/** 盾牌+对勾（安全与求助 / 同意页「请留意」）。 */
@Composable
fun ShieldIcon(color: Color = CoralDeep, modifier: Modifier = Modifier, size: Dp = 18.dp) {
    Canvas(modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = 1.6.dp.toPx()
        drawPath(
            Path().apply {
                moveTo(w * 0.50f, h * 0.10f)
                lineTo(w * 0.84f, h * 0.22f)
                lineTo(w * 0.84f, h * 0.50f)
                cubicTo(w * 0.84f, h * 0.70f, w * 0.68f, h * 0.84f, w * 0.50f, h * 0.92f)
                cubicTo(w * 0.32f, h * 0.84f, w * 0.16f, h * 0.70f, w * 0.16f, h * 0.50f)
                lineTo(w * 0.16f, h * 0.22f)
                close()
            },
            color,
            style = Stroke(width = stroke, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
        drawPath(
            Path().apply {
                moveTo(w * 0.35f, h * 0.50f)
                lineTo(w * 0.46f, h * 0.62f)
                lineTo(w * 0.66f, h * 0.38f)
            },
            color,
            style = Stroke(width = stroke, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}

/** 复制图标（等待页「复制配对码」）。 */
@Composable
fun CopyIcon(color: Color = PureWhite, modifier: Modifier = Modifier, size: Dp = 16.dp) {
    Canvas(modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = 1.6.dp.toPx()
        val r = CornerRadius(2.5.dp.toPx(), 2.5.dp.toPx())
        drawRoundRect(
            color = color,
            topLeft = Offset(w * 0.32f, h * 0.08f),
            size = Size(w * 0.58f, h * 0.66f),
            cornerRadius = r,
            style = Stroke(width = stroke),
        )
        drawRoundRect(
            color = color,
            topLeft = Offset(w * 0.10f, h * 0.26f),
            size = Size(w * 0.58f, h * 0.66f),
            cornerRadius = r,
            style = Stroke(width = stroke),
        )
    }
}

/* ───────────────────────── 认证页小插图（纯装饰；装饰文字不进无障碍树） ───────────────────────── */

/**
 * 配对页双人小插图（A 稿 02）：左「哲」珊瑚圆钉、右虚线「TA」、中间「6 位码」纸签、点状小径。
 * 固定 220×60dp；字体随系统字号缩放时最多轻微溢出，不影响信息（装饰性，无关键文字）。
 */
@Composable
fun PairIllustration(modifier: Modifier = Modifier) {
    Box(
        modifier = modifier.fillMaxWidth().height(66.dp),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(width = 220.dp, height = 60.dp)
                .clearAndSetSemantics { },
        ) {
            Canvas(Modifier.fillMaxSize()) {
                val kx = size.width / 220f
                val ky = size.height / 60f
                fun px(v: Float) = v * kx
                fun py(v: Float) = v * ky

                // 点状小径：左圆钉 → 纸签 → 右虚线圆
                drawPath(
                    Path().apply {
                        moveTo(px(23f), py(45f))
                        cubicTo(px(55f), py(8.8f), px(98f), py(8f), px(125.7f), py(24.9f))
                        cubicTo(px(153f), py(40.8f), px(184.6f), py(40.8f), px(200f), py(26f))
                    },
                    Illus.PinBorder,
                    style = Stroke(
                        width = 2.dp.toPx(),
                        cap = StrokeCap.Round,
                        pathEffect = PathEffect.dashPathEffect(floatArrayOf(0.1f, 6.dp.toPx())),
                    ),
                )
                // 左：我（珊瑚圆钉 + 白环）
                drawCircle(CoralBtn, radius = 12.5.dp.toPx(), center = Offset(px(23f), py(45f)))
                drawCircle(PureWhite, radius = 12.5.dp.toPx(), center = Offset(px(23f), py(45f)), style = Stroke(2.5.dp.toPx()))
                // 右：TA（纸白圆 + 虚线边）
                drawCircle(Illus.PinPaper, radius = 12.5.dp.toPx(), center = Offset(px(200f), py(26f)))
                drawCircle(
                    Illus.PinBorder,
                    radius = 12.5.dp.toPx(),
                    center = Offset(px(200f), py(26f)),
                    style = Stroke(
                        width = 1.8.dp.toPx(),
                        pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx())),
                    ),
                )
                // 中：6 位码纸签
                val pillTopLeft = Offset(px(98f), py(14f))
                val pillSize = Size(px(48f), py(24f))
                drawRoundRect(
                    color = PureWhite,
                    topLeft = pillTopLeft,
                    size = pillSize,
                    cornerRadius = CornerRadius(px(12f), px(12f)),
                )
                drawRoundRect(
                    color = Line,
                    topLeft = pillTopLeft,
                    size = pillSize,
                    cornerRadius = CornerRadius(px(12f), px(12f)),
                    style = Stroke(1.dp.toPx()),
                )
            }
            // 装饰文字（由外层 clearAndSetSemantics 清掉，不参与读屏/自动化检索）
            Box(Modifier.offset(x = 9.dp, y = 31.dp).size(28.dp), contentAlignment = Alignment.Center) {
                Text("哲", style = TextStyle(fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.Bold, color = PureWhite))
            }
            Box(Modifier.offset(x = 186.dp, y = 12.dp).size(28.dp), contentAlignment = Alignment.Center) {
                Text("TA", style = TextStyle(fontSize = 9.5.sp, lineHeight = 12.sp, fontWeight = FontWeight.Bold, color = Muted))
            }
            Box(Modifier.offset(x = 98.dp, y = 14.dp).size(width = 48.dp, height = 24.dp), contentAlignment = Alignment.Center) {
                Text("6 位码", style = TextStyle(fontSize = 10.5.sp, lineHeight = 13.sp, fontWeight = FontWeight.Bold, color = CoralDeep))
            }
        }
    }
}
