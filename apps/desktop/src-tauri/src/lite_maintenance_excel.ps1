param(
    [Parameter(Mandatory)][ValidateSet('publish','read')][string]$Mode,
    [Parameter(Mandatory)][string]$Source,
    [string]$Destination,
    [Parameter(Mandatory)][ValidateSet('intel','gigabyte','jonsbo')][string]$Shop
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -Name ExcelWindow -Namespace WorkbenchLite -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
'@

function Read-Settings($book, [string]$shopId) {
    try { $params = $book.Worksheets.Item('店铺参数').UsedRange.Value2 }
    catch { throw '缺少轻量表店铺参数，请选择工作台生成的轻量维护表或新建路径。' }
    $settings = @{}
    for ($i = 1; $i -le $params.GetLength(0); $i++) { $settings[[string]$params[$i,1]] = $params[$i,2] }
    $legacy = $settings['同步格式'] -ceq 'lite-maintenance-v1'
    if ((!$legacy -and $settings['同步格式'] -cnotin @('workbench-lite-maintenance-v2','workbench-lite-maintenance-v3')) -or
        $settings['店铺标识 (shopId)'] -cne $shopId -or [string]::IsNullOrWhiteSpace($settings['部署标识'])) {
        throw '该文件与当前店铺或轻量维护表格式不匹配，请选择对应店铺的表格或新建路径。'
    }
    return $settings
}

function Read-SyncRows($book, [string]$shopId, $settings) {
    # 参数和基线共同验证店铺、格式及行集合，排序整行或编辑三个价格字段均不改变校验。
    $legacy = $settings['同步格式'] -ceq 'lite-maintenance-v1'
    $identifiers = $settings['同步格式'] -ceq 'workbench-lite-maintenance-v3'
    $sheetName = if ($shopId -eq 'jonsbo') { '抖音 综合表' } else { '综合表' }
    $sheet = $book.Worksheets.Item($sheetName)
    $used = $sheet.UsedRange
    $columnCount = $used.Column + $used.Columns.Count - 1
    $lastRow = $used.Row + $used.Rows.Count - 1
    $header = $sheet.Range($sheet.Cells.Item(2,1), $sheet.Cells.Item(2,$columnCount)).Value2
    $headers = New-Object 'Collections.Generic.List[string]'
    $cols = @{}
    $required = @('SPU','SKU','简称','到手价','运营费率','分期','_配置键','_链接键','_版本','_特价差额','_基线摘要')
    for ($i = 1; $i -le $columnCount; $i++) {
        $name = [string]$header[1,$i]
        $headers.Add($name)
        if (($required -contains $name -or ($identifiers -and $name -in '状态','_归档SPU')) -and $cols.ContainsKey($name)) { throw "同步表头重复：$name" }
        $cols[$name] = $i
    }
    foreach ($name in $required) {
        if (!$cols.ContainsKey($name)) { throw "缺少同步列：$name" }
    }
    $seen = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $baselines = New-Object 'Collections.Generic.List[string]'
    $rows = New-Object 'Collections.Generic.List[object]'
    # 分段批量读取 Value2；只有同一列混用了显示格式才逐格读取 NumberFormat。
    for ($first = 3; $first -le $lastRow; $first += 512) {
        $last = [Math]::Min($lastRow, $first + 511)
        $data = $sheet.Range($sheet.Cells.Item($first,1), $sheet.Cells.Item($last,$columnCount)).Value2
        $feeCol = $cols['运营费率']
        $feeFormat = $sheet.Range($sheet.Cells.Item($first,$feeCol), $sheet.Cells.Item($last,$feeCol)).NumberFormat
        $formula = @{}
        if ($identifiers) {
            foreach ($label in 'SPU','SKU','_归档SPU') {
                if (!$cols.ContainsKey($label)) { continue }
                $col = $cols[$label]
                $formula[$label] = $sheet.Range($sheet.Cells.Item($first,$col), $sheet.Cells.Item($last,$col)).HasFormula
            }
        }
        for ($n = $first; $n -le $last; $n++) {
            $r = $n - $first + 1
            $key = [string]$data[$r,$cols['_配置键']]
            if (!$key) {
                foreach ($name in @('SPU','SKU','到手价','运营费率','分期','_基线摘要')) {
                    if ($null -ne $data[$r,$cols[$name]]) { throw "第 $n 行缺少配置键，请恢复完整的同步行。" }
                }
                continue
            }
            $link = [string]$data[$r,$cols['_链接键']]
            $version = [string]$data[$r,$cols['_版本']]
            $raw = [string]$data[$r,$cols['_基线摘要']]
            $base = ConvertFrom-Json -InputObject $raw
            if (!$seen.Add($key) -or (!$legacy -and $base.shopId -cne $shopId) -or $base.key -cne $key -or [string]$base.link -cne $link -or [string]$base.version -cne $version) {
                throw "第 $n 行同步键或版本与基线不符，请恢复完整的同步行。"
            }
            $baselines.Add($raw)
            $format = if ([string]::IsNullOrEmpty([string]$feeFormat)) { $sheet.Cells.Item($n,$feeCol).NumberFormat } else { $feeFormat }
            $row = [ordered]@{row=$n; key=$key; link=$link; version=$version; name=($data[$r,$cols['简称']])
                taxOverride=($data[$r,$cols['_特价差额']]); baseline=$raw; price=($data[$r,$cols['到手价']])
                overviewFeeRate=($data[$r,$feeCol]); installment=($data[$r,$cols['分期']]); feeIsPercent=([string]$format).Contains('%')}
            if ($identifiers) {
                $names = @($base.fields.PSObject.Properties.Name)
                if ($names.Count -ne 5 -or @('price','overviewFeeRate','installment','spu','skuId').Where({$_ -cnotin $names}).Count) { throw "第 $n 行五字段基线无效。" }
                if ($base.fields.spu -isnot [string] -or $base.fields.skuId -isnot [string]) { throw "第 $n 行缺少标识文本基线。" }
                # 混合列逐格查 HasFormula，不能把公式返回的文本误当成原始编号。
                foreach ($label in 'SPU','SKU') {
                    $field = $label.ToLowerInvariant()
                    $value = $data[$r,$cols[$label]]
                    $hasFormula = $formula[$label]
                    if ($hasFormula -isnot [bool]) { $hasFormula = $sheet.Cells.Item($n,$cols[$label]).HasFormula }
                    $row[$field] = $value
                    $row[$field+'IsText'] = !$hasFormula -and ($null -eq $value -or $value -is [string])
                }
                if ($cols.ContainsKey('_归档SPU')) {
                    $col = $cols['_归档SPU']; $value = $data[$r,$col]; $hasFormula = $formula['_归档SPU']
                    if ($hasFormula -isnot [bool]) { $hasFormula = $sheet.Cells.Item($n,$col).HasFormula }
                    $isText = !$hasFormula -and ($null -eq $value -or $value -is [string])
                    if (!$isText -or ![string]::IsNullOrEmpty($value)) {
                        if (!$row.spuIsText -or ![string]::IsNullOrEmpty($row.spu) -or !$cols.ContainsKey('状态') -or $data[$r,$cols['状态']] -cne '版本冲突') {
                            throw "第 $n 行归档 SPU 与主表状态不一致。"
                        }
                        $row.spu = $value; $row.spuIsText = $isText
                    }
                }
            }
            $rows.Add($row)
        }
    }
    $baselines.Sort([StringComparer]::Ordinal)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($algorithm.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]::Join([char]10,$baselines)))).Replace('-','').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
    if (!$legacy -and $digest -cne $settings['基线校验']) { throw '同步基线或配置行不完整，请恢复完整轻量维护表。' }
    # v1 用 Python JSON 字符串数组校验，交给 Rust 按原始字串校验后再转换字段。
    return @{headers=$headers.ToArray(); rows=$rows.ToArray(); schema=$settings['同步格式'];
        deployment=$settings['部署标识']; baselineDigest=$settings['基线校验']}
}

