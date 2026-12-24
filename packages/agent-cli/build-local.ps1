[CmdletBinding()]
param([switch]$Acceptance, [switch]$Legacy, [switch]$CompanyShipmentSync, [string]$DetailScript)

$ErrorActionPreference = 'Stop'
$taskRepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
if ($Acceptance -and $Legacy) { throw '请选择一个桌面模式。' }
if ($CompanyShipmentSync -and ($Acceptance -or $Legacy)) { throw '公司商品同步仅适用于正式 NAS 模式。' }
$taskPreviousCli = $env:DIYTOOLS_AGENT_CLI_PATH
$previousLab = $env:VITE_DETAIL_LAB
$previousReader = $env:DIYTOOLS_DETAIL_READER
Push-Location -LiteralPath $taskRepoRoot
try {
    & cargo build --release --locked --manifest-path packages/agent-cli/Cargo.toml
    if ($LASTEXITCODE -ne 0) { throw 'Agent CLI build failed.' }
    $taskCliTarget = Join-Path $taskRepoRoot 'packages/agent-cli/target'
    $taskDesktopTarget = Join-Path $taskRepoRoot 'apps/desktop/src-tauri/target'
    if ($env:CARGO_TARGET_DIR) {
        $taskCliTarget = [System.IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
        $taskDesktopTarget = $taskCliTarget
    }
    # 嵌入刚从当前源码构建的 CLI，避免继承旧版本路径。
    $env:DIYTOOLS_AGENT_CLI_PATH = Join-Path $taskCliTarget 'release/diytools-agent.exe'
    $taskDesktopArgs = @('--no-bundle', '--features')
    if ($Legacy) {
        $taskDesktopArgs += 'agent-tools'
    } elseif ($Acceptance) {
        $taskDesktopArgs += @('nas-acceptance,agent-tools', '--config', 'src-tauri/tauri.nas-acceptance.conf.json')
    } else {
        # 公司同步包含正式 NAS 和扫码登录；仅显式选用，避免普通补丁提前切换认证。
        $features = if ($CompanyShipmentSync) { 'company-shipment-sync,agent-tools' } else { 'formal-nas-client,agent-tools' }
        $taskDesktopArgs += @($features, '--config', 'src-tauri/tauri.nas-intel-production.conf.json')
    }
    # 两端开关同步，默认关闭以免继承终端变量。
    $env:VITE_DETAIL_LAB = '0'
    if ($DetailScript) {
        $scriptFile = (Resolve-Path -LiteralPath $DetailScript).Path
        $env:DIYTOOLS_DETAIL_READER = Join-Path $taskDesktopTarget 'release/detail-reader'
        & dotnet publish tools/doudian-lab/DoudianLab.csproj -c Release -r win-x64 --self-contained false -m:6 --disable-build-servers "-p:DetailScript=$scriptFile" -o $env:DIYTOOLS_DETAIL_READER
        if ($LASTEXITCODE -ne 0) { throw '详情读取器发布失败' }
        $env:VITE_DETAIL_LAB = '1'
        $taskDesktopArgs[2] += ',detail-lab'
    }
    & pnpm --filter '@diytools/desktop' tauri build @taskDesktopArgs
    if ($LASTEXITCODE -ne 0) { throw 'Agent-enabled desktop build failed.' }
    Write-Output ('CLI: ' + $env:DIYTOOLS_AGENT_CLI_PATH)
    Write-Output ('Desktop: ' + (Join-Path $taskDesktopTarget 'release/desktop.exe'))
    Write-Output 'Build complete. No installer, installation, or application launch was performed.'
} finally {
    $env:DIYTOOLS_AGENT_CLI_PATH = $taskPreviousCli
    $env:VITE_DETAIL_LAB = $previousLab
    $env:DIYTOOLS_DETAIL_READER = $previousReader
    Pop-Location
}
