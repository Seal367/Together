package cn.wgylove.together

import kotlinx.coroutines.flow.MutableStateFlow

/** 进程内共享状态：定位服务 → 界面（同一进程；不落盘）。 */
object AppState {
    @Volatile var visible = false

    /** 本机最新定位（含地址），供地图/距离即时显示。 */
    val myFix = MutableStateFlow<UserFix?>(null)

    /** 前台共享服务是否在跑（用于界面提示）。 */
    val serviceSharing = MutableStateFlow(false)

    /** 定位不可用等提示（如定位权限被收回）。 */
    val locationError = MutableStateFlow<String?>(null)
}
