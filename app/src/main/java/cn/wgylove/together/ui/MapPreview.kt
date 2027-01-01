package cn.wgylove.together.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.wgylove.together.R
import kotlin.math.roundToInt

/**
 * 地图预览态 / 失败态（方向 A「朝夕」；**仅示意，非真实地图**）。
 *
 * 预览态（`MAP_PREVIEW=true` 且高德不可用，如 x86 模拟器 / 无 Key / 演示）：
 *  - 底图 `R.drawable.map_bg`（设计师导出 1080×2400；花店/青禾咖啡/家/路名已烘焙）；
 *  - 叠加层按底图归一化坐标绘制（见 `docs/design/exploration/A/assets/README.md` §2）：
 *      · TA 图钉 + 名字牌：仅当 TA 有位置（`partnerFix != null`）才画；
 *      · 我 图钉 + 名字牌：仅当我在共享且有位置（`showMyPin`）才画；
 *      · 点状连线 + 距离胶囊：仅当双方都有位置才画；无距离不画胶囊；
 *    无位置 / 对方未共享 / 暂停 → 不画对应图钉/连线/距离（防残留旧位置；与高德模式语义一致）。
 *  - 图钉位置是设计稿示意锚点，不是真实地理映射；不显示真实坐标/比例尺；页面始终有「地图预览 · 仅示意」标识（HomeScreen 负责）。
 *  - `fitKey` 变化（点「显示两人」）→ 叠加层做一次 240ms 淡入复位；预览不实现平移/缩放，锚点本身即「重置到默认取景」。
 *
 * 失败态（`MAP_PREVIEW=false` 且高德不可用；或高德初始化异常）：
 *  - 底图 `R.drawable.map_fallback`（纯暖色纸感，无街区/无地点）+ A 08 居中块；
 *  - **不画图钉/连线/距离/地点文字**，不伪造位置；距离/状态仍由底部面板从 /state 正常显示。
 */
