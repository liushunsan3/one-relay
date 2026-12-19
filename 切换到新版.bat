@echo off
chcp 65001 >nul
title 路由代理 - 切换到新版
echo ============================================
echo   路由代理切换到新版（托盘常驻 + 管理面板）
echo ============================================
echo.
echo 注意：切换会中断服务几秒，请确认当前没有正在进行的 AI 对话。
choice /C YN /M "确认现在切换"
if errorlevel 2 exit /b 0
echo.
set "RP_PROJECT_DIR=%~dp0"
echo [1/3] 停止本项目的路由进程...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $root=(Resolve-Path -LiteralPath $env:RP_PROJECT_DIR).Path.TrimEnd('\'); $targets=@((Join-Path $root 'supervisor.js'),(Join-Path $root 'router.js')); $procs=Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $cmd=$_.CommandLine; $matched=$false; if($cmd){ foreach($target in $targets){ $pattern='(?i)(?:^|\s)(?:'+[char]34+[regex]::Escape($target)+[char]34+'|'+[regex]::Escape($target)+')(?=\s|$)'; if($cmd -match $pattern){$matched=$true;break} } }; $matched }; foreach($p in $procs){ if(-not (Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ProcessId))){continue}; Write-Host ('  正在停止本项目进程 PID '+$p.ProcessId); & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null; Start-Sleep -Milliseconds 300; if(Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ProcessId)){ throw ('未能停止项目进程 PID '+$p.ProcessId) } } } catch { Write-Host ('停止失败: '+$_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 goto stop_failed
echo [2/3] 启动新版（托盘常驻）...
start "" wscript.exe "%~dp0start-hidden.vbs"
echo [3/3] 等待服务上线（最多 15 秒）...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $root=(Resolve-Path -LiteralPath $env:RP_PROJECT_DIR).Path; $key='sk-router'; $settingsPath=Join-Path $root 'settings.json'; if(Test-Path -LiteralPath $settingsPath){ $s=Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8|ConvertFrom-Json; if($s.apiKey -isnot [string] -or [string]::IsNullOrWhiteSpace($s.apiKey)){ throw 'settings.json 中 apiKey 无效' }; $key=$s.apiKey }; $ok=$false; for($i=0;$i -lt 15;$i++){ Start-Sleep 1; try{ $r=Invoke-WebRequest 'http://127.0.0.1:3099/v1/models' -Headers @{Authorization=('Bearer '+$key)} -UseBasicParsing -TimeoutSec 2; if($r.StatusCode -eq 200){$ok=$true; break} }catch{} }; if(-not $ok){ throw '服务健康检查未通过' }; Write-Host '新版已上线' -ForegroundColor Green } catch { Write-Host ('新版未验收成功: '+$_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 goto health_failed
echo.
echo 完成！托盘出现蓝色「路」图标即成功，双击图标打开管理面板。
echo 客户端接入不变：http://127.0.0.1:3099/v1
pause
goto :eof
:stop_failed
echo 因旧进程未能确认停止，未启动新版。
pause
exit /b 1
:health_failed
echo 新版服务未上线，请检查托盘图标或 logs 目录。
pause
exit /b 1
