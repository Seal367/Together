# Together

两个人自愿配对后共享位置的 Android 应用。默认不共享，随时可以停止。行程推测需要双方同意，结果仅供参考。个人免费使用。

## Android

* 0.4.1，versionCode 10，包名 cn.wgylove.together。
* 使用 JDK 17、Android SDK 36 和 Gradle Wrapper。与本机环境不同的电脑需调整 gradle.properties 和 tools/setup-amap.mjs 中的 JDK 路径。
* 在本地 local.properties 配置 sdk.dir 和 amap.api.key。先运行 node tools/setup-amap.mjs 准备高德 SDK，再运行 gradlew.bat assembleDebug。
* 本地联调时设置 -PapiBase=http://127.0.0.1:3101/together/api 并使用 adb reverse tcp:3101 tcp:3101。调试版默认展示预览地图。
* 正式签名材料由维护者单独保管。请勿提交任何签名文件、短信配置、定位或账号数据。

## 服务端

使用 Node.js 24，SQLite。进入 server 目录逐个运行 node test-infer.mjs、node test-edge.mjs、node test-auth.mjs、node test-restore.mjs、node test.mjs。主测试需要本地 3199 端口空闲。短信服务和运行数据不随源码分发。

## 发布

web 目录包含静态页面。deploy/update.json 是手机端读取的版本清单。更新时先核验签名和文件摘要，最后切换清单。安装时直接覆盖旧版。
