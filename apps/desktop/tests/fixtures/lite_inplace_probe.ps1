param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)][string]$Mode)
# 只允许本测试宿主的合成目录。绝不自动连接或关闭现有窗口。
$base=(Resolve-Path -LiteralPath "$PSScriptRoot/../../../../sandbox").Path
$Path=(Resolve-Path -LiteralPath $Path).Path
$store=if($Mode -in 'markOrder','checkOrder','manualOrder'){'乔思伯'}else{'英特尔'}
if (!$Path.StartsWith("$base\lite-1b-") -or $Path -notmatch ("\\workbooks\\"+$store+'官方旗舰店--轻量维护表\.xlsb$')){ throw '非法验收路径' }
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
if($Mode -eq 'lock'){
 $handle=[IO.File]::Open($Path,'Open','Read','Read')
 try{[Console]::WriteLine("locked");[void][Console]::ReadLine()}finally{$handle.Dispose()}
 exit
}
Add-Type -Name ExcelProcess -Namespace LiteOutline -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hwnd, out uint pid);'

# 只在独立 Excel 实例内打开验收文件，保持用户正在使用的工作簿。
$existing=@(Get-Process EXCEL -ErrorAction SilentlyContinue | ForEach-Object Id)
$excel=New-Object -ComObject Excel.Application
[uint32]$excelPid=0
[void][LiteOutline.ExcelProcess]::GetWindowThreadProcessId([IntPtr]$excel.Hwnd,[ref]$excelPid)
if(!$excelPid -or $existing -contains $excelPid){throw '未取得独立的验收 Excel 实例'}
$book=$null
try{

 $excel.DisplayAlerts=$false
 $excel.Visible=$false
 $excel.EnableEvents=$false
 $excel.AutomationSecurity=3
 $book=$excel.Workbooks.Open($Path,0,$false)
 $sheet=$book.Worksheets.Item($(if($store -eq '乔思伯'){'抖音 综合表'}else{'综合表'}))
 if($Mode -eq 'excel'){
   [Console]::WriteLine("locked")
   [void][Console]::ReadLine()
   if(!$book.Saved -or $excel.Workbooks.Count -ne 1){throw '占用检测干扰陪测 Excel'}
 }elseif($Mode -eq 'manualOrder'){
   # 模拟夹入的无键人工行，拒绝同步后文件必须原样保留。
   [void]$sheet.Rows.Item(10).Insert(-4121)
   $sheet.Range('B10').Value2='手动记录'
   $book.Save()
 }elseif($Mode -eq 'markOrder'){
   # 在错位配置旁放入扩展值、公式和独立填色，检查剪切后仍和配置绑定。
   $c=$sheet.Rows.Item(2).Find('_归档SPU').Column+1
   $sheet.Cells.Item(2,$c).Value2='备注'
   $sheet.Cells.Item(2,$c+1).Value2='公式'
   $sheet.Cells.Item(19,$c).Value2='配置16'
   $sheet.Cells.Item(19,$c+1).Formula='=H19'
   $sheet.Range('F19').Interior.Color=123456
   $book.Save()
 }elseif($Mode -eq 'checkOrder'){
   $c=$sheet.Rows.Item(2).Find('_归档SPU').Column+1
   if($sheet.Cells.Item(18,$c).Value2 -ne '配置16' -or $sheet.Cells.Item(18,$c+1).Formula -ne '=H18' -or $sheet.Range('F18').Interior.Color -ne 123456){throw '整行关联丢失'}
   if($sheet.Range('F23').Value2 -ne '样本1' -or $sheet.Range('E18').Value2 -cne '8999999999999999985'){throw '分隔或长编号错误'}
   foreach($col in 1,4,5,6,7,8,9,13,14){
     $a=$sheet.Cells.Item(4,$col)
     foreach($row in 7,8,26,32){
       $b=$sheet.Cells.Item($row,$col)
       if($a.HorizontalAlignment -ne $b.HorizontalAlignment -or $a.Font.Bold -ne $b.Font.Bold -or $a.Font.Name -ne $b.Font.Name -or $a.Font.Color -ne $b.Font.Color -or $a.NumberFormat -ne $b.NumberFormat){throw "样式不一致 $row/$col $($a.NumberFormat) $($b.NumberFormat)"}
     }
   }
 }elseif($Mode -eq 'extras'){
   $analysis=$book.Worksheets.Add()
   $analysis.Name='分析页'
   $analysis.Range('A1').Formula='=SUMIFS(综合表!I:I,综合表!C:C,"INTEL")'
   $analysis.Range('B1').Formula='=综合表!H3'
   [void]$book.Names.Add('custom_price','=综合表!$H$3')
   $chart=$book.Worksheets.Add()
   $chart.Name='透视页'
   $cache=$book.PivotCaches().Create(1,"'综合表'!R2C1:R4C12")
   $pivot=$cache.CreatePivotTable($chart.Range('A2'),'SyntheticPivot')
   $pivot.PivotFields('简称').Orientation=1
   [void]$pivot.AddDataField($pivot.PivotFields('到手价'),'总额',-4157)
   $plot=$chart.ChartObjects().Add(240,20,300,200)
   $plot.Chart.ChartType=51
   $plot.Chart.SetSourceData($pivot.TableRange1)
   $notes=$book.Worksheets.Add()
   $notes.Name='备注页'
   [void]$notes.Hyperlinks.Add($notes.Range("A1"),'https://example.org/readme')
   $key=$sheet.Rows.Item(2).Find('_配置键').Column
   $protected=$sheet.Columns.Item($key).Find('protected-note').Row
   if(!$protected){throw '未找到合成保护行'}
   $sheet.Cells.Item($protected,75).Value2='大象跳过带备注下架行'
   $beforeDelete=$book.Worksheets.Count
   $book.Worksheets.Item('禁止编辑').Delete()
   $book.Worksheets.Item('加购明细').Delete()
   if($book.Worksheets.Count -ne $beforeDelete-2){throw '辅助页未实际删除'}
   # 独立图表页不在 Worksheets 集合内，和嵌入式图表分别验收。
   $standalone=$book.Charts.Add()
   $standalone.Name='独立图表'
   $standalone.ChartType=51
   $standalone.SetSourceData($sheet.Range('H2:H4'))
   $sheet.Activate()
   $book.Save()
 }elseif($Mode -eq 'verify'){
   $a=$book.Worksheets.Item('分析页')
   $chart=$book.Worksheets.Item('透视页')
   if($a.Range('A1').Formula -notmatch 'SUMIFS' -or $a.Range('A1').Value2 -isnot [double] -or $a.Range('B1').Value2 -ne 799.99 -or
     $book.Charts.Count -ne 1 -or $book.Charts.Item('独立图表').SeriesCollection(1).Formula -match '#REF!' -or
     $chart.PivotTables().Count -ne 1 -or $chart.ChartObjects().Count -ne 1 -or $book.Names.Item('custom_price').RefersTo -match '#REF!' -or
     $book.Worksheets.Item('备注页').Hyperlinks.Item(1).Address -ne 'https://example.org/readme' -or $book.Worksheets.Count -ne 10){throw '自建页、公式、名称或对象异常'}
 }elseif($Mode -eq 'prepareRows'){
   $sheet.AutoFilterMode=$false
   $sheet.Rows.Item(5).Cut()
   $sheet.Rows.Item(3).Insert(-4121)
   $c=$sheet.Rows.Item(2).Find('_归档SPU').Column+1
   $sheet.Cells.Item(2,$c).Value2='运营备注'
   $sheet.Cells.Item(2,$c+1).Value2='折算'
   $sheet.Cells.Item(2,$c+2).Value2='自定义状态'
   $sheet.Cells.Item(3,$c).Value2='手工保留'
   $sheet.Cells.Item(3,$c+1).Formula='=H3*0.95'
   $sheet.Cells.Item(3,$c+2).Value2='已核对'
   $sheet.Range('H3').Interior.Color=45678
   [void]$sheet.Range('H3').AddComment('受控区批注')
   [void]$sheet.Cells.Item(3,$c).AddComment('扩展区批注')
   $sheet.Cells.Item(4,$c+1).Formula='=""'
   $sheet.Cells.Item(4,$c).Value2='归档备注'
   [void]$sheet.Range('H4').AddComment('归档批注')
   $sheet.Cells.Item(6,$c+1).Formula='=""'
   [void]$sheet.Range('H7').AddComment('仅批注')
   $sheet.Cells.Item(3,$c+2).EntireColumn.Hidden=$true
   foreach($n in '用户一','用户二'){
     $extra=$book.Worksheets.Add([Type]::Missing,$book.Worksheets.Item($book.Worksheets.Count))
     $extra.Name=$n
     $extra.Range('A1').Formula='=综合表!H3'
   }
   $sheet.Activate()
   $book.Save()
 }elseif($Mode -in 'expanded','shrunk','clean'){
   $c=$sheet.Rows.Item(2).Find('_归档SPU').Column+1
   if($c -ne $(if($Mode -eq 'expanded'){84}else{81})){throw "扩展列错位 $c"}
   if($sheet.Cells.Item(3,$c).Value2 -ne '手工保留' -or $sheet.Cells.Item(3,$c+1).Formula -ne '=H3*0.95' -or
      $sheet.Cells.Item(3,$c+2).Value2 -ne '已核对' -or !$sheet.Cells.Item(3,$c+2).EntireColumn.Hidden -or
      $sheet.Range('H3').Interior.Color -ne 45678 -or $sheet.Range('H3').Comment.Text() -ne '受控区批注' -or
      $sheet.Cells.Item(3,$c).Comment.Text() -ne '扩展区批注'){throw '主表批注、底色、用户列或公式未保留'}
   if($sheet.Range('H3').Value2 -ne 1650 -or $sheet.Cells.Item(3,$c+1).Value2 -ne 1567.5){throw '公式重算不一致'}
   if($sheet.Range('C3').FormatConditions.Count -ne 2 -or $sheet.Range('I3').FormatConditions.Count -ne 1 -or
     $sheet.Cells.Item(3,$sheet.Rows.Item(2).Find('分期').Column).Validation.Type -ne 3 -or
     $sheet.AutoFilter.Range.Columns.Count -ne $c+2 -or !$excel.ActiveWindow.FreezePanes -or
     $excel.ActiveWindow.SplitColumn -ne 6 -or $excel.ActiveWindow.SplitRow -ne 2){throw '条件格式、下拉验证、筛选或冻结错误'}
   $row=$sheet.Columns.Item($c).Find('归档备注').Row
   if($row -lt 500 -or $sheet.Cells.Item($row,4).Value2 -or $sheet.Cells.Item($row,13).Value2 -or
     !$sheet.Cells.Item($row,$c-1).Value2 -or $sheet.Cells.Item($row,8).Comment.Text() -ne '归档批注' -or
     $sheet.Cells.Item($row,$c-10).Value2 -ne '已归档(保留备注)'){throw "下架保护异常 $row"}
   if($Mode -eq 'clean'){
     $sheet.Range($sheet.Cells.Item($row,$c),$sheet.Cells.Item($row+1,$c+2)).ClearContents()
     $book.Save()
   }
 }elseif($Mode -eq 'noteOnBom'){
   # 只给待收回列加批注，验证缩列不会因此阻断。
   $cell=$sheet.Cells.Item(3,($sheet.Rows.Item(2).Find('含税成本').Column-1))
   [void]$cell.AddComment('闲置配件')
   $book.Save()
 }elseif($Mode -eq 'triple'){
   [void]$sheet.Range('P:R').Insert(-4161)
   $sheet.Range('P2:R3').Value2=$sheet.Range('M2:O3').Value2
   $sheet.Range('P3').NumberFormat='@';$sheet.Range('P3').Value2='0012345000000033333'
   $sheet.Range('Q3').Value2='人工备注辨识值';$sheet.Range('R3').Value2=7.0
   $book.Save()
 }elseif($Mode -eq 'missingD'){
   if($sheet.Range('Q3').Value2 -ne '人工备注辨识值'){throw '人工列被覆盖'}
   [void]$sheet.Range('P:R').Delete(-4159)
   $sheet.Range('D2').Value2='客户商品'
   $book.Save()
 }elseif($Mode -eq 'seedrefs'){
   $sheet.Range('CF2').Value2='人工核对'
   $sheet.Range('CF3').Formula='=BK3*5'
   $a=$book.Worksheets.Add();$a.Name='核对表'
   $a.Range('A1').Formula='=综合表!BK3'
   $a.Range('A2').Formula='=综合表!H4'
   $a.Range('A3').Formula='=IF(综合表!H3>1500,INDIRECT("XFE1"),1)'
   [void]$book.Names.Add('RefQ','=综合表!$BK$3')
   [void]$book.Names.Add('RefH','=综合表!$H$4')
   $sheet.Activate();$book.Save()
   if($sheet.Range('CF3').Value2 -ne 85 -or $a.Range('A2').Value2 -ne 1020){throw '引用底板不符合预期'}
 }elseif($Mode -eq 'dropName'){
   $book.Names.Item('RefQ').Delete();$book.Save()
 }elseif($Mode -eq 'dropCell'){
   $sheet.Range('CF3').ClearContents();$book.Save()
 }elseif($Mode -eq 'dropExtra'){
   $book.Worksheets.Item('核对表').Range('A1').ClearContents();$book.Save()
 }elseif($Mode -eq 'checkRefs'){
   $a=$book.Worksheets.Item('核对表')
   $target=$book.Names.Item('RefH').RefersToRange
   $archive=$sheet.Rows.Item(2).Find('_归档SPU').Column
   if($target.Row -le 4 -or $target.Value2 -ne 1020 -or $a.Range('A2').Value2 -ne 1020 -or
      $sheet.Cells.Item($target.Row,4).Value2 -or $sheet.Cells.Item($target.Row,$archive).Value2 -ne '0012345678901234501'){
      throw '引用下架行的公式、名称或归档 SPU 不正确'
   }
   foreach($header in '息费','满减','保本99价'){
     $c=$sheet.Rows.Item(2).Find($header).Column
     if($sheet.Cells.Item(3,$c).NumberFormat -ne '#,##0'){throw "金额格式错误 $header"}
   }
   if($book.Worksheets.Item('店铺参数').Range('B19').NumberFormat -ne '@'){throw 'B19 应为文本'}
 }elseif($Mode -eq 'insert'){
   $sheet.Columns.Item(5).Insert(-4161)
   $sheet.Range('E2').Value2='误插'
   $book.Save()
 }elseif($Mode -eq 'duplicate'){
   $sheet.Columns.Item(5).Delete()
   $c=$sheet.Rows.Item(2).Find('_归档SPU').Column+1
   $sheet.Cells.Item(2,$c).Value2='SPU'
   $book.Save()
 }else{throw '未知用例'}
 "$Mode passed, PID $excelPid"
}finally{
 if($book){$book.Close($false)}
 $excel.Quit()
 [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($excel)
}