# 仅对新建且经窗口句柄核验的 Excel PID 执行 Quit。其他 Excel 会话不会收到关闭请求。
$existing = @(Get-Process EXCEL -ErrorAction SilentlyContinue | ForEach-Object Id)
$app = $books = $book = $null
$owned = $false
try {
    try {
        $app = New-Object -ComObject Excel.Application
        [uint32]$excelPid = 0
        [void][WorkbenchLite.ExcelWindow]::GetWindowThreadProcessId([IntPtr]$app.Hwnd, [ref]$excelPid)
        if (!$excelPid -or $existing -contains $excelPid) { throw '未取得独立 Excel 实例，请稍后重试。' }
        $owned = $true
        $app.Visible = $false
        $app.DisplayAlerts = $false
        $app.AskToUpdateLinks = $false
        $app.EnableEvents = $false
        $app.AutomationSecurity = 3
        $books = $app.Workbooks
        # 仅打开副本，不更新链接，不写回源文件。
        $book = $books.Open($Source, 0, $true)
        $settings = Read-Settings $book $Shop
        if ($Mode -eq 'publish') {
            if ($settings['同步格式'] -cnotin @('workbench-lite-maintenance-v2','workbench-lite-maintenance-v3')) { throw '新工作簿格式无效，请从工作台重新同步配置。' }
            $app.Calculation = -4105
            $app.CalculateFullRebuild()
            $book.SaveAs($Destination, [int]50)
            $result = @{}
        } else { $result = Read-SyncRows $book $Shop $settings }
        $result.excelPid = $excelPid
    } finally {
        try { if ($book) { $book.Close($false) } }
        finally {
            if ($book) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($book) }
            if ($books) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($books) }
            if ($app) {
                try { if ($owned) { $app.Quit() } }
                finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app) }
            }
        }
    }
    [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 6))
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
