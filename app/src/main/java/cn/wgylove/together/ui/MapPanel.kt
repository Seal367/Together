package cn.wgylove.together.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint
import android.graphics.Path as AndroidPath
import android.graphics.RectF
import android.graphics.Typeface
import android.os.Bundle
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.compose.LocalLifecycleOwner
import cn.wgylove.together.BuildConfig
import cn.wgylove.together.UserFix
import cn.wgylove.together.util.AmapSupport
import com.amap.api.maps.AMap
import com.amap.api.maps.CameraUpdateFactory
import com.amap.api.maps.MapView
import com.amap.api.maps.MapsInitializer
import com.amap.api.maps.model.BitmapDescriptor
import com.amap.api.maps.model.BitmapDescriptorFactory
import com.amap.api.maps.model.LatLng
import com.amap.api.maps.model.LatLngBounds
import com.amap.api.maps.model.Marker
import com.amap.api.maps.model.MarkerOptions
import com.amap.api.maps.model.Polyline
import com.amap.api.maps.model.PolylineOptions

/** 地图三态（方向 A「朝夕」）：① 高德原生；② 插画预览（仅示意）；③ 地图不可用（不伪造位置）。 */
enum class MapMode { AMAP, PREVIEW, FAILURE }

/**
 * 当前地图模式（与 `app/build.gradle.kts` 的 `BuildConfig.MAP_PREVIEW` 对齐）：
 *  - 高德可用（真机 arm + Key）→ AMAP；
 *  - 高德不可用 + debug 预览（`MAP_PREVIEW=true`）→ PREVIEW（x86 模拟器 / 无 Key 视觉验收用）；
 *  - 其余（release 且高德不可用）→ FAILURE（「地图暂时不可用」，距离/状态照常）。
 */
fun currentMapMode(): MapMode = when {
    AmapSupport.usable -> MapMode.AMAP
    BuildConfig.MAP_PREVIEW -> MapMode.PREVIEW
    else -> MapMode.FAILURE
}

/**
 * 地图面板：
 *  - AMapSupport.usable → 高德 3D 地图：保留原 marker 增删/暂停移除/自动取景/显示两人，
 *    升级为自绘「印章」名字图钉 + 点状连线 + 距离胶囊（全程 try/catch；失败回退默认 marker / 不画线）；
 *    初始化异常时降级到失败态（onAmapUnavailable 通知 HomeScreen 隐藏「显示两人」）；
 *  - !usable 且 MAP_PREVIEW → 预览插画地图（MapPreview，仅示意，非真实地图）；
 *  - !usable 且 !MAP_PREVIEW → 失败态（MapFailure，无图钉/路线/地点文字）。
 *
 * 隐私/防残留语义：我在共享且有位置才画我的图钉；TA 有位置才画 TA 的图钉；双方都有位置才画连线/距离胶囊；
 * 暂停/失联/无坐标时移除旧 marker（沿用评审 H2：不能卡片说「已暂停」而地图上还标着旧位置）。
 */
@Composable
fun MapPanel(
    modifier: Modifier,
    myFix: UserFix?,
    partnerFix: UserFix?,
    partnerName: String,
    fitKey: Int,
    myName: String = "",
    partnerOnline: Boolean = false,
    showMyLocation: Boolean = true,
    distText: String? = null,
    onAmapUnavailable: () -> Unit = {},
) {
    var amapFailed by remember { mutableStateOf(false) }
    val mode = currentMapMode()
    when {
        mode == MapMode.AMAP && !amapFailed -> AmapMapView(
            modifier = modifier,
            myFix = myFix,
            partnerFix = partnerFix,
            partnerName = partnerName,
            myName = myName,
            fitKey = fitKey,
            showMyLocation = showMyLocation,
            distText = distText,
            onFail = {
                amapFailed = true
                onAmapUnavailable()
            },
        )
        mode == MapMode.PREVIEW -> MapPreview(
            modifier = modifier,
            showMyPin = showMyLocation && myFix != null,
            showPartnerPin = partnerFix != null,
            partnerName = partnerName,
            myName = myName,
            partnerOnline = partnerOnline,
            distText = distText,
            fitKey = fitKey,
        )
        else -> MapFailure(modifier)
    }
}

/* ───────────────────────── 高德原生地图（真机 + Key；本机未真机验证） ───────────────────────── */

