// 只对隔离验收宿主创建的合成表执行 Excel 往返，绝不接收外部业务表路径。
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {buildLiteWorkbookPlan} from '../public/workbench/lite-maintenance-workbook.js';
import {fixture,robotSettings} from './fixtures/lite-workbook-sample.mjs';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {liteSheetEdits} from '../public/workbench/lite-maintenance-sync.js';
import {buildLiteWorkbook} from '../public/workbench/lite-maintenance-workbook.js';
import {priceProfitRow,priceTail99,flagsFor} from '../public/workbench/price-profit-model.js';
import {overviewTableTotals} from '../public/workbench/overview-table-model.js';
import {productInstallment} from '../public/workbench/pricing.js';
import {configurationStock} from '../public/workbench/inventory-check-data.js';

import {slots} from '../public/workbench/core.js';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const python=process.env.DIY_LITE_PYTHON||path.join(root,'services/erp-worker/.venv/Scripts/python.exe');
const elephant=process.env.DIY_LITE_ELEPHANT||path.join(homedir(),'Desktop/data/代码/大象计算器.py');
const outlineProbe=fileURLToPath(new URL('fixtures/lite_maintenance_outline.ps1',import.meta.url));
const verify=fileURLToPath(new URL('fixtures/lite_maintenance_acceptance.py',import.meta.url));

const desktop=path.join(root,'apps/desktop');
// 性能测量使用独立的优化验收宿主，功能验收默认使用 debug 宿主。
const exe=process.env.WORKBENCH_REVIEW_HOST||path.join(desktop,'src-tauri/target',process.argv.includes('--perf')?'lite-bench':'debug','workbench-review-host.exe');
const directory=await fs.mkdtemp(path.join(root,'sandbox/lite-1b-'));
console.log(directory);
await fs.mkdir(path.join(directory,'workbench-assets'));
await fs.writeFile(path.join(directory,'source.json'),JSON.stringify({dataVersion:3,revision:0,configs:[],templates:[],sourceCatalog:[],costSource:[],shopSettings:{},caseGallery:[],logs:[]}));
const host=spawn(exe,[],{windowsHide:true,env:{...process.env,DIYTOOLS_REVIEW_DIRECTORY:directory},stdio:['pipe','pipe','inherit']});
const queue=[];
createInterface({input:host.stdout}).on('line',s=>queue.shift()?.resolve(JSON.parse(s)));
const stopped=new Promise(resolve=>host.once('exit',code=>{while(queue.length)queue.shift().reject(Error('隔离宿主退出 '+code));resolve();}));
const run=input=>new Promise((resolve,reject)=>{queue.push({resolve,reject});host.stdin.write(JSON.stringify(input)+'\n');});

