# 仅在单测的临时目录编辑合成工作簿，为原生读取与旧 COM 读取提供同一份 Excel 文件。
param([Parameter(Mandatory)][string]$Folder)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
trap { [Console]::Error.WriteLine($_.InvocationInfo.PositionMessage); throw }
Add-Type -Name Window -Namespace LiteExcelFixture -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);'
$old=@(Get-Process EXCEL -ErrorAction SilentlyContinue | ForEach-Object Id)
$xl=New-Object -ComObject Excel.Application
[uint32]$excelId=0
[void][LiteExcelFixture.Window]::GetWindowThreadProcessId([IntPtr]$xl.Hwnd,[ref]$excelId)
if(!$excelId -or $old -contains $excelId){throw '无法确认独立 Excel 实例'}
try {
    $xl.Visible=$false
    $xl.DisplayAlerts=$false
    $xl.AskToUpdateLinks=$false
    $xl.AutomationSecurity=3
    $xl.EnableEvents=$false
    foreach($shop in 'intel','gigabyte','jonsbo','v2','legacy'){
        $source=if($shop -in 'legacy','v2'){'intel'}else{$shop}
        $b=$xl.Workbooks.Open((Join-Path $Folder "$source.xlsx"),0,$true)
        try {
            $s=$b.Worksheets.Item(1)
            $width=$s.UsedRange.Columns.Count
            $columns=@{}
            for($c=1;$c -le $width;$c++){$columns[[string]$s.Cells.Item(2,$c).Value2]=$c}
            $s.Cells.Item(3,$columns['到手价']).Formula='=5199+100'
            $s.Cells.Item(4,$columns['到手价']).Formula='=1/0'
            $s.Cells.Item(5,$columns['到手价']).ClearContents()
            $s.Cells.Item(3,$columns['运营费率']).NumberFormat='0.00##%'
            $s.Cells.Item(3,$columns['运营费率']).Formula='=0.04125'
            $s.Cells.Item(4,$columns['运营费率']).NumberFormat='0'
            $s.Cells.Item(4,$columns['运营费率']).Formula='=4'
            $s.Cells.Item(5,$columns['运营费率']).NumberFormat='0.00%'
            $s.Cells.Item(5,$columns['运营费率']).Formula='=0.125'
            $s.Cells.Item(3,$columns['简称']).Formula='="中文😀<&"'
            $s.Cells.Item(5,$columns['简称']).Formula='=TRUE()'
            $s.Cells.Item(4,$columns['简称']).Characters(1,1).Font.Italic=$true
            # 普通文本、数值、公式返回文本、错误和空白分别参与真实 COM 与 BIFF12 对照。
            $s.Cells.Item(3,$columns['SKU']).NumberFormat='@'
            $s.Cells.Item(3,$columns['SKU']).Value2='000000000000000000000000123456'
            $s.Cells.Item(4,$columns['SKU']).NumberFormat='0'
            $s.Cells.Item(4,$columns['SKU']).Formula='="00019"'
            $s.Cells.Item(5,$columns['SKU']).ClearContents()
            $s.Cells.Item(4,$columns['SPU']).NumberFormat='0'
            $s.Cells.Item(4,$columns['SPU']).Formula='1234'
            $s.Cells.Item(5,$columns['SPU']).NumberFormat='0'
            $s.Cells.Item(5,$columns['SPU']).Formula='=1/0'
            # 整行排序连同版本、基线一起移动，验证读回行号跟随新位置。
            $s.Range($s.Cells.Item(3,1),$s.Cells.Item(5,$width)).Sort($s.Cells.Item(3,$columns['_配置键']),2)
            if($shop -in 'legacy','v2'){
                $params=$b.Worksheets.Item('店铺参数')
                [string[]]$baselines=foreach($r in 3..5){
                    $key=[string]$s.Cells.Item($r,$columns['_配置键']).Value2
                    $link=[string]$s.Cells.Item($r,$columns['_链接键']).Value2
                    $version=[string]$s.Cells.Item($r,$columns['_版本']).Value2
                    $line=if($shop -eq 'legacy'){
                        ConvertTo-Json -Compress -Depth 4 -InputObject ([ordered]@{fields=[ordered]@{fee_rate='4.125';installment='6';price='122.00'};key=$key;link=$link;version=$version})
                    }else{
                        ConvertTo-Json -Compress -Depth 4 -InputObject ([ordered]@{shopId='intel';fields=[ordered]@{overviewFeeRate=4.125;installment=6;price=122};key=$key;link=$link;version=$version})
                    }
                    $s.Cells.Item($r,$columns['_基线摘要']).Value2=$line
                    $line
                }
                [Array]::Sort($baselines,[StringComparer]::Ordinal)
                $payload=if($shop -eq 'legacy'){ConvertTo-Json -Compress -InputObject $baselines}else{$baselines -join [char]10}
                $digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($payload))).ToLowerInvariant()
                foreach($r in 1..$params.UsedRange.Rows.Count){
                    switch([string]$params.Cells.Item($r,1).Value2){
                        '同步格式' {$params.Cells.Item($r,2).Value2=if($shop -eq 'legacy'){'lite-maintenance-v1'}else{'workbench-lite-maintenance-v2'}}
                        '基线校验' {$params.Cells.Item($r,2).Value2=$digest}
                    }
                }
            }
            $xl.CalculateFullRebuild()
            $b.SaveAs((Join-Path $Folder "$shop.xlsb"),50)
        } finally { $b.Close($false); [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($b) }
    }
} finally { $xl.Quit(); [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($xl) }
