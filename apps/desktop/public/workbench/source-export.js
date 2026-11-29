/** 输出源表格导出：生成含商品身份与成本的行数据，并组装工作簿内容。 */
import {addonCheck,addonItems,choiceAddon,selectedSourceAddons} from './addon-data.js';
import {latestErpName} from './erp-part-description.js';
import {makeZip} from './zip.js';
import {isSpecialComponent} from './special-components.js';

export const sourceExportHeaders=['goodsid（ERP ID）','ERP名称','展示名称','升级项','加购配件ID','加购价格','加购ERP利润','加购核算利润'];
const columnLetters='ABCDEFGH';
const columnWidths=[25,45,60,70,22,14,16,16];
const enabledChoice=choice=>choice.enabled===true;
const xml=value=>String(value??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
/** 按店铺筛选来源并关联成本，形成导出行。 */
export function sourceExportRows(rows,costs,shopId){
 // 按商品 ID 保留全部候选，重复记录不能被最后一笔成本覆盖。
 const costsById=new Map();
 for(const cost of costs){
  if(!cost.goodsId)continue;
  const goodsId=String(cost.goodsId),special=isSpecialComponent(cost);
  const erp=special?0:cost.erpMissing===true||cost.erpUnknown===true?null:cost.erp;
  const entry={...cost,goodsId,erp,tax:special?0:cost.tax};
  const matches=costsById.get(goodsId);
  if(matches)matches.push(entry);
  else costsById.set(goodsId,[entry]);
 }
 return rows.filter(r=>r.shopId===shopId&&!r.deletedAt).map(r=>{
  if(typeof r.goodsId==='number'&&!Number.isSafeInteger(r.goodsId))throw Error('ERP ID 已丢失数字精度，请重新绑定文本 ID 后导出');
  const id=isSpecialComponent(r)?'':String(r.goodsId??'');
  const matches=costsById.get(id);
  const choices=r.addonChoices?.filter(enabledChoice);
  const selected=selectedSourceAddons(choices?{...r,addonChoices:choices}:r);
  const base=[id,id?latestErpName(matches?.at(-1),r.erpName||r.originalName||''):'',String(r.name??''),selected.map(a=>a.text).join('')];
  // 旧变体也可以包含多选组，组内仅展开启用的项目。
  const plans=isSpecialComponent(r)?[]:selected.flatMap(addon=>
   addon.choices?.filter(enabledChoice).map(choice=>({...choiceAddon(choice,addon.sourceId),mode:addon.mode}))??[addon]);
  if(!plans.length)return [...base,'','','',''];

  // 用最新成本匹配原件。缺少唯一成本记录时，仍要求替换方案具备原件成本。
  const sourceId=r.sourceId||'original';
  const originals=matches?.length===1?[{...matches[0],sourceId}]:[];
  const details=plans.map(addon=>{
   const items=addonItems(addon).map(item=>({goodsId:String(item.goodsId??''),qty:item.qty??1}));
   const targetIds=new Set(items.map(item=>item.goodsId));
   const targets=[...targetIds].flatMap(goodsId=>costsById.get(goodsId)??[]);
   const {fields}=addonCheck({...addon,sourceId,items},targets,originals);
   const ids=items.filter(item=>item.goodsId).map(({goodsId,qty})=>qty>1?goodsId+'×'+qty:goodsId).join(' + ');
   return [ids,formatYuan(addon.priceCents),...fields.map(field=>formatYuan(field.diffCents))];
  });
  // 按方案保留空行，四个字段始终可逐行对应。
  return [...base,...details[0].map((_,column)=>details.map(detail=>detail[column]).join('\n'))];
 });
}
// 从整数分直接拆分小数，保留负号并省略尾零。
function formatYuan(cents){
 if(!Number.isSafeInteger(cents))return '';
 const amount=Math.abs(cents),fraction=amount%100;
 return (cents<0?'-':'')+Math.floor(amount/100)+(fraction?'.'+String(fraction).padStart(2,'0').replace(/0$/,''):'');
}
/** 将导出行序列化为表格工作簿，单元格文字经过 XML 转义。 */
export function sourceExportWorkbook(rows){
 if(rows.length>1048575)throw Error('记录超过 Excel 单表行数上限');
 const data=[sourceExportHeaders,...rows];
 if(data.some(r=>r.length!==sourceExportHeaders.length||r.some(v=>String(v??'').length>32767)))throw Error('表格必须为 '+sourceExportHeaders.length+' 列，单格文字不可超过 32767 字');
 const sheetRows=data.map((row,i)=>`<row r="${i+1}"${i===0?' ht="26" customHeight="1"':''}>${row.map((value,j)=>`<c r="${columnLetters[j]}${i+1}" s="${i===0?1:0}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`).join('')}</row>`).join('');
 const range='A1:'+columnLetters[sourceExportHeaders.length-1]+data.length;
 const columns=columnWidths.map((width,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+width+'" customWidth="1"/>').join('');
 const files={
  '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
  '_rels/.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  'xl/workbook.xml':'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="输出源" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  'xl/styles.xml':'<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF173E76"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1" applyNumberFormat="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>',
  'xl/worksheets/sheet1.xml':`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="${range}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="32"/><cols>${columns}</cols><sheetData>${sheetRows}</sheetData><autoFilter ref="${range}"/></worksheet>`
 };
 const encoder=new TextEncoder(),archive=makeZip(Object.entries(files).map(([name,body])=>({name,bytes:encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+body)})));
 return new Blob([archive],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}
