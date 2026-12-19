@echo off
chcp 65001 >nul
title 路由代理 - 平滑重启
set "RP_PROJECT_DIR=%~dp0"
echo 正在平滑重启路由代理（退避计数清零，几秒完成）...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $root=(Resolve-Path -LiteralPath $env:RP_PROJECT_DIR).Path.TrimEnd('\'); $targets=@((Join-Path $root 'supervisor.js'),(Join-Path $root 'router.js')); $procs=Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $cmd=$_.CommandLine; $matched=$false; if($cmd){ foreach($target in $targets){ $pattern='(?i)(?:^|\s)(?:'+[char]34+[regex]::Escape($target)+[char]34+'|'+[regex]::Escape($target)+')(?=\s|$)'; if($cmd -match $pattern){$matched=$true;break} } }; $matched }; foreach($p in $procs){ if(-not (Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ProcessId))){continue}; Write-Host ('  停止项目进程 PID '+$p.ProcessId); & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null; Start-Sleep -Milliseconds 300; if(Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ProcessId)){ throw ('未能停止项目进程 PID '+$p.ProcessId) } } } catch { Write-Host ('停止失败: '+$_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 goto stop_failed
ping -n 2 127.0.0.1 >nul
start "" wscript.exe "%~dp0start-hidden.vbs"
ping -n 6 127.0.0.1 >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; try { $root=(Resolve-Path -LiteralPath $env:RP_PROJECT_DIR).Path; $key='sk-router'; $settingsPath=Join-Path $root 'settings.json'; if(Test-Path -LiteralPath $settingsPath){ $s=Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8|ConvertFrom-Json; if($s.apiKey -isnot [string] -or [string]::IsNullOrWhiteSpace($s.apiKey)){ throw 'settings.json 中 apiKey 无效' }; $key=$s.apiKey }; $ok=$false; for($i=0;$i -lt 10;$i++){ try{ $r=Invoke-WebRequest 'http://127.0.0.1:3099/v1/models' -Headers @{Authorization=('Bearer '+$key)} -UseBasicParsing -TimeoutSec 2; if($r.StatusCode -eq 200){$ok=$true; break} }catch{}; Start-Sleep 1 }; if(-not $ok){ throw '服务健康检查未通过' }; Write-Host '重启完成，服务正常' -ForegroundColor Green } catch { Write-Host ('重启未验收成功: '+$_.Exception.Message) -ForegroundColor Red; exit 1 }"
if errorlevel 1 goto health_failed
pause
goto :eof
:stop_failed
echo 因旧进程未能确认停止，未启动新进程。
pause
exit /b 1
:health_failed
echo 服务未上线，请查看 logs 目录。
pause
exit /b 1
