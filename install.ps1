# 记忆辅助插件 · 一键安装
# 用法：双击「安装.cmd」，或在 PowerShell 里运行本脚本
# 全部操作只改两个地方：复制插件目录、在 profile 的 package.json 里加两行

param(
  [switch]$WhatIf,
  [string]$ProfilesRoot,
  [string]$PluginSource
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Say($msg) { Write-Host $msg }

# 交互式演练（2026-12-12）：默认真装，问一句再决定
if ($WhatIf) { $DryRun = $true } else {
  Write-Host ''
  Write-Host '  1 = 真正安装/卸载（会改配置，改前自动备份）'
  Write-Host '  2 = 只演练（什么都不改，只看它会做什么）'
  Write-Host ''
  $ans = Read-Host '输入 1 或 2（直接回车 = 1）'
  $DryRun = ($ans.Trim() -eq '2')
  if ($DryRun) { Write-Host '（演练模式：不会修改任何东西）' -ForegroundColor Yellow; Write-Host '' }
}
function BackUp($path) {
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
  $bak = "$path.bak-$stamp"
  Copy-Item $path $bak -Force
  return $bak
}

# ---------- 1. 定位 ----------
$dshHome = Join-Path $env:USERPROFILE '.dsh'
if (-not (Test-Path $dshHome)) {
  Say "[X] 找不到 $dshHome —— 你是不是还没装 DSH？"
  exit 1
}

$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
if (-not $PluginSource) { $PluginSource = Join-Path $scriptDir 'memory-assist' }
if (-not (Test-Path (Join-Path $PluginSource 'package.json'))) {
  Say "[X] 找不到插件源目录：$PluginSource"
  Say "    请把本脚本放在解压出来的根目录里（和 memory-assist 文件夹同级）。"
  exit 1
}

if (-not $ProfilesRoot) { $ProfilesRoot = Join-Path $dshHome 'profiles' }
$profiles = Get-ChildItem $ProfilesRoot -Directory -ErrorAction SilentlyContinue |
  Where-Object { Test-Path (Join-Path $_.FullName 'package.json') }

if (-not $profiles -or $profiles.Count -eq 0) {
  Say "[X] 在 $ProfilesRoot 里没找到带 package.json 的 profile"
  exit 1
}

$target = Join-Path $dshHome 'plugins\memory-assist'
Say "DSH 目录 : $dshHome"
Say "插件源   : $PluginSource"
Say "安装到   : $target"
Say "profile  : $($profiles.Count) 个 -> $(($profiles | ForEach-Object { $_.Name }) -join ', ')"
Say ''

# ---------- 2. 复制插件 ----------
if ($DryRun) {
  Say "[WhatIf] 会把插件复制到 $target（已有则先备份）"
} else {
  if (Test-Path $target) {
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
    $moved = "$target.old-$stamp"
    Move-Item $target $moved -Force
    Say "[1/2] 已存在的旧版本移到：$moved"
  }
  New-Item -ItemType Directory -Path (Split-Path $target -Parent) -Force | Out-Null
  Copy-Item $PluginSource $target -Recurse -Force
  Say "[1/2] 插件已复制到 $target"
}

$linkSpec = 'link:' + ($target -replace '\\', '/')

# ---------- 3. 注册到每个 profile ----------
foreach ($prof in $profiles) {
  $pj = Join-Path $prof.FullName 'package.json'
  $text = [System.IO.File]::ReadAllText($pj, [System.Text.Encoding]::UTF8)
  $obj = $text | ConvertFrom-Json

  if (-not $obj.PSObject.Properties['dependencies']) {
    $obj | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{})
  }
  $oldDep = $obj.dependencies.'memory-assist'
  $obj.dependencies | Add-Member -NotePropertyName 'memory-assist' -NotePropertyValue $linkSpec -Force

  if (-not $obj.dsh) { Say "[!] $($prof.Name)：package.json 里没有 dsh 段，跳过 bundles"; continue }
  if (-not $obj.dsh.profile) { Say "[!] $($prof.Name)：没有 dsh.profile 段，跳过"; continue }

  $bundles = @()
  if ($obj.dsh.profile.PSObject.Properties['bundles']) { $bundles = @($obj.dsh.profile.bundles) }
  $had = $bundles -contains 'memory-assist'
  if (-not $had) { $bundles += 'memory-assist' }
  $obj.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue $bundles -Force

  if ($DryRun) {
    Say "[WhatIf] $($prof.Name)：依赖 $oldDep -> $linkSpec；bundles 已有=$had；会建 node_modules\memory-assist 链接"
    continue
  }

  $bak = BackUp $pj
  $json = $obj | ConvertTo-Json -Depth 20
  [System.IO.File]::WriteAllText($pj, $json, $utf8)
  Say "[2/2] $($prof.Name)：已登记（备份 $(Split-Path $bak -Leaf)）"

  # ---- 关键一步：把 link 依赖真正接进 node_modules ----
  # 2026-12-13 发现：只改 package.json 不够，DSH 解析不到 bundle，
  # 会报 'cannot resolve profile bundle "memory-assist"'。
  # 这里手工建一个 Junction，等价于 pnpm install 对 link: 依赖做的事。
  $nmDir = Join-Path $prof.FullName 'node_modules'
  $linkPath = Join-Path $nmDir 'memory-assist'
  if (Test-Path $linkPath) {
    Say "[3/3] $($prof.Name)：链接已存在（跳过）"
  } else {
    New-Item -ItemType Directory -Path $nmDir -Force | Out-Null
    New-Item -ItemType Junction -Path $linkPath -Target $target | Out-Null
    Say "[3/3] $($prof.Name)：已建立链接 node_modules\memory-assist"
  }
}

Say ''
if ($DryRun) {
  Say '=== 演练结束，什么都没改 ==='
  Say '觉得没问题就重新双击 安装.cmd 选 1。'
} else {
  Say '完成。请【完全退出并重启 DSH】，然后打开 设置 -> 记忆，能看到「N 条记忆」就装好了。'
  Say '（第一次是空库。想加起步数据：设置 -> 记忆 -> 导出/导入 -> 选 starter-pack.json）'
}
