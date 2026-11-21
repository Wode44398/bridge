<#
.SYNOPSIS
  发版镜像清单的解析（被 make-installer.ps1 dot-source；单独跑会自检）。

.DESCRIPTION
  客户端下更新时**先试镜像、再退回中继**：包放在家里主机上，客户端回源要经 cloudflared
  隧道跨太平洋（实测 181KB/s，见 desktop\update-download.cjs 顶部）。把同一个包放一份到
  客户端能直连的地方（对象存储 / 国内镜像），这条路就完全绕开隧道。

  镜像不需要被信任：清单（版本 / size / sha256）走带设备令牌的中继，客户端下完按 sha256
  校验，不符就整份作废换下一个源。所以镜像可以是公开 URL——但建议路径里带 sha 之类不可猜
  的段，别把每一版都挂成人人可枚举的地址。
#>

function Resolve-Mirrors {
  param(
    [string[]]$Templates = @(),      # 支持 {file} {version} {sha256}
    [string]$MirrorFile = '',        # -Templates 为空时读它（{"mirrors":[...]}）
    [Parameter(Mandatory)][string]$FileName,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$Sha256,
    [switch]$Quiet
  )
  $list = $Templates | Where-Object { $_ }
  if (-not $list -and $MirrorFile -and (Test-Path $MirrorFile)) {
    $list = @((Get-Content $MirrorFile -Raw -Encoding UTF8 | ConvertFrom-Json).mirrors) | Where-Object { $_ }
  }
  $out = @()
  foreach ($t in $list) {
    $u = $t.Replace('{file}', $FileName).Replace('{version}', $Version).Replace('{sha256}', $Sha256)
    # 只收 https：镜像是公网地址，明文 http 会让人在路上换包（虽然 sha 兜得住，但白下一趟）。
    if ($u -notmatch '^https://') {
      if (-not $Quiet) { Write-Warning "镜像 URL 必须是 https，已跳过：$u" }
      continue
    }
    if ($out -notcontains $u) { $out += $u }
  }
  return @($out)
}

# 直接运行这个文件 = 跑自检（被 dot-source 时不跑）。
if ($MyInvocation.InvocationName -ne '.') {
  $ErrorActionPreference = 'Stop'
  $fail = 0
  function Check($label, $got, $want) {
    $g = ($got -join '|'); $w = ($want -join '|')
    if ($g -eq $w) { Write-Host "  OK  $label" -ForegroundColor Green }
    else { $script:fail++; Write-Host "  FAIL $label`n       got : $g`n       want: $w" -ForegroundColor Red }
  }
  $F = 'bridge-client-setup-2026.07.26.1200.exe'; $V = '2026.07.26.1200'; $S = 'abc123'

  Check 'no config -> empty' (Resolve-Mirrors -FileName $F -Version $V -Sha256 $S) @()

  Check 'template tokens' `
    (Resolve-Mirrors -Templates @('https://dl.example.com/{sha256}/{file}') -FileName $F -Version $V -Sha256 $S) `
    @("https://dl.example.com/$S/$F")

  Check 'version token' `
    (Resolve-Mirrors -Templates @('https://dl.example.com/v{version}/setup.exe') -FileName $F -Version $V -Sha256 $S) `
    @("https://dl.example.com/v$V/setup.exe")

  Check 'http rejected' `
    (Resolve-Mirrors -Templates @('http://dl.example.com/{file}', 'https://ok.example.com/{file}') -FileName $F -Version $V -Sha256 $S -Quiet) `
    @("https://ok.example.com/$F")

  Check 'dedupe' `
    (Resolve-Mirrors -Templates @('https://a.example.com/{file}', 'https://a.example.com/{file}') -FileName $F -Version $V -Sha256 $S) `
    @("https://a.example.com/$F")

  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('mirrors-test-' + [guid]::NewGuid().ToString('N') + '.json')
  '{"mirrors":["https://from-file.example.com/{file}"]}' | Set-Content $tmp -Encoding UTF8
  Check 'read from file' `
    (Resolve-Mirrors -MirrorFile $tmp -FileName $F -Version $V -Sha256 $S) `
    @("https://from-file.example.com/$F")
  Check 'param beats file' `
    (Resolve-Mirrors -Templates @('https://cli.example.com/{file}') -MirrorFile $tmp -FileName $F -Version $V -Sha256 $S) `
    @("https://cli.example.com/$F")
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue

  if ($fail) { Write-Host "`nmirrors.ps1: $fail 项失败" -ForegroundColor Red; exit 1 }
  Write-Host "`nmirrors.ps1: 全部通过" -ForegroundColor Green
}
