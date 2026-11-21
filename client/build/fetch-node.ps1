<#
.SYNOPSIS
  下载便携版 Node 运行时，供客户端安装包内置。

.DESCRIPTION
  版本**默认跟本机一致**，这不是图省事：node-pty 和 sharp 是原生模块，
  npm 装的是按当前 Node ABI 预编译的二进制。打包机用 Node 24 装依赖、
  客户端却用 Node 22 去跑，加载 .node 时会直接崩。要换版本，打包机也得一起换。
#>
param(
  [string]$Version = '',
  [string]$Out = ''
)

$ErrorActionPreference = 'Stop'

if (-not $Version) { $Version = (& node -v).Trim() }        # 形如 v24.22.1
if ($Version -notmatch '^v(\d+)\.(\d+)\.(\d+)$') { throw "Node 版本号不合法：$Version" }
# 下限 v24.16.0：v24.15.0 自带的 libuv 1.51.0 在 Windows 上有栈 cookie 缺陷（uv__tcp_connect 里 RtlGetVersion 越界写，
# libuv#5106/#5107），本机服务端会无日志闪退——正式服 10-20、10-21 实锤。打包机的 Node 低于它就别出包，先升打包机。
if ([version]("{0}.{1}.{2}" -f $Matches[1], $Matches[2], $Matches[3]) -lt [version]'24.16.0') {
  throw "Node $Version 低于 v24.16.0（libuv Windows 栈 cookie 缺陷，服务端会无日志闪退）。先把打包机的 Node 升到 ≥24.16（已验证 v24.22.1），再出包。"
}
if (-not $Out) { $Out = Join-Path $PSScriptRoot '..\dist\runtime' }

$Out = [System.IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force -Path $Out | Out-Null

$target = Join-Path $Out 'node.exe'
if (Test-Path $target) {
  $have = (& $target -v).Trim()
  if ($have -eq $Version) { Write-Host "  已有 Node $have，跳过下载"; return }
  Write-Host "  已有 Node $have，与目标 $Version 不符，重新下载"
}

$name = "node-$Version-win-x64"
$url  = "https://nodejs.org/dist/$Version/$name.zip"
$tmp  = Join-Path ([System.IO.Path]::GetTempPath()) "$name.zip"

Write-Host "  下载 $url"
try {
  Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing
} catch {
  throw "下载 Node 失败：$($_.Exception.Message)`n（在大陆可改用 https://npmmirror.com/mirrors/node/$Version/$name.zip）"
}

$unzip = Join-Path ([System.IO.Path]::GetTempPath()) "bridge-client-node"
if (Test-Path $unzip) { Remove-Item -Recurse -Force $unzip }
Expand-Archive -Path $tmp -DestinationPath $unzip -Force

# 只要 node.exe。npm / npx 客户端跑不到——依赖是打包时装好的。
Copy-Item (Join-Path $unzip "$name\node.exe") $target -Force
Remove-Item -Recurse -Force $unzip, $tmp -ErrorAction SilentlyContinue

Write-Host "  Node $Version → $target"
