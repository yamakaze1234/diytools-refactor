
param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)][string]$Shop)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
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
 $book=$excel.Workbooks.Open($Path,0,$true)
 $sheet=$book.Worksheets.Item($(if($Shop -eq 'jonsbo'){'抖音 综合表'}else{'综合表'}))
 $bomSummary=$sheet.Rows.Item(2).Find('可销').Column
 $addonSummary=$sheet.Rows.Item(2).Find('状态').Column
 $bom=$sheet.Columns.Item($bomSummary+1)
 $addon=$sheet.Columns.Item($addonSummary+1)
 if($sheet.Outline.SummaryColumn -ne -4131 -or !$bom.Hidden -or !$addon.Hidden -or
    $bom.OutlineLevel -ne 2 -or $addon.OutlineLevel -ne 2){
  throw '两个列组的左侧汇总、默认折叠或轮廓层级有误'
 }
 # 用 Excel 本身操作两个汇总列的展开按钮，验证两组各自独立。
 $sheet.Columns.Item($bomSummary).ShowDetail=$true
 if($bom.Hidden -or !$addon.Hidden){throw '展开配件组影响了加购列组'}
 $sheet.Columns.Item($bomSummary).ShowDetail=$false
 $sheet.Columns.Item($addonSummary).ShowDetail=$true
 if(!$bom.Hidden -or $addon.Hidden){throw '展开加购组影响了配件列组'}
 $sheet.Columns.Item($addonSummary).ShowDetail=$false
 if(!$addon.Hidden){throw '加购组无法重新收起'}
 $detail=$book.Worksheets.Item('加购明细')
 $sku=$detail.Cells.Item(2,3)
 $goods=$detail.Cells.Item(2,$detail.Rows.Item(1).Find('目标货号').Column)
 if($sku.NumberFormat -ne '@' -or $goods.NumberFormat -ne '@' -or
    $sku.Value2 -cne '3300765432109876000' -or $goods.Value2 -cne '1012345678901234567'){
  throw '加购明细的 SKU 或长目标货号未保持为文本'
 }
 [ordered]@{outlineGroups=2;independent=$true;sku=$sku.Value2;goodsId=$goods.Value2} | ConvertTo-Json -Compress
}finally{
 if($book){$book.Close($false)}
 $excel.Quit()
 [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($excel)
}
