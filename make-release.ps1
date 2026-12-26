# One-Relay 发布包构建（白名单复制，绝不含 key 与个人数据）
[CmdletBinding()]
param([string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$public = Join-Path $here 'public'
if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
  $dist = Join-Path (Join-Path $here 'dist') 'one-relay'
} else {
  $dist = [IO.Path]::GetFullPath($OutputDirectory)
  $root = [IO.Path]::GetFullPath($here).TrimEnd('\')
  if ($dist.TrimEnd('\') -eq $root -or $root.StartsWith($dist.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -or $dist.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw '自定义 OutputDirectory 必须位于项目目录之外，且不能覆盖项目本身或其父目录。'
  }
  if (Test-Path -LiteralPath $dist) {
    throw '自定义 OutputDirectory 必须是尚不存在的新目录，避免覆盖已有文件。'
  }
}
$distRoot = Split-Path -Parent $dist
for ($ancestor = $dist; $ancestor; $ancestor = Split-Path -Parent $ancestor) {
  if ((Test-Path -LiteralPath $ancestor) -and ((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw '发布目标路径不能经过符号链接或目录联接。'
  }
}

$files = @(
  'router.js', 'protocol.js', 'supervisor.js', 'tray.ps1', 'start-hidden.vbs', 'icon.ico',
  'README.md', 'LICENSE', 'providers.example.json',
  '使用说明.md',
  '启动路由代理.bat', '平滑重启.bat', '设为开机自启.bat'
)

# 先检查构建依赖，失败时不触碰已有发布目录。
$missing = @($files | Where-Object { -not (Test-Path -LiteralPath (Join-Path $here $_) -PathType Leaf) })
if ($missing.Count -gt 0) {
  Write-Host '发布依赖缺失，未清理已有发布目录：' -ForegroundColor Red
  $missing | ForEach-Object { Write-Host ('  ' + $_) }
  exit 1
}
if (-not (Test-Path -LiteralPath $public -PathType Container)) {
  Write-Host '缺少 public 目录，未清理已有发布目录。' -ForegroundColor Red
  exit 1
}
$publicEntries = @((Get-Item -LiteralPath $public -Force)) + @(Get-ChildItem -LiteralPath $public -Recurse -Force)
if ($publicEntries | Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 }) {
  throw 'public 目录中不能包含符号链接或目录联接。'
}
$publicFiles = @($publicEntries | Where-Object { -not $_.PSIsContainer })
if ($publicFiles.Count -eq 0) {
  Write-Host 'public 目录为空，未清理已有发布目录。' -ForegroundColor Red
  exit 1
}

# 构建前检查发布白名单中的文件名和文本内容，不读取 providers/settings 等本机配置。
$forbiddenNames = @('providers.json', 'settings.json', 'memory.json', 'stats.json')
$sourceFiles = @()
foreach ($f in $files) { $sourceFiles += Get-Item -LiteralPath (Join-Path $here $f) }
$sourceFiles += $publicFiles
$badPaths = @($sourceFiles | Where-Object {
  $forbiddenNames -contains $_.Name -or $_.Name -like '*.bak*' -or ($_.Name -like '*key*' -and $_.Name -notlike '*example*') -or (([IO.File]::GetAttributes($_.FullName) -band [IO.FileAttributes]::ReparsePoint) -ne 0)
})
if ($badPaths.Count -gt 0) {
  Write-Host '发布源中发现敏感文件，未清理已有发布目录：' -ForegroundColor Red
  $badPaths | ForEach-Object { Write-Host ('  ' + $_.FullName) }
  exit 1
}

$credentialPatterns = @(
  '(?i)\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35,})\b',
  '(?i)\bBearer\s+[A-Za-z0-9._~+/-]{24,}',
  '(?i)(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*["'']?\s*[:=]\s*["'']([A-Za-z0-9+/=_-]{24,})["'']'
)
$placeholderPattern = '(?i)(?:your[-_ ]?(?:api[-_ ]?)?key|example|placeholder|changeme|redacted|x{8,}|<[^>]+>)'
$textExtensions = @('.js', '.cjs', '.mjs', '.ps1', '.vbs', '.bat', '.md', '.json', '.html', '.css', '.txt', '.yml', '.yaml', '.toml')
$credentialFiles = @()
foreach ($file in $sourceFiles) {
  if ($textExtensions -contains $file.Extension) {
    $content = [IO.File]::ReadAllText($file.FullName)
    $found = $false
    foreach ($pattern in $credentialPatterns) {
      foreach ($match in [regex]::Matches($content, $pattern)) {
        if ($match.Value -notmatch $placeholderPattern) { $found = $true; break }
      }
      if ($found) { break }
    }
    if ($found) { $credentialFiles += $file.FullName }
  }
}
if ($credentialFiles.Count -gt 0) {
  Write-Host '发布源中发现疑似凭证，未清理已有发布目录：' -ForegroundColor Red
  $credentialFiles | ForEach-Object { Write-Host ('  ' + $_) }
  exit 1
}

# 仅替换指定发布目录，保留同级的其他内容。
if (Test-Path -LiteralPath $dist) { Remove-Item -LiteralPath $dist -Recurse -Force }
New-Item -ItemType Directory -Path $distRoot -Force | Out-Null
New-Item -ItemType Directory -Path $dist -Force | Out-Null
foreach ($f in $files) { Copy-Item -LiteralPath (Join-Path $here $f) -Destination $dist -Force }
Copy-Item -LiteralPath $public -Destination (Join-Path $dist 'public') -Recurse -Force

# 对最终包再检查一次禁止的配置和备份文件。
$bad = Get-ChildItem -LiteralPath $dist -Recurse -File | Where-Object {
  $forbiddenNames -contains $_.Name -or $_.Name -like '*.bak*' -or ($_.Name -like '*key*' -and $_.Name -notlike '*example*')
}
if ($bad) {
  Write-Host '发现敏感文件，发布包构建失败！' -ForegroundColor Red
  $bad | ForEach-Object { Write-Host ('  ' + $_.FullName) }
  exit 1
}
$count = (Get-ChildItem -LiteralPath $dist -Recurse -File).Count
Write-Host ("发布包构建完成: {0}（{1} 个文件，敏感检查通过）" -f $dist, $count) -ForegroundColor Green
