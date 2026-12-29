// 版本号与这一版的更新说明。
// · 版本号是单一来源：android/app/build.gradle 构建期从这里解析 versionCode / versionName，build-apk.ps1 出包后再用 aapt 核对；
//   手机端用 /api/app/version 比对自己的 versionCode 判断「有新版」。
// · 发版用 `node scripts/bump-version.mjs`（用法见它的文件头）：号 +1、换下面的说明，同时在 changelog.json（更新日志）最前面插一条。
//   别手改这三行，也别再把上一版的说明挪成注释——每一版的说明都在 changelog.json 里，build-apk.ps1 出包前会核对两边对得上。
export const APP_VERSION_CODE = 1069;
export const APP_VERSION_NAME = '12.56';
export const APP_RELEASE_NOTES = '① Codex 压缩上下文期间显示「正在压缩上下文」，完成后才显示「已压缩上下文」。② 长对话压缩超过 30 秒时，用量卡不再提前显示「已压缩」；压缩失败时显示原因。';
