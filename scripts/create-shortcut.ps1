# 为 start.bat 创建带图标的桌面快捷方式
# 用法（右侧文件上右键 → 使用 PowerShell 运行；若被执行策略拦截，用下面命令）：
#   powershell -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1
# 加 -StartMenu 可同时在开始菜单创建：
#   powershell -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1 -StartMenu

param(
    [switch]$StartMenu
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$bat = Join-Path $root 'start.bat'
$ico = Join-Path $root 'app.ico'

if (-not (Test-Path -LiteralPath $bat)) { throw "未找到 start.bat：$bat" }
if (-not (Test-Path -LiteralPath $ico)) { throw "未找到图标文件：$ico" }

# 用 cmd /K 启动：即使批处理意外结束，窗口也会保留，报错不会一闪而过
$cmd = Join-Path $env:SystemRoot 'System32\cmd.exe'
$arguments = '/K ""' + $bat + '""'

function New-Link([string]$path) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($path)
    $link.TargetPath = $cmd
    $link.Arguments = $arguments
    $link.WorkingDirectory = $root
    $link.IconLocation = "$ico,0"
    $link.Description = '我的工作平台 - 需求管理'
    $link.Save()
    Write-Host "已创建快捷方式: $path"
}

New-Link (Join-Path ([Environment]::GetFolderPath('Desktop')) '我的工作平台.lnk')
if ($StartMenu) {
    New-Link (Join-Path ([Environment]::GetFolderPath('StartMenu')) '我的工作平台.lnk')
}

Write-Host '以后双击桌面上的「我的工作平台」即可启动；启动失败时窗口会保持打开并显示报错。'
