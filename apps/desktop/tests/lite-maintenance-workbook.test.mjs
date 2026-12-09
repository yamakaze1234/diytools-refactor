import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir, homedir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildLiteWorkbook,liteConfigVersion,liteWorkbookBaseline,decodeLiteBaseline} from '../public/workbench/lite-maintenance-workbook.js';
import {priceProfitRow,priceTail99,flagsFor} from '../public/workbench/price-profit-model.js';
import {overviewTableTotals} from '../public/workbench/overview-table-model.js';
import {productInstallment} from '../public/workbench/pricing.js';
import {configurationStock} from '../public/workbench/inventory-check-data.js';
import {shopById} from '../public/workbench/shops.js';
import {slots} from '../public/workbench/core.js';

const shops=['intel','gigabyte','jonsbo'];
const robotSettings={
 intel:{shopId:'76',extras:['29369','131060','7031','56020','50681']},
 gigabyte:{shopId:'32',extras:['29369','131060','7031','56020','186552','46383']},
 jonsbo:{shopId:'33',extras:['29369','131060','7031']},
};
const root=fileURLToPath(new URL('../../../',import.meta.url));
const python=process.env.DIY_LITE_PYTHON||path.join(root,'services/erp-worker/.venv/Scripts/python.exe');
const elephant=process.env.DIY_LITE_ELEPHANT||path.join(homedir(),'Desktop/data/代码/大象计算器.py');
const ps=path.join(root,'apps/desktop/src-tauri/src/lite_maintenance_excel.ps1');
const outlineProbe=fileURLToPath(new URL('fixtures/lite_maintenance_outline.ps1',import.meta.url));
const verify=fileURLToPath(new URL('fixtures/lite_maintenance_acceptance.py',import.meta.url));

