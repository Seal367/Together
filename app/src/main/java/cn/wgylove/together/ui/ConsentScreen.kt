package cn.wgylove.together.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * 隐私同意页（A 06；0.3.0 文案定稿见 docs/COPY-0.3.0.md §2，**316 字一条不删**）：
 * 01–04 编号四段（收什么 / 给谁看 / 怎么定位与后台 / 存什么与行程推测；仅加序号、关键词加粗高亮）
 * + 「请留意」安全块（18+/110/120/12338/反跟踪救济/邮箱）+ 协议链接 + 全宽主按钮 + 底注。
 * 不新增/不改变法律含义；不改业务逻辑（仅 onAgree 回调）。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ConsentScreen(onAgree: () -> Unit) {
    val ctx = LocalContext.current

    val p1 = buildAnnotatedString {
        append("只收这些：手机号、位置、昵称、系统随机编号、配对关系；不读通讯录、短信、相册。手机号只用于登录、账号安全和找回，注销账号就删掉。")
    }
    val p2 = buildAnnotatedString {
        append("位置只给配对的 TA 看。")
        withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = Ink, background = Peach)) { append("共享默认关着") }
        append("，你自己打开才开始；关掉就停，随时能解除配对。")
    }
    val p3 = buildAnnotatedString {
        append("定位只用手机 GPS，室内可能慢一点。共享时通知栏一直显示「正在共享位置」；关掉 App 后默认每 6 小时更新一次，可在设置里关。")
    }
    val p4 = buildAnnotatedString {
        append("只存配对关系、最新位置和账号信息，")
        withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = Ink, background = Peach)) { append("不存历史轨迹") }
        append("；解除配对就删除。「行程推测」默认关着，你俩都打开才显示，任一方都能关；只是参考，可能不准。")
    }

    val safe1 = buildAnnotatedString {
        append("仅限 18 岁以上。定位有误差，不能当紧急救援；紧急情况请打 110 / 120，妇女维权热线 12338。")
    }
    val safe2 = buildAnnotatedString {
        append("怀疑被跟踪或滥用：先解除配对，再去系统设置撤销定位/通知权限或卸载；保留证据；可发邮件到 ")
        withStyle(SpanStyle(fontWeight = FontWeight.Bold, textDecoration = TextDecoration.Underline)) { append(CONTACT_EMAIL) }
        append("。")
    }

    Box(Modifier.fillMaxSize().background(Bg)) {
        WarmBackdrop(Modifier.matchParentSize(), hills = true)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = Space.screen)
                .padding(top = 28.dp, bottom = 110.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            BrandMark(40.dp)
            Spacer(Modifier.height(8.dp))
            BrandWordmark()
            Spacer(Modifier.height(10.dp))
            Text(
                "两个人，互相知道对方在哪",
                style = TogetherType.Display,
                textAlign = TextAlign.Center,
            )

            Spacer(Modifier.height(16.dp))
            PaperCard(padding = PaddingValues(horizontal = 12.dp, vertical = 12.dp)) {
                ConsentItem("01", p1)
                Spacer(Modifier.height(10.dp))
                ConsentItem("02", p2)
                Spacer(Modifier.height(10.dp))
                ConsentItem("03", p3)
                Spacer(Modifier.height(10.dp))
                ConsentItem("04", p4)
            }

            // 「请留意」安全提醒块：18+ / 急救 / 反跟踪救济 / 邮箱（原文保留）
            Spacer(Modifier.height(12.dp))
            Surface(shape = R16, color = DangerSoft, modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 11.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        ShieldIcon(color = Danger, size = 16.dp)
                        Spacer(Modifier.width(6.dp))
                        Text(
                            "请留意",
                            style = TogetherType.Caption.copy(
                                color = Danger,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = 1.sp,
                                lineHeight = 17.sp,
                            ),
                        )
                    }
                    Spacer(Modifier.height(5.dp))
                    Text(
                        safe1,
                        style = TogetherType.BodySm.copy(color = Danger, lineHeight = 19.sp),
                    )
                    Spacer(Modifier.height(6.dp))
                    Text(
                        safe2,
                        style = TogetherType.BodySm.copy(color = Danger, lineHeight = 19.sp),
                    )
                }
            }

            Spacer(Modifier.height(16.dp))
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.Center,
                verticalArrangement = Arrangement.Center,
                itemVerticalAlignment = Alignment.CenterVertically,
            ) {
                Text("继续前请阅读并同意：", style = TogetherType.BodySm.copy(color = Muted))
                TextLink(
                    "《隐私政策》",
                    { openUrl(ctx, PRIVACY_URL) },
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                TextLink(
                    "《用户协议》",
                    { openUrl(ctx, TERMS_URL) },
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            Spacer(Modifier.height(6.dp))
            PrimaryButton("同意并继续", onAgree)
            Spacer(Modifier.height(8.dp))
            Text(
                "不同意就没法使用；你可以随时在 App 里解除配对或卸载。",
                style = TogetherType.Caption.copy(color = Muted),
                textAlign = TextAlign.Center,
                lineHeight = 18.sp,
            )
        }
    }
}

/** 01–04 编号条目：序号块（CoralSoft 底 + CoralDeep 数字）+ 正文（Ink 13sp/21；关键词加粗高亮由外层 AnnotatedString 控制）。 */
@Composable
private fun ConsentItem(no: String, text: AnnotatedString) {
    Row(verticalAlignment = Alignment.Top, modifier = Modifier.fillMaxWidth()) {
        Box(
            modifier = Modifier
                .size(22.dp)
                .clip(R8)
                .background(CoralSoft),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                no,
                style = TogetherType.Label.copy(
                    color = CoralDeep,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 0.2.sp,
                    lineHeight = 14.sp,
                ),
            )
        }
        Spacer(Modifier.width(8.dp))
        Text(
            text,
            style = TogetherType.BodySm.copy(color = Ink, lineHeight = 21.sp),
            modifier = Modifier.weight(1f),
        )
    }
}
