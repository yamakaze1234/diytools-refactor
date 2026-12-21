#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$RunRoot,
    [Parameter(Mandatory)][uri]$NasUrl,
    [Parameter(Mandatory)][string]$DeploymentId,
    [string]$CaPem,
    [switch]$ValidateOnly
)
$ErrorActionPreference = 'Stop'

# 沿用正式原生登录配置；只接收地址、部署标识及可选的公开证书。
if (!$NasUrl.IsAbsoluteUri) { throw '请输入已经获准的正式内网 HTTPS 根地址。' }
$ip = $NasUrl.Host.Split('.')
$privateIpv4 = $ip.Count -eq 4 -and (
    $ip[0] -eq '10' -or ($ip[0] -eq '172' -and [int]$ip[1] -in (16..31)) -or
    ($ip[0] -eq '192' -and $ip[1] -eq '168')
)
if ($NasUrl.Scheme -ne 'https' -or
    $NasUrl.HostNameType -ne [UriHostNameType]::IPv4 -or !$privateIpv4 -or
    $NasUrl.Port -lt 1024 -or $NasUrl.Port -eq 18443 -or
    $NasUrl.AbsolutePath -ne '/' -or $NasUrl.UserInfo -or $NasUrl.Query -or $NasUrl.Fragment) {
    throw '请输入已经获准的正式内网 HTTPS 根地址。'
}
if ($DeploymentId -cnotmatch '^intel-production-[0-9a-z](?:[0-9a-z-]{0,29}[0-9a-z])?$') {
    throw '正式部署标识格式无效。'
}

$repo = Split-Path -Parent $PSScriptRoot
$desktop = Join-Path $repo 'apps/desktop'
$run = [IO.Path]::GetFullPath($RunRoot)
if ((Test-Path -LiteralPath $run) -or !(Test-Path -LiteralPath (Split-Path -Parent $run) -PathType Container)) {
    throw '请选择已存在父目录下全新的独立运行目录。'
}
$target = 'x86_64-pc-windows-msvc'
$buildRoot = Join-Path $run 'cargo'
$exeDir = Join-Path $buildRoot "$target/debug"
$publicCa = $null
if ($CaPem) {
    $file = Get-Item -LiteralPath $CaPem
    if ($file.PSIsContainer -or $file.Length -gt 16384) { throw '公开 CA 文件无效。' }
    $publicCa = [IO.File]::ReadAllText($file.FullName)
    if ($publicCa -notmatch '-----BEGIN CERTIFICATE-----' -or $publicCa -match 'PRIVATE KEY') {
        throw '只可提供公开 CA 证书。'
    }
}
$configuration = @{
    version = 1
    name = '三店 SKU 只读核对'
    api_url = $NasUrl.AbsoluteUri
    deployment_id = $DeploymentId
    ca_pem = $publicCa
}
$pnpm = (Get-Command pnpm -ErrorAction Stop).Source
$arguments = @('--dir', $desktop, 'tauri', 'dev', '--no-watch', '--target', $target,
    '--features', 'formal-nas-client', '--config', 'src-tauri/tauri.nas-intel-production.conf.json')
# 独立只读在原生进程启用，Vite 标记仅用于界面。
$isolated = @{ CARGO_TARGET_DIR = $buildRoot; CARGO_BUILD_JOBS = '1'; RAYON_NUM_THREADS = '1'
    DIYTOOLS_AGENT_ENABLED = '0'; DIYTOOLS_SAVED_SKU_AUDIT_READ_ONLY = '1'
    TAURI_DEV_HOST = '127.0.0.1'; VITE_SAVED_SKU_AUDIT = '1' }
if ($ValidateOnly) {
    [pscustomobject]@{ runRoot = $run; executable = (Join-Path $exeDir 'desktop.exe'); data = (Join-Path $exeDir 'data')
        command = $pnpm; arguments = $arguments; environment = $isolated; started = $false } | ConvertTo-Json -Depth 3
    return
}

$availableGiB = (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB
if ($availableGiB -lt 6) { throw '可用内存不足 6 GiB，留出系统 4 GiB 后暂缓单路开发构建。' }
if (Get-NetTCPConnection -State Listen -LocalPort 1420 -ErrorAction SilentlyContinue) {
    throw '本机开发端口 1420 正在使用，请保留该进程并另择时间运行。'
}

# 原生程序从自身目录取便携数据。独立构建目录同时隔开 WebView 和系统凭据命名空间。
New-Item -ItemType Directory -Path $run -ErrorAction Stop | Out-Null
New-Item -ItemType Directory -Path $exeDir | Out-Null
$configuration | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $exeDir 'workbench-connection.json') -Encoding utf8NoBOM

$previous = @{}
foreach ($key in $isolated.Keys) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
    [Environment]::SetEnvironmentVariable($key, $isolated[$key], 'Process')
}
try {
    & $pnpm @arguments
    if ($LASTEXITCODE -ne 0) { throw "独立源码运行失败（退出码 $LASTEXITCODE）。" }
} finally {
    foreach ($key in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')
    }
}
