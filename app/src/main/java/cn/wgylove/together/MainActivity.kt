package cn.wgylove.together

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import cn.wgylove.together.ui.TogetherRoot
import cn.wgylove.together.ui.TogetherTheme

class MainActivity : ComponentActivity() {
    override fun onStart() {
        super.onStart()
        AppState.visible = true
    }

    override fun onStop() {
        AppState.visible = false
        // A while-in-use grant is not a request to clear the sharing preference.
        // Only the scheduled worker may obtain a fix after the app leaves the screen.
        cn.wgylove.together.service.ShareService.stop(this)
        super.onStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Prefs.init(applicationContext)
        // 0.3.0 旧 token 迁移（进程已启动时 Application 已跑过；这里再幂等兜底一次，确保首帧前完成）。
        runCatching { Prefs.migrateLegacyOnUpgrade() }
        setContent {
            TogetherTheme {
                TogetherRoot()
            }
        }
    }
}
