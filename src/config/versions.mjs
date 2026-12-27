// 版本号与这一版的更新说明。
// · 版本号是单一来源：android/app/build.gradle 构建期从这里解析 versionCode / versionName，build-apk.ps1 出包后再用 aapt 核对；
//   手机端用 /api/app/version 比对自己的 versionCode 判断「有新版」。
// · 发版用 `node scripts/bump-version.mjs`（用法见它的文件头）：号 +1、换下面的说明，同时在 changelog.json（更新日志）最前面插一条。
//   别手改这三行，也别再把上一版的说明挪成注释——每一版的说明都在 changelog.json 里，build-apk.ps1 出包前会核对两边对得上。
export const APP_VERSION_CODE = 1059;
export const APP_VERSION_NAME = '12.46';
export const APP_RELEASE_NOTES = '①大会话：记录很大的 Claude 与 Antigravity 对话不再拖慢整个服务，达到 200 MB 时建议新建会话。②模型：子 agent 指定的模型不可用时直接报错，不再改用主模型，卡片标出实际使用的型号；官方 OpenAI 的新型号可同时使用工具与推理。③会话树：其他 agent 的子会话删除后不再残留在侧栏，也可手动移出。④Media Studio：图像、视频等可分别限制并发，可开启等待队列（默认关闭）；超时、断网或重启后，已提交的任务可继续查询，不会重复提交。⑤审批：插件可要求操作由本人批准，默认开启，可在 设置 › 协作 关闭「敏感操作须本人批准」。⑥插件可使用 Antigravity；助手与插件可开启后台会话，不进入最近列表、不推送通知，在侧栏「后台」分组查看，可在 设置 › 协作 关闭。⑦其他：桌面客户端下载大文件会核对完整并断线续传；手机操作员的步数上限可调；内置浏览器不再残留进程；服务器升级后，手机可正常检测到新版 App；自行安装的 Codex 版本更高时优先使用。';
