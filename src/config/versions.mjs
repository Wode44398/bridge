// 版本号与这一版的更新说明。
// · 版本号是单一来源：android/app/build.gradle 构建期从这里解析 versionCode / versionName，build-apk.ps1 出包后再用 aapt 核对；
//   手机端用 /api/app/version 比对自己的 versionCode 判断「有新版」。
// · 发版用 `node scripts/bump-version.mjs`（用法见它的文件头）：号 +1、换下面的说明，同时在 changelog.json（更新日志）最前面插一条。
//   别手改这三行，也别再把上一版的说明挪成注释——每一版的说明都在 changelog.json 里，build-apk.ps1 出包前会核对两边对得上。
export const APP_VERSION_CODE = 1079;
export const APP_VERSION_NAME = '12.66';
export const APP_RELEASE_NOTES = '① Antigravity 号池遇到瞬时限流或模型过载时，先在原账号上重试，不再立即切换账号；额度用尽时仍会自动切换。② 智能分派下，对话停顿一小时以内继续使用原账号，保留已有缓存，减少额度消耗。';
