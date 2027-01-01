// 版本号与这一版的更新说明。
// · 版本号是单一来源：android/app/build.gradle 构建期从这里解析 versionCode / versionName，build-apk.ps1 出包后再用 aapt 核对；
//   手机端用 /api/app/version 比对自己的 versionCode 判断「有新版」。
// · 发版用 `node scripts/bump-version.mjs`（用法见它的文件头）：号 +1、换下面的说明，同时在 changelog.json（更新日志）最前面插一条。
//   别手改这三行，也别再把上一版的说明挪成注释——每一版的说明都在 changelog.json 里，build-apk.ps1 出包前会核对两边对得上。
export const APP_VERSION_CODE = 1098;
export const APP_VERSION_NAME = '12.85';
export const APP_RELEASE_NOTES = '修复同一浏览器打开多个 Codex 窗口时，发送回执或新会话编号可能覆盖另一窗口草稿的问题。新会话迁移草稿时，若存储空间不足，保留原有草稿。撤销登录后，该设备已打开的对话与 Codex 子任务实时订阅随即断开，其他设备的登录与后台任务不受影响。';
