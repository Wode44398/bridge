// 版本号与这一版的更新说明。
// · 版本号是单一来源：android/app/build.gradle 构建期从这里解析 versionCode / versionName，build-apk.ps1 出包后再用 aapt 核对；
//   手机端用 /api/app/version 比对自己的 versionCode 判断「有新版」。
// · 发版用 `node scripts/bump-version.mjs`（用法见它的文件头）：号 +1、换下面的说明，同时在 changelog.json（更新日志）最前面插一条。
//   别手改这三行，也别再把上一版的说明挪成注释——每一版的说明都在 changelog.json 里，build-apk.ps1 出包前会核对两边对得上。
export const APP_VERSION_CODE = 933;
export const APP_VERSION_NAME = '11.20';
export const APP_RELEASE_NOTES = '① 主会话能直接改自己开出的子会话的模型和推理强度，不用停掉重开：子会话正在跑时这一轮里当场换（Codex、Antigravity、dimensio 的子会话下一轮生效），子会话页面上的模型芯片跟着变；Claude 子会话还能改 Ultracode、速度档、输出风格和权限模式，权限模式改得更严直接生效，放宽要你在卡上同意；② 开 Claude 子会话时也能直接指定推理强度；③ Codex、Antigravity、dimensio 当主会话时也能停下自己开的子会话；④ 主会话查看相关会话时，能看到每个 Claude 子会话当前的模型和强度，子会话停在提问或审批卡上等你时会标出来；⑤ bridge 操作新增 chat.configure，agent 能不发消息改你账号下任何会话的模型与推理强度。';