@Composable
private fun AmapMapView(
    modifier: Modifier,
    myFix: UserFix?,
    partnerFix: UserFix?,
    partnerName: String,
    myName: String,
    fitKey: Int,
    showMyLocation: Boolean,
    distText: String?,
    onFail: () -> Unit,
) {
    val ctx = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var aMap by remember { mutableStateOf<AMap?>(null) }
    var mapView by remember { mutableStateOf<MapView?>(null) }
    var myMarker by remember { mutableStateOf<Marker?>(null) }
    var partnerMarker by remember { mutableStateOf<Marker?>(null) }
    var routeLine by remember { mutableStateOf<Polyline?>(null) }
    var distMarker by remember { mutableStateOf<Marker?>(null) }
    var fitted by remember { mutableStateOf(false) }
    var lastFitKey by remember { mutableStateOf(Int.MIN_VALUE) }
    // 自定义叠加层失败标记：一旦失败就不再重试（回退默认 marker / 不画线），避免每帧抛异常
    var customPinFailed by remember { mutableStateOf(false) }
    var customLineFailed by remember { mutableStateOf(false) }
    var customDistFailed by remember { mutableStateOf(false) }

    DisposableEffect(lifecycleOwner) {
        val observer = object : DefaultLifecycleObserver {
            override fun onResume(owner: LifecycleOwner) {
                runCatching { mapView?.onResume() }
            }

            override fun onPause(owner: LifecycleOwner) {
                runCatching { mapView?.onPause() }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            runCatching { mapView?.onDestroy() }
            mapView = null
            aMap = null
            myMarker = null
            partnerMarker = null
            routeLine = null
            distMarker = null
        }
    }

    AndroidView(
        modifier = modifier,
        factory = { c ->
            try {
                // 高德 SDK 隐私合规：只有用户已在本 App 同意隐私政策后才会走到地图页
                MapsInitializer.updatePrivacyShow(c, true, true)
                MapsInitializer.updatePrivacyAgree(c, true)
                val mv = MapView(c)
                mv.onCreate(Bundle())
                mv.onResume()
                mapView = mv
                val map = mv.map
                if (map != null) {
                    map.uiSettings.setZoomControlsEnabled(false)
                    map.uiSettings.setMyLocationButtonEnabled(false)
                    map.uiSettings.setCompassEnabled(true)
                    map.uiSettings.setScaleControlsEnabled(false)
                    map.moveCamera(CameraUpdateFactory.zoomTo(14f))
                    aMap = map
                } else {
                    onFail()
                }
                mv
            } catch (_: Throwable) {
                // 高德初始化/加载异常 → 降级失败态（不崩溃、不残留旧标记）
                onFail()
                View(c)
            }
        },
    )

    LaunchedEffect(aMap, myFix, partnerFix, partnerName, myName, fitKey, showMyLocation, distText) {
        val map = aMap ?: return@LaunchedEffect
        val myPt = if (showMyLocation) myFix?.let { LatLng(it.lat, it.lng) } else null
        val paPt = partnerFix?.let { LatLng(it.lat, it.lng) }

        // 自绘印章图钉：珊瑚（TA）/ 墨（我）+ 白环 + 首字；任一步失败 → 回退高德默认 marker
        val myIcon: BitmapDescriptor? = if (myPt != null && !customPinFailed) {
            runCatching {
                BitmapDescriptorFactory.fromBitmap(makeStampPinBitmap(ctx, amapInitial(myName, "我"), me = true))
            }.onFailure { customPinFailed = true }.getOrNull()
        } else {
            null
        }
        val paIcon: BitmapDescriptor? = if (paPt != null && !customPinFailed) {
            runCatching {
                BitmapDescriptorFactory.fromBitmap(makeStampPinBitmap(ctx, amapInitial(partnerName, "TA"), me = false))
            }.onFailure { customPinFailed = true }.getOrNull()
        } else {
            null
        }

        // 我 的图钉（不共享 / 无位置 → 移除，不残留旧位置）
        runCatching {
            if (myPt != null) {
                val m = myMarker
                if (m == null) {
                    myMarker = map.addMarker(
                        MarkerOptions()
                            .position(myPt)
                            .title("我")
                            .icon(myIcon ?: BitmapDescriptorFactory.defaultMarker(BitmapDescriptorFactory.HUE_AZURE))
                            .anchor(0.5f, 1f),
                    )
                } else {
                    m.setPosition(myPt)
                    if (myIcon != null) m.setIcon(myIcon)
                }
            } else {
                val m = myMarker
                if (m != null) {
                    m.remove()
                    myMarker = null
                }
            }
        }.onFailure {
            runCatching { myMarker?.remove() }
            myMarker = null
        }

        // TA 的图钉（暂停/失联/无坐标 → 移除旧 marker，不能卡片说「已暂停」而地图上还标着旧位置）
        runCatching {
            if (paPt != null) {
                val m = partnerMarker
                if (m == null) {
                    partnerMarker = map.addMarker(
                        MarkerOptions()
                            .position(paPt)
                            .title(partnerName.ifBlank { "TA" })
                            .icon(paIcon ?: BitmapDescriptorFactory.defaultMarker(BitmapDescriptorFactory.HUE_ROSE))
                            .anchor(0.5f, 1f),
                    )
                } else {
                    m.setPosition(paPt)
                    if (paIcon != null) m.setIcon(paIcon)
                }
            } else {
                val m = partnerMarker
                if (m != null) {
                    m.remove()
                    partnerMarker = null
                }
            }
        }.onFailure {
            runCatching { partnerMarker?.remove() }
            partnerMarker = null
        }

        // 点状连线（仅双方都有位置；只表示相对位置，不是导航路线、不画历史轨迹）
        runCatching {
            if (myPt != null && paPt != null && !customLineFailed) {
                val line = routeLine
                if (line == null) {
                    routeLine = map.addPolyline(
                        PolylineOptions()
                            .add(myPt, paPt)
                            .width(8f)
                            .color(0xFFE8506B.toInt())
                            .setDottedLine(true)
                            .zIndex(1f),
                    )
                } else {
                    line.setPoints(listOf(myPt, paPt))
                }
            } else {
                val line = routeLine
                if (line != null) {
                    line.remove()
                    routeLine = null
                }
            }
        }.onFailure {
            customLineFailed = true
            runCatching { routeLine?.remove() }
            routeLine = null
        }

        // 距离胶囊（仅双方都有位置且有距离）
        runCatching {
            val label = distText
            if (myPt != null && paPt != null && !label.isNullOrBlank() && !customDistFailed) {
                val mid = LatLng((myPt.latitude + paPt.latitude) / 2.0, (myPt.longitude + paPt.longitude) / 2.0)
                val icon = BitmapDescriptorFactory.fromBitmap(makeDistanceBitmap(ctx, label))
                val dm = distMarker
                if (dm == null) {
                    distMarker = map.addMarker(
                        MarkerOptions().position(mid).icon(icon).anchor(0.5f, 0.5f).zIndex(2f),
                    )
                } else {
                    dm.setPosition(mid)
                    dm.setIcon(icon)
                }
            } else {
                val dm = distMarker
                if (dm != null) {
                    dm.remove()
                    distMarker = null
                }
            }
        }.onFailure {
            customDistFailed = true
            runCatching { distMarker?.remove() }
            distMarker = null
        }

        // 自动取景 / 显示两人：首次有位置自动 fit；fitKey 变化（点「显示两人」）重置取景
        val needFit = fitKey != lastFitKey || (!fitted && (myPt != null || paPt != null))
        if (needFit) {
            lastFitKey = fitKey
            fitted = true
            runCatching {
                when {
                    myPt != null && paPt != null -> {
                        val sw = LatLng(
                            minOf(myPt.latitude, paPt.latitude),
                            minOf(myPt.longitude, paPt.longitude),
                        )
                        val ne = LatLng(
                            maxOf(myPt.latitude, paPt.latitude),
                            maxOf(myPt.longitude, paPt.longitude),
                        )
                        map.moveCamera(CameraUpdateFactory.newLatLngBounds(LatLngBounds(sw, ne), 160))
                    }
                    myPt != null -> map.moveCamera(CameraUpdateFactory.newLatLngZoom(myPt, 15f))
                    paPt != null -> map.moveCamera(CameraUpdateFactory.newLatLngZoom(paPt, 15f))
                }
            }
        }
    }
}

/* ───────────────────────── 高德自绘叠加层位图（try/catch 降级） ───────────────────────── */

/** 高德图钉首字：与预览态同一规则（中文取最后一字、拉丁取首字母、空用 fallback）。 */
private fun amapInitial(name: String, fallback: String): String = pinInitial(name, fallback)

/**
 * 自绘「印章」图钉位图（与预览态同款：珊瑚/墨 + 白环 + 首字 + 三角尾）。
 * 锚点 (0.5, 1.0) = 三角尾尖；仅高德可用时调用（真机未验）。
 */
private fun makeStampPinBitmap(ctx: Context, text: String, me: Boolean): Bitmap {
    val d = ctx.resources.displayMetrics.density
    val diameter = (if (me) 32f else 39f) * d
    val ring = (if (me) 2.4f else 3.5f) * d
    val tailH = (if (me) 14f else 16f) * d
    val pad = 4f * d
    val w = (diameter + pad * 2f).toInt().coerceAtLeast(1)
    val h = (pad + diameter + tailH).toInt().coerceAtLeast(1)
    val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    val c = AndroidCanvas(bmp)
    val p = Paint(Paint.ANTI_ALIAS_FLAG)
    val cx = w / 2f
    val cy = pad + diameter / 2f
    val ringColor = 0xFFFFFDFB.toInt()
    val fillColor = if (me) 0xFF3A312C.toInt() else 0xFFC23850.toInt()

    // 三角尾：尖落在位图底部（锚点 0.5,1.0）
    val tail = AndroidPath().apply {
        moveTo(cx - 5.5f * d, cy + diameter * 0.24f)
        lineTo(cx + 5.5f * d, cy + diameter * 0.24f)
        lineTo(cx, h.toFloat())
        close()
    }
    p.style = Paint.Style.FILL
    p.color = ringColor
    c.drawPath(tail, p)
    p.style = Paint.Style.STROKE
    p.strokeWidth = 2.6f * d
    p.strokeJoin = Paint.Join.ROUND
    c.drawPath(tail, p)
    p.style = Paint.Style.FILL
    p.color = fillColor
    c.drawPath(tail, p)

    // 白环 + 实底圆
    p.color = ringColor
    c.drawCircle(cx, cy, diameter / 2f, p)
    p.color = fillColor
    c.drawCircle(cx, cy, diameter / 2f - ring, p)

    // 首字
    p.color = 0xFFFFFFFF.toInt()
    p.textAlign = Paint.Align.CENTER
    p.typeface = Typeface.DEFAULT_BOLD
    p.textSize = (if (me) 12f else 15f) * d * (if (text.length > 1) 0.72f else 1f)
    val fm = p.fontMetrics
    c.drawText(text, cx, cy - (fm.ascent + fm.descent) / 2f, p)
    return bmp
}

/** 自绘距离胶囊位图（白底 + 细边 + 珊瑚点 + 距离文字）；锚点中心。仅高德可用时调用（真机未验）。 */
private fun makeDistanceBitmap(ctx: Context, text: String): Bitmap {
    val d = ctx.resources.displayMetrics.density
    val tp = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        textSize = 12.5f * d
        typeface = Typeface.DEFAULT_BOLD
        color = 0xFF2B2420.toInt()
    }
    val fm = tp.fontMetrics
    val textW = tp.measureText(text)
    val dot = 5.5f * d
    val gap = 5f * d
    val padH = 10f * d
    val padV = 6f * d
    val textH = fm.descent - fm.ascent
    val w = (padH * 2f + dot + gap + textW).toInt() + 1
    val h = (textH + padV * 2f).toInt() + 1
    val bmp = Bitmap.createBitmap(w.coerceAtLeast(1), h.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
    val c = AndroidCanvas(bmp)
    val r = h / 2f
    val bg = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xFFFFFDFB.toInt()
        style = Paint.Style.FILL
    }
    val border = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xFFE8D6C9.toInt()
        style = Paint.Style.STROKE
        strokeWidth = 1.2f * d
    }
    val rect = RectF(0.6f * d, 0.6f * d, w - 0.6f * d, h - 0.6f * d)
    c.drawRoundRect(rect, r, r, bg)
    c.drawRoundRect(rect, r, r, border)
    val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFC23850.toInt() }
    c.drawCircle(padH + dot / 2f, h / 2f, dot / 2f, dotPaint)
    c.drawText(text, padH + dot + gap, h / 2f - (fm.ascent + fm.descent) / 2f, tp)
    return bmp
}
