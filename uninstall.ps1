# 记忆辅助插件 · 一键卸载
# 用法：双击「卸载.cmd」
# 只做三件事：从 profile 里摘掉两行登记、把插件目录改名留着、不碰你的记忆数据

param(
  [switch]$WhatIf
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

$dshHome = Join-Path $env:USERPROFILE '.dsh'
$profilesRoot = Join-Path $dshHome 'profiles'
$target = Join-Path $dshHome 'plugins\memory-assist'
$dataDir = Join-Path $dshHome 'memory-assist'

$profiles = Get-ChildItem $profilesRoot -Directory -ErrorAction SilentlyContinue |
  Where-Object { Test-Path (Join-Path $_.FullName 'package.json') }

foreach ($prof in $profiles) {
  $pj = Join-Path $prof.FullName 'package.json'
  $obj = ([System.IO.File]::ReadAllText($pj, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
  $changed = $false

  if ($obj.dependencies -and $obj.dependencies.PSObject.Properties['memory-assist']) {
    $obj.dependencies.PSObject.Properties.Remove('memory-assist')
    $changed = $true
  }
  if ($obj.dsh -and $obj.dsh.profile -and $obj.dsh.profile.bundles) {
    $before = @($obj.dsh.profile.bundles).Count
    $after = @($obj.dsh.profile.bundles | Where-Object { $_ -ne 'memory-assist' })
    if ($after.Count -ne $before) {
      $obj.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue $after -Force
      $changed = $true
    }
  }

  if (-not $changed) { Say "$($prof.Name)：没有登记，跳过"; continue }
  if ($DryRun) { Say "[WhatIf] $($prof.Name)：会摘掉登记和 node_modules 链接"; continue }

  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
  Copy-Item $pj "$pj.bak-$stamp" -Force
  [System.IO.File]::WriteAllText($pj, ($obj | ConvertTo-Json -Depth 20), $utf8)
  Say "$($prof.Name)：已摘掉登记（备份 package.json.bak-$stamp）"

  # 顺手删掉 node_modules 里的链接（只删链接本身，不删插件目录）
  $linkPath = Join-Path $prof.FullName 'node_modules\memory-assist'
  if (Test-Path $linkPath) {
    Remove-Item $linkPath -Force -Recurse
    Say "$($prof.Name)：已删除 node_modules\memory-assist 链接"
  }
}

if (Test-Path $target) {
  if ($DryRun) {
    Say "[WhatIf] 会把 $target 改名为 .removed-*"
  } else {
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
    Move-Item $target "$target.removed-$stamp" -Force
    Say "插件目录已改名为 memory-assist.removed-$stamp（想彻底删就手动删掉）"
  }
}

Say ''
if ($DryRun) { Say '=== 演练结束，什么都没改 ===' } else { Say '完成。重启 DSH 后，「记忆」页就不再出现。' }
if (Test-Path $dataDir) {
  Say ''
  Say "你的记忆数据还在：$dataDir"
  Say '想彻底清空，删掉这个目录即可（建议先导出备份）。'
}
