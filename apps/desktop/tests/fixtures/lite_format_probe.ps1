param([string]$Path,[int]$Stage)
# 只验收由 Rust 测试生成的样本，拒绝外部路径和已有实例。
$ErrorActionPreference='Stop'
$Path=(Resolve-Path -LiteralPath $Path).Path
$root=(Resolve-Path "$PSScriptRoot/../../../../sandbox").Path
if(!$Path.StartsWith("$root\lite-1b-") -or $Path -notmatch '\\workbooks\\(英特尔|乔思伯)官方旗舰店--轻量维护表\.xlsb$'){throw '非法样本路径'}
Add-Type -Name Owner -Namespace FormatProbe -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hwnd, out uint pid);'
$current=@(Get-Process EXCEL -ErrorAction SilentlyContinue | ForEach-Object Id)
$app=New-Object -ComObject Excel.Application
[uint32]$owner=0
[void][FormatProbe.Owner]::GetWindowThreadProcessId([IntPtr]$app.Hwnd,[ref]$owner)
if(!$owner -or $current -contains $owner){throw '拒绝复用 Excel 实例'}
$failures=[Collections.Generic.List[string]]::new()
function Assert-Cell($ok,$why){if(!$ok){$failures.Add("第 $Stage 轮：$why")}}
function Set-Marker($cell){
    $cell.ColumnWidth=31
    $cell.Font.Name='Arial'
    $cell.Font.Size=14
    $cell.Font.Bold=$true
    $cell.Font.Italic=$true
    $cell.Font.Underline=2
    $cell.Font.Color=123456
    $cell.Interior.Color=654321
    $cell.Interior.Pattern=9
    $cell.Interior.PatternColor=765432
    $cell.MergeArea.Borders.Item(8).LineStyle=1
    $cell.MergeArea.Borders.Item(8).Weight=4
    $cell.MergeArea.Borders.Item(8).Color=321654
    $cell.HorizontalAlignment=-4131
    $cell.VerticalAlignment=-4160
    $cell.WrapText=$true
    $cell.NumberFormat='0.0000'
    $cell.RowHeight=33
}
function Test-Marker($cell){
    $font=$cell.Font
    $edge=$cell.MergeArea.Borders.Item(8)
    $actual=@($cell.ColumnWidth,$cell.RowHeight,$font.Name,$font.Size,$font.Bold,$font.Italic,$font.Underline,$font.Color,
        $cell.Interior.Color,$cell.Interior.Pattern,$cell.Interior.PatternColor,$edge.LineStyle,$edge.Weight,$edge.Color,
        $cell.HorizontalAlignment,$cell.VerticalAlignment,$cell.WrapText,$cell.NumberFormat) -join '|'
    Assert-Cell ($actual -eq '31|33|Arial|14|True|True|2|123456|654321|9|765432|1|4|321654|-4131|-4160|True|0.0000') "$($cell.Parent.Name) $($cell.Address()) $actual"
}
function Set-UserRule($cell){
    $rule=$cell.FormatConditions.Add(2,1,'=1=12345')
    $rule.Font.Italic=$true
    $cell.Validation.Add(3,1,1,'A,B')
}
function Test-UserRule($cell){
    $rules=$cell.FormatConditions
    $found=0
    for($i=1;$i -le $rules.Count;$i++){if($rules.Item($i).Formula1 -eq '=1=12345'){$found++}}
    Assert-Cell ($found -eq 1 -and $cell.Validation.Formula1 -eq 'A,B') "$($cell.Parent.Name) $($cell.Address()) 用户规则或验证"
}
$book=$null
try{
    $app.DisplayAlerts=$false
    $app.EnableEvents=$false
    $app.AutomationSecurity=3
    $book=$app.Workbooks.Open($Path,0,($Stage -notin 0,4,6,11,14,18,22))
    if($Stage -ge 6){
        # 复用独立进程与路径保护，子脚本仅处理本次新建的测试簿。
        . "$PSScriptRoot/lite_rule_probe.ps1"
        if($failures.Count){throw ($failures -join "; ")}
        return
    }
    if($Stage -in 4,5){
        # 构造尚未上线加购的旧版乔思伯表，核对缺页补列及原有相邻字段。
        $main=$book.Worksheets.Item('抖音 综合表')
        $status=$main.Rows.Item(2).Find('状态').Column
        if($Stage -eq 4){
            $book.Worksheets.Item('加购明细').Delete()
            $book.Worksheets.Item('禁止编辑').Delete()
            $main.Cells.Item(2,$status+1).Resize(1,3).EntireColumn.Delete()
            Set-Marker $main.Cells.Item(3,$status)
            Set-Marker $main.Range('H2')
            $book.Save()
        }else{
            Test-Marker $main.Cells.Item(3,$status)
            Test-Marker $main.Range('H2')
            Assert-Cell ($main.Cells.Item(2,$status+1).Value2 -eq '加购项数' -and !$main.Cells.Item(3,$status+1).Font.Italic -and $main.Cells.Item(3,$status+1).EntireColumn.Hidden) '旧版加购补列'
            Assert-Cell ($book.Worksheets.Item('加购明细').AutoFilterMode -and $book.Worksheets.Item('禁止编辑').Range('G2').Value2 -eq '33') '补页'
            if($failures.Count){throw ($failures -join "; ")}
            "PASS jonsbo pid=$owner"
        }
        return
    }
    $main=$book.Worksheets.Item('综合表')
    $aux='配件成本库','成本明细','加购明细','禁止编辑','同步记录与使用说明','店铺参数'
    $win=$app.ActiveWindow
    if(!$Stage){
        $main.AutoFilterMode=$false
        $main.Rows.Item(5).Cut()
        $main.Rows.Item(3).Insert(-4121)
        $main.Range('BW2').Value2='备注'
        $main.Range('BX2').Value2='折算'
        $main.Range('BY2').Value2='状态自定义'
        $main.Range('BW4').Value2='保留备注'
        $main.Range('BX3').Formula='=H3*2'
        [void]$main.Range('H4').AddComment('归档批注')
        # k1 只有传统批注，k5 只有线程批注，二者下架均不归档。
        [void]$main.Range('H5').AddComment('仅传统批注')
        # 线程批注夹具固定注入 sheet1，新增页放到末尾。
        $extra=$book.Worksheets.Add([Type]::Missing,$book.Worksheets.Item($book.Worksheets.Count))
        $extra.Name='自建'
        $extra.Range('A1').Formula='=综合表!H3'
        $main.Activate()
        $win.FreezePanes=$false
        $win.SplitColumn=4
        $win.SplitRow=1
        $win.FreezePanes=$true
        $main.Columns.Item('M:BB').Hidden=$false
        $main.Columns.Item('B').Hidden=$true
        foreach($addr in 'G1','H2','H3','H4','H7','H9','BC3','BB3','BX3','D3'){Set-Marker $main.Range($addr)}
        # 用户在相同字段使用相同表达式、不同颜色，不能被系统规则去重吞掉。
        $similar=$main.Range('C3').FormatConditions.Add(2,1,'=C3="AMD"')
        $similar.Font.Color=123456
        $main.Range('I3').NumberFormat='@'
        foreach($addr in 'I3','C3','BX3','H4'){Set-UserRule $main.Range($addr)}
        foreach($name in $aux){
            $page=$book.Worksheets.Item($name)
            Set-Marker $page.Range('A1')
            Set-Marker $page.Range('A2')
            Set-UserRule $page.Range('A2')
            [void]$page.Range('A2').AddComment('辅助批注')
            $page.Range('A80').Value2='尾部残留'
            Set-Marker $page.Range('A80')
            $page.Range('Z80').Formula='=1+1'
        }
        $catalog=$book.Worksheets.Item('配件成本库')
        $catalog.AutoFilterMode=$false
        $catalog.Range('A1:D4').AutoFilter(1,'47538')
        # Excel 可能按区域设置规范化数值条件，记录写入时的原生条件，保存后逐次比较。
        $extra.Range('A2').Value2="'"+$catalog.AutoFilter.Filters.Item(1).Criteria1
        $extra.Range('A3').Value2=[double]$catalog.AutoFilter.Range.Columns.Count
        $main.Range('A2:BY10').AutoFilter(3,'INTEL')
        $book.Save()
        return
    }
    # 只读重开核对已保存缓存，不主动重算。
    $right=$main.Rows.Item(2).Find('含税成本').Column
    $ext=$right+20
    $key=$main.Columns.Item($right+14)
    $catalog=$book.Worksheets.Item('配件成本库')
    $extra=$book.Worksheets.Item('自建')
    # Excel 自动把 A1:D4 扩展至连续数据末行，只保留原四列和条件，新增记录也必须纳入。
    $scope=$catalog.AutoFilter.Range
    Assert-Cell ($scope.Row -eq 1 -and $scope.Column -eq 1 -and $scope.Columns.Count -eq $extra.Range('A3').Value2 -and $catalog.AutoFilter.Filters.Item(1).Criteria1 -eq $extra.Range('A2').Value2) "辅助页局部筛选 $($scope.Address())"
    $catalog.ShowAllData()
    Assert-Cell ($scope.Rows.Count -eq $catalog.Cells.Item(1048576,1).End(-4162).Row) "辅助页筛选末行 $($scope.Address())"
    $criteria=$main.AutoFilter.Filters.Item(3).Criteria1
    $main.ShowAllData()
    $archive=$key.Find('k0').Row
    $sep=$main.Columns.Item(6).Find('组B').Row
    $neighbor=$key.Find('k4').Row
    $last=$main.UsedRange.Rows.Count
    Assert-Cell ($right -eq $(if($Stage -eq 3){55}else{64})) '动态列'
    Assert-Cell ($criteria -eq '=INTEL' -and $main.AutoFilter.Range.Columns.Count -eq $ext+2 -and $main.AutoFilter.Range.Rows.Count -eq $last-1) "筛选 $($main.AutoFilter.Range.Address()) $criteria last=$last ext=$ext"
    Assert-Cell ($win.FreezePanes -and $win.SplitColumn -eq 4 -and $win.SplitRow -eq 1) '冻结'
    Assert-Cell ($main.Columns.Item('B').Hidden -and !$main.Columns.Item('M').Hidden -and $main.Columns.Item($right-1).OutlineLevel -eq 2 -and $main.Columns.Item($right+11).Hidden -and $main.Columns.Item($right+14).Hidden) '隐藏与折叠'
    Assert-Cell ($main.Range('G1').MergeArea.Address() -eq '$G$1:$L$1') '合并'
    foreach($addr in 'G1','H2','H3',"H$archive","H$neighbor","H$sep",'BB3','D3'){Test-Marker $main.Range($addr)}
    Test-Marker $main.Cells.Item(3,$right)
    Test-Marker $main.Cells.Item(3,$ext+1)
    foreach($addr in 'C3','I3',"H$archive"){Test-UserRule $main.Range($addr)}
    Test-UserRule $main.Cells.Item(3,$ext+1)
    Assert-Cell ($main.Cells.Item($archive,$ext).Value2 -eq '保留备注' -and $main.Cells.Item($archive,8).Comment.Text() -eq '归档批注') '备注'
    Assert-Cell (($main.Cells.Item($archive,$right+10).Value2 -eq '已归档(保留备注)') -eq ($Stage -lt 3)) '归档/恢复'
    Assert-Cell ($main.Cells.Item(3,$ext+1).Value2 -eq 2*$main.Range('H3').Value2 -and $book.Worksheets.Item('自建').Range('A1').Value2 -eq $main.Range('H3').Value2) '扩展和自建页'
    Assert-Cell (!$main.Cells.Item($key.Find('k7').Row,8).Font.Italic -and !$main.Cells.Item($main.Columns.Item(6).Find('组C').Row,8).Font.Italic) '新增行串色'
    if($Stage -lt 3){Assert-Cell (!$main.Cells.Item(3,55).Font.Italic) '新增列串色'}
    Assert-Cell ($main.Range('I3').HasFormula -and $main.Range('I3').NumberFormat -eq '@' -and $main.Range('D3').Value2 -ceq '3797123456789012001' -and $main.Range('E3').Value2 -ceq '0000765432109876002' -and $main.Range('M3').Value2 -is [string]) '公式与长编号'
    foreach($col in 7,8,9,10,11,$right,($right+4)){Assert-Cell ($main.Cells.Item(3,$col).Value2 -is [double]) "数值列 $col"}
    Assert-Cell ($main.Cells.Item(3,$right+4).Validation.Formula1 -eq '0,6,12,24') '分期'
    foreach($col in 3,9){
        $rules=$main.Cells.Item(3,$col).FormatConditions
        Assert-Cell ($rules.Count -eq $(if($col -eq 3){4}else{2})) "系统规则数量 $col $($rules.Count)"
        for($i=1;$i -le $rules.Count;$i++){
            $rule=$rules.Item($i)
            if($rule.Formula1 -eq '=1=12345'){continue}
            if($rule.Font.Color -eq 123456){continue}
            if($col -eq 9){
                $statusCol=$main.Cells.Item(3,$right+10).Address()
                Assert-Cell ($rule.Formula1.Replace('$','') -eq ('='+$statusCol.Replace('$','')+'="亏损预警"')) '预警公式'
            }
            $a=$rule.AppliesTo
            Assert-Cell ($a.Row -eq 3 -and $a.Rows.Count -eq $last-2) "系统规则范围 $($a.Address())"
        }
    }
    foreach($name in $aux){
        $page=$book.Worksheets.Item($name)
        foreach($addr in 'A1','A2','A80'){Test-Marker $page.Range($addr)}
        Test-UserRule $page.Range('A2')
        Assert-Cell ($page.Range('A2').Comment.Text() -eq '辅助批注' -and !$page.Range('A80').Value2 -and $page.Range('Z80').Value2 -eq 2) "$name 清尾或批注"
    }
    foreach($page in $book.Worksheets){
        $errors=$null
        try{$errors=$page.UsedRange.SpecialCells(-4123,16)}catch{}
        Assert-Cell (!$errors) "$($page.Name) 公式错误"
    }
    Assert-Cell ($book.Worksheets.Item('禁止编辑').Range('G2').Value2 -eq '76' -and $book.Worksheets.Item('禁止编辑').Visible -eq 0 -and $book.Worksheets.Item('成本明细').Visible -eq 0) '隐藏参数'
    if($failures.Count){throw ($failures -join "; ")}
    "PASS stage=$Stage pid=$owner right=$right archive=$archive last=$last"
}finally{
    if($book){$book.Close($false)}
    $app.Quit()
    [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)
}