function fixture(shopId){
 const settings={coupon:400,pricingRule:{fee6:3.805,fee12:6.125,fee24:26},
  profitAlert:{bases:['tax','erp'],taxProfit:{mode:'rate',loss:0,target:5},erpProfit:{mode:'amount',loss:0,target:100}}};
 const costs=[{goodsId:'47538',name:'实际 Intel CPU',tax:500.05,erp:480.13,stockAvailable:19,stockIncomingAvailable:2},
  {goodsId:'201',name:'实际内存',tax:35.15,erp:null,stockAvailable:16,stockIncomingAvailable:5},
  {goodsId:'202',name:'扩展内存',tax:20.14,erp:0,stockAvailable:25,stockIncomingAvailable:6},
  {goodsId:'203',name:'成本库专有',tax:17.21,erp:null,stockAvailable:null,stockIncomingAvailable:7}];
 const sources=costs.map(c=>({...c,sourceId:'src-'+c.goodsId}));
 const cpu={...sources[0],slot:'CPU',qty:1};
 const special={slot:'显卡',name:'不含显卡',goodsId:'',specialComponent:true,qty:1,tax:999,erp:999};
 const bundledCooler={...special,slot:'散热',name:'预装水冷说明'};
 const legacyGpu={slot:'显卡',name:'全新Intel ARC Xe核显 支持8K 60HZ视频输出',goodsId:'0',qty:1,tax:0,erp:0};
 const display={slot:'显卡',goodsId:'999999',name:'展示图专用配件',qty:1,tax:99999,erp:99999};
 const raw=[
  [[cpu,special,bundledCooler],799.99,4,0,1],
  [[{...cpu,taxOverride:{goodsId:cpu.goodsId,base:600,value:490.03},qty:2},legacyGpu],899.99,4.1234,0,1],
  [[{...sources[1],slot:'内存',qty:'2'},{...sources[1],slot:'内存',qty:3},{...sources[2],slot:'内存',qty:1}],1155.55,0,6,2],
  [[{...sources[1],slot:'硬盘',taxOverride:{goodsId:'201',value:5.79,base:35.15},qty:2}],450.99,4.01,12,3],
  [[{...cpu,tax:'123.455',goodsId:'',erp:null}],450.95,30,24,4],
  [[],800,4,0,5],
  [[special],0,4,0,6],
  [[cpu],null,4,0,7],
  [[{...cpu,qty:'1.5'}],900,4,0,8],
  [[{...cpu,goodsId:'233',tax:null,erp:null}],900,4,0,8],
  [[cpu],999,4,0,9], [[cpu],999,4,6,9],
  [[{...cpu,tax:71.21,erp:0}],855,0,24,10],
 ];
 if(shopId==='jonsbo')raw[2][0].push({...cpu,slot:'配件6',qty:2},{...sources[2],slot:'配件7',qty:1});
 const configs=raw.map(([parts,price,rate,term,g],i)=>({id:'config-'+i,shopId,productId:'link-'+g,product:'链接 '+g,
  name:'配置'+(i+1),workspaceOrder:i,spu:(g===2?'0000123456789012':'3797123456789012')+String(g).padStart(3,'0'),
  skuId:(i===2?'0000765432109876':'3300765432109876')+String(i).padStart(3,'0'),
  shortName:i===4?'=原样文本_x0041_':'实际配置 '+i,
  nasVersion:'7',parts:[display],actualParts:parts,price,overviewFeeRate:rate,installment:term}));
 configs[4].productId='legacy:'+'链接'.repeat(130);
 configs[6].productId='LINK-2';
 const upgrade={sourceId:'new-cpu',slot:'CPU',shopId,goodsId:'1012345678901234567',name:'可售升级处理器'};
 sources.push(upgrade);
 configs[0].parts=[cpu,display];
 configs[0].addons=[{sourceId:cpu.sourceId,text:'【+299.5元升级处理器】',goodsId:upgrade.goodsId,qty:1,priceCents:29950}];
 settings.addonPacks=[{id:'cpu-pack',productId:'link-1',name:'处理器包',mode:'parts',priceCents:32000,
  copyMode:'preset',preset:'parts',customCopy:'',presetEdits:{},rules:[{kind:'replace',originalGoodsId:cpu.goodsId,slot:'CPU',
   sourceId:upgrade.sourceId,targetGoodsId:upgrade.goodsId,qtyMode:'match'}]}];
 configs.push({...configs[0],id:'archived',deletedAt:'2026-01-01'});
 const orphan={...configs[0],id:'removed',productId:'removed-link'};
 const pending=new Map([['removed',{name:'已归档改价',baseline:liteWorkbookBaseline(orphan,'nas'),cells:{price:888.88,spu:'0100000000012345678'}}]]);
 return {shopId,mode:'nas',deployment:'synthetic-desktop',configs,settings,costs,sources,pending};
}
// 读取既有 zip.js 的无压缩成员，合成单测无需 Excel 和第三方库。
function xmlEntries(bytes){
 const result={},b=Buffer.from(bytes);
 for(let p=0;b.readUInt32LE(p)===0x04034b50;){
  const size=b.readUInt32LE(p+18),name=b.readUInt16LE(p+26),extra=b.readUInt16LE(p+28),start=p+30+name+extra;
  result[b.subarray(p+30,p+30+name).toString()]=b.subarray(start,start+size).toString();p=start+size;
 }
 return result;
}
test('三店轻量表只使用实际 BOM，保留空 BOM、文本货号、排序和兼容表头',async()=>{
 for(const shopId of shops){
  const data=fixture(shopId),base=liteWorkbookBaseline(data.configs[0],'nas');
  assert.deepEqual(decodeLiteBaseline(JSON.stringify(base)),base);
  assert.equal(liteConfigVersion({b:1,a:2},'local'),liteConfigVersion({a:2,b:1},'local'));
  assert.notEqual(liteConfigVersion({a:1},'local'),liteConfigVersion({a:2},'local'));
  const files=xmlEntries(await buildLiteWorkbook(data)),ws=files['xl/worksheets/sheet1.xml'];
  assert.match(files['xl/worksheets/sheet5.xml'],/工作台 data\/lite-maintenance-backups\//);
  assert.doesNotMatch(files['xl/worksheets/sheet5.xml'],/本表同目录|_backup/);
  assert.match(files['xl/workbook.xml'],/name="成本明细"[^>]+state="hidden"/);
  assert.match(files['xl/workbook.xml'],/name="禁止编辑"[^>]+state="hidden"/);
  assert.ok(ws.includes('topLeftCell="G3"')&&ws.includes('hidden="1" outlineLevel="1"'));
  assert.ok(ws.includes('3797123456789012001')&&ws.includes('实际 Intel CPU'));
  assert.doesNotMatch(Object.values(files).join(''),/999999<|展示图专用配件|>archived<|XLOOKUP\(|LET\(/);
  assert.doesNotMatch(ws,/不含显卡|预装水冷说明|ARC Xe核显/);
  assert.match(files['xl/worksheets/sheet4.xml'],/预装水冷说明/);
  assert.equal(ws.includes('>配件6_id<'),shopId==='jonsbo');
  const legacy={...data.configs[0],id:'legacy',parts:[{slot:'CPU',name:'历史配置实际配件',qty:1,tax:0,erp:0}]};
  delete legacy.actualParts;
  const legacyXml=xmlEntries(await buildLiteWorkbook({...data,configs:[legacy]}))['xl/worksheets/sheet1.xml'];
  assert.match(legacyXml,/历史配置实际配件/);
 }
});

test('机器人单元格由店铺设置生成，长 ERP 货号按文本保存，清空附加件不回退默认值',async()=>{
 const data=fixture('intel');
 const supplied=[{goodsId:'1012345678901234567',qty:2,name:'合成附加件'}];
 const render=async extras=>xmlEntries(await buildLiteWorkbook({
  ...data,settings:{...data.settings,erpShopId:'76',erpDefaultExtras:extras}
 }))['xl/worksheets/sheet7.xml'];
 const configured=await render(supplied);
 assert.match(configured,/<c r="G2"[^>]*>.*?>76<\/t>/);
 assert.match(configured,/<c r="A4"[^>]*\/>/);
 assert.match(configured,/<c r="I6"[^>]*>.*?\{&quot;goods_id&quot;:&quot;1012345678901234567&quot;,&quot;n&quot;:2\}/);
 assert.doesNotMatch(configured,/r="G(?:2[6-9]|3[0-5])"/);
 assert.match(await render([]),/<c r="I6"[^>]*\/>/);
 const invalidGpu={slot:'显卡',name:'未绑定 ERP 的 RTX 5070',goodsId:'',qty:1};
 const legacy={...data.configs[0],actualParts:[...data.configs[0].actualParts,invalidGpu]};
 const files=xmlEntries(await buildLiteWorkbook({...data,configs:[legacy]}));
 assert.match(files['xl/worksheets/sheet1.xml'],/未绑定 ERP 的 RTX 5070/);
});

const unavailable=process.platform!=='win32'||!existsSync(python)||!existsSync(elephant);
test('三店主表按列显示价格、成本、利润与百分比，调价提示指向到手价',async()=>{
 const integerPrice=String.raw`0_);[Red]\(0\)`;
 const wholeAmount=String.raw`0_ ;[Red]\-0\ `;
 // 从表头定位真实数据格，再解析它引用的 xf，防止格式已声明却套在错误列上。
 const expected={
  '售价':[integerPrice,2],'到手价':[integerPrice,4],'满减':[integerPrice,0],
  '核算利润':[wholeAmount,0],'ERP利润':[wholeAmount,0],
  '含税成本':[wholeAmount,0],'ERP成本':[wholeAmount,0],'费率成本':[wholeAmount,0],'息费':[wholeAmount,0],
  '利率':[10,0],'ERP利率':[10,0],'运营费率':['0.00##%',0],'息点':['0.00##%',0],
  '_特价差额':['#,##0.00;[Red]-#,##0.00',0],'SPU':[49,6],'SKU':[49,6],'_归档SPU':[49,6]
 };
 for(const shopId of shops){
  const files=xmlEntries(await buildLiteWorkbook(fixture(shopId)));
  const ws=files['xl/worksheets/sheet1.xml'],styles=files['xl/styles.xml'];
  assert.match(ws,/<col min="2" max="2" width="31\.625"/);
  assert.match(ws,/<mergeCell ref="G1:L1"\/>/);
  assert.match(ws,/<c r="G1"[^>]*><is><t[^>]*>点 \[\+\] 展开配件 · 改价请修改「到手价」[^<]*运营费率、分期、SPU、SKU[^<]*文本粘贴/);
  assert.match(files['xl/worksheets/sheet5.xml'],/改价请修改「到手价」[^<]*SPU \/ SKU 请按文本粘贴完整编号/);
  const formats=new Map([...styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]*)"\/>/g)].map(([,id,code])=>[Number(id),code]));
  assert.equal(formats.size,Number(styles.match(/<numFmts count="(\d+)"/)[1]));
  assert.ok(!formats.has(10),'两位利率百分比使用 Excel 内建格式');
  const xfs=styles.match(/<cellXfs[^>]*>(.*?)<\/cellXfs>/)[1];
  const styleFormats=[...xfs.matchAll(/<xf numFmtId="(\d+)" fontId="(\d+)"/g)].map(([,id,font])=>[formats.get(Number(id))??Number(id),Number(font)]);
  const columns=new Map([...ws.matchAll(/<c r="([A-Z]+)2"[^>]*><is><t[^>]*>([^<]*)<\/t>/g)].map(([,col,label])=>[label,col]));
  const dataStyles=new Map([...ws.matchAll(/<c r="([A-Z]+)3" s="(\d+)"/g)].map(([,col,id])=>[col,styleFormats[Number(id)]]));
  for(const [label,wanted] of Object.entries(expected))assert.deepEqual(dataStyles.get(columns.get(label)),wanted,shopId+' '+label);
 }
});
test('v3 五字段基线与旧表三字段严格区分；升级待留内容并继续拒绝非文本编号',async()=>{
 const data=fixture('intel'),config=data.configs[0],base=liteWorkbookBaseline(config,'nas');
 const {price,overviewFeeRate,installment}=base.fields,old={...base,fields:{price,overviewFeeRate,installment}};
 for(const schema of ['lite-maintenance-v1','workbench-lite-maintenance-v2']){
  assert.deepEqual(decodeLiteBaseline(old,schema),old);
  assert.throws(()=>decodeLiteBaseline(base,schema),/基线/);
 }
 assert.throws(()=>decodeLiteBaseline(old,'workbench-lite-maintenance-v3'),/基线/);
 // 历史文本只作为基线使用。工作台核对的是变更后的编号，旧编号不会阻止无关的调价。
 for(const historic of ['1E19','００１','1'.repeat(31)]){
  assert.equal(decodeLiteBaseline(liteWorkbookBaseline({...config,spu:historic},'nas')).fields.spu,historic);
 }
 for(const invalid of [1234,null,undefined]){
  assert.throws(()=>decodeLiteBaseline({...base,fields:{...base.fields,spu:invalid}}),/基线/);
 }
 const pending=new Map([[config.id,{baseline:old,cells:{price:1234}}]]);
 let files=xmlEntries(await buildLiteWorkbook({...data,configs:[config],pending}));
 const xml=files['xl/worksheets/sheet1.xml'];
 assert.ok(files['xl/worksheets/sheet3.xml'].includes('workbench-lite-maintenance-v3'));
 assert.match(xml,/<c r="D3"[^>]*t="inlineStr"[^>]*>.*?>3797123456789012001</);
 assert.match(xml,/<c r="H3"[^>]*><v>1234<\/v>/);
 assert.ok(xml.includes('&quot;skuId&quot;:&quot;'+config.skuId+'&quot;'));
 pending.set(config.id,{baseline:base,cells:{spu:'0123',skuId:null},cellTypes:{spu:'nontext',skuId:'nontext'}});
 files=xmlEntries(await buildLiteWorkbook({...data,configs:[config],pending}));
 const retained=files['xl/worksheets/sheet1.xml'];
 assert.match(retained,/<c r="D3"[^>]*><f>&quot;0123&quot;<\/f>/);
 assert.match(retained,/<c r="E3"[^>]*><f>&quot;&quot;<\/f>/);
});
test('独立 Excel 重算三店 XLSB 后逐行对账，并执行大象原版默认五条规则及配置导入',
 {skip:unavailable&&!process.env.DIY_LITE_REQUIRE_EXCEL?'需要本机 Excel、ERP 测试 Python 和大象原版源码':false,timeout:180000},async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'workbench-lite-excel-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 for(const shopId of shops){
  const snapshot=fixture(shopId),live=snapshot.configs.filter(c=>!c.deletedAt);
  const xlsx=path.join(dir,shopId+'.xlsx'),xlsb=path.join(dir,shopById(shopId).name+'--轻量维护表.xlsb');
  await writeFile(xlsx,await buildLiteWorkbook(snapshot));
  const res=JSON.parse(execFileSync('pwsh.exe',['-NoProfile','-STA','-NonInteractive','-File',ps,'-Mode','publish','-Source',xlsx,'-Destination',xlsb,'-Shop',shopId],{encoding:'utf8',windowsHide:true,timeout:90000}));
  assert.ok(res.excelPid>0);
  const outline=JSON.parse(execFileSync('pwsh.exe',['-NoProfile','-STA','-NonInteractive','-File',outlineProbe,'-Path',xlsb,'-Shop',shopId],{encoding:'utf8',windowsHide:true,timeout:30000}));
  assert.deepEqual(outline,{outlineGroups:2,independent:true,sku:live[0].skuId,goodsId:'1012345678901234567'});
  const read=JSON.parse(execFileSync('pwsh.exe',['-NoProfile','-STA','-NonInteractive','-File',ps,'-Mode','read','-Source',xlsb,'-Shop',shopId],{encoding:'utf8',windowsHide:true,timeout:90000}));
  assert.equal(read.deployment,snapshot.deployment);
  assert.equal(read.schema,'workbench-lite-maintenance-v3');
  assert.equal(read.rows.length,live.length+1);
  for(const r of read.rows){
   assert.equal(decodeLiteBaseline(r.baseline).key,r.key);
   const config=live.find(c=>c.id===r.key);
   assert.equal(r.spu,config?.spu??'0100000000012345678');
   assert.equal(r.sku,config?.skuId??live[0].skuId);
   assert.equal(r.spuIsText,true);assert.equal(r.skuIsText,true);
   assert.equal(r.feeIsPercent,true,'运营费率单元格格式 '+r.key+'，Excel 原值 '+r.overviewFeeRate);
  }
  assert.equal(read.rows.at(-1).price,888.88);
  const expected=live.map(c=>{
   const settings={...snapshot.settings,linkInstallment:productInstallment(live.filter(o=>o.productId===c.productId))};
   const model=priceProfitRow(c,settings),m=model.metrics,totals=overviewTableTotals(c,m,model.quote),f=flagsFor(model);
   return {key:c.id,spu:c.spu,skuId:c.skuId,metrics:{'售价':model.quote.listPrice,'含税成本':m.tax,'ERP成本':m.erp,'费率成本':totals.fee,
    '息费':totals.interest,'核算利润':totals.taxProfit,'ERP利润':totals.erpProfit,'保本99价':priceTail99(model),
    '状态':f.missing?'资料缺失':f.loss?'亏损预警':f.fallback?'ERP代入':f.target?'低于目标':'正常',
    '可销':configurationStock(c,snapshot.costs).stockAvailable}};
  });
  const spec=path.join(dir,shopId+'.json');
  await writeFile(spec,JSON.stringify({shopId,expected,robot:robotSettings[shopId],slots:slots.slice(0,shopId==='jonsbo'?16:14)}));
  const actual=JSON.parse(execFileSync(python,['-X','utf8',verify,xlsb,xlsx,spec,elephant],{encoding:'utf8',windowsHide:true}));
  assert.deepEqual(actual,{shopId,configs:live.length,formulasWithErrors:0,metrics:live.length*10,rules:5,importedIds:live.length*2});
  t.diagnostic([shopId,live.length+' 配置',actual.metrics+' 项对账','0 公式错误','5 条原版规则通过',actual.importedIds+' 个19位编号逐字一致'].join(' · '));
 }
});
