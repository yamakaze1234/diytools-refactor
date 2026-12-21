import {actualParts} from './actual-parts.js';
import {productGroups, slots, erpUnitCost} from './core.js';
import {restoreConfigOrder} from './config-order.js';
import {overviewFeeRate} from './overview-table-model.js';
import {DEFAULT_PRICING_RULE, DEFAULT_PROFIT_ALERT, normalizePricingRule, normalizeProfitAlerts, moneyCents, readInstallment} from './pricing.js';
import {isSpecialComponent,specialComponentNames} from './special-components.js';
import {hasConfigCost} from './config-cost.js';
import {sha256} from './cloud-sha256.js';
import {shopById,DEFAULT_ERP_SHOP_IDS} from './shops.js';
import {shopErpExtras} from './erp-default-extras.js';
import {configurationStock} from './inventory-check-data.js';
import {makeZip} from './zip.js';
import {createLiteMaintenanceAddonProjection} from './lite-maintenance-addons.js';
import {isLegacyTemplateConfig} from './template-library.js';

const left = ['序','机箱','平台','SPU','SKU','简称','售价','到手价','核算利润','ERP利润','利率','可销'];
const right = ['含税成本','ERP成本','费率成本','运营费率','分期','息点','息费','ERP利率','满减','保本99价','状态'];
const addonHeaders=['加购项数','配件加购','加购包'];
const addonDetailColumns=[
 ['配置键',25,'text'],['SPU',25,'text'],['SKU',25,'text'],['配置简称',32,'text'],
 ['类型',10,'text'],['加购标识',42,'text'],['展示部位 / 包名称',24,'text'],['加购文案',60,'text'],
 ['加价(元)',12,'money'],['模式',12,'text'],['原件部位',12,'text'],['原件货号',24,'text'],['原件数量',11],
 ['目标货号',24,'text'],['目标名称',32,'text'],['目标数量',11],
 ['结构明细JSON',70,'text'],['JSON片段序号',14],['JSON片段总数',14]
];
const meta = ['_配置键','_链接键','_版本','_特价差额','_基线摘要','_归档SPU'];
const numericLabels = {price:'到手价', overviewFeeRate:'运营费率', installment:'分期'};
const labels = {...numericLabels,spu:'SPU',skuId:'SKU'};
const schemaV3='workbench-lite-maintenance-v3';
const leftWidths = [5.5,31.625,8.5,23,20,38,11,11,12,12,9,7];
const rightWidths = [12,12,12,11,6.5,8,10,9,8,12,13];
const encoder = new TextEncoder();
const ns = 'http://schemas.openxmlformats.org';
const spreadsheet = ns+'/spreadsheetml/2006/main';
const office = ns+'/officeDocument/2006/relationships';
const pkg = ns+'/package/2006/relationships';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
const amount = value => { const cents = moneyCents(value); return cents === null ? null : cents/100; };
export const liteProductKey = c => c.productId || 'legacy:'+String(c.spu || c.product || c.id);

export function liteSavedFields(config) {
 // 即便编号看起来全是数字也保留原字符串，避免浮点取整或丢掉前导零。
 // 历史编号按保存时的表示建立文本基线，新输入的格式在预览和事务中校验。
 const spu=String(config.spu??''),skuId=String(config.skuId??'');
 return {price:amount(config.price), overviewFeeRate:overviewFeeRate(config), installment:readInstallment(config),spu,skuId};
}

