package cn.wgylove.together.ui

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Together 0.4.0 设计系统（方向 A「朝夕」：暖白珊瑚粉 · 温柔治愈 · 精致克制）。
 *
 * 真相源：together/docs/DESIGN.md；本文件是 Compose token 的单一落点。
 * 约定：
 *  - 颜色：正文/辅助文字必须 ≥4.5:1；主按钮白字 on CoralBtn ≥5:1。Coral 只作装饰/强调，不用于小字正文。
 *  - 字号：只使用 TogetherType 的层级（Display/H1/H2/H3/Body/BodySm/Caption/Label/Button/Number），不随手写 sp。
 *  - 圆角：控件 14/16，卡片 20，底部面板 24，胶囊 50；不混用 6/7 等零散值。
 *  - 间距：4 的倍数（4/8/12/16/20/24/28/32）；页面左右 20dp（主页地图浮层 14dp）。
 *  - 动效：只做"帮助理解"的过渡（面板 240ms、开关/选择 180ms、按压 0.97）；尊重系统减弱动效（见 motionEnabled）。
 *  - 旧 token 名（Rose/Bg/Ink/...）保留为别名，避免既有组件编译断裂；新代码用语义名。
 */

/* ───────────── 颜色（方向 A；与 DESIGN.md 对照度表一致） ───────────── */

/** 品牌珊瑚（装饰/强调/选中态；不用于小字正文，白字 on 此色仅 3.6:1）。 */
val Coral = Color(0xFFE8506B)
/** 深珊瑚（链接/浅底上的强调文字；on Bg ≈5.7:1）。 */
val CoralDeep = Color(0xFFB23A50)
/** 主按钮/开关底色（白字 ≥5:1）。 */
val CoralBtn = Color(0xFFC23850)
/** 极浅珊瑚底（提示条/次级按钮）。 */
val CoralSoft = Color(0xFFFDEDEF)
/** 暖白页面底。 */
val Bg = Color(0xFFFFFBF8)
/** 暖色层次（卡内浅底/地图纸感）。 */
val Warm = Color(0xFFFFF3E9)
val Peach = Color(0xFFFBE3D6)
val PeachSoft = Color(0xFFFDF0E7)
/** 墨色正文/次级/辅助（辅助均 ≥4.5:1 on Bg）。 */
val Ink = Color(0xFF2B2420)
val Ink2 = Color(0xFF5C524B)
val Muted = Color(0xFF786C64)
val Faint = Color(0xFF7E7269)
/** 细边线。 */
val Line = Color(0xFFF1E4DA)
val Line2 = Color(0xFFE8D6C9)
/** 状态色（深字 + 极浅底，保证可读）。 */
val Green = Color(0xFF1B6F4B)
val GreenSoft = Color(0xFFE7F3EC)
val Danger = Color(0xFFA62A22)
val DangerSoft = Color(0xFFFBEDEA)
/** 纸面/卡片（略暖白，不刺眼）。 */
val Paper = Color(0xFFFFFEFC)
val PureWhite = Color(0xFFFFFFFF)

/** 地图插画配色（预览底图/失败态装饰；与 assets/map-bg.png 同一套）。 */
val MapPaper = Color(0xFFFBF3EA)
val MapWarm = Color(0xFFFFE9DC)
val MapCoral = Color(0xFFC93E56)
val MapInk = Color(0xFF2B2420)

/* 旧 token 别名（0.3.0 组件/弹窗仍引用；新代码优先用语义名） */
val Rose = CoralBtn
val RoseDark = CoralDeep
val RoseSoft = CoralSoft
val Chip = Color(0xFFF7EEE8)

/* ───────────── 形状（圆角） ───────────── */

val R8 = RoundedCornerShape(8.dp)
val R12 = RoundedCornerShape(12.dp)
val R14 = RoundedCornerShape(14.dp)
val R16 = RoundedCornerShape(16.dp)
val R20 = RoundedCornerShape(20.dp)
val R24 = RoundedCornerShape(24.dp)
val R28 = RoundedCornerShape(28.dp)
val RPill = RoundedCornerShape(50)

