# 在 Windows 上构建后端 sidecar。
$ErrorActionPreference = "Stop"

Set-Location (Join-Path $PSScriptRoot "..")

if (-not (Test-Path ".venv\Scripts\pyinstaller.exe")) {
    Write-Host "未找到 PyInstaller，尝试安装 packaging 依赖…"
    uv sync --group packaging
}

.venv\Scripts\python.exe -m PyInstaller --noconfirm --clean packaging\ops-agent-backend.spec
Write-Host "后端 sidecar 已生成：$PWD\dist\ops-agent-backend\ops-agent-backend.exe"