/** 本地配置内容按键排序，保证同一文档经过 JSON 存取后仍有相同版本。 */
export function liteConfigVersion(config, mode) {
 if (mode === 'nas') {
  if (!/^\d+$/.test(String(config.nasVersion ?? ''))) throw Error('已保存配置缺少服务端版本，请重新读取。');
  return String(config.nasVersion);
 }
 // 本地编辑投影会派生字段；保存通道提供的原始文档摘要优先。
 if (/^[a-f0-9]{64}$/.test(config.liteLocalVersion??'')) return config.liteLocalVersion;
 return sha256(JSON.stringify(config, (_key, value) => value && typeof value==='object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value));
}

export function liteWorkbookBaseline(config, mode) {
 return {shopId:config.shopId || 'intel', key:config.id, link:liteProductKey(config),
  version:liteConfigVersion(config,mode), fields:liteSavedFields(config)};
}

export function decodeLiteBaseline(raw,schema) {
 const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
 const fields=value?.fields,hasIds=fields&&(Object.hasOwn(fields,'spu')||Object.hasOwn(fields,'skuId'));
 if (!value || !['intel','gigabyte','jonsbo'].includes(value.shopId) ||
     ![value.key,value.link,value.version].every(v=>typeof v==='string' && v.length) ||
     !fields || Object.keys(fields).length!==(hasIds?5:3) ||
     !Object.keys(numericLabels).every(k=>Object.hasOwn(fields,k) && (fields[k]===null || Number.isFinite(fields[k]))) ||
     (hasIds&&(typeof fields.spu!=='string'||typeof fields.skuId!=='string')) ||
     (schema!==undefined && (!['lite-maintenance-v1','workbench-lite-maintenance-v2',schemaV3].includes(schema)||(schema===schemaV3)!==!!hasIds))) {
  throw Error('同步基线已损坏，请恢复备份。');
 }
 return value;
}

function exportBaseline(keep,config,mode) {
 if(!keep)return decodeLiteBaseline(liteWorkbookBaseline(config,mode),schemaV3);
 const base=decodeLiteBaseline(keep.baseline);
 if(Object.hasOwn(base.fields,'skuId'))return base;
 // 旧表待留的价格/版本继续使用原基线；两个新增字段只能来自已保存的工作台或已归档空行。
 const {spu,skuId}=config?liteSavedFields(config):{spu:'',skuId:''};
 return {...base,fields:{...base.fields,spu,skuId}};
}

// XML 内容和公式分别编码，名称、货号和保留的非法输入一律按文本处理。
const escapeXml = value => String(value).replace(/[&<>"]/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function column(index) {
 let name='';
 for(let n=index+1;n;n=Math.floor((n-1)/26)) name=String.fromCharCode(65+(n-1)%26)+name;
 return name;
}
const formula = expr => ({expr});
function cell(ref, value, style=0) {
 const start='<c r="'+ref+'" s="'+style+'"';
 if(value==null) return start+'/>';
 if(typeof value==='number' && Number.isFinite(value)) return start+'><v>'+value+'</v></c>';
 if(typeof value==='boolean') return start+' t="b"><v>'+Number(value)+'</v></c>';
 if(typeof value==='object' && Object.hasOwn(value,'expr')) return start+'><f>'+escapeXml(value.expr)+'</f></c>';
 let str=String(value);
 if(str.length>32767) throw Error('单元格 '+ref+' 超出 Excel 的文本上限。');
 // Excel 会解码 _xHHHH_，转义字面量；不合法的 XML 控制字符用 Excel 转义表示。
 str=str.replace(/_x[\da-f]{4}_/gi,m=>'_x005F_'+m.slice(1)).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g,c=>'_x'+c.charCodeAt(0).toString(16).padStart(4,'0')+'_');
 return start+' t="inlineStr"><is><t xml:space="preserve">'+escapeXml(str)+'</t></is></c>';
}
function row(index,values,styles=[],height=20) {
 return {index,values,styles,height};
}
function rowXml({index,values,styles,height}){
 return '<row r="'+index+'" ht="'+height+'" customHeight="1">'+values.map((v,i)=>cell(column(i)+index,v,styles[i]??0)).join('')+'</row>';
}
const fillColors=['D9D9D9','FFC000','2F5478','304878','4E5F69','00B0F0','808080','A6A6A6','FFFF00','CC00CC','4472C4','595959'];
const fontColors=['000000','FFFFFF','FF0000','2F75B5','757171','CC00CC','000000'];
// 样式集中编号，主表和辅助页共用相同字体、边框、数值格式。
const styles=[];
function style(font=0,fill=null,format=0,align='center'){
 const id=styles.length;
 styles.push('<xf numFmtId="'+format+'" fontId="'+font+'" fillId="'+(fill?fillColors.indexOf(fill)+2:0)+'" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="'+align+'" vertical="center"/></xf>');
 return id;
}
const plain=style(), text=style(0,null,49,'left'), bold=style(6), idStyle=style(6,null,49),
 money=style(0,null,164), feePercent=style(0,null,165), profitPercent=style(0,null,10),
 sale=style(2,null,166), arrival=style(4,null,166), discount=style(0,null,166),
 wholeAmount=style(0,null,168), shortName=style(3,null,0,'left'),
 tool=style(0,'D9D9D9'), title=style(5,'FFC000');
const headerStyles=Object.fromEntries(fillColors.map(c=>[c,style(c==='FFFF00'?2:1,c)]));
const header=headerStyles['2F5478'];
function stylesXml(){
 // 格式码仅控制显示；保留 Excel 使用的反斜杠和负数段末尾的空格。
 const formats=[
  [164,'#,##0.00;[Red]-#,##0.00'],[165,'0.00##%'],
  [166,String.raw`0_);[Red]\(0\)`],
  [168,String.raw`0_ ;[Red]\-0\ `]
 ];
 const numFmts=formats.map(([id,code])=>'<numFmt numFmtId="'+id+'" formatCode="'+escapeXml(code)+'"/>');
 const fills=fillColors.map(c=>'<fill><patternFill patternType="solid"><fgColor rgb="FF'+c+'"/><bgColor indexed="64"/></patternFill></fill>');
 const fonts=fontColors.map((c,i)=>'<font>'+(i?'<b/>':'')+'<sz val="10"/><color rgb="FF'+c+'"/><name val="微软雅黑"/></font>');
 const side=key=>'<'+key+' style="thin"><color rgb="FFBFBFBF"/></'+key+'>';
 const dxfs=[['9C0006','FFC7CE'],['305496',null],['C65911',null]].map(([color,bg])=>'<dxf><font><b/><color rgb="FF'+color+'"/></font>'+(bg?'<fill><patternFill patternType="solid"><bgColor rgb="FF'+bg+'"/></patternFill></fill>':'')+'</dxf>');
 return '<styleSheet xmlns="'+spreadsheet+'"><numFmts count="'+numFmts.length+'">'+numFmts.join('')+'</numFmts><fonts count="'+fonts.length+'">'+fonts.join('')+'</fonts><fills count="'+(fills.length+2)+'"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'+fills.join('')+'</fills><borders count="2"><border/><border>'+['left','right','top','bottom'].map(side).join('')+'<diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="'+styles.length+'">'+styles.join('')+'</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="'+dxfs.length+'">'+dxfs.join('')+'</dxfs></styleSheet>';
}
function sheet(rows,widths,{after='',options=[],view=''}={}){
 if(rows.length>1048576||widths.length>16384)throw Error('维护表超出 Excel 行列上限。');
 return {rows,widths,options,view,after};
}
function sheetXml({rows,widths,options,view,after}){
 const cols=widths.map((w,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+w+'" customWidth="1" '+(options[i]??'')+'/>');
 return '<worksheet xmlns="'+spreadsheet+'"><sheetPr><outlinePr summaryRight="0"/></sheetPr><dimension ref="A1:'+column(widths.length-1)+rows.length+'"/><sheetViews><sheetView workbookViewId="0">'+view+'</sheetView></sheetViews><sheetFormatPr defaultRowHeight="20" outlineLevelCol="1"/><cols>'+cols.join('')+'</cols><sheetData>'+rows.map(rowXml).join('')+'</sheetData>'+after+'</worksheet>';
}
function tableRows(headers,items){
 return [row(1,headers,headers.map(()=>header)),...items.map((values,i)=>row(i+2,values))];
}
const addonTail='…（完整明细见「加购明细」表）';
function addonSummary(value){
 if(value.length<=4000)return value;
 const prefix=value.slice(0,4000-addonTail.length).replace(/[\uD800-\uDBFF]$/u,'');
 return prefix+addonTail;
}
function addonYuan(cents){
 const digits=cents%100;
 return String(Math.floor(cents/100))+(digits?'.'+String(digits).padStart(2,'0'):'');
}
const addonPrice=cents=>addonYuan(cents)+' 元';
// Excel 数值只保留 15 位有效数字。超出范围的合法分值按文本保留原价。
const addonPriceCell=cents=>cents>999999999999999?addonYuan(cents):cents/100;
function addonMainCells({addons,addon_packs}){
 const parts=addons.map(a=>[a.display_slot,a.description,'+'+addonPrice(a.additional_price_cents),
  a.items.map(item=>item.name+' ×'+item.qty+'（'+item.goods_id+'）').join('、')].join(' · '));
 const packs=addon_packs.map(pack=>[pack.name,'+'+addonPrice(pack.additional_price_cents),
  pack.rules.map(line=>line.kind==='remove'?'移除 '+line.original_slot:line.kind==='add'?'加装 '+line.target_name:'更换 '+line.target_name).join('、')].join(' · '));
 return [addons.length+addon_packs.length,addonSummary(parts.join('；')),addonSummary(packs.join('；'))];
}
function addonJsonCells(record){
 const json=JSON.stringify(record);
 if(json.length<32767)return [json];
 // 极长的多件规则仍无损导出。片段有顺序，且每格自身是合法 JSON。
 return json.match(/[\s\S]{1,7000}/gu).map(part=>JSON.stringify({json_fragment:part}));
}
function appendAddonDetails(rows,config,{addons,addon_packs},styles){
 const identity=[String(config.id),String(config.spu??''),String(config.skuId??''),config.shortName||config.name];
 function append(record,fields){
  const payloads=addonJsonCells(record);
  for(const [i,payload] of payloads.entries()){
   if(payload.length>=32767)throw Error('配置「'+identity[3]+'」的加购明细超出 Excel 文本上限。');
   rows.push(row(rows.length+1,[...identity,...fields,payload,i+1,payloads.length],styles));
  }
 }
 for(const a of addons){
  const single=a.items.length===1?a.items[0]:null;
  append(a,['addon',a.addon_key,a.display_slot,addonSummary(a.description),addonPriceCell(a.additional_price_cents),a.mode,
   a.original_slot,a.original_goods_id,a.original_qty,single?.goods_id,single&&addonSummary(single.name),single?.qty]);
 }
 for(const pack of addon_packs){
  const single=pack.rules.length===1?pack.rules[0]:null;
  append(pack,['pack',pack.pack_id,pack.name,addonSummary(pack.description),addonPriceCell(pack.additional_price_cents),single?.kind,
   single?.original_slot,single?.original_goods_id,single?.original_qty,single?.target_goods_id,
   single?.target_name&&addonSummary(single.target_name),single?.target_qty]);
 }
}
const knownQty = p => (typeof p.qty==='number'||typeof p.qty==='string'&&/^\d+$/.test(p.qty)) &&
 Number.isInteger(Number(p.qty)) && Number(p.qty)>=1 && Number(p.qty)<=1000 ? Number(p.qty) : null;
const bomParts = c => actualParts(c).filter(p=>isSpecialComponent(p)||p.name||p.goodsId);

/** 主表按出货配件排槽位。成本明细仍按原配件行核算。 */
function layoutParts(config,slotNames) {
 const cells=new Map(), overflow=[],byItem=new Map();
 for(const part of bomParts(config)){
  if(isSpecialComponent(part))continue;
  const gid=String(part.goodsId??'').replace(/^0$/,'');
  if(part.slot==='显卡'&&!gid){
   // 兼容还没有特殊配件标记的旧无卡文案，正常显卡缺货号时仍保留原文供核对。
   const name=String(part.name??'').trim();
   if(specialComponentNames.includes(name)||/^(?:无卡|无显卡|无独显|无独立显卡|核显|不含(?:独立显卡|独显|显卡)|不配显卡)(?:$|[\s，,。；;（(：:])/.test(name))continue;
  }
  const key=JSON.stringify([part.slot,gid]),prior=byItem.get(key),qty=knownQty(part);
  if(prior && gid && qty!==null && Number.isInteger(prior.qty)){
   prior.qty+=qty;
   continue;
  }
  const data={gid,name:part.name,qty:qty??part.qty};
  byItem.set(key,data);
  if(!cells.has(part.slot) && slotNames.includes(part.slot)) cells.set(part.slot,data);
  else overflow.push(data);
 }
 let i=1;
 for(const part of overflow) {
  const spare=slotNames.find(k=>k.startsWith('配件')&&!cells.has(k));
  cells.set(spare||'扩展配件'+i++,part);
 }
 return cells;
}

function matchingSettingsSheet(shopId,settings){
 const rows=Array.from({length:6},()=>Array(9).fill(null));
 // 旧脚本按固定单元格读取；共享维护表中的登录态及按机箱加电源线名单留空。
 rows[1][6]=String(settings.erpShopId||DEFAULT_ERP_SHOP_IDS[shopId]);
 // 旧脚本自行补数组括号。以字符串保留 ERP 商品编号，避免长编号在 Excel 中失真。
 rows[5][8]=shopErpExtras(shopId,settings)
  .map(({goodsId,qty})=>JSON.stringify({goods_id:goodsId,n:qty})).join(',')||null;
 return sheet(rows.map((values,i)=>row(i+1,values)),[12,12,12,12,12,12,16,12,60]);
}

function buildCatalog(configs,sources,costs){
 const byGoods=new Map(costs.filter(c=>c.goodsId).map(c=>[String(c.goodsId),c]));
 const records=[],represented=new Set(),byId=new Map();
 for(const source of sources){
  const id=String(source.goodsId??''),cost=byGoods.get(id);
  records.push({...source,...cost,name:source.name||cost?.name,sourceId:source.sourceId,slot:source.slot||cost?.slot});
  if(id)represented.add(id);
 }
 for(const [id,c] of byGoods)if(!represented.has(id)){records.push(c);represented.add(id);}
 // 旧配置可能仅保留了历史单价，成本库也需要包含这些实际行的货号。
 for(const c of configs)for(const p of bomParts(c)){
  const id=String(p.goodsId??'');
  if(id&&!represented.has(id)&&!isSpecialComponent(p)){
   records.push({...p,tax:hasConfigCost(p)?p.taxOverride.base:p.tax});
   represented.add(id);
  }
 }
 const values=records.map((item,i)=>{
  const n=i+2, special=isSpecialComponent(item), gid=special?'':String(item.goodsId??'');
  const tax=special?0:amount(item.tax),erp=special?0:amount(item.erp);
  const known=special||item.nasErpOverride||(!item.erpMissing&&!item.erpUnknown);
  if(gid&&!byId.has(gid))byId.set(gid,{n,tax,erp:known?erp:null});
  const fallback='IF(ISNUMBER(E'+n+'),E'+n+',"")';
  return [gid,item.sourceId,item.name,item.slot,tax,erp,formula(known?'IF(ISNUMBER(F'+n+'),F'+n+','+fallback+')':fallback),
   item.stockAvailable,item.stockIncomingAvailable,special?'特殊配件':formula('IF(NOT(ISNUMBER(G'+n+')),"缺价",IF('+(!known?'TRUE':'NOT(ISNUMBER(F'+n+'))')+',"ERP代入含税",IF(ISNUMBER(E'+n+'),"正常","缺含税价")))')];
 });
 return {byId,xml:sheet(tableRows(['商品ID','输出源ID','配件名称','槽位','含税核算价','ERP成本','ERP有效价(缺价回退)','可销库存','待入可销','成本状态'],values),
  [19,28,46,10,14,14,23,12,12,16],{after:'<autoFilter ref="A1:J'+(values.length+1)+'"/>'})};
}
function detailValues(config,part,n,catalog) {
 const special=isSpecialComponent(part),qty=special?1:knownQty(part), own=hasConfigCost(part);
 const shared=catalog.get(String(part.goodsId??''));
 const base=special?0:own?(shared?.tax??amount(part.taxOverride.base)??0):amount(part.tax);
 const fallback=erpUnitCost(part);
 const lookup=(col,index)=>{const ref="'配件成本库'!"+col+index;return formula('IF(ISNUMBER('+ref+'),'+ref+',"")');};
 const taxCell=!special&&shared&&base!==null&&base===shared.tax?lookup('E',shared.n):base;
 const erp=amount(part.erp),erpCell=special?0:fallback.fallback?formula('IF(ISNUMBER(D'+n+'),D'+n+',IF(ISNUMBER(B'+n+'),B'+n+',""))'):
  fallback.cents===null?null:shared&&erp===shared.erp?lookup('F',shared.n):erp;
 return [qty,taxCell,erpCell,own?amount(part.taxOverride.value):null,
  formula('IF(AND(ISNUMBER(A'+n+'),ISNUMBER(B'+n+')),ROUND(A'+n+'*B'+n+',2),"")'),
  formula('IF(AND(ISNUMBER(A'+n+'),ISNUMBER(C'+n+')),ROUND(A'+n+'*C'+n+',2),"")'),
  special?null:part.stockAvailable,Number(fallback.fallback),config.id,part.slot,String(part.goodsId??''),part.sourceId,part.name,
  formula('IF(AND(ISNUMBER(A'+n+'),ISNUMBER(D'+n+')),ROUND((D'+n+'-B'+n+')*A'+n+',2),0)')];
}
/** 利润计算与总表相同，每笔费用先舍入到分，再算利润。 */
function formulas(ref,first,last,linkRange,termRange,exactLink) {
 const price=ref('到手价'), tax=ref('含税成本'), erp=ref('ERP成本'), fee=ref('费率成本'), rate=ref('运营费率'),
  term=ref('分期'), pct=ref('息点'), interest=ref('息费'), taxProfit=ref('核算利润'), erpProfit=ref('ERP利润');
 const param=n=>"'店铺参数'!$B$"+n;
 // 使用链接键而非相邻行，整表排序后即使各链接交错，分期仍按原链接判断。
 const link='"="&SUBSTITUTE(SUBSTITUTE(SUBSTITUTE('+ref('_链接键')+', "~","~~"),"*","~*"),"?","~?")';
 // COUNTIF 比较不区分大小写且限制 255 字符；遇到此类链接键才采用精确数组比较。
 const same='--EXACT('+linkRange+','+ref('_链接键')+')';
 const unified=exactLink?'SUMPRODUCT('+same+',--ISNUMBER('+termRange+'),--('+termRange+'='+term+'))=SUMPRODUCT('+same+')':
  'COUNTIFS('+linkRange+','+link+','+termRange+','+term+','+termRange+', "<>")=COUNTIF('+linkRange+','+link+')';
 const range=col=>"'成本明细'!$"+col+'$'+first+':$'+col+'$'+last;
 const has=first<=last;
 const sum=(col,delta='0')=>{
  if(!has)return '""';
  const rng=range(col),total='SUM('+rng+')+'+delta;
  return 'IF(OR(COUNT('+rng+')<'+(last-first+1)+','+total+'>90071992547409.91),"",ROUND('+total+',2))';
 };
 const alert=(taxN,erpN)=>'OR('+[[taxProfit,ref('利率'),taxN,12],[erpProfit,ref('ERP利率'),erpN,15]].map(([profit,margin,n,mode])=>
  'IF(ISNUMBER('+param(n)+'),IF('+param(mode)+'="百分点",IF(ISNUMBER('+margin+'),'+margin+'*100<'+param(n)+',FALSE),'+profit+'<'+param(n)+'),FALSE)').join(',')+')';
 // 与 chargeCents 相同，先转整数分和百万分比，避免中间值在半分处向下漂移。
 const charge=(value,fraction)=>'(INT((ROUND('+value+'*100,0)*ROUND('+fraction+'*1000000,0)+500000)/1000000)/100)';
 // targetPrice 从保本成本向上取整，先去除整数边界的浮点噪声，再按实际利息复核。
 const firstPrice='MAX(1,ROUNDUP('+fee+'/(1-'+pct+')-0.00000001,0))';
 const checked='('+firstPrice+'+IF(ROUND('+firstPrice+'-'+charge(firstPrice,pct)+',2)<'+fee+',1,0))';
 const tail='(CEILING('+checked+'+1,100)-1)';
 const f={
  '售价':'IF(AND(ISNUMBER('+price+'),ISNUMBER('+ref('满减')+')),ROUND('+price+'+'+ref('满减')+',2),"")',
  '_特价差额':has?'ROUND(SUM('+range('N')+'),2)':'0',
  '含税成本':sum('E',ref('_特价差额')),'ERP成本':sum('F'),
  '费率成本':'IF(AND(ISNUMBER('+tax+'),ISNUMBER('+rate+')),ROUND('+tax+'+'+charge(tax,rate)+'+'+param(8)+',2),"")',
  '息点':'IF(AND(ISNUMBER('+term+'),'+unified+'),IF('+term+'=0,0,IF('+term+'=6,'+param(5)+'/100,IF('+term+'=12,'+param(6)+'/100,IF('+term+'=24,'+param(7)+'/100,"")))),"")',
  '息费':'IF(AND(ISNUMBER('+price+'),ISNUMBER('+pct+')),'+charge(price,pct)+',"")',
  '核算利润':'IF(AND(ISNUMBER('+price+'),ISNUMBER('+fee+'),ISNUMBER('+interest+')),ROUND('+price+'-'+fee+'-'+interest+',2),"")',
  'ERP利润':'IF(AND(ISNUMBER('+price+'),ISNUMBER('+erp+')),ROUND('+price+'-'+charge(price,'('+param(9)+'/100)')+'-'+erp+',2),"")',
  '利率':'IF(AND(ISNUMBER('+taxProfit+'),'+price+'>0),'+taxProfit+'/'+price+',"")',
  'ERP利率':'IF(AND(ISNUMBER('+erpProfit+'),'+price+'>0),'+erpProfit+'/'+price+',"")',
  '满减':'IF(ISNUMBER('+param(4)+'),'+param(4)+',"")',
  '保本99价':'IF(AND(ISNUMBER('+fee+'),ISNUMBER('+pct+'),'+pct+'<1),IF('+tail+'<=1000000,'+tail+',""),"")',
  '状态':'IF(OR(NOT(ISNUMBER('+taxProfit+')),NOT(ISNUMBER('+erpProfit+'))),"资料缺失",IF('+alert(10,13)+',"亏损预警",IF('+(has?'SUM('+range('H')+')':'0')+'>0,"ERP代入",IF('+alert(11,14)+',"低于目标","正常"))))'
 };
 return Object.fromEntries(Object.entries(f).map(([k,v])=>[k,formula(v)]));
}
function parameterSheet(shopId,settings,baselines,stamp,deployment){
 const rule=normalizePricingRule(settings.pricingRule)||DEFAULT_PRICING_RULE, alert=normalizeProfitAlerts(settings.profitAlert);
 const thresholds=(key,label)=>{
  const r=alert&&!alert.bases.includes(key)?null:alert?.[key+'Profit']||DEFAULT_PROFIT_ALERT;
  return [[label+'亏损预警线',r?.loss],[label+'目标利润线',r?.target],[label+'预警单位',r?(r.mode==='rate'?'百分点':'元'):null]];
 };
 const values=[['店铺标识 (shopId)',shopId],['店铺名称',shopById(shopId).name],['店铺满减 / 优惠券 (元)',amount(settings.coupon??0)],
  ['6期息点 (%)',rule.fee6],['12期息点 (%)',rule.fee12],['24期息点 (%)',10],['核算固定费用 (元)',100],['ERP固定扣点 (%)',2],
  ...thresholds('tax','核算'),...thresholds('erp','ERP'),['上次同步时间',stamp],['配置数',baselines.length],
  ['同步格式',schemaV3],['基线校验',sha256([...baselines].sort().join('\n'))],['部署标识',deployment]];
 return sheet(tableRows(['参数项','当前值'],values),[30,72]);
}
/** 待审行保留原始输入，包括非数值文本和显式清空；基线仍使用工作台单位。 */
function editableCells(base,keep) {
 const values={};
 for(const [field,label] of Object.entries(labels)){
  const v=base.fields[field];
  const pending=keep?.cells&&Object.hasOwn(keep.cells,field);
  let raw=pending?keep.cells[field]:field==='overviewFeeRate'&&v!==null?v/100:v;
  if(pending&&(field==='spu'||field==='skuId')&&keep.cellTypes?.[field]==='nontext'&&(typeof raw==='string'||raw==null)){
   // 原公式的缓存字符串不能转成合法的编号文本。只重建常量表达式，不执行来源公式。
   const chunks=(String(raw??'').match(/[\s\S]{1,120}/gu)??['']).map(s=>'"'+s.replaceAll('"','""')+'"');
   const expr=chunks.join('&');
   if(expr.length>8192)throw Error('待留编号超出 Excel 公式长度上限，请先在原表按文本粘贴完整编号。');
   raw=formula(expr);
  }
  values[label]=raw;
 }
 return values;
}
function packageSheets(sheets){
 const types=sheets.map((_,i)=>'<Override PartName="/xl/worksheets/sheet'+(i+1)+'.xml" ContentType="'+mime+'worksheet+xml"/>');
 const rels=sheets.map((_,i)=>'<Relationship Id="s'+i+'" Type="'+office+'/worksheet" Target="worksheets/sheet'+(i+1)+'.xml"/>');
 const names=sheets.map(({name,hidden},i)=>'<sheet name="'+escapeXml(name)+'" sheetId="'+(i+1)+'" r:id="s'+i+'"'+(hidden?' state="hidden"':'')+'/>');
 const files={
  '[Content_Types].xml':'<Types xmlns="'+ns+'/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="'+mime+'sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="'+mime+'styles+xml"/>'+types.join('')+'</Types>',
  '_rels/.rels':'<Relationships xmlns="'+pkg+'"><Relationship Id="root" Type="'+office+'/officeDocument" Target="xl/workbook.xml"/></Relationships>',
  'xl/workbook.xml':'<workbook xmlns="'+spreadsheet+'" xmlns:r="'+office+'"><bookViews><workbookView/></bookViews><sheets>'+names.join('')+'</sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>',
  'xl/_rels/workbook.xml.rels':'<Relationships xmlns="'+pkg+'">'+rels.join('')+'<Relationship Id="styles" Type="'+office+'/styles" Target="styles.xml"/></Relationships>',
  'xl/styles.xml':stylesXml()
 };
 sheets.forEach(({xml},i)=>{files['xl/worksheets/sheet'+(i+1)+'.xml']=xml;});
 return makeZip(Object.entries(files).map(([name,body])=>({name,bytes:encoder.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+body)})));
}
function headerStyle(index,label,tail,visible){
 if(index<12)return index<6?header:index===11?headerStyles['4E5F69']:headerStyles['304878'];
 if(index<tail)return headerStyles[label.endsWith('_id')?'00B0F0':'808080'];
 if(index>=visible)return headerStyles['595959'];
 return headerStyles[({'分期':'FFFF00','满减':'CC00CC','保本99价':'4472C4','状态':'4472C4'})[label]||'A6A6A6'];
}
function dataStyle(index,label,tail){
 if(index>=12&&index<tail)return (index-12)%3===2?plain:text;
 if(['息点','运营费率'].includes(label))return feePercent;
 if(['ERP利率','利率'].includes(label))return profitPercent;
 if(['SPU','SKU','_归档SPU','_配置键','_版本','_链接键'].includes(label))return idStyle;
 if(label==='简称')return shortName;
 if(label==='序')return bold;
 if(label==='售价')return sale;
 if(label==='到手价')return arrival;
 if(label==='满减')return discount;
 if(['核算利润','ERP利润','含税成本','ERP成本','费率成本','息费'].includes(label))return wholeAmount;
 return label==='_特价差额'?money:plain;
}
function mainExtras(count,term,status,total){
 let xml='<autoFilter ref="A2:'+column(total-1)+count+'"/><mergeCells count="1"><mergeCell ref="G1:L1"/></mergeCells>';
 if(count===2)return xml;
 const condition=(area,id,expr)=>'<conditionalFormatting sqref="'+area+'"><cfRule type="expression" dxfId="'+id+'" priority="'+(id+1)+'"><formula>'+escapeXml(expr)+'</formula></cfRule></conditionalFormatting>';
 xml+=condition('I3:J'+count,0,'$'+status+'3="亏损预警"')+condition('C3:C'+count,1,'C3="INTEL"')+condition('C3:C'+count,2,'C3="AMD"');
 return xml+'<dataValidations count="1"><dataValidation type="list" showErrorMessage="1" errorTitle="分期无效" error="请选择 0、6、12 或 24。" sqref="'+term+'3:'+term+count+'"><formula1>"0,6,12,24"</formula1></dataValidation></dataValidations>';
}

/** 根据单店已保存的成本投影生成独立 XLSX；传入的 pending 只覆盖尚待处理的 Excel 原始单元格。 */
export function buildLiteWorkbookModel({preserved=new Map(),plan=false,minSlots=14,shopId,configs,settings={},costs=[],sources=[],addonSources=sources,documents,publishedAddons,mode='local',deployment,pending=new Map(),direction='工作台 → 表格',summary='同步已保存配置'}){
 if(!['intel','gigabyte','jonsbo'].includes(shopId))throw Error('请选择单个店铺。');
 if(mode==='nas'&&!deployment)throw Error('缺少服务端部署标识，请重新读取工作台。');
 const live=restoreConfigOrder(configs.filter(c=>(c.shopId||'intel')===shopId&&!c.archived&&!c.deletedAt&&!isLegacyTemplateConfig(c)));
 const groups=productGroups(live),catalog=buildCatalog(live,sources,costs);
 const keyCounts=new Map();
 for(const {id} of groups){const key=id.toUpperCase();keyCounts.set(key,(keyCounts.get(key)??0)+1);}
 const stockIndex=new Map();
 for(const c of costs){if(!stockIndex.has(c.goodsId))stockIndex.set(c.goodsId,[]);stockIndex.get(c.goodsId).push(c);}
 const extra=minSlots>=16||live.some(c=>bomParts(c).some(p=>slots.slice(14).includes(p.slot)));
 const slotNames=slots.slice(0,extra?16:14),layouts=new Map(),allSlots=new Set(slotNames);
 for(const c of live){
  const layout=layoutParts(c,slotNames);layouts.set(c.id,layout);
  for(const s of layout.keys())allSlots.add(s);
 }
 // 保留旧草稿独有的槽位，避免补写正式配置时收回仍有值的 BOM 列。
 for(const {headers} of preserved.values()){
  for(let i=left.length;i<headers.indexOf('含税成本');i+=3)allSlots.add(headers[i+1]);
 }
 const partHeaders=[...allSlots].flatMap(s=>[s+'_id',s,s+'_数量']);
 const headers=[...left,...partHeaders,...right,...addonHeaders,...meta],tail=left.length+partHeaders.length;
 const addonsStart=tail+right.length,metaStart=addonsStart+addonHeaders.length;
 const widths=[...leftWidths,...[...allSlots].flatMap(()=>[12,28,9]),...rightWidths,11,64,54,...meta.map(()=>16)];
 // 主表顶部的“机箱”和 BOM 的“机箱”同名；这里只对左侧和核算列建索引。
 const address=new Map(headers.flatMap((key,i)=>i<12||i>=tail?[[key,column(i)]]:[]));
 const headStyles=headers.map((k,i)=>headerStyle(i,k,tail,metaStart)),dataStyles=headers.map((k,i)=>i>addonsStart&&i<metaStart?text:dataStyle(i,k,tail));
 const bar=Array(metaStart).fill(null);bar[5]=shopById(shopId).name+' · 轻量维护表';bar[6]='点 [+] 展开配件 · 改价请修改「到手价」 · 可同步到手价、运营费率、分期、SPU、SKU（编号请按文本粘贴）· 状态列旁点 [+] 展开加购';
 const rows=[row(1,bar,bar.map((_,i)=>i===5?title:tool),27),row(2,headers,headStyles,29)],baselines=[];
 const details=[row(1,['数量','含税基准','ERP有效单价','独享含税单价','含税基准小计','ERP小计','可销库存','ERP回退','配置键','槽位','商品ID','输出源ID','配件名称','覆盖差额'])];
 const addonDetails=[row(1,addonDetailColumns.map(([label])=>label),addonDetailColumns.map(()=>header))];
 const addonStyles=addonDetailColumns.map(([, ,type])=>type==='text'?text:type==='money'?money:plain);
 const packs=Array.isArray(settings.addonPacks)?settings.addonPacks:[];
 const projectAddons=createLiteMaintenanceAddonProjection(shopId,addonSources.filter(source=>!source.deletedAt),packs);
 const last=2+live.length+Math.max(0,groups.length-1);
 const entire=key=>'$'+address.get(key)+'$3:$'+address.get(key)+'$'+(plan?'{last}':last);
 let seq=0;
 for(const [index,group] of groups.entries()){
  if(index){const sep=Array(metaStart).fill(null);sep[1]=sep[5]=group.name;rows.push(row(rows.length+1,sep,sep.map(()=>headerStyles['A6A6A6']),19));}
  for(const c of group.configs){
   const n=rows.length+1,first=details.length+1;
   const old=preserved.get(c.id);
   if(old){
    // 使用同一原表的受控值，按新行号重建公式，禁止把来源文本当成公式。
    for(const cells of old.costs){
     const d=details.length+1,values=[...cells];
     const computed=detailValues(c,{slot:cells[9],goodsId:cells[10],qty:cells[0]},d,new Map());
     for(const i of [4,5,13])values[i]=computed[i];
     details.push(row(d,values));
    }
    for(const cells of old.addons)addonDetails.push(row(addonDetails.length+1,cells,addonStyles));
    const values=headers.map((key,i)=>old.values[i<left.length?i:old.headers.indexOf(key,left.length)]);
    const raw=values[headers.indexOf('_基线摘要')],base=decodeLiteBaseline(raw,schemaV3);
    if(base.key!==c.id||base.link!==liteProductKey(c))throw Error('草稿原行身份不符。');
    baselines.push(raw);
    const computed=formulas(k=>address.get(k)+(plan?'{row}':n),first,details.length,entire('_链接键'),entire('分期'),true);
    for(const [key,value] of Object.entries(computed))values[headers.indexOf(key)]=value;
    rows.push({...row(n,values,dataStyles,19.5),linkName:group.name});
    seq++;continue;
   }
   for(const part of bomParts(c)){const d=details.length+1;details.push(row(d,detailValues(c,part,d,catalog.byId)));}
   const keep=pending.get(c.id),base=exportBaseline(keep,c,mode),raw=JSON.stringify(base);
   baselines.push(raw);
   const cells=editableCells(base,keep);
   const actual=layouts.get(c.id),cpu=actual.get('CPU')?.name || '';
   const exactLink=base.link.replace(/[~?*]/g,'xx').length>=254||keyCounts.get(base.link.toUpperCase())>1;
   const main={...cells,...formulas(k=>address.get(k)+(plan?'{row}':n),first,details.length,entire('_链接键'),entire('分期'),exactLink),
    '序':++seq,'机箱':actual.get('机箱')?.name,'可销':configurationStock(c,stockIndex).stockAvailable,
    '平台':cpu?(/AMD|锐龙|RYZEN/i.test(cpu)?'AMD':'INTEL'):'',
    '简称':c.shortName||c.name,'_配置键':base.key,'_链接键':base.link,'_版本':base.version,'_基线摘要':raw};
   // 加购与销售接口按已保存原文投影，不读取 Excel 待同步单元格或工作台派生的展示文案。
   const saved=documents?.get(c.id)??c,additions=publishedAddons?.get(c.id)??projectAddons(saved);
   appendAddonDetails(addonDetails,saved,additions,addonStyles);
   const values=[...left.map(k=>main[k]),...[...allSlots].flatMap(s=>{const p=actual.get(s);return [p?.gid||null,p?.name,p?.qty];}),...right.map(k=>main[k]),...addonMainCells(additions),...meta.map(k=>main[k])];
   rows.push({...row(n,values,dataStyles,19.5),linkName:group.name});
  }
 }
 const removed=[...pending].filter(([key])=>!layouts.has(key));
 if(removed.length){
  const sep=Array(metaStart).fill(null);sep[1]=sep[5]='已归档／待核对';
  rows.push(row(rows.length+1,sep,sep.map(()=>headerStyles['A6A6A6']),19));
  for(const [key,keep] of removed){
   const base=exportBaseline(keep,null,mode),raw=JSON.stringify(base);
   if(base.key!==key||base.shopId!==shopId)throw Error('待核对行与原表店铺或配置键不一致。');
   baselines.push(raw);
   const cells=editableCells(base,keep);
   const values={...cells,'SPU':null,'_归档SPU':cells.SPU,'简称':keep.name||key,'状态':'版本冲突',
    '_配置键':key,'_链接键':base.link,'_版本':base.version,'_基线摘要':raw};
   // SPU 和 BOM 留空，大象导入会忽略此行；工作台用隐藏键继续保留原始编辑。
   rows.push(row(rows.length+1,headers.map((h,i)=>i>=12&&i<tail?null:values[h]),dataStyles));
  }
 }
 // 汇总按钮在左侧，配件组和加购组各有独立的可见汇总列。
 const options=headers.map((_,i)=>i>=metaStart?'hidden="1"':i>=12&&i<tail||i>=addonsStart?'hidden="1" outlineLevel="1"':
  i===11||i===addonsStart-1?'collapsed="1"':'');
 const view='<pane xSplit="6" ySplit="2" topLeftCell="G3" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="G3" sqref="G3"/>';
 const stamp=new Date().toISOString();
 const instructions=[['同步时间',stamp],['同步方向',direction],['记录摘要',summary],['已保存配置数',seq],
  ['工作台 → 表格','成本明细按实际 BOM 逐行核算，每条配置的独享含税价只影响本行。'],
  ['表格 → 工作台','改价请修改「到手价」（售价由公式自动计算，勿直接改售价）。也可同步运营费率、分期、SPU 和 SKU。运营费率输入百分数，例如 4.00%。SPU / SKU 请按文本粘贴完整编号，保留前导零；支持 1–30 位数字，清空单元格表示清除编号。'],
  ['销售加购','在主表「状态」列旁点击 [+] 展开加购摘要。「加购明细」记录同销售接口的可兑现加购项和加购包，供销售数据源读取，表内修改不会回写。长 JSON 按配置键、类型和加购标识归组，依片段序号连接 json_fragment 再解析。'],
  ['原地更新','同步前请先关闭已打开的维护表。自定义列请加在主表最右侧，同步保留自定义格式、右侧扩展列和额外工作表。'],
  ['自动备份','覆盖前备份至工作台 data/lite-maintenance-backups/，每份绑定表保留最近三份。']];
 const sheets=[
  {name:shopId==='jonsbo'?'抖音 综合表':'综合表',xml:sheet(rows,widths,{options,view,after:mainExtras(rows.length,address.get('分期'),address.get('状态'),headers.length)})},
  {name:'配件成本库',xml:catalog.xml},{name:'店铺参数',xml:parameterSheet(shopId,settings,baselines,stamp,deployment||'local')},
  {name:'成本明细',hidden:true,xml:sheet(details,[9,14,14,14,14,14,12,10,28,12,16,20,36,14])},
  {name:'同步记录与使用说明',xml:sheet(tableRows(['项目','说明'],instructions),[24,100])},
  {name:'加购明细',xml:sheet(addonDetails,addonDetailColumns.map(([,width])=>width),{
   after:'<autoFilter ref="A1:'+column(addonDetailColumns.length-1)+addonDetails.length+'"/>'
  })},
  {name:'禁止编辑',hidden:true,xml:matchingSettingsSheet(shopId,settings)}
 ];
 return {sheets,shopId,deployment:deployment||'local',syncTime:stamp,direction,summary,bomSlots:[...allSlots]};
}

export async function buildLiteWorkbook(options){
 const {sheets}=buildLiteWorkbookModel(options);
 return new Uint8Array(await packageSheets(sheets.map(s=>({...s,xml:sheetXml(s.xml)}))).arrayBuffer());
}

// 同一个投影分别生成 XML 与原始 COM 单元格。编号与看似公式的文本不走 Excel 的自动类型推断。
function planCell(value){
 if(value==null)return {t:'empty'};
 if(typeof value==='number'&&Number.isFinite(value))return {t:'num',v:value};
 if(typeof value==='boolean')return {t:'bool',v:value};
 if(typeof value==='object'&&Object.hasOwn(value,'expr'))return {t:'formula',v:value.expr};
 return {t:'str',v:String(value)};
}
export async function buildLiteWorkbookPlan(options){
 const {sheets,bomSlots,...info}=buildLiteWorkbookModel({...options,plan:true});
 const [main,catalogSheet,settingsSheet,costDetailsSheet,instructionsSheet,addonDetailsSheet,matchingSettings]=sheets.map(({name,xml})=>({
  name,widths:xml.widths,rows:xml.rows.map(({values})=>values.map(planCell))
 }));
 const linkNames=sheets[0].xml.rows.map(r=>r.linkName||'');
 const model={protocolVersion:1,schema:schemaV3,...info,shopName:shopById(info.shopId).name,
  mainSheet:{...main,bomSlots,linkNames},catalogSheet,settingsSheet,costDetailsSheet,instructionsSheet,addonDetailsSheet,matchingSettings};
 const bytes=encoder.encode(JSON.stringify(model));
 if(bytes.length>128*1024*1024)throw Error('维护表写入计划超过 128 MiB，请缩小本次同步范围。');
 const stream=new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
 return new Uint8Array(await new Response(stream).arrayBuffer());
}
