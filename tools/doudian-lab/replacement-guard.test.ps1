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

# 底部详情区懒加载等待判定回归：规格先挂但详情未挂 -> 宽限内等待；超过 7000ms -> 正常收敛交 fail-closed；高级装修/多视图/禁用 -> 0 宽限立即返回。
$lazyBase = @{
    hasNormalView = $false
    hasMultiNormalViews = $false
    hasAdvancedView = $false
    detailDisabled = $false
    hasDetailFileInput = $false
    detailFileDisabled = $false
    originDescKeys = @('https://fixture.invalid/1','https://fixture.invalid/2')
    liveDescKeys = @('https://fixture.invalid/1','https://fixture.invalid/2')
    detailItems = @()
}
Test-Rule 懒加载未挂视图需等待 (Invoke-Guard NeedsDetailLazyLoadWait @((Convert-Probe $lazyBase),'initial')) $true
Test-Rule 懒加载宽限内继续等待 (Invoke-Guard ShouldContinueDetailLazyLoadWait @((Convert-Probe $lazyBase),'initial',1500.0,7000)) $true
Test-Rule 懒加载超宽限立即收敛 (Invoke-Guard ShouldContinueDetailLazyLoadWait @((Convert-Probe $lazyBase),'initial',7000.0,7000)) $false
Test-Rule postSubmit未挂视图需等待 (Invoke-Guard NeedsDetailLazyLoadWait @((Convert-Probe $lazyBase),'post-submit')) $true
Test-Rule editing态不等待懒加载 (Invoke-Guard NeedsDetailLazyLoadWait @((Convert-Probe $lazyBase),'editing')) $false

$mountedEmpty = $lazyBase.Clone(); $mountedEmpty.hasNormalView = $true
Test-Rule 视图已挂但零图需等待 (Invoke-Guard NeedsDetailLazyLoadWait @((Convert-Probe $mountedEmpty),'initial')) $true

$mountedNoInput = $mountedEmpty.Clone(); $mountedNoInput.detailItems = @(@{index=0;url='https://fixture.invalid/1'})
Test-Rule 初检缺上传控件需等待 (Invoke-Guard NeedsDetailLazyLoadWait @((Convert-Probe $mountedNoInput),'initial')) $true
Test-Rule 终检无需上传控件不等待 (Invoke-Guard NeedsDetailLazyLoadWait @((Convert-Probe $mountedNoInput),'post-submit')) $false

$mountedReady = $mountedNoInput.Clone(); $mountedReady.hasDetailFileInput = $true
Test-Rule 详情图与上传控件就绪无需等待 (Invoke-Guard NeedsDetailLazyLoadWait @((Convert-Probe $mountedReady),'initial')) $false

foreach ($fastExit in @(
    @{ name = '高级装修立即拦截'; patch = @{ hasAdvancedView = $true } },
    @{ name = '多普通视图立即拦截'; patch = @{ hasMultiNormalViews = $true } },
    @{ name = '详情禁用立即拦截'; patch = @{ detailDisabled = $true } },
    @{ name = '原零详情图不等待'; patch = @{ originDescKeys = @(); liveDescKeys = @() } }
)) {
    $probe = $lazyBase.Clone()
    foreach ($k in $fastExit.patch.Keys) { $probe[$k] = $fastExit.patch[$k] }
    Test-Rule $fastExit.name (Invoke-Guard ShouldContinueDetailLazyLoadWait @((Convert-Probe $probe),'initial',0.0,7000)) $false
}

# 终审上市时间防误改校验：允许换图前为空或旧值，只要换图期间未被脚本改动即放行，若发生篡改严格拦截。
Test-Rule 上市时间均为空未变 (Invoke-Guard SpuUnchanged @('','')) $true
Test-Rule 上市时间旧值未变 (Invoke-Guard SpuUnchanged @('3842052044802359563','3842052044802359563')) $true
Test-Rule 上市时间被误改必拦 (Invoke-Guard SpuUnchanged @('3842052044802359563','3851140657267737075')) $false
Test-Rule 上市时间从空被写入必拦 (Invoke-Guard SpuUnchanged @('','3851140657267737075')) $false
Test-Rule 上市时间被清空必拦 (Invoke-Guard SpuUnchanged @('3842052044802359563','')) $false

# 同一商品部分选中时仍按全量规格等待。页面提前静止、迟载补齐与真实缺行必须分开。
function Test-SpecSnapshot([int]$rows, [bool]$visible, [int]$skus, [int]$expected, [int]$hidden=0) {
    $sample = @{
        formSpecGroups = @(@{ name='配置'; isDefault=$false; values=@(1,2,3) }, @{ name='默认'; isDefault=$true; values=@(0) })
        formSkus = @(1..$skus)
        domSpecGroups = @(@{ domId='skuValue-配置'; visible=$visible; rows=@(1..$rows | ForEach-Object { @{visible=($_ -ne $hidden)} }) })
    }
    $probe = [Text.Json.JsonDocument]::Parse(($sample | ConvertTo-Json -Depth 8 -Compress)).RootElement
    $counts = Invoke-Guard ReadSpecCounts @($probe,$expected)
    $counts.GetType().GetProperty('Complete',[Reflection.BindingFlags]'Instance,NonPublic').GetValue($counts)
}
Test-Rule 首次少行 (Test-SpecSnapshot 2 $true 3 3) $false
Test-Rule 稳定但仍少行 (Test-SpecSnapshot 2 $true 3 3) $false
Test-Rule 迟载后齐全 (Test-SpecSnapshot 3 $true 3 3) $true
Test-Rule 容器隐藏 (Test-SpecSnapshot 3 $false 3 3) $false
Test-Rule 表单缺SKU (Test-SpecSnapshot 3 $true 2 3) $false
Test-Rule 选区数量不能代替全量 (Test-SpecSnapshot 3 $true 3 1) $false
Test-Rule 末行挂载未显示 (Test-SpecSnapshot 3 $true 3 3 3) $false
Test-Rule 末行迟显完成 (Test-SpecSnapshot 3 $true 3 3) $true
Test-Rule 多出隐藏行不得忽略 (Test-SpecSnapshot 4 $true 3 3 2) $false

# 持续超量可提前交给严校，短暂超量与采样变化不能抢跑。
$windowType = $guard.GetNestedType('ExcessWindow',[Reflection.BindingFlags]'NonPublic')
$window = [Activator]::CreateInstance($windowType,$true)
function Test-ExcessFrame([string]$digest,[long]$ms) {
    $windowType.GetMethod('Stable',[Reflection.BindingFlags]'Instance,NonPublic').Invoke($window,@($digest,$ms))
}
foreach($ms in 0,400,800,1200){ Test-Rule 短暂超量 (Test-ExcessFrame A $ms) $false }
Test-Rule 内容变化重置 (Test-ExcessFrame B 1600) $false
foreach($ms in 2000,2400,2800){ Test-Rule 新快照未稳定 (Test-ExcessFrame B $ms) $false }
Test-Rule 连续稳定超量 (Test-ExcessFrame B 3200) $true
Test-Rule 采样中断重置 (Test-ExcessFrame B 4000) $false