const script=fileURLToPath(new URL('fixtures/lite_inplace_probe.ps1',import.meta.url));
const powershell=['-NoProfile','-STA','-NonInteractive','-File'];
const execOptions={encoding:'utf8',windowsHide:true,timeout:90000};
const probe=(file,mode)=>console.log(execFileSync('pwsh.exe',[...powershell,script,'-Path',file,'-Mode',mode],execOptions).trim());
async function session(shop){
 const call=async(action,args={})=>{
  const result=await run({probe:'lite-maintenance',command:'lite_maintenance_'+action,args:{shop,...args}});
  const value=JSON.parse(result.body);if(result.status!==200)throw Error(value.error);return value;
 };
 const {path:expectedPath}=await call('pick_file');
 const read=()=>call('read',{expectedPath});
 const publish=async(snapshot,sheet,forceRebuild=false)=>{
  const direction='pull',summary='合成回归';
  const options={...snapshot,direction,summary,minSlots:sheet?.headers?.includes('配件7_id')?16:14};
  const payload=sheet&&!forceRebuild?{planGzipBase64:Buffer.from(await buildLiteWorkbookPlan(options)).toString('base64')}:
    {bytesBase64:Buffer.from(await buildLiteWorkbook(options)).toString('base64'),forceRebuild};
  const result=await call('publish',{expectedPath,expectedFingerprint:sheet?.fingerprint,...payload,direction,summary});
  console.log(shop,result.syncReport,result.excelTimings);
  if(sheet){assert.equal(createHash('sha256').update(await fs.readFile(result.backups[0].path)).digest('hex'),sheet.fingerprint);assert.ok(result.backups.length<=3);}
  return result;
 };
 return {read,publish,call,expectedPath};
}
async function testLocks({read,publish,expectedPath,call},data){
 const sheet=await read();
 for(const mode of ['excel','lock']){
  const child=spawn('pwsh.exe',[...powershell,script,'-Path',expectedPath,'-Mode',mode],{windowsHide:true,stdio:['pipe','pipe','inherit']});
  const finished=new Promise(resolve=>child.once('exit',resolve));
  try{
   const lines=createInterface({input:child.stdout});
   assert.equal((await lines[Symbol.asyncIterator]().next()).value,'locked');
   for(const action of [read,()=>call('verify',{expectedPath,expectedFingerprint:sheet.fingerprint}),()=>publish(data,sheet)]){
    await assert.rejects(action,err=>{console.log('T1',mode,err.message);return (mode==='excel'?/Excel 打开，请先保存并关闭/:/请先保存并关闭/).test(err.message);});
   }
  }finally{child.stdin.end('\n');assert.equal(await finished,0);}
  assert.equal((await read()).fingerprint,sheet.fingerprint);
 }
}
// 独立复现旧表的整组重复、缩列断链、下架引用与重算才出现的错误值。
async function referenceScenarios(triple){
 const {read,publish,expectedPath:file}=await session('intel');
 const data=fixture('intel'),model=data.configs[0],part=model.actualParts[0];
 data.pending.clear();
 const make=(id,i,wide=false)=>({...model,id,product:'引用核对',productId:'refs',spu:'0012345678901234501',
   skuId:String(1234567890123456000n+BigInt(i)),price:1000+i*10,workspaceOrder:i,addons:[],
   actualParts:wide?[...slots,'配件8'].map((slot,k)=>({...part,slot,qty:k+1,goodsId:String(8001+k)})):[part]});
 data.configs=[make('R',1,!triple),make('S',2),make('T',3)];
 const hash=async()=>createHash('sha256').update(await fs.readFile(file)).digest('hex');
 const reject=async re=>{
  const sheet=await read(),before=await hash();
  await assert.rejects(()=>publish(data,sheet),err=>{console.log('拦截',err.message);return re.test(err.message);});
  assert.equal(await hash(),before,'拒绝时原表不得变化');
 };
 await publish(data);
 if(triple){
  probe(file,'triple');
  assert.match((await read()).structureError,/P 列.*CPU_id/);
  await reject(/先读取并核验/);
  probe(file,'missingD');
  assert.match((await read()).structureError,/D 列.*客户商品/);
  await reject(/先读取并核验/);
  console.log('triple + D2 PASS');return;
 }
 probe(file,'seedrefs');
 data.configs[0]=make('R',1);
 await reject(/名称「RefQ」.*BK/);
 probe(file,'dropName');
 await reject(/核对表.*A1.*BK/);
 probe(file,'dropExtra');
 await reject(/综合表.*CF3.*BK/);
 probe(file,'dropCell');
 // 去除三处列引用后收缩，仍由工作簿名和额外页共同指向待下架的 H4。
 await publish(data,await read());
 data.configs.splice(1,1);
 const receipt=await publish(data,await read());
 assert.equal(receipt.syncReport.archived,1);
 assert.equal(receipt.syncReport.deleted,0);
 probe(file,'checkRefs');
 data.configs[0].price=1999;
 await reject(/核对表.*A3.*#REF!/);
 console.log('refs-v2 PASS');
}
async function rowScenarios(){
 const {read,publish,expectedPath:file,call}=await session('intel');
 const data=fixture('intel'),part=data.configs[0].actualParts[0];
 data.pending.clear();
 const make=(i,group='a')=>({...data.configs[0],id:'row-'+i,workspaceOrder:i,product:'分组'+group,productId:group,
   skuId:String(1234567890123456000n+BigInt(i)),price:1100,addons:[],actualParts:[part]});
 data.configs=Array.from({length:500},(_,i)=>make(i,i<250?'a':'b'));
 await publish(data);
 probe(file,'prepareRows');
 const threads=process.argv.includes('--threads');
 const threadProbe=(...args)=>console.log(execFileSync(python,['-X','utf8',fileURLToPath(new URL('fixtures/lite_threaded_probe.py',import.meta.url)),file,...args],execOptions));
 if(threads)threadProbe('inject');
 const before=await read();
 assert.deepEqual(before.rows.slice(0,3).map(r=>r.key),['row-2','row-0','row-1']);
 data.configs[2].price=1650;
 data.configs=data.configs.filter((_,i)=>!(threads?[0,1,3,4,5]:[0,1,3,4]).includes(i));
 data.configs.push(make(501),make(502,'c'));
 const added=make(503,'c');
 added.actualParts=[...slots,'配件8'].map((slot,i)=>({...part,slot,goodsId:String(i+8100)}));
 data.configs.push(added);
 const first=await publish(data,before);
 assert.equal(first.syncReport.preservedExtraSheets.length,2);
 assert.deepEqual([first.syncReport.bomAdded,first.syncReport.userColumns,first.syncReport.archived,first.syncReport.deleted,first.syncReport.inserted],[9,3,2,threads?3:2,3]);
 probe(file,'expanded');
 const after=await read();
 assert.deepEqual(liteSheetEdits(after,'intel'),[]);
 // 批注不负责保留下架行，扩展列中的文本和空串公式仍需归档。
 assert.ok(!after.rows.some(r=>r.key==='row-4'||(threads&&r.key==='row-5')));
 assert.ok(!Object.hasOwn(first.syncReport,'threadMoves'));
 assert.deepEqual(after.rows.slice(-5).map(r=>r.key),['row-499','row-502','row-503','row-0','row-3']);
 assert.equal(after.rows.find(r=>r.key==='row-501').row,after.rows.find(r=>r.key==='row-249').row+1);
 data.configs.pop();
 probe(file,'noteOnBom');
 // 回收无用配件列时不访问批注，也不要求用户先清除。
 assert.equal((await publish(data,await read())).syncReport.bomRemoved,3);
 probe(file,'shrunk');probe(file,'clean');
 assert.equal((await publish(data,await read())).syncReport.deleted,2);
 const clean=await read();
 assert.equal(clean.rows.length,threads?497:498);assert.deepEqual(liteSheetEdits(clean,'intel'),[]);
 console.log('T4-T6 500 rows PASS');
 for(const [mode,pattern] of [['insert',/E 列.*误插/],['duplicate',/SPU.*CC 列/]]){
  probe(file,mode);
  const bad=await read();
  assert.match(bad.structureError,pattern);
  await assert.rejects(publish(data,bad));
  await assert.rejects(call('verify',{expectedPath:file,expectedFingerprint:bad.fingerprint}));
  assert.equal((await read()).fingerprint,bad.fingerprint);
  if(mode==='duplicate'){
   const rebuilt=await publish(data,bad,true);assert.equal(rebuilt.backups.length,3);
   const fixed=await read();
   assert.equal(fixed.headers.length,74);assert.equal(fixed.rows.length,threads?497:498);
  }
 }
 console.log('T7 structure, backup and atomic replacement PASS');
}
// 单独计时，避免将初次制表和其他 Excel 用例启动的开销计入原地写表。
async function performanceScenarios(){
 for(const count of [150,500]){
  const shop=count===150?'gigabyte':'intel';
  const {read,publish,expectedPath:file}=await session(shop);
  const data=fixture(shop),base=data.configs[0];
  data.pending.clear();
  data.configs=Array.from({length:count},(_,i)=>({...base,id:'perf-'+i,workspaceOrder:i,productId:'p'+Math.floor(i/25),
    skuId:String(1234567890123456000n+BigInt(i)),addons:[],actualParts:slots.slice(0,10).map(slot=>({...base.actualParts[0],slot}))}));
  await publish(data);
  if(count===500)probe(file,'prepareRows');
  const start=performance.now(),before=await read(),readMs=performance.now()-start;
  assert.equal(before.rows.length,count);
  data.configs[2].price=1650;
  const tick=performance.now(),result=await publish(data,before),elapsedMs=performance.now()-tick;
  assert.equal(result.syncReport.updated,count);
  if(count===500)assert.deepEqual([result.syncReport.userColumns,result.syncReport.preservedExtraSheets.length],[3,2]);
  console.log({count,details:count*10,readMs,elapsedMs});
 }
}
// 两组旧错序叠加中间连续与不连续缺行，SKU 和简称故意反向。
async function orderScenarios(){
 const {read,publish,expectedPath:file}=await session('jonsbo');
 const data=fixture('jonsbo');
 data.pending.clear();
 const all=['3836356256927449205','3808881696594591985'].flatMap((spu,g)=>
  Array.from({length:20},(_,i)=>({...data.configs[0],spu,productId:'p'+g,product:'样本'+g,
   id:g+'-'+(i+1),workspaceOrder:i,name:'配置'+(i+1),shortName:'样本'+(99-i),
   skuId:String(9000000000000000000n-BigInt(20*g+i)),addons:[]})));
 const tail=new Set(['0-16','0-17','1-12','1-14']);
 const missing=new Set(['0-5','0-6','1-3','1-9']);
 data.configs=all.filter(c=>!missing.has(c.id)).map(c=>tail.has(c.id)?{...c,workspaceOrder:c.workspaceOrder+20}:c);
 await publish(data);
 probe(file,'markOrder');
 data.configs=all;
 for(const count of [4,0]){
  const result=await publish(data,await read());
  assert.equal(result.syncReport.inserted,count);
  const saved=await read();
  assert.deepEqual(saved.rows.map(r=>r.key),all.map(c=>c.id));
  assert.deepEqual(liteSheetEdits(saved,'jonsbo'),[]);
  probe(file,'checkOrder');
 }
 probe(file,'manualOrder');
 const before=await read();
 await assert.rejects(publish(data,before),/缺少配置键且有人工内容/);
 assert.equal((await read()).fingerprint,before.fingerprint);
}
try{
 if(process.argv.includes('--order'))await orderScenarios();
 else if(process.argv.includes('--refs-v2')||process.argv.includes('--triple'))await referenceScenarios(process.argv.includes('--triple'));
 else if(process.argv.includes('--perf'))await performanceScenarios();
 else if(process.argv.includes('--rows'))await rowScenarios();
 else for(const shopId of process.argv.includes('--smoke')?['intel']:['intel','gigabyte','jonsbo']){
  const binding=await session(shopId),{read,publish,expectedPath:xlsb}=binding;
  const snapshot=fixture(shopId),live=snapshot.configs.filter(c=>!c.deletedAt);
  const dir=directory,xlsx=path.join(dir,shopId+'.xlsx');
  await writeFile(xlsx,await buildLiteWorkbook(snapshot));
  // 另造一条带备注下架行，交由实际大象导入确认与待核对冲突行一起忽略。
  const protectedKey=shopId==='intel'?'protected-note':null;
  const initial=protectedKey?{...snapshot,configs:[...snapshot.configs,{...live[0],id:protectedKey,workspaceOrder:90,skuId:'0011223344556677889',addons:[]}]}:snapshot;
  await publish(initial);
  assert.equal((await read()).rows.length,protectedKey?15:14);
  if(shopId==='intel'){if(!process.argv.includes("--quick"))await testLocks(binding,snapshot);probe(xlsb,'extras');}
  for(let i=0;i<3;i++){
   const result=await publish(snapshot,await read());
   const current=await read();
   assert.equal(current.rows.length,protectedKey?15:14);
   if(protectedKey){assert.equal(result.syncReport.archived,1);assert.equal(current.rows.filter(r=>r.key===protectedKey).length,1);}
   assert.equal(current.rows[0].spu,live[0].spu);
   if(shopId==='intel'){
    assert.deepEqual(new Set(result.syncReport.preservedExtraSheets),new Set(['分析页','透视页','备注页','独立图表']));
    assert.ok(current.extraSheets.includes('独立图表'));
   }
  }
  if(shopId==='intel')probe(xlsb,'verify');
  if(process.argv.includes('--smoke'))continue;
  const outline=JSON.parse(execFileSync('pwsh.exe',['-NoProfile','-STA','-NonInteractive','-File',outlineProbe,'-Path',xlsb,'-Shop',shopId],{encoding:'utf8',windowsHide:true,timeout:30000}));
  assert.deepEqual(outline,{outlineGroups:2,independent:true,sku:live[0].skuId,goodsId:'1012345678901234567'});
  const expected=live.map(c=>{
   const settings={...snapshot.settings,linkInstallment:productInstallment(live.filter(o=>o.productId===c.productId))};
   const model=priceProfitRow(c,settings),m=model.metrics,totals=overviewTableTotals(c,m,model.quote),f=flagsFor(model);
   return {key:c.id,spu:c.spu,skuId:c.skuId,metrics:{'售价':model.quote.listPrice,'含税成本':m.tax,'ERP成本':m.erp,'费率成本':totals.fee,
    '息费':totals.interest,'核算利润':totals.taxProfit,'ERP利润':totals.erpProfit,'保本99价':priceTail99(model),
    '状态':f.missing?'资料缺失':f.loss?'亏损预警':f.fallback?'ERP代入':f.target?'低于目标':'正常',
    '可销':configurationStock(c,snapshot.costs).stockAvailable}};
  });
  const spec=path.join(dir,shopId+'.json');
  await writeFile(spec,JSON.stringify({shopId,protectedKey,expected,robot:robotSettings[shopId],slots:slots.slice(0,shopId==='jonsbo'?16:14)}));
  const actual=JSON.parse(execFileSync(python,['-X','utf8',verify,xlsb,xlsx,spec,elephant],{encoding:'utf8',windowsHide:true}));
  assert.deepEqual(actual,{shopId,configs:live.length,formulasWithErrors:0,metrics:live.length*10,rules:5,importedIds:live.length*2});
  console.log(actual,outline);
 }
}finally{host.stdin.end();await stopped;}
