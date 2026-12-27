# bridge-client（Bridge 桌面客户端）

一个 Windows 安装包，装出 bridge 的**桌面客户端**；可选再带一套**本机服务端**。

- **Claude 跑在服务器上**（VPS，或这台电脑自己）。桌面客户端是「瘦客户端」：窗口里是服务器的网页，
  这台电脑登录后自动登记成你的一台**设备**——服务器上的 agent 在你允许时能看屏幕、操作程序、跑命令、读写文件、
  用内置浏览器，全部走一条出站的设备通道（不开任何入站端口）。
- 可选组件「本机服务端」：这台电脑自己就是 bridge 服务器（完整的 bridge + 便携 Node），手机和别的电脑连过来。
  安装默认就带上它——公开渠道只发这个安装包，第一次接触 bridge 的人手里多半没有服务器。

设计与取舍见 [ARCHITECTURE.md](ARCHITECTURE.md)；本机服务端怎么用见 [docs/server-guide.md](docs/server-guide.md)。
这份只讲怎么出包、怎么跑起来。

> 2026-10-21 之前的「家里主机 + 中继 + 配对码 + 成为客户端 / 成为服务端二选一」整套已下线：
> 中继并进了服务端（设备通道、客户端更新分发），老安装升级后第一次打开会请你填服务器地址并登录一次。
> 旧文档见 git 历史。

---

## 一、出安装包（在能访问 bridge 仓库的机器上）

```powershell
powershell -File build\stage.ps1            # 组装程序目录（前端干净构建；-Rebuild 顺便重建 harness 前端）
node build\pack-modules.mjs                 # 三个功能扩展离线包（Vertex / Codex / dimensio）→ dist\modules\，与基础版同一打包号
powershell -File build\make-installer.ps1   # 打成单个 exe，写 dist\latest.json（并入离线包清单与镜像地址）
node build\publish-github.mjs               # 发到公开仓库的 GitHub Release（安装包 + 离线包 + 公开版 latest.json），传完匿名试拉
                                            # 只补传公开版 latest.json（服务端的上游更新源）：加 --manifest-only
                                            #   （传前核对 release 上的资产和本地清单一致，不一致拒传）
```

产物：`dist\bridge-client-setup-<版本>.exe` 与 `dist\latest.json`。需要 Inno Setup 6：`winget install JRSoftware.InnoSetup`。

`make-installer.ps1 -OutDir <别处>` 只验证能不能出包、不发版（`dist\latest.json` 不动）。

### 客户端更新怎么到用户手里

桌面客户端「检查更新」问的是**它连着的那台服务端**（设备令牌：`/d/<令牌>/client/version`）。服务端读自己的发版目录
`client-dist\latest.json`（维护者的正式服 `config.clientDist` 指向这里的 `dist\`）；第三方服务器和本机服务端没有自己的发版目录，
就去问上游的公开发布清单（GitHub 开源库 `Wode44398/bridge` 的 latest.json，11-24 前在 `claude-bridge-releases`；见 bridge 仓 `src/runtime/client-release.mjs`）。

下载时**先试清单里的镜像，再退回服务端**：把同一个 exe 放到客户端能直连的地方（GitHub Release、对象存储），
在 `build\mirrors.json` 登记（`{file}` `{version}` `{sha256}` 三个占位符），出包时写进 latest.json：

```json
{ "mirrors": ["https://github.com/<owner>/<repo>/releases/download/v{version}/{file}"] }
```

镜像不需要被信任：清单与 sha256 走带设备令牌的服务端，客户端下完一定校验，长度或内容不符就换源。
阿里云 OSS 镜像用 `build\publish-mirror.mjs` 上传（`--check` 只验匿名下载、`--dry-run` 只看路径），密钥放
`build\mirror-secret.json`（已 gitignore）或同名环境变量，**不进仓库**。

---

## 二、装到电脑上

1. 双击安装包（**不需要管理员权限**），装到 `%LOCALAPPDATA%\Programs\bridge-client`。安装类型：
   - **桌面客户端 + 本机服务端**（默认）：这台电脑自己能当服务器，也照样能连别处的服务器；
   - **仅桌面客户端**：已有 VPS 或别处的 bridge 服务器，这台电脑只作为设备接入。
   升级时沿用上一次的选择。
2. 第一次打开是「连接 bridge」页：
   - **连接我的服务器**：填地址（公网用 https；局域网 IP、localhost 用 http——不写协议会按主机名自动补），
     连上后在网页里登录，这台电脑自动登记成设备；
   - **用这台电脑当服务器**（装了本机服务端才有）：进设置向导，见 [docs/server-guide.md](docs/server-guide.md)；
   - 装成了「仅桌面客户端」又想自己当服务器：页底「还没有服务器？」——重新运行安装包选第一项，设置不丢。
3. 之后换服务器：托盘「换服务器…」。

---

## 三、日常

- 托盘：显示窗口、重新连接 / 重新启动本机服务端、换服务器；本机服务端的访问信息、重新配置、工作空间与数据目录；
  这台电脑的 agent 权限（关闭 / 观察 / 控制）、设备通道状态、任务提醒开关。
- 设置 →「软件更新」「服务器连接」与「服务器 › 运行状况」：服务器地址、软件更新（下载、校验 SHA-256、静默覆盖安装并重启）、bridge 服务进程、
  本机服务端访问信息。
- 急停：`Ctrl+Alt+Shift+F11`（agent 正在用这台电脑时，屏幕顶部状态条上也有「立即停止」）。
- 主机侧命令行驱动设备（不在 bridge 会话里的 agent 用）：`node tools\rc.mjs devices | <设备> <op> …`。

## 排障

| 症状 | 多半是 |
|---|---|
| 连接页说「地址不对」 | 公网地址必须 https；http 只允许本机或局域网 |
| 「连不上 …」 | 服务器没开、地址填错，或公司网络拦了；先在浏览器里打开同一个地址试试 |
| 窗口停在启动页报错 | 点「重试」；本机服务端的点「服务控制台」看日志，端口被占就「修改设置」换端口 |
| 设备通道一直「正在接入…」 | 还没在网页里登录；或托盘里 agent 权限是「关闭」 |
| 检查更新说「没有新版」但官网有 | 连着的服务端的发版目录比官网旧；本机服务端会自动问上游，第三方服务器请其管理员更新 |

日志：`%LOCALAPPDATA%\bridge-client\data\logs\desktop.log`（主进程、渲染端报错、本机服务端输出都在这里，令牌打码）。

## 目录

```
client/
├─ desktop/    Electron 壳：主进程、preload 能力桥、设备服务（device-agent）、本地页面
│              （boot 启动页 / connect 连接页 / server-setup 本机服务端设置向导 / console 服务控制台 / 托盘面板；
│               共用视觉 ink.css + ink.js，字典 page-i18n.js）
├─ agent/      本机服务端的 Node 侧：server-setup.mjs（向导与命令行共用的初始化）、server-run.mjs（起服务）
├─ build/      打包管线：stage / pack-modules / make-installer / publish-github / publish-mirror
├─ installer/  Inno Setup 脚本（安装类型、组件、装前清场、卸载时可选删数据）
├─ tools/      主机侧小工具（rc.mjs：命令行驱动已登记的设备）
├─ docs/       本机服务端手册等
└─ dist/       产物（不入库）
```
