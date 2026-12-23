import test from 'node:test';
import assert from 'node:assert/strict';
import {createLiteSession,liteSheetEdits,liteSyncSummary} from '../public/workbench/lite-maintenance-sync.js';
import {liteWorkbookBaseline,liteConfigVersion} from '../public/workbench/lite-maintenance-workbook.js';

// 用实际导出的 XLSX 可编辑单元格模拟 COM 的 Value2 回读，避免只验证内存里的 pending。
function rowsFromWorkbook(bytes) {
 const buffer = Buffer.from(bytes);
 let xml;
 for (let off=0; buffer.readUInt32LE(off) === 0x04034b50;) {
  const size = buffer.readUInt32LE(off+18), nameSize = buffer.readUInt16LE(off+26), extra = buffer.readUInt16LE(off+28);
  const name = buffer.toString('utf8',off+30,off+30+nameSize), start = off+30+nameSize+extra;
  if (name === 'xl/worksheets/sheet1.xml') { xml = buffer.toString('utf8',start,start+size); break; }
  off = start+size;
 }
 assert.ok(xml, '主工作表应随 XLSX 分发');
 const records = [], keys = new Map();
 for (const match of xml.matchAll(/<row r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
  const index = Number(match[1]), row = {};
  for (const cell of match[2].matchAll(/<c r="([A-Z]+)\d+"[^>]*?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
   const content = cell[2] || '', text = content.match(/<t[^>]*>(.*?)<\/t>/s)?.[1];
   const numeric = content.match(/<v>(.*?)<\/v>/)?.[1];
   const value = text === undefined ? numeric === undefined ? null : Number(numeric) :
    text.replace(/&quot;/g,'"').replace(/&gt;/g,'>').replace(/&lt;/g,'<').replace(/&amp;/g,'&');
   if (index === 2) keys.set(cell[1],value); else row[keys.get(cell[1])] = value;
  }
  if (row._配置键) records.push({row:index,key:row._配置键,link:row._链接键,version:row._版本,baseline:row._基线摘要,
   name:row.简称,price:row.到手价,overviewFeeRate:row.运营费率,installment:row.分期,feeIsPercent:true,
   cpu:row.CPU,cpuId:row.CPU_id,
   spu:row.SPU??row._归档SPU??'',sku:row.SKU??'',spuIsText:row.SPU==null||typeof row.SPU==='string',skuIsText:row.SKU==null||typeof row.SKU==='string'});
 }
 return records;
}

function config(id, extras={}) {
 const actualParts = [{slot:'CPU',goodsId:'101',name:'合成 CPU',tax:100,erp:90,qty:1}];
 return {id,shopId:'intel',productId:'one',product:'合成链接',name:'合成配置 '+id,price:1000,overviewFeeRate:4,
  installment:0,parts:[],actualParts,nasVersion:1,...extras};
}

function fixture(configs, mode='nas') {
 const deployment=mode==='local'?'local':'test-deployment';
 const path='TEST.xlsb', sheet={path,deployment,fingerprint:'hash-1',rows:configs.map((c,i) => {
  const base = liteWorkbookBaseline(c,mode);
  return {row:i+3,key:c.id,link:base.link,version:base.version,baseline:JSON.stringify(base),name:c.name,
   ...base.fields,sku:base.fields.skuId,spuIsText:true,skuIsText:true,overviewFeeRate:base.fields.overviewFeeRate/100,feeIsPercent:true};
 })};
 const model = {sheet,configs,deployment,drafts:false,patches:[],publications:[],settings:{coupon:100},reject:new Set(),actions:[]};
 const status = () => ({shop:'intel',path,exists:true,lastSync:null,backupDir:null,backups:[]});
 const api = {
  hasDrafts:async () => model.drafts,
  loadSnapshot:async () => structuredClone({shopId:'intel',configs:model.configs,mode,deployment:model.deployment,settings:model.settings,sources:[],costs:[],
   pendingImageFreezes:model.pendingImageFreezes}),
  invoke:async (cmd,args) => {
   assert.equal(args.shop,'intel');
   model.actions.push(cmd.replace('lite_maintenance_',''));
   if (cmd.endsWith('status')) return status();
   if (cmd.endsWith('read')) { assert.equal(args.expectedPath,path); return structuredClone(sheet); }
   if (cmd.endsWith('verify')) {
    if(args.expectedPath!==sheet.path||args.expectedFingerprint!==sheet.fingerprint)throw Error('绑定路径或表格已变化，请重新读取调价。');
    return true;
   }
   assert.ok(cmd.endsWith('publish'));
   assert.equal(args.expectedPath,path); assert.equal(args.expectedFingerprint,sheet.fingerprint);
   model.publications.push(args);
   if (model.publishError) throw Error(model.publishError);
   sheet.rows = rowsFromWorkbook(Buffer.from(args.bytesBase64,'base64')); sheet.fingerprint += '-new';
   return {...status(),fingerprint:sheet.fingerprint,verifiedSheet:structuredClone(sheet)};
  },
  applyChanges:async (shop,patches) => {
   const applied=[],conflicts=[];
   for (const patch of patches) {
    const c=model.configs.find(c=>c.id===patch.id);
    if (model.reject.has(c.id)) { conflicts.push({id:c.id,reason:'并发修改'}); continue; }
    assert.equal(String(patch.version),String(liteConfigVersion(c,mode)));
    model.patches.push(patch); Object.assign(c,patch.fields); c.nasVersion++;
    applied.push({id:c.id,version:liteConfigVersion(c,mode)});
   }
   return {applied,conflicts};
  }
 };
 return {model,api,session:createLiteSession(api,'intel')};
}

test('销售发布、普通拉表和调价写回后刷新共用绑定，余下 22 条按旧 BOM 和旧价输出',async()=>{
 const before=Array.from({length:30},(_,i)=>config('config-'+i,{productId:'link-'+i,price:7099,spu:'300'+i,skuId:'400'+i}));
 const {model,session}=fixture(before);
 model.configs=before.map(c=>({...c,nasVersion:2,price:7199,actualParts:[{...c.actualParts[0],goodsId:'201',name:'新版 CPU'}]}));
 model.pendingImageFreezes=before.slice(8).map(c=>({productId:c.productId,frozenConfigs:[c]}));
 const verify=(price=7199)=>{
  assert.equal(model.sheet.rows.length,30);
  for(const [i,row] of model.sheet.rows.entries()){
   assert.equal(row.price,i===0?price:i<8?7199:7099);
   assert.equal(row.cpuId,i<8?'201':'101');
   assert.equal(row.cpu,i<8?'新版 CPU':'合成 CPU');
   assert.equal(String(row.version),i===0&&price!==7199?'3':i<8?'2':'1');
  }
 };
 const receipt={deployment:model.deployment,productIds:before.slice(0,8).map(c=>c.productId)};
 model.sheet.rows[0].price=7000;
 await assert.rejects(session.publishSales(receipt),{code:'LITE_UNSAVED_EDITS'});
 assert.equal(model.publications.length,0);
 model.sheet.rows[0].price=7099;
 await session.publishSales(receipt);verify();
 await session.pull();verify();
 model.sheet.rows[0].price=7299;model.sheet.rows[8].price=9999;
 await session.diff();
 assert.deepEqual(session.preview().changes.map(row=>row.status),['ready','conflict']);
 await session.push();
 verify(7299);
 assert.equal(model.configs[8].price,7199);
 assert.match(session.state.message,/原输入保留在备份/);
 assert.deepEqual(model.publications.map(row=>row.expectedPath),['TEST.xlsb','TEST.xlsb','TEST.xlsb']);
});

test('批量销售写表按服务端候选版本核验，未选行与本机草稿保留',async()=>{
 const one=config('selected',{nasVersion:'1',productId:'selected-link',spu:'31001',skuId:'41001'});
 const other=config('other',{nasVersion:'1',productId:'other-link',spu:'31002',skuId:'41002'});
 const {model,session}=fixture([one,other]);
 const fresh={...one,nasVersion:'2',price:7200},digest='a'.repeat(64);
 const newUnselected=config('new',{nasVersion:'1',productId:'new-link',spu:'31003',skuId:'41003'});
 model.configs=[fresh,other,newUnselected];
 model.pendingImageFreezes=[{productId:one.productId,frozenConfigs:[one]}];
 const draft={...fresh,price:9999};
 model.drafts=true;
 const receipt={deployment:model.deployment,operationId:'1234',products:[{product_id:one.productId,digest,members:[{id:one.id,version:'2'}]}]};
 const fields=({key,link,version,baseline,price,spu,sku})=>({key,link,version,baseline,price,spu,sku});
 const initial=fields(model.sheet.rows[1]);
 model.publishError='维护表正在使用中，请关闭后重试。';
 await assert.rejects(session.publishSales(receipt),/请关闭/);
 assert.equal(model.sheet.rows[0].version,'1');
 model.publishError=null;
 assert.deepEqual((await session.publishSales(receipt)).products,[one.productId]);
 assert.equal(model.actions.at(-1),'publish'); // 同步盘接管后不能再读原路径。
 assert.equal(model.sheet.rows[0].price,7200);
 assert.equal(model.sheet.rows[0].version,'2');
 assert.deepEqual(model.publications.at(-1).salesCheck.versions,{[one.productId]:{[one.id]:'2'}});
 assert.deepEqual(fields(model.sheet.rows[1]),initial);
 assert.equal(model.sheet.rows.length,2);
 assert.equal(model.drafts,true);
 assert.equal(draft.price,9999);
 assert.deepEqual(model.patches,[]);
 model.configs[1]={...other,nasVersion:'2'};
 await assert.rejects(session.publishSales(receipt),{code:'LITE_SALES_SCOPE_CHANGED'});
 model.configs[1]=other;
 model.configs[0]={...fresh,nasVersion:'3',price:7300};
 await assert.rejects(session.publishSales(receipt),
  {code:'LITE_SALES_ADVANCED'});
});

test('编号默认不勾选，长文本去单引号并保留前导零；数字、公式及非数字不会写回',async()=>{
 const {model,session}=fixture([config('a',{spu:'00001',skuId:'00002'})]),r=model.sheet.rows[0];
 Object.assign(r,{spu:"  '000000000000000000000000000003 ",sku:''});
 await session.diff();
 assert.deepEqual(session.state.selected,['price','overviewFeeRate','installment']);assert.equal(session.preview().counts.unselected,2);
 session.state.selected=['spu','skuId'];
 assert.deepEqual(session.preview().changes.map(e=>e.after),['000000000000000000000000000003','']);
 for(const value of [2,1e20,'00003',null]){
  Object.assign(r,{sku:value,skuIsText:false});await session.diff();
  const change=session.preview().changes.find(e=>e.field==='skuId');assert.equal(change.status,'invalid');assert.match(change.reason,/Excel 数字格式/);
 }
 Object.assign(r,{sku:'７2x',skuIsText:true});await session.diff();
 assert.match(session.preview().changes.find(e=>e.field==='skuId').reason,/半角数字/);
});

test('历史非规范文本与可无损比对的旧数字不产生差异，原本空白的错误单元格仍须修正',async()=>{
 const {model,session}=fixture([config('a',{spu:'0001',skuId:'123'})]),row=model.sheet.rows[0];
 const base=JSON.parse(row.baseline);base.fields.spu='旧编号A';row.baseline=JSON.stringify(base);model.configs[0].spu='旧编号A';
 Object.assign(row,{spu:'旧编号A',sku:123,skuIsText:false,price:1200});await session.diff();
 assert.deepEqual(session.preview().changes.map(c=>c.field),['price']);
 base.fields.skuId='';row.baseline=JSON.stringify(base);row.sku=null;model.configs[0].skuId='';
 await session.diff();assert.ok(session.preview().changes.find(c=>c.field==='skuId').invalid);
});

test('已勾选整链 SPU 时，任意字段的非法值或占号均保留同链全部修改',async()=>{
 const {model,session}=fixture([config('a',{spu:'01',skuId:'001'}),config('b',{spu:'01',skuId:'002'}),config('c',{productId:'two',spu:'02',skuId:'003'})]);
 const [a,b]=model.sheet.rows;session.state.selected=['price','spu'];
 a.price=1100;a.spu=b.spu='08';
 for(const bad of [{overviewFeeRate:'错误'},{price:'错误'},{sku:'003'},{sku:33,skuIsText:false}]){
  const backup={...b};Object.assign(b,bad);await session.diff();
  assert.equal(session.preview().counts.ready,0);
  await assert.rejects(session.push(),/请先读取/);
  assert.equal(model.patches.length,0);Object.assign(b,backup);
 }
});

test('SPU 全链一致且成员版本齐备才可选，SKU 检查已保存号与同批互换',async()=>{
 const {model,session}=fixture([config('a',{spu:'01',skuId:'01'}),config('b',{spu:'01',skuId:'02'}),config('c',{productId:'two',spu:'03',skuId:'03'})]);
 const [a,b]=model.sheet.rows;
 a.spu='09';session.state.selected=['spu','skuId'];await session.diff();
 assert.match(session.preview().changes.find(e=>e.field==='spu').reason,/全部 SPU 必须一致/);
 a.spu='01';a.sku='02';b.sku='01';await session.diff();
 assert.ok(session.preview().changes.filter(e=>e.field==='skuId').every(e=>e.reason.includes('暂不支持同批互换')));
 a.sku='03';await session.diff();assert.match(session.preview().changes.find(e=>e.id==='a'&&e.field==='skuId').reason,/其他配置使用此 SKU/);
 a.sku='01';b.sku='02';a.spu=b.spu='03';await session.diff();assert.match(session.preview().changes.find(e=>e.field==='spu').reason,/其他链接使用此 SPU/);
 a.spu=b.spu='09';b.spuIsText=false;await session.diff();assert.equal(session.preview().counts.ready,0);
 b.spuIsText=true;await session.diff();assert.equal(session.preview().counts.ready,2);
 model.configs[1].nasVersion=2;await session.push();assert.equal(model.patches.length,0);
 model.configs[1].nasVersion=1;model.sheet.rows.splice(1,1);await session.diff();assert.match(session.preview().changes.find(e=>e.field==='spu').reason,/缺少/);
});

test('三字段按单元格单位与精度读取，金额可清空，跨店或重复身份不能继续', () => {
 const {model:{sheet}}=fixture([config('a')]), row=sheet.rows[0];
 // v2 没有编号基线，即便可见编号被修改也不能作写回依据。
 const base=JSON.parse(row.baseline);delete base.fields.spu;delete base.fields.skuId;row.baseline=JSON.stringify(base);sheet.schema='workbench-lite-maintenance-v2';
 Object.assign(row,{price:'',overviewFeeRate:'4.1234%',installment:'24',name:'编辑简称',spu:'更改',parts:['更改']});
 assert.deepEqual(liteSheetEdits(sheet,'intel').map(c=>[c.field,c.after,c.invalid]),[
  ['price',null,''],['overviewFeeRate',4.1234,''],['installment',24,'']]);
 Object.assign(row,{price:1000000.01,overviewFeeRate:0.04123456,installment:18});
 assert.ok(liteSheetEdits(sheet,'intel').every(c=>c.invalid));
 Object.assign(row,{price:1000.001,overviewFeeRate:0.041234,installment:0});
 assert.ok(liteSheetEdits(sheet,'intel')[0].invalid);
 assert.deepEqual(liteSheetEdits(sheet,'intel').slice(1).map(c=>c.after),[4.1234]);
 Object.assign(row,{price:1000000,overviewFeeRate:30,feeIsPercent:false,installment:12});
 assert.ok(liteSheetEdits(sheet,'intel').every(c=>!c.invalid));
 assert.throws(()=>liteSheetEdits(sheet,'jonsbo'),/店铺/);
 assert.throws(()=>liteSheetEdits({...sheet,rows:[row,row]},'intel'),/身份/);
});

test('预览勾选实时改变逐项核算、混合分期提示与计数，包括全部取消',async()=>{
 const {model,session}=fixture([config('a'),config('b')]);
 Object.assign(model.sheet.rows[0],{price:1100,overviewFeeRate:0.05,installment:6});
 await session.diff();
 const all=session.preview();
 assert.equal(all.counts.ready,3);
 assert.equal(all.changes[0].taxBefore,796);
 assert.equal(all.changes[0].erpAfter,988);
 assert.equal(all.changes[1].taxBefore,896);
 assert.equal(all.changes[1].taxAfter,895);
 assert.equal(all.changes[2].taxAfter,null);
 assert.ok(all.changes.every(c=>c.reason.includes('不同分期')));
 session.state.selected=['overviewFeeRate'];
 assert.deepEqual(session.preview().counts,{ready:1,conflict:0,invalid:0,unselected:2});
 assert.equal(session.preview().changes[1].taxAfter,795);
 session.state.selected=[];
 assert.equal(session.preview().counts.unselected,3);
});

test('已有调价先保护；草稿、提醒后文件变化均不能覆盖；明确确认后发布',async()=>{
 const {model,session}=fixture([config('a')]);
 model.sheet.rows[0].installment='非法内容';
 model.drafts=true;
 await assert.rejects(session.pull(),/先保存/);
 model.drafts=false;
 await session.pull();
 assert.equal(session.state.guard.count,1);
 assert.equal(model.publications.length,0);
 model.sheet.fingerprint='changed';
 await assert.rejects(session.pull(true),/重新核对/);
 await session.pull(); await session.pull(true);
 assert.equal(model.publications.length,1);
 assert.equal(model.sheet.rows[0].installment,0);
});

test('独立写回白名单，生成的新表保持未选、无效、NAS 版本冲突及原锁',async()=>{
 const {model,session}=fixture([config('a'),config('b'),config('c'),config('d')]);
 Object.assign(model.sheet.rows[0],{price:null,overviewFeeRate:0.06,parts:['修改配件'],name:'假简称'});
 model.sheet.rows[1].price=1010; model.configs[1].nasVersion=2;
 model.sheet.rows[2].installment='错误';
 model.sheet.rows[3].price=1230; model.reject.add('d');
 await session.diff(); session.state.selected=['price','installment'];
 assert.deepEqual(session.preview().counts,{ready:2,conflict:1,invalid:1,unselected:1});
 await session.push();
 assert.deepEqual(model.actions,['status','read','verify','publish']);
 assert.deepEqual(model.patches,[{id:'a',version:'1',fields:{price:null}}]);
 assert.equal(model.configs[0].name,'合成配置 a');
 assert.equal(model.sheet.rows.find(r=>r.key==='a').overviewFeeRate,0.06);
 const a=model.sheet.rows.find(r=>r.key==='a'),b=model.sheet.rows.find(r=>r.key==='b');
 assert.equal(JSON.parse(a.baseline).fields.overviewFeeRate,4);
 assert.equal(a.version,'2'); assert.equal(b.version,'1'); assert.equal(b.price,1010);
 assert.equal(model.sheet.rows.find(r=>r.key==='c').installment,'错误');
 assert.deepEqual(session.preview().counts,{ready:0,conflict:2,invalid:1,unselected:1});
 session.state.selected=['overviewFeeRate'];
 assert.equal(session.preview().counts.ready,1);
});

test('调价全部结清只核验指纹，按分写回并清空预览；绑定变化后不能提交',async()=>{
 const {model,session}=fixture([config('a')]);
 model.sheet.rows[0].price=5299.49;
 await session.diff();
 model.sheet.path='OTHER.xlsb';
 await assert.rejects(session.push(),/绑定路径或表格已变化/);
 assert.equal(model.patches.length,0);
 model.sheet.path='TEST.xlsb'; model.actions=[];
 await session.diff(); await session.push();
 assert.deepEqual(model.actions,['status','read','verify','publish']);
 assert.equal(session.state.input,null); assert.match(session.state.message,/已刷新本机表格/);
 assert.equal(model.configs[0].price,5299.49);
});

test('本地模式按整套文档检查基线，首次预览后修改配件或文件时均不能写回',async()=>{
 const {model,session}=fixture([config('a')],'local');
 model.sheet.rows[0].price=1200;
 await session.diff();
 model.configs[0].actualParts[0].name='已修改的实际配件';
 await session.push();
 assert.equal(session.preview().counts.conflict,1);
 assert.equal(model.patches.length,0);
 model.configs[0].actualParts[0].name='合成 CPU';
 await session.diff(); model.sheet.fingerprint='another';
 await assert.rejects(session.push(),/表格已变化/);
 assert.equal(model.patches.length,0);
});

test('确认前利润预估发生变化或有草稿时停止，写回后遇到占用明确提示已写项数',async()=>{
 const {model,session}=fixture([config('a')]);
 model.sheet.rows[0].price=1100;
 await session.diff(); model.drafts=true;
 await assert.rejects(session.push(),/先保存/); model.drafts=false;
 model.configs[0].actualParts[0].tax=99;
 await session.push();
 assert.equal(session.preview().counts.conflict,1);
 assert.equal(model.patches.length,0);
 await session.diff(); model.publishError='请先在 Excel 中保存并关闭表格后再同步';
 await assert.rejects(session.push(),/工作台已写回 1 项.*Excel/);
 assert.equal(session.state.input,null);
 assert.equal(model.configs[0].price,1100);
});

test('若冲突配置已归档，新表保留原表中的未写回行及旧锁',async()=>{
 const {model,session}=fixture([config('a'),config('b')]);
 model.sheet.rows.forEach(r=>r.price=1100); model.configs[1].deletedAt='today';
 await session.diff(); await session.push();
 assert.equal(model.patches.length,1); assert.equal(model.publications.length,1);
 assert.equal(model.sheet.rows.length,2);
 assert.equal(model.sheet.rows.find(r=>r.key==='b').price,1100);
 assert.equal(session.preview().counts.conflict,1);
});

test('不同 NAS 部署、本地与 NAS 间不能写回或强制覆盖，即便配置键及版本相同',async()=>{
 for (const mode of ['nas','local']) {
  const {model,session}=fixture([config('a')],mode);
  model.sheet.rows[0].price=1100;
  await session.diff();
  await session.pull(); assert.equal(session.state.guard.count,1);
  model.sheet.deployment=mode==='nas'?'other-nas':'test-deployment';
  await assert.rejects(session.pull(true),/部署或运行模式/);
  await assert.rejects(session.diff(),/部署或运行模式/);
  assert.equal(model.publications.length,0);
  model.sheet.deployment=mode==='nas'?'test-deployment':'local';
  await session.diff();
  // 确认期间工作台切换部署；表格字节和指纹保持不变也必须重新核对部署。
  model.deployment=mode==='nas'?'other-nas':'other-workspace';
  await assert.rejects(session.push(),/部署或运行模式/);
  assert.equal(model.patches.length,0);
 }
});

test('close_hint_and_sync_report_banner：明确重建与待调价强制覆盖互不替代',async()=>{
 const {model,session}=fixture([config('a')]);
 model.sheet.structureError='同步表头重复：SPU（第 CC 列）';
 await assert.rejects(session.pull(),/备份旧表并重建干净表/);
 await assert.rejects(session.pull(true),/第 CC 列/);
 model.sheet.fingerprint='changed';
 await assert.rejects(session.rebuild(),/表格已变化/);
 assert.equal(model.publications.length,0);
 await assert.rejects(session.pull(),/备份旧表并重建干净表/);
 await session.rebuild();
 assert.ok(model.publications[0].forceRebuild&&model.publications[0].bytesBase64);
 assert.match(liteSyncSummary({updated:1,inserted:2,deleted:3,archived:4,bomAdded:9,bomRemoved:0,userColumns:3,preservedExtraSheets:['分析']}),/更新 1 行.*新增 2 行.*删除 3 行.*归档保护 4 行.*增加 9 列.*扩展列 3 列.*额外工作表 1 张/);
});

import {buildLiteWorkbookModel} from '../public/workbench/lite-maintenance-workbook.js';
import {gunzipSync} from 'node:zlib';
test('销售补写沿用批外草稿原版、配件及手工价格，正式行版本差异仍拦截',async()=>{
 const one=config('selected',{nasVersion:'1'}),other=config('other',{productId:'draft',productDraft:true,nasVersion:'1'});
 const {model,session}=fixture([one,other]);
 const {sheets}=buildLiteWorkbookModel({...model,shopId:'intel',plan:true,mode:'nas'});
 const [main,, ,cost]=sheets.map(s=>s.xml.rows.map(r=>r.values));
 const headers=main[1],old=main.at(-1).map(v=>v?.expr?null:v);
 old[headers.indexOf('到手价')]=4321;
 Object.assign(model.sheet,{schema:'workbench-lite-maintenance-v3',headers,draftMain:[old],draftCosts:[cost.at(-1).map(v=>v?.expr?null:v)]});
 model.sheet.rows[1].price=4321;
 model.configs[1]={...other,nasVersion:'2',actualParts:[]};
 const receipt={deployment:model.deployment,operationId:'test',products:[{product_id:'one',members:[{id:one.id,version:'1'}]}]};
 model.publishError='截取隔离写表计划';
 await assert.rejects(session.publishSales(receipt),/截取隔离/);
 const plan=JSON.parse(gunzipSync(Buffer.from(model.publications[0].planGzipBase64,'base64')));
 const cells=plan.mainSheet.rows.at(-1),field=k=>cells[headers.indexOf(k)].v;
 assert.deepEqual([field('_版本'),field('CPU_id'),field('到手价')],['1','101',4321]);
 assert.equal(plan.costDetailsSheet.rows.at(-1)[8].v,'other');
 model.configs[1].productDraft=false;
 await assert.rejects(session.publishSales(receipt),{code:'LITE_UNSAVED_EDITS'});
});

test('手动写表按完整链接同步，跳过挂起项，销售补表及预览不重复上传',async()=>{
 const rows=['a','b','c','d'].map((id,i)=>config(id,{productId:i<2?'p':id,spu:i<2?'123':'12'+i,skuId:'20'+i}));
 const {model,api,session}=fixture(rows);
 model.pendingImageFreezes=[{productId:'d',frozenConfigs:[rows[3]]}];
 const calls=[];
 api.publishSheetProduct=async(_,proof)=>{
  calls.push(proof);
  return {verified:proof.product_id==='p'?'123':'122'};
 };
 await session.publishSales({deployment:model.deployment,productIds:['p']});
 await session.diff();
 assert.equal(calls.length,0);
 await session.pull();
 assert.deepEqual(calls.map(p=>p.product_id),['p','c']);
 assert.deepEqual(calls[0].members.map(m=>m.id),['a','b']);
 model.sheet.rows[0].price=1200;
 await session.diff();await session.push();
 assert.deepEqual(calls.map(p=>p.product_id),['p','c','p']);
 assert.deepEqual(calls[2].members.map(m=>m.version),[2,1]);
});
test('119 条候选链接预检收到原生字符串错误时保留原因，未发起单件提交',async()=>{
 const rows=Array.from({length:119},(_,i)=>config('c'+i,{productId:'p'+i,spu:String(1000+i),skuId:String(2000+i)}));
 const {api,session,model}=fixture(rows);
 const calls=[];
 api.compareCompanyGroups=true;
 api.publishSheetProduct=async(_,proof)=>{
  calls.push(proof);
  throw '公司商品批量查重未完成（合成错误），本组未提交';
 };
 await assert.rejects(session.pull(),/本机维护表已更新.*预检中断.*第 1–12 条链接.*本轮未提交公司商品.*119 条候选链接.*核对一致 0 条，未确认 119 条.*合成错误.*未自动重发/);
 assert.equal(model.publications.length,1);
 assert.deepEqual(calls.map(p=>p.length),[12]);
 // 第二组中断时保留首组的跳过和一致数量，首组待写项也不提交。
 api.publishSheetProduct=async(_,proof)=>{
  calls.push(proof);
  if(calls.length===2)return new Map([['p0',{skipped:'1000'}],['p1',{verified:'1001'}]]);
  throw null;
 };
 await assert.rejects(session.pull(),/第 13–24 条链接.*无变化跳过 1 条，核对一致 1 条，未确认 117 条.*未返回错误详情/);
 assert.deepEqual(calls.map(p=>p.length),[12,12,12]);
});
test('写表失败不发公司，商品回读异常不重发也不误报表格失败',async()=>{
 const {model,api,session}=fixture([config('a',{spu:'123',skuId:'456'})]);
 let n=0;api.publishSheetProduct=async()=>{n++;return {verified:'000'};};
 model.publishError='写表失败';await assert.rejects(session.pull(),/写表失败/);assert.equal(n,0);
 model.publishError=null;await assert.rejects(session.pull(),/本机维护表已更新.*123.*未自动重发/);
 assert.equal(n,1);
});
