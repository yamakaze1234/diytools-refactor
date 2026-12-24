# 仅反射调用已发布 DLL 的纯判定函数，不打开窗口或读取业务目录。
param([Parameter(Mandatory)][string]$Dll)
$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Resolve-Path $Dll)))
$guard = $assembly.GetType('DoudianLab.ReplacementGuard', $true)
function Invoke-Guard($name, [object[]]$values) {
    $guard.GetMethod($name, [Reflection.BindingFlags]'Static,NonPublic').Invoke($null, $values)
}
function Test-Rule($name, $actual, $expected) {
    if ($actual -ne $expected) { throw "$name 期望 $expected 实际 $actual" }
    "通过 $name"
}
# 人工合成固定字节与单槽键，不使用线上素材。
$bytes = [Text.Encoding]::UTF8.GetBytes('synthetic')
$base64 = [Convert]::ToBase64String($bytes)
$md5 = [Convert]::ToHexStringLower([Security.Cryptography.MD5]::HashData($bytes))
$key = "https://ecombdimg.com/ecom-shop-material/png_m_${md5}_sx_9_www1400-1400"
Test-Rule 同图 (Invoke-Guard Same @($key,$base64)) $true
foreach ($bad in @($key.Replace($md5,('a'*32)), $key.Replace('_sx_9','_sx_8'), $key.Replace('_sx_9',''), $key.Replace($md5,''), "$key/$key", "${key}?x=1", '')) {
    Test-Rule 不足以判同 (Invoke-Guard Same @($bad,$base64)) $false
}
Test-Rule 全同 (Invoke-Guard Complete @(2,2,0)) $true
Test-Rule 混合 (Invoke-Guard Complete @(2,1,1)) $true
Test-Rule 少回执 (Invoke-Guard Complete @(2,1,0)) $false
Test-Rule 实传不变 (Invoke-Guard Matches @('a','a','b')) $false
Test-Rule 实传正确 (Invoke-Guard Matches @('a','b','b')) $true
Test-Rule 同图漂移 (Invoke-Guard Matches @('a','b',$null)) $false
Test-Rule 同图未变 (Invoke-Guard Matches @('a','a',$null)) $true
function Convert-Probe($probe) {
    [Text.Json.JsonDocument]::Parse(($probe | ConvertTo-Json -Compress)).RootElement
}
$keys = @(1..42 | ForEach-Object { "https://fixture.invalid/$_" })
$init = @{shop='fixture';routeId='1';originProductId='1';editorSession='abc';hasNormalView=$false;detailSourceConflict=$false;hasComplexTag=$false;liveDescEqualsOrigin=$true;originDescKeys=$keys;liveDetailFormKeys=@()}
$final = $init.Clone()
$final.hasNormalView = $true
$final.liveDetailFormKeys = $keys
function Test-Baseline($name,$a,$b,$planned,$same,$expected) {
    $items = @(Invoke-Guard LateBaseline @((Convert-Probe $a),(Convert-Probe $b),$planned,$same,0))
    Test-Rule $name $items.Count $expected
}
Test-Baseline SKU迟挂载 $init $final 0 0 42
Test-Baseline 全同迟挂载 $init $final 1 1 42
Test-Baseline 缺操作 $init $final 1 0 0
foreach ($change in @(@{detailSourceConflict=$true},@{editorSession='other'},@{routeId='2'},@{originDescKeys=@()},@{liveDetailFormKeys=$keys[1..41]},@{liveDetailFormKeys=$keys[41..0]})) {
    $bad = $final.Clone()
    foreach ($field in $change.Keys) { $bad[$field] = $change[$field] }
    Test-Baseline "拒绝 $field" $init $bad 0 0 0
}
# 只填充序列化所需的合成字段，不构造窗口、不执行登录或接管。
Add-Type -AssemblyName System.Windows.Forms
$readerType = $assembly.GetType('DoudianLab.WorkbenchReader', $true)
$flags = [Reflection.BindingFlags]'NonPublic,Instance'
foreach ($status in 'already_up_to_date','submitted_by_user','closed_by_user') {
    $reader = [Runtime.CompilerServices.RuntimeHelpers]::GetUninitializedObject($readerType)
    [GC]::SuppressFinalize($reader)
    $same = $status -eq 'already_up_to_date'
    foreach ($field in 'takeoverDetailReplaced','takeoverSkuReplaced','takeoverExpectedSkus','takeoverBeforeDetailKeys','takeoverAfterDetailKeys','takeoverExpectedSkuIds') {
        $info = $readerType.GetField($field,$flags)
        $list = [Activator]::CreateInstance($info.FieldType)
        if (!$same -and $field -like '*Replaced') { $list.Add((Convert-Probe @{position=1})) }
        $info.SetValue($reader,$list)
    }
    $readerType.GetField('takeoverOutcome',$flags).SetValue($reader,$status)
    $readerType.GetField('takeoverExposedToUser',$flags).SetValue($reader,(!$same))
    $readerType.GetField('alreadySameDetailCount',$flags).SetValue($reader,2)
    $readerType.GetField('alreadySameSkuCount',$flags).SetValue($reader,1)
    $reply = $readerType.GetMethod('SerializeTakeoverResult',$flags).Invoke($reader,$null) | ConvertFrom-Json
    Test-Rule $status ($reply.status -eq $status -and $reply.outcome -eq $status -and $reply.noChange -eq $same -and
        $reply.exposedToUser -ne $same -and $reply.alreadySameDetailCount -eq 2 -and $reply.alreadySameSkuCount -eq 1 -and
        $reply.detailReplaced.Count -eq [int](!$same) -and $reply.skuReplaced.Count -eq [int](!$same) -and !$reply.error) $true
}