/* ───────────── 间距（4 的倍数；可直接写 dp，语义常量用于严格对齐） ───────────── */

object Space {
    val xs = 4.dp
    val sm = 8.dp
    val md = 12.dp
    val lg = 16.dp
    val xl = 20.dp
    val xxl = 24.dp
    val xxxl = 32.dp
    val screen = 20.dp
    val mapInset = 14.dp
}

/* ───────────── 字体层级（唯一允许的字号档位） ───────────── */

object TogetherType {
    /** 品牌/页面大标题（登录、同意、配对标题）。 */
    val Display = TextStyle(fontSize = 30.sp, lineHeight = 38.sp, fontWeight = FontWeight.Bold, color = Ink, letterSpacing = (-0.3).sp)
    /** 二级页大标题/空态。 */
    val H1 = TextStyle(fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold, color = Ink, letterSpacing = (-0.2).sp)
    /** 分区/卡片主标题。 */
    val H2 = TextStyle(fontSize = 19.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold, color = Ink)
    /** 行标题/对方名字。 */
    val H3 = TextStyle(fontSize = 16.5.sp, lineHeight = 23.sp, fontWeight = FontWeight.SemiBold, color = Ink)
    /** 正文。 */
    val Body = TextStyle(fontSize = 14.5.sp, lineHeight = 22.sp, fontWeight = FontWeight.Normal, color = Ink)
    /** 说明文（≤2 行）。 */
    val BodySm = TextStyle(fontSize = 13.sp, lineHeight = 20.sp, fontWeight = FontWeight.Normal, color = Ink2)
    /** 辅助信息/时间/页脚（≥4.5:1）。 */
    val Caption = TextStyle(fontSize = 12.sp, lineHeight = 18.sp, fontWeight = FontWeight.Normal, color = Muted)
    /** 小节标签（设置分组/地图徽标）。 */
    val Label = TextStyle(fontSize = 11.5.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium, color = Muted, letterSpacing = 0.5.sp)
    /** 按钮文字。 */
    val Button = TextStyle(fontSize = 15.5.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, color = PureWhite, letterSpacing = 0.4.sp)
    /** 大数字（距离/配对码；衬线，像手帐上的数字）。 */
    val Number = TextStyle(fontSize = 32.sp, lineHeight = 36.sp, fontWeight = FontWeight.Bold, color = CoralDeep, fontFamily = FontFamily.Serif)
    /** 中等数字（配对码 6 位）。 */
    val Code = TextStyle(fontSize = 34.sp, lineHeight = 40.sp, fontWeight = FontWeight.Bold, color = CoralDeep, letterSpacing = 2.sp)
    /** 遮罩/弹窗标题。 */
    val DialogTitle = TextStyle(fontSize = 18.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold, color = Ink)
}

/* ───────────── 动效（克制：只做解释状态的过渡） ───────────── */

object Motion {
    const val Fast = 160
    const val Base = 240
    const val Slow = 320
    /** 面板/内容上滑：先快后缓。 */
    val EaseOut: Easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)
    /** 标准过渡。 */
    val Standard: Easing = CubicBezierEasing(0.2f, 0f, 0f, 1f)
    /** 按压反馈缩放。 */
    const val PressedScale = 0.97f
}

/* ───────────── Material 主题 ───────────── */

private val colors = lightColorScheme(
    primary = CoralBtn,
    onPrimary = PureWhite,
    primaryContainer = CoralSoft,
    onPrimaryContainer = CoralDeep,
    secondary = CoralDeep,
    onSecondary = PureWhite,
    background = Bg,
    onBackground = Ink,
    surface = Paper,
    onSurface = Ink,
    surfaceVariant = Warm,
    onSurfaceVariant = Ink2,
    outline = Line2,
    error = Danger,
    onError = PureWhite,
)

@Composable
fun TogetherTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = colors, content = content)
}
