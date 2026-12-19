@echo off
chcp 65001 >nul
title 路由代理 - 回滚到旧版
echo ============================================
echo   回滚到旧版（无托盘/无面板的黑窗口版本）
echo ============================================
echo.
echo 说明：只回滚程序代码，providers.json 等数据保持现状。
echo 备份必须位于本项目同级的 router-proxy-backup-20260816 目录。
choice /C YN /M "确认回滚"
if errorlevel 2 exit /b 0
echo.
set "RP_PROJECT_DIR=%~dp0"
echo 检查同级备份、停止本项目进程、恢复旧版并验收服务...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $root=(Resolve-Path -LiteralPath $env:RP_PROJECT_DIR).Path.TrimEnd('\'); $backupRoot=Join-Path (Split-Path -LiteralPath $root -Parent) 'router-proxy-backup-20260816'; $backupRouter=Join-Path $backupRoot 'router.js'; $router=Join-Path $root 'router.js'; if(-not (Test-Path -LiteralPath $backupRoot -PathType Container) -or -not (Test-Path -LiteralPath $backupRouter -PathType Leaf)){ throw ('未找到同级备份文件: '+$backupRouter) }; if((Get-Item -LiteralPath $backupRouter).Length -le 0){ throw ('备份 router.js 为空: '+$backupRouter) }; $backupHash=(Get-FileHash -LiteralPath $backupRouter -Algorithm SHA256).Hash; $node=(Get-Command node.exe -ErrorAction Stop).Source; $key='sk-router'; $settingsPath=Join-Path $root 'settings.json'; if(Test-Path -LiteralPath $settingsPath){ $s=Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8|ConvertFrom-Json; if($s.apiKey -isnot [string] -or [string]::IsNullOrWhiteSpace($s.apiKey)){ throw 'settings.json 中 apiKey 无效' }; $key=$s.apiKey }; $targets=@((Join-Path $root 'supervisor.js'),$router); $procs=Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $cmd=$_.CommandLine; $matched=$false; if($cmd){ foreach($target in $targets){ $pattern='(?i)(?:^|\s)(?:'+[char]34+[regex]::Escape($target)+[char]34+'|'+[regex]::Escape($target)+')(?=\s|$)'; if($cmd -match $pattern){$matched=$true;break} } }; $matched }; foreach($p in $procs){ if(-not (Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ProcessId))){continue}; Write-Host ('  停止本项目进程 PID '+$p.ProcessId); & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null; Start-Sleep -Milliseconds 300; if(Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ProcessId)){ throw ('未能停止项目进程 PID '+$p.ProcessId) } }; Copy-Item -LiteralPath $backupRouter -Destination $router -Force; $restoredHash=(Get-FileHash -LiteralPath $router -Algorithm SHA256).Hash; if($restoredHash -ne $backupHash){ throw '恢复后 router.js 哈希与备份不一致' }; Start-Process -FilePath $node -ArgumentList ('\"{0}\"' -f $router) -WorkingDirectory $root -WindowStyle Minimized; $ok=$false; for($i=0;$i -lt 20;$i++){ try{ $r=Invoke-WebRequest 'http://127.0.0.1:3099/v1/models' -Headers @{Authorization=('Bearer '+$key)} -UseBasicParsing -TimeoutSec 2; if($r.StatusCode -eq 200){$ok=$true; break} }catch{}; Start-Sleep 1 }; if(-not $ok){ throw '旧版已恢复，但健康检查未通过；请检查服务日志' }; Write-Host '回滚完成，旧版健康检查通过' -ForegroundColor Green } catch { Write-Host ('回滚失败: '+$_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 goto rollback_failed
echo 关闭最小化的黑窗口即可停止旧版服务。
pause
goto :eof
:rollback_failed
echo 回滚失败或健康检查未通过。请检查服务状态，必要时手动恢复。
pause
exit /b 1