@Composable
fun MapPreview(
    modifier: Modifier,
    showMyPin: Boolean,
    showPartnerPin: Boolean,
    partnerName: String,
    myName: String,
    partnerOnline: Boolean,
    distText: String?,
    fitKey: Int,
) {
    // 点「显示两人」时叠加层 240ms 淡入复位（克制反馈；不动底图/不花哨）
    val overlayAlpha = remember { Animatable(1f) }
    LaunchedEffect(fitKey) {
        if (fitKey > 0) {
            overlayAlpha.snapTo(0.45f)
            overlayAlpha.animateTo(1f, tween(Motion.Base, easing = Motion.EaseOut))
        }
    }

    BoxWithConstraints(modifier = modifier.background(MapPaper)) {
        val wPx = constraints.maxWidth
        val hPx = constraints.maxHeight
        val wDp = maxWidth

        Image(
            painter = painterResource(R.drawable.map_bg),
            contentDescription = "地图预览，仅示意，非真实地图",
            modifier = Modifier.fillMaxSize(),
            contentScale = ContentScale.FillBounds,
        )

        Box(Modifier.fillMaxSize().graphicsLayer { alpha = overlayAlpha.value }) {
            // 1) 点状连线（仅双方都有位置）：只表示两人相对位置，不是导航路线、不画历史轨迹
            if (showMyPin && showPartnerPin) {
                Canvas(Modifier.fillMaxSize()) {
                    val sx = size.width / 1080f
                    val sy = size.height / 2400f
                    val k = (sx + sy) / 2f
                    val route = Path().apply {
                        moveTo(742f * sx, 690f * sy)
                        cubicTo(676f * sx, 798f * sy, 566f * sx, 842f * sy, 486f * sx, 922f * sy)
                        cubicTo(420f * sx, 988f * sy, 338f * sx, 1036f * sy, 306f * sx, 1086f * sy)
                    }
                    drawPath(
                        path = route,
                        color = Coral.copy(alpha = 0.9f),
                        style = Stroke(
                            width = 8f * k,
                            cap = StrokeCap.Round,
                            pathEffect = PathEffect.dashPathEffect(floatArrayOf(0.1f, 22f * k), 0f),
                        ),
                    )
                }
            }

            // 2) 距离胶囊（仅双方都有位置且有距离）：中心 (46.85%, 37.58%)
            if (showMyPin && showPartnerPin && !distText.isNullOrBlank()) {
                var pillSize by remember { mutableStateOf(IntSize.Zero) }
                Row(
                    modifier = Modifier
                        .onSizeChanged { pillSize = it }
                        .offset {
                            IntOffset(
                                (0.4685f * wPx - pillSize.width / 2f).roundToInt(),
                                (0.3758f * hPx - pillSize.height / 2f).roundToInt(),
                            )
                        }
                        .shadow(8.dp, RPill, ambientColor = WarmShadow, spotColor = WarmShadow)
                        .clip(RPill)
                        .background(Paper)
                        .border(1.dp, Line, RPill)
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(5.dp).clip(CircleShape).background(CoralBtn))
                    Spacer(Modifier.width(5.dp))
                    Text(
                        distText,
                        style = TogetherType.BodySm.copy(fontWeight = FontWeight.Bold, color = Ink),
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }

            // 3) TA 图钉 + 名字牌
            if (showPartnerPin) {
                PartnerPin(
                    partnerName = partnerName,
                    modifier = Modifier.offset {
                        IntOffset(
                            (0.6870f * wPx - 24.dp.roundToPx()).roundToInt(),
                            (0.2708f * hPx - 24.dp.roundToPx()).roundToInt(),
                        )
                    },
                )
                PartnerNamePlate(
                    partnerName = partnerName,
                    online = partnerOnline,
                    maxWidth = wDp * 0.2537f - 8.dp,
                    modifier = Modifier.offset {
                        IntOffset((0.7463f * wPx).roundToInt(), (0.2383f * hPx).roundToInt())
                    },
                )
            }

            // 4) 我 的图钉 + 名字牌
            if (showMyPin) {
                MyPin(
                    myName = myName,
                    modifier = Modifier.offset {
                        IntOffset(
                            (0.2778f * wPx - 22.dp.roundToPx()).roundToInt(),
                            (0.4700f * hPx - 22.dp.roundToPx()).roundToInt(),
                        )
                    },
                )
                MyNamePlate(
                    myName = myName.trim(),
                    maxWidth = wDp * 0.56f,
                    modifier = Modifier.offset {
                        IntOffset((0.3259f * wPx).roundToInt(), (0.4575f * hPx).roundToInt())
                    },
                )
            }
        }
    }
}

/** 失败态（A 08）：无图钉 / 无路线 / 无地点文字，不伪造位置。 */
@Composable
fun MapFailure(modifier: Modifier) {
    Box(modifier = modifier.background(MapPaper), contentAlignment = Alignment.Center) {
        Image(
            painter = painterResource(R.drawable.map_fallback),
            contentDescription = null,
            modifier = Modifier.fillMaxSize(),
            contentScale = ContentScale.FillBounds,
        )
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.padding(bottom = 64.dp),
        ) {
            FailMapBadge()
            Spacer(Modifier.height(14.dp))
            Text("地图暂时不可用", style = TogetherType.H2.copy(fontWeight = FontWeight.Bold))
            // PM P1-1 + Lead 裁决：失败态去重（三行同义 → 标题 + 胶囊两行；保留「在线状态」信息）；
            // 原副文「距离和位置照常显示」删除，含义由胶囊「位置、距离、在线状态照常可用」承载。
            Spacer(Modifier.height(12.dp))
            Box(
                modifier = Modifier
                    .shadow(6.dp, RPill, ambientColor = WarmShadow, spotColor = WarmShadow)
                    .clip(RPill)
                    .background(Paper.copy(alpha = 0.94f))
                    .border(1.dp, Line, RPill)
                    .padding(horizontal = 14.dp, vertical = 7.dp),
            ) {
                Text("可以在下方查看最近的位置更新", style = TogetherType.Caption.copy(color = Ink2), maxLines = 1)
            }
        }
    }
}

/* ───────────────────────── 预览叠加层：图钉 / 名字牌 ───────────────────────── */

private val WarmShadow = Color(0x42A66A50)

/**
 * 图钉/头像首字规则（与设计 03/04 一致）：
 *  - 中文昵称 2+ 字 → 取**最后一个字**（小满→「满」、阿哲→「哲」）；单字 → 自身；
 *  - 拉丁/其它 → 取首个字母数字并大写（TA→「T」）；
 *  - 空 → fallback（TA 图钉「TA」/ 我「我」）。
 * 说明：这是**视觉首字**，不改变昵称本身（名字牌/标题仍显示完整昵称）。
 */
