# 由 lite_format_probe.ps1 在已核验的隔离 Excel 中调用，种入和验收分属不同实例。
$main=$book.Worksheets.Item('综合表')
$addons=$book.Worksheets.Item('加购明细')
$single=$Stage -in 11..13
$wide=$Stage -in 9,10,24,25
$last=if($single){3}elseif($wide){7}else{6}
$status=if($single){'BM'}elseif($wide){'BV'}else{'BS'}
$loss='=$'+$status+'3="亏损预警"'
$intel='=C3="INTEL"'
$amd='=C3="AMD"'
function Add-UserFormat($addr,$expr,$color,$fill){
    $r=$main.Range($addr).FormatConditions.Add(2,1,$expr)
    $r.Font.Bold=$true
    $r.Font.Color=$color
    if($fill){$r.Interior.Color=$fill}
    $r.SetFirstPriority()
    $r
}
if($Stage -in 14..21){
    # 新模板默认不停止。另一份表模拟旧 COM 的停止策略，并隐藏末条配置。
    $legacy=$Stage -ge 18
    $fixedLoss='=$BS$3="亏损预警"'
    $fixedIntel='=$C$3="INTEL"'
    if($Stage -in 14,18){
        foreach($col in 3,9){
            $rules=$main.Cells.Item(3,$col).FormatConditions
            for($i=1;$i -le $rules.Count;$i++){
                Assert-Cell (!$rules.Item($i).StopIfTrue) '新模板默认值'
                if($legacy){$rules.Item($i).StopIfTrue=$true}
            }
        }
        # 该用户规则与模板仅停止策略相反。
        $r=Add-UserFormat 'C3:C6' $amd 0x1159c6 0
        Assert-Cell ($r.StopIfTrue) 'COM 新增默认值'
        $r.StopIfTrue=!$legacy
        if($legacy){
            $main.Rows.Item(6).Hidden=$true
            $main.Range('F80').Interior.Color=654321
        }else{
            $r=Add-UserFormat 'C3:C6' $fixedIntel 0x965430 0
            $r.StopIfTrue=$false
            $r=Add-UserFormat 'I3:J6' $fixedLoss 0x06009c 0xcec7ff
            $r.Interior.Pattern=1
            $r.StopIfTrue=$false
        }
        $book.Save()
        return
    }
    $system=@()
    $users=@()
    $count=if($legacy){1}else{3}
    foreach($col in 3,9){
        $rules=$main.Cells.Item(3,$col).FormatConditions
        for($i=1;$i -le $rules.Count;$i++){
            $r=$rules.Item($i)
            $a=$r.AppliesTo.Address()
            $expr=$r.Formula1
            $p=$r.Priority
            "stage=$Stage $expr area=$a stop=$($r.StopIfTrue) p=$p"
            if($col -eq 9){
                Assert-Cell ($a -eq '$I$3:$J$6' -and $r.Font.Color -eq 0x06009c -and $r.Interior.Color -eq 0xcec7ff -and $r.Interior.Pattern -eq 1) "亏损 $a $expr"
            }else{
                Assert-Cell ($a -eq '$C$3:$C$6' -and !$r.Interior.Color -and $r.Font.Color -eq $(if($expr -eq $amd){0x1159c6}else{0x965430})) "品牌 $a $expr"
            }
            Assert-Cell ($r.Font.Bold) "粗体 $expr"
            if($p -le $count){
                $users+=$expr
                Assert-Cell (($expr -eq $fixedLoss -and $p -eq 1 -and !$r.StopIfTrue) -or
                    ($expr -eq $fixedIntel -and $p -eq 2 -and !$r.StopIfTrue) -or
                    ($expr -eq $amd -and $p -eq $count -and $r.StopIfTrue -ne $legacy)) "用户优先级 $p $expr"
            }else{
                Assert-Cell ($r.StopIfTrue -eq $legacy) "系统停止策略 $expr"
                $system+=$expr
            }
        }
    }
    Assert-Cell ($users.Count -eq $count -and $system.Count -eq 3 -and $system -contains $intel -and $system -contains $amd -and $system -contains $loss) "用户 $users 系统 $system"
    $color=$main.Range('I6').DisplayFormat.Interior.Color
    $hidden=$main.Rows.Item(6).Hidden
    Assert-Cell ($hidden -eq $legacy) '第六行隐藏状态'
    if(!$legacy){Assert-Cell ($color -eq 13551615 -and $main.Range('BS6').Value2 -eq '正常') "固定行实际显示 $color"}
    "stage=$Stage pid=$owner hidden=$hidden I6=$color system=$($system.Count) user=$($users.Count)"
    return
}
if($Stage -in 6,11,22){
    if(!$single){
        # 仅作用域不同。其余规则覆盖完整区域，但各自多一项直接格式。
        [void](Add-UserFormat 'C3' $amd 0x1159c6 0)
        $r=Add-UserFormat 'C3:C6' $intel 0x965430 0
        $r.Font.Italic=$true
        $r=Add-UserFormat 'C3:C6' $amd 0x1159c6 0
        $r.Font.Underline=2
        $r=Add-UserFormat 'I3:J6' $loss 0x06009c 0xcec7ff
        $r.Borders.Item(-4131).LineStyle=1
        [void](Add-UserFormat 'I3:J6' $loss 0x06009c 321654)
        [void](Add-UserFormat 'C3:C6' $intel 0x965430 123789)
        $main.Range('H5').Interior.Color=555666
        $addons.Range('Z80').Formula='="尾部自定义"'
        Set-Marker $addons.Range('Z80')
        Set-Marker $addons.Range('A80')
        if($Stage -eq 22){
            $addons.Range('A80').Value2='旧受控内容'
            $addons.Rows.Item(80).Hidden=$true
        }
        # 在将新增的空行预设局部格式、行高，其余格仍需补模板。
        $addons.Range('G5').Font.Italic=$true
        $addons.Range('G5').Interior.Color=876543
        $addons.Range('I6').NumberFormat='0.000'
        $addons.Range('I6').RowHeight=32
    }
    [void](Add-UserFormat 'I3:J3' $loss 0x06009c 654321)
    [void](Add-UserFormat 'C3' $intel 0x965430 987654)
    $book.Save()
    "seed stage=$Stage pid=$owner"
    return
}
$system=@()
$users=@{}
foreach($col in 3,9){
    $rules=$main.Cells.Item(3,$col).FormatConditions
    for($i=1;$i -le $rules.Count;$i++){
        $r=$rules.Item($i)
        $a=$r.AppliesTo
        $expr=$r.Formula1
        $fill=$r.Interior.Color
        $p=$r.Priority
        $expectedColor=if($col -eq 9){0x06009c}elseif($expr -eq $intel){0x965430}else{0x1159c6}
        Assert-Cell ($r.Font.Bold -and $r.Font.Color -eq $expectedColor) "字色 $expr p=$p"
        Assert-Cell ($a.Row -eq 3 -and $a.Column -eq $col -and $a.Columns.Count -eq $(if($col -eq 9){2}else{1})) "作用域 $($a.Address())"
        if($col -eq 9){Assert-Cell ($expr -eq $loss) "动态公式 $expr"}
        "stage=$Stage $expr area=$($a.Address()) fill=$fill p=$p"
        if($fill -eq 987654){Assert-Cell ($expr -eq $intel -and $a.Rows.Count -eq 1) 'C3 局部';$users.localIntel=$p}
        elseif($fill -eq 654321){Assert-Cell ($a.Rows.Count -eq 1) 'I3:J3 局部';$users.localLoss=$p}
        elseif($fill -eq 123789){$users.intelFill=$p}
        elseif($fill -eq 321654){$users.lossFill=$p}
        elseif($r.Font.Italic -is [bool] -and $r.Font.Italic){$users.italic=$p}
        elseif($r.Font.Underline -eq 2){$users.underline=$p}
        elseif($r.Borders.Item(-4131).LineStyle -eq 1){$users.border=$p}
        elseif(!$single -and $expr -eq $amd -and $a.Rows.Count -eq 1){$users.localAmd=$p}
        else{
            Assert-Cell ($a.Areas.Count -eq 1 -and $a.Rows.Count -eq $last-2) "系统行数 $($a.Address())"
            Assert-Cell ($(if($col -eq 9){$fill -eq 0xcec7ff -and $r.Interior.Pattern -eq 1}else{!$fill})) "系统底色 $expr"
            $system+=$expr
        }
    }
}
Assert-Cell ($system.Count -eq 3 -and $system -contains $intel -and $system -contains $amd -and $system -contains $loss) "系统规则 $system"
$names=if($single){'localIntel','localLoss'}else{'localIntel','localLoss','intelFill','lossFill','border','underline','italic','localAmd'}
for($i=0;$i -lt $names.Count;$i++){Assert-Cell ($users[$names[$i]] -eq $i+1) "用户规则优先级 $($names[$i]) 实际 $($users[$names[$i]])"}
if(!$single){
    if($Stage -ge 23){
        Assert-Cell ($addons.Rows.Item(80).Hidden) '隐藏尾行'
        # 只读重开后临时展开，逐项核对原行高及预设样式。
        $addons.Rows.Item(80).Hidden=$false
        "stage=$Stage A80=$($addons.Range('A80').Value2) Z80=$($addons.Range('Z80').Formula)"
    }
    Test-Marker $addons.Range('A80')
    Test-Marker $addons.Range('Z80')
    Assert-Cell ($addons.Range('Z80').Value2 -eq '尾部自定义' -and $addons.Range('Z80').HasFormula -and $addons.Range('A80').Value2 -eq $(if($Stage -eq 23){'旧受控内容'}else{$null})) '远端预设和内容'
    Assert-Cell ($addons.Range('G5').Font.Italic -and $addons.Range('G5').Interior.Color -eq 876543 -and $addons.Range('I6').NumberFormat -eq '0.000' -and $addons.Range('I6').RowHeight -eq 32) '插入区域预设'
    if($wide){
        foreach($c in 54..61){Assert-Cell ($main.Cells.Item(6,$c).Interior.Color -eq 0xa6a6a6) "分隔断色 $c"}
        Assert-Cell ($main.Range('H6').Interior.Color -eq 555666 -and $main.Range('F6').Value2 -eq '乙组') '旧分隔自定义'
        $amount=$addons.Range('I5')
        Assert-Cell ($amount.RowHeight -eq 20 -and $amount.Text -eq '299.50' -and $amount.Value2 -is [double] -and $amount.Value2 -eq 299.5) "新增金额 $($amount.Text) 行高 $($amount.RowHeight)"
        foreach($c in 1,2,3,14){Assert-Cell ($addons.Cells.Item(5,$c).NumberFormat -eq '@' -and $addons.Cells.Item(5,$c).Value2 -is [string]) "新增文本列 $c"}
        Assert-Cell ($addons.Range('C5').Value2 -ceq '0000765432109876003' -and $addons.Range('N5').Value2 -ceq '1012345678901234567') '新增长编号'
        "BB6:BI6=$($main.Range('BB6:BI6').Interior.Color) I5=$($amount.Text) height=$($amount.RowHeight)"
    }elseif($Stage -eq 23){Assert-Cell (!$addons.Range('A5').Value2 -and $addons.Range('A4').Value2) '加购空洞'}else{Assert-Cell ($addons.Range('A1048576').End(-4162).Row -eq 4) '原始加购行数'}
}
"stage=$Stage pid=$owner system=$($system.Count) user=$($users.Count)"