internal fun pinInitial(name: String, fallback: String): String {
    val n = name.trim()
    if (n.isEmpty()) return fallback
    val cjk = n.filter { it.code in 0x4E00..0x9FFF || it.code in 0x3400..0x4DBF }
    if (cjk.isNotEmpty()) return cjk.last().toString()
    val ch = n.firstOrNull { it.isLetterOrDigit() } ?: return fallback
    return ch.uppercaseChar().toString()
}

/** TA（小满角色）图钉：圆心 (68.70%, 27.08%)、半径 46px、珊瑚实底 + 白环 + 首字；尖指向花店。 */
@Composable
private fun PartnerPin(partnerName: String, modifier: Modifier = Modifier) {
    val initial = pinInitial(partnerName, "TA")
    Box(modifier = modifier.size(48.dp, 56.dp)) {
        Canvas(Modifier.fillMaxSize()) {
            // 地面投影
            drawOval(
                color = Color(0x3DA66A50),
                topLeft = Offset(11.dp.toPx(), 49.dp.toPx()),
                size = Size(26.dp.toPx(), 6.dp.toPx()),
            )
            // 三角尾：底 (728,676)-(756,676)、尖 (742,718) → 容器坐标 (±5.5dp, 34dp)-(24dp, 49dp)
            val tail = Path().apply {
                moveTo(18.5.dp.toPx(), 34.dp.toPx())
                lineTo(29.5.dp.toPx(), 34.dp.toPx())
                lineTo(24.dp.toPx(), 49.dp.toPx())
                close()
            }
            drawPath(tail, Color(0xFFFFFDFB), style = Stroke(width = 2.6.dp.toPx(), join = StrokeJoin.Round))
            drawPath(tail, CoralBtn)
        }
        // 圆印章：外白环 39dp + 内珊瑚 32dp，居中于 (24dp, 24dp)
        Box(
            modifier = Modifier
                .offset(x = 4.5.dp, y = 4.5.dp)
                .size(39.dp)
                .shadow(8.dp, CircleShape, ambientColor = WarmShadow, spotColor = WarmShadow)
                .clip(CircleShape)
                .background(Color(0xFFFFFDFB)),
            contentAlignment = Alignment.Center,
        ) {
            Box(Modifier.size(32.dp).clip(CircleShape).background(CoralBtn))
            Text(
                initial,
                color = Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = if (initial.length > 1) 11.sp else 15.sp,
                lineHeight = 17.sp,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

/** TA 名字牌：左上 (74.63%, 23.83%)；白底胶囊 + 在线点（在线绿 / 离线灰）+ 昵称。 */
@Composable
private fun PartnerNamePlate(partnerName: String, online: Boolean, maxWidth: Dp, modifier: Modifier = Modifier) {
    Row(
        modifier = modifier
            .widthIn(max = maxWidth)
            .shadow(6.dp, RPill, ambientColor = WarmShadow, spotColor = WarmShadow)
            .clip(RPill)
            .background(Paper)
            .border(1.dp, Line, RPill)
            .padding(horizontal = 9.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(6.dp).clip(CircleShape).background(if (online) Green else Faint))
        Spacer(Modifier.width(5.dp))
        Text(
            partnerName.trim().ifBlank { "TA" },
            style = TogetherType.BodySm.copy(fontWeight = FontWeight.SemiBold, color = Ink),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** 我（阿哲角色）图钉：圆心 (27.78%, 47.00%)、半径 38px、墨色实底 + 白环 + 首字；尖指向青禾咖啡。 */
@Composable
private fun MyPin(myName: String, modifier: Modifier = Modifier) {
    val initial = pinInitial(myName, "我")
    Box(modifier = modifier.size(44.dp, 52.dp)) {
        Canvas(Modifier.fillMaxSize()) {
            drawOval(
                color = Color(0x38A66A50),
                topLeft = Offset(11.dp.toPx(), 45.dp.toPx()),
                size = Size(22.dp.toPx(), 5.dp.toPx()),
            )
            // 三角尾：底 (286,1152)-(314,1152)、尖 (300,1192) → 容器坐标 (±5.3dp, 31dp)-(22dp, 46dp)
            val tail = Path().apply {
                moveTo(16.7.dp.toPx(), 31.dp.toPx())
                lineTo(27.3.dp.toPx(), 31.dp.toPx())
                lineTo(22.dp.toPx(), 46.dp.toPx())
                close()
            }
            drawPath(tail, Color(0xFFFFFDFB), style = Stroke(width = 2.6.dp.toPx(), join = StrokeJoin.Round))
            drawPath(tail, Color(0xFF3A312C))
        }
        // 圆印章：外 32dp 白环 + 内 29dp 墨色，居中于 (22dp, 22dp)
        Box(
            modifier = Modifier
                .offset(x = 6.dp, y = 6.dp)
                .size(32.dp)
                .shadow(8.dp, CircleShape, ambientColor = WarmShadow, spotColor = WarmShadow)
                .clip(CircleShape)
                .background(Color(0xFFFFFDFB)),
            contentAlignment = Alignment.Center,
        ) {
            Box(Modifier.size(29.dp).clip(CircleShape).background(Color(0xFF3A312C)))
            Text(
                initial,
                color = Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = 12.sp,
                lineHeight = 14.sp,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

/** 我 的名字牌：左上 (32.59%, 45.75%)；「我」小方块 + 我的昵称（空则只显示「我」）。 */
@Composable
private fun MyNamePlate(myName: String, maxWidth: Dp, modifier: Modifier = Modifier) {
    Row(
        modifier = modifier
            .widthIn(max = maxWidth)
            .shadow(6.dp, RPill, ambientColor = WarmShadow, spotColor = WarmShadow)
            .clip(RPill)
            .background(Paper)
            .border(1.dp, Line, RPill)
            .padding(horizontal = 8.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (myName.isBlank()) {
            Text("我", style = TogetherType.BodySm.copy(fontWeight = FontWeight.SemiBold, color = Ink), maxLines = 1)
        } else {
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(4.dp))
                    .background(Peach)
                    .padding(horizontal = 3.dp, vertical = 1.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    "我",
                    style = TogetherType.Label.copy(
                        color = CoralDeep,
                        fontWeight = FontWeight.Bold,
                        fontSize = 9.sp,
                        lineHeight = 11.sp,
                        letterSpacing = 0.sp,
                    ),
                    maxLines = 1,
                    softWrap = false,
                )
            }
            Spacer(Modifier.width(5.dp))
            Text(
                myName,
                style = TogetherType.BodySm.copy(fontWeight = FontWeight.SemiBold, color = Ink),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** 失败态图标：68dp 虚线圆角方框 + 虚线地图图标（A 08；不用图中文字）。 */
@Composable
private fun FailMapBadge() {
    Box(
        modifier = Modifier
            .size(68.dp)
            .shadow(8.dp, RoundedCornerShape(20.dp), ambientColor = WarmShadow, spotColor = WarmShadow)
            .clip(RoundedCornerShape(20.dp))
            .background(Paper.copy(alpha = 0.92f)),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.fillMaxSize()) {
            val side = size.minDimension
            val ring = 1.5.dp.toPx()
            drawRoundRect(
                color = Color(0xFFEBCDBB),
                topLeft = Offset(ring / 2f, ring / 2f),
                size = Size(side - ring, side - ring),
                cornerRadius = CornerRadius(20.dp.toPx(), 20.dp.toPx()),
                style = Stroke(
                    width = ring,
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 4.dp.toPx()), 0f),
                ),
            )
            // 内图：viewBox 48 → 33dp 居中
            val s = (side * 0.47f) / 48f
            val ox = (side - 48f * s) / 2f
            val oy = (side - 48f * s) / 2f
            fun px(x: Float) = ox + x * s
            fun py(y: Float) = oy + y * s
            val icon = Path().apply {
                moveTo(px(7f), py(12f))
                lineTo(px(18f), py(8f))
                lineTo(px(30f), py(12f))
                lineTo(px(41f), py(8f))
                lineTo(px(41f), py(36f))
                lineTo(px(30f), py(40f))
                lineTo(px(18f), py(36f))
                lineTo(px(7f), py(40f))
                close()
            }
            drawPath(
                path = icon,
                color = Color(0xFFC08A72),
                style = Stroke(
                    width = 2.4f * s,
                    join = StrokeJoin.Round,
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(4f * s, 4.6f * s), 0f),
                ),
            )
            drawCircle(Color(0xFFC08A72), radius = 2.6f * s, center = Offset(px(19f), py(25f)))
            drawCircle(Color(0xFFC08A72), radius = 2.6f * s, center = Offset(px(30f), py(21f)))
        }
    }
}
