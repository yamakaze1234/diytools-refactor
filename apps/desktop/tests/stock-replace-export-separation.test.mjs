// 回归覆盖：检查库存替换防崩溃、草稿跳过、写前预记与失败追踪、30 天历史与未结案保护、仅重导零写隔离、CLI 按需拉取与 503 重试、成本计划半程不重载风暴。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {
 STOCK_HISTORY_RETENTION_MS,
 stockHistory,
 stockHistoryStore,
 stockHistoryRecord,
 buildStockReplacementSnapshots,
 mergeStockImageReceipt,
 isProtectedStockRecord,
} from '../public/workbench/inventory-check-history.js';
import {
 createStockImageExporter,
 readLatestSavedConfigsBatched,
 stockImageEntryKey,
} from '../public/workbench/inventory-stock-export.js';
import {database as batchDatabase} from '../public/workbench/batch-records.js';
import {createNasAgentWorkflow} from '../public/workbench/nas-agent-workflow.js';
import {createNasApiClient,NasApiError,retryReadOnlyGet} from '../public/workbench/nas-api-client.js';
import {
 buildNasOperationPlan,
 createNasOperationQueue,
 isNasPlanSettled,
 shouldReloadCostPlanScope,
 summarizeNasPlanBatches,
} from '../public/workbench/nas-operation-plan.js';
import {checkInventory,stockReplacementTasksPlan} from '../public/workbench/inventory-check-data.js';

const {indexedDB:fakeIndexedDB}=await import(process.env.BATCH_RECORD_INDEXEDDB||'fake-indexeddb');

function makeConfig(id,productId,name,extra={}){
 const part={lineId:'cpu-'+id,slot:'CPU',sourceId:'old-src',goodsId:'100',name:'旧CPU',qty:1,erp:100,tax:120};
 return {
  id,shopId:'intel',productId,product:'链接-'+productId,name,spu:'10001',skuId:'20001',
  price:3999,workspaceOrder:1,parts:[structuredClone(part)],actualParts:[structuredClone(part)],addons:[],modules:[],
  ...extra,
 };
}

test('P0 回归：app.js nasApplied 容错 string[] 且 detail-lab 后置通知已独立 try/catch 隔离',async()=>{
 const src=await readFile(new URL('../public/workbench/app.js',import.meta.url),'utf8');
 // 核对 nasApplied 容错逻辑与非对象输入不会抛出 TypeError。
 assert.match(src,/const nasApplied=plan=>Array\.isArray\(plan\?\.batches\)/);
 const nasApplied=plan=>Array.isArray(plan?.batches)?plan.batches.flatMap(batch=>batch?.status==='done'&&Array.isArray(batch?.result?.changes)?batch.result.changes:[]):[];
 assert.deepEqual(nasApplied(['cfg-1','cfg-2']),[]);
 assert.deepEqual(nasApplied(null),[]);
 assert.deepEqual(nasApplied({}),[]);
 assert.deepEqual(nasApplied({batches:[{status:'done',result:{changes:[{configuration_id:'cfg-1'}]}}]}),[{configuration_id:'cfg-1'}]);
 // 493 将后置通知移入统一分流。只在本次主动选择时建任务，失败保留已保存结果。
 assert.match(src,/returnOutcome:true,imageAction,stockShopId:shopId/);
 const finish=src.slice(src.indexOf('async function finishImageChoice('),src.indexOf('async function runNasQueue('));
 assert.match(finish,/try\{[\s\S]*?if\(intent.action==='replace'\)[\s\S]*?await notifyDetailReplaceSaved\([\s\S]*?catch\(error\)\{plan.localReport=[\s\S]*?换图待查[\s\S]*?toast\('已保存'/);
});

test('写前预记、确认更新、失败留痕、草稿跳过不影响整批与 30 天保留/未结案保护',async()=>{
 const legacyMap=new Map();
 const legacyStorage={getItem:k=>legacyMap.get(k)??null,setItem:(k,v)=>legacyMap.set(k,v)};
 // 预置一条旧 localStorage 记录用于验证平滑只读迁移。
 stockHistory('intel',legacyStorage).save({
  id:'legacy-1',shopId:'intel',shopName:'英特尔',savedAt:'2026-12-20T00:00:00.000Z',
  configs:[{id:'old-cfg',name:'配置1',productId:'p0',product:'旧链接'}],tasks:[],directory:'旧目录',images:2,
 });

 let nowMs=Date.parse('2026-12-27T10:00:00.000Z');
 const store=stockHistoryStore('intel',{indexedDB:fakeIndexedDB,legacyStorage,now:()=>nowMs});

 const liveConfigs=[
  makeConfig('c1','p1','配置1'),
  makeConfig('c2','p1','配置2'),
  makeConfig('draft-1','p-draft','草稿配置',{productDraft:true}),
 ];
 const costs=[{goodsId:'100',stockAvailable:0},{goodsId:'200',stockAvailable:20}];
 const catalog=[{sourceId:'new-src',shopId:'intel',goodsId:'200',name:'新CPU',erp:110,tax:130}];
 const report=checkInventory(liveConfigs,costs,'intel',5,catalog);
 const plan=stockReplacementTasksPlan(liveConfigs,costs,catalog,report,[{issueKey:'100',productIds:['p1'],sourceId:'new-src'}]);
 assert.deepEqual(plan.changes.map(c=>c.id),['c1','c2'],'草稿跳过不影响 2 套正式配置生成换件计划');

 // 1) 写前预记 committing + 保存变更后快照 -> 确认后写回 confirmed 与 operationIds。
 const snapshots=buildStockReplacementSnapshots(liveConfigs,'intel',plan);
 assert.equal(snapshots.length,2);
 assert.ok(snapshots.every(c=>c.actualParts[0].goodsId==='200'&&!c.productDraft));
 const rec=stockHistoryRecord(plan,{id:'intel',name:'英特尔'},{
  id:'rec-confirmed',nowIso:new Date(nowMs).toISOString(),savePhase:'committing',draftSkippedCount:1,
  hasSnapshot:true,exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},imagePhase:'queued',
 });
 await store.save(rec,snapshots);
 assert.equal((await store.get('rec-confirmed')).savePhase,'committing');
 await store.update('rec-confirmed',{savePhase:'confirmed',operationIds:['op-1','op-2'],nasPlanId:'plan-1'});
 const confirmed=await store.get('rec-confirmed');
 assert.equal(confirmed.savePhase,'confirmed');
 assert.deepEqual(confirmed.operationIds,['op-1','op-2']);
 assert.equal(confirmed.draftSkippedCount,1);

 // 2) NAS 明确拒绝（0 确认）：记为 failed 并保留错误原因，不静默蒸发。
 const failedRec=stockHistoryRecord(plan,{id:'intel',name:'英特尔'},{
  id:'rec-failed',nowIso:new Date(nowMs).toISOString(),savePhase:'committing',
 });
 await store.save(failedRec,snapshots);
 await store.update('rec-failed',{savePhase:'failed',saveError:'VERSION_CONFLICT：版本已变化',imagePhase:'idle'});
 const failed=await store.get('rec-failed');
 assert.equal(failed.savePhase,'failed');
 assert.match(failed.saveError,/VERSION_CONFLICT/);

 // 3) 30 天保留清理与未结案保护：新增一条 31 天前已结案记录 + 一条 31 天前含 unknown 回执保护记录 + 一条挂起计划记录。
 const oldIso=new Date(nowMs-STOCK_HISTORY_RETENTION_MS-86400000).toISOString();
 await store.save(stockHistoryRecord(plan,{id:'intel',name:'英特尔'},{id:'old-expired',nowIso:oldIso,savePhase:'confirmed'}),snapshots);
 await store.save({...stockHistoryRecord(plan,{id:'intel',name:'英特尔'},{id:'old-unknown-erp',nowIso:oldIso,savePhase:'confirmed'}),
  matching:{jobId:'j1',ids:['c1'],unknown:true}},snapshots);
 await store.save(stockHistoryRecord(plan,{id:'intel',name:'英特尔'},{id:'old-pending-plan',nowIso:oldIso,savePhase:'partial',pendingNasPlanId:'plan-pending'}),snapshots);

 assert.equal(isProtectedStockRecord(await store.get('old-unknown-erp')),true);
 assert.equal(isProtectedStockRecord(await store.get('old-pending-plan')),true);

 const all=await store.list();
 const ids=all.map(r=>r.id);
 assert.ok(ids.includes('legacy-1'),'旧 localStorage 记录必须平滑迁移可见');
 assert.ok(ids.includes('rec-confirmed'));
 assert.ok(ids.includes('rec-failed'));
 assert.ok(ids.includes('old-unknown-erp'),'存在 unknown 回执的超期记录必须受保护');
 assert.ok(ids.includes('old-pending-plan'),'存在挂起同步计划的超期记录必须受保护');
 assert.ok(!ids.includes('old-expired'),'超过 30 天且已结案的记录必须自动清理');
 assert.equal(await store.getSnapshots('old-expired'),null,'超期记录关联快照必须同步删除');
 assert.equal((await store.getSnapshots('old-unknown-erp')).length,2,'受保护记录的快照必须保留');
});

test('batch-records 30 天自动清理同步删快照并保护含 unknown 回执的记录',async()=>{
 globalThis.indexedDB=fakeIndexedDB;
 try{
  const db=batchDatabase('jonsbo');
  const now=Date.parse('2026-12-27T10:00:00.000Z');
  const oldTime=now-31*86400000;
  await db.save({id:'b-fresh',shopId:'jonsbo',time:now-5*86400000,rows:[{id:'c1',state:'done'}],links:['p1'],options:{}},[{id:'c1'}]);
  await db.save({id:'b-expired',shopId:'jonsbo',time:oldTime,rows:[{id:'c2',state:'done'}],links:['p1'],options:{}},[{id:'c2'}]);
  await db.save({id:'b-protected',shopId:'jonsbo',time:oldTime,rows:[{id:'c3',state:'unknown'}],links:['p1'],options:{}},[{id:'c3'}]);
  const res=await db.purgeExpired(now);
  assert.deepEqual(res.deletedIds,['b-expired']);
  assert.deepEqual(res.protectedIds,['b-protected']);
  assert.deepEqual((await db.list()).map(r=>r.id).sort(),['b-fresh','b-protected']);
  assert.equal(await db.images('b-expired'),undefined);
  assert.deepEqual(await db.images('b-protected'),[{id:'c3'}]);
 }finally{delete globalThis.indexedDB;}
});

test('仅重新导出图片与仅补缺：挂桩断言所有写与同步接口调用次数严格为 0，单张失败不阻断且单调合并',async()=>{
 const writeCalls=[];
 const forbid=name=>(...args)=>{writeCalls.push({name,args});throw Error('禁止调用写或同步接口: '+name);};
 const store=stockHistoryStore('gigabyte',{indexedDB:fakeIndexedDB,legacyStorage:null});
 const configs=[makeConfig('g1','gp1','配置1',{shopId:'gigabyte'}),makeConfig('g2','gp1','配置2',{shopId:'gigabyte'})];
 const record={
  id:'export-only-1',shopId:'gigabyte',shopName:'技嘉',savedAt:'2026-12-27T09:35:00.000Z',
  savePhase:'confirmed',hasSnapshot:true,
  configs:configs.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
  tasks:[],exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},imagePhase:'idle',
 };
 await store.save(record,configs);

 const canvases=[],writtenFiles=[],readGets=[];
 let failG2Square=true;
 const exporter=createStockImageExporter({
  readSnapshots:id=>store.getSnapshots(id),
  readLatestConfigs:async(rec)=>{
   readGets.push(rec.id);
   return {configs:[configs[0]],skipped:[{id:'g2',name:'配置2',reason:'配置已移入商品草稿，已跳过'}]};
  },
  renderImage:async config=>{
   if(failG2Square&&config.id==='g2'&&config.layout==='square')throw Error('模拟单张渲染失败');
   const canvas={width:1400,height:2000,toBlob:cb=>cb(new Blob(['png-bytes']))};
   canvases.push(canvas);
   return {canvas,overflow:false};
  },
  canOpenFolder:()=>true,
  openFolder:async()=>({
   directory:'C:/mock-export/批量替换_2026-12-27',
   openSubfolder:async()=>{},
   append:async file=>{writtenFiles.push(file.name);return {ok:true,directory:'C:/mock-export/批量替换_2026-12-27',files:[file.name]};},
   finish:async()=>({ok:true}),
  }),
  updateImageReceipt:async(id,batchId,receipt)=>{await store.mergeImageReceipt(id,batchId,receipt);},
  // 刻意附带全部写/同步方法挂桩，验证架构硬隔离下调用次数严格为 0。
  apply:forbid('apply'),
  applyBatchChanges:forbid('applyBatchChanges'),
  commitNasConfigs:forbid('commitNasConfigs'),
  salesHoldFor:forbid('salesHoldFor'),
  salesPublish:forbid('salesPublish'),
  save:forbid('save'),
  saveSkuMode:forbid('saveSkuMode'),
  rematch:forbid('rematch'),
  notifyDetailReplaceSaved:forbid('notifyDetailReplaceSaved'),
  workspaceWrite:forbid('workspaceWrite'),
 });

 // 1) 默认按历史快照重导（0 网络请求）：第 4 张故意失败，前 3 张继续成功落盘并立即释放 Canvas。
 const first=await exporter.run(await store.get('export-only-1'),{source:'snapshot',mode:'full',layouts:['long','square']});
 assert.equal(first.phase,'partial');
 assert.equal(first.savedCount,3);
 assert.equal(first.failedCount,1);
 assert.equal(readGets.length,0,'默认按历史快照重导必须零网络请求');
 assert.equal(writeCalls.length,0,'仅重导图片禁止触发任何写或同步接口');
 assert.ok(canvases.every(c=>c.width===0&&c.height===0),'每张图结束后必须立即释放 Canvas');

 // 2) 单调合并验证：迟到的 failed 回执不能回退已成功的图片。
 const afterFirst=await store.get('export-only-1');
 const regressed=mergeStockImageReceipt(afterFirst,{
  batchId:afterFirst.imageBatch.id,phase:'running',
  items:[{key:stockImageEntryKey('g1','long'),state:'failed',error:'迟到旧回执'}],
 });
 assert.equal(regressed.imageBatch.files.find(f=>f.key===stockImageEntryKey('g1','long')).state,'saved');

 // 3) 仅补缺 / 重导失败项：只渲染缺失的 1 张（g2 square），不重渲已成功的 3 张，最终 4/4 完成。
 failG2Square=false;
 writtenFiles.length=0;
 const fill=await exporter.run(afterFirst,{source:'snapshot',mode:'missing',layouts:['long','square']});
 assert.equal(fill.phase,'completed');
 assert.equal(fill.savedCount,4);
 assert.equal(fill.failedCount,0);
 assert.equal(writtenFiles.filter(n=>n.endsWith('.png')).length,1,'补缺只写缺失的 1 张 PNG');
 assert.equal(writeCalls.length,0,'仅补缺图禁止触发任何写或同步接口');

 // 4) 按当前最新已保存配置重导：仅走只读 GET，草稿项记为 skipped，写/同步调用仍为 0。
 const latestRes=await exporter.run(await store.get('export-only-1'),{source:'latest',mode:'full',layouts:['long']});
 assert.equal(readGets.length,1);
 assert.equal(latestRes.savedCount,1);
 assert.equal(latestRes.skippedCount,1);
 assert.equal(latestRes.phase,'completed');
 assert.equal(writeCalls.length,0,'按最新已保存配置重导禁止触发任何写或同步接口');
});

test('nas-agent-workflow exportSaved 按需只拉待导配置且保留整链图号，只读 GET 503 有限退避重试而写请求绝不重试',async()=>{
 // 构造 1 条链接含 15 套配置，仅导出其中 2 套（索引第 3 套与第 12 套）。
 const linkConfigs=Array.from({length:15},(_,i)=>makeConfig('c'+(i+1),'link-1','配置'+(i+1),{workspaceOrder:i+1}));
 const detailCalls=[];
 let transientFails=2;
 const client={
  workspaceIndex:async()=>({
   revision:'rev-1',
   summaries:linkConfigs.map(({id,shopId,productId,product,spu,name,workspaceOrder})=>({id,shopId,productId,product,spu,name,workspaceOrder,nasVersion:'1'})),
  }),
  workspaceCatalog:async()=>({sourceCatalog:[],costSource:[],shopSettings:{intel:{coupon:0}}}),
  detail:async id=>{
   detailCalls.push(id);
   if(id==='c3'&&transientFails>0){transientFails--;throw new NasApiError('SERVICE_UNAVAILABLE',503);}
   return {document:structuredClone(linkConfigs.find(c=>c.id===id)),version:'1'};
  },
 };
 const renderedNames=[];
 const run=createNasAgentWorkflow({
  activeShop:()=>'intel',
  access:async()=>({client,readRevision:async()=>({revision:'rev-1'}),assertWritable(){},assertDrafts:async()=>{}}),
  present:(rows)=>rows.map(r=>r.document),
  render:async cfg=>({canvas:{width:100,height:100,toBlob:cb=>cb(new Blob(['png']))}}),
  native:async(cmd,payload)=>{
   if(cmd==='export.write'){renderedNames.push(payload.name);return {ok:true,name:payload.name,bytes:3};}
   if(cmd==='export.finish')return {ok:true,zipPath:'mock.zip',manifestPath:'manifest.json'};
   return {ok:true};
  },
  lock:()=>()=>{},blocked:()=>false,retryDelayMs:1,sleep:async()=>{},
 });

 const result=await run({
  id:'job-export',method:'export.start',
  params:{shopId:'intel',images:'long',snapshot:{shopId:'intel',revision:0,configIds:['c3','c12'],versions:[['c3','1'],['c12','1']]}}
 });
 assert.equal(result.export,'completed');
 // c3 遇到 2 次 503 自动退避重试第 3 次成功 + c12 一次成功 = 总计 4 次 detail，绝不拉取其余 13 套兄弟配置！
 assert.deepEqual(detailCalls.slice().sort(),['c12','c3','c3','c3']);
 assert.deepEqual(renderedNames,['链接-link-1_配置图/3_配置3.png','链接-link-1_配置图/12_配置12.png']);

 // 验证 readLatestSavedConfigsBatched 限制并发 ≤ 3 且处理 503 重试与草稿跳过。
 let inflight=0,maxInflight=0,flaky=1;
 const batchClient={
  detail:async id=>{
   inflight++;maxInflight=Math.max(maxInflight,inflight);
   await new Promise(r=>setTimeout(r,2));
   inflight--;
   if(id==='c1'&&flaky-->0)throw new NasApiError('SERVICE_UNAVAILABLE',503);
   if(id==='c2')return {document:{...linkConfigs[1],productDraft:true}};
   return {document:linkConfigs.find(c=>c.id===id)};
  },
 };
 const batchRead=await readLatestSavedConfigsBatched(batchClient,'intel',linkConfigs.slice(0,14).map(c=>c.id),{batchSize:12,concurrency:3,retryOptions:{baseDelayMs:1,sleep:async()=>{}}});
 assert.ok(maxInflight<=3,'单批并发必须 ≤ 3');
 assert.equal(batchRead.configs.length,13);
 assert.equal(batchRead.skipped.length,1);
 assert.equal(batchRead.skipped[0].id,'c2');

 // 验证写请求遇到 503 绝不自动重试（调用次数严格为 1）。
 let postCalls=0;
 const writeClient=createNasApiClient({
  shopId:'intel',
  nativeRequest:async(_,opts)=>{
   if(opts.method==='POST')postCalls++;
   return Response.json({ok:false,error:'SERVICE_UNAVAILABLE'},{status:503});
  },
 });
 await assert.rejects(writeClient.workspaceWrite('costs',{operation_id:crypto.randomUUID(),changes:[]}),{code:'SAVE_STATUS_UNKNOWN',status:503});
 assert.equal(postCalls,1,'POST 写请求遇到 503 严禁自动重试');

 // 验证 retryReadOnlyGet 超过最大重试次数后抛出原错误。
 let attempts=0;
 await assert.rejects(retryReadOnlyGet(async()=>{attempts++;throw new NasApiError('SERVICE_UNAVAILABLE',503);},{maxRetries:3,baseDelayMs:1,sleep:async()=>{}}),{code:'SERVICE_UNAVAILABLE',status:503});
 assert.equal(attempts,4);
});

test('acceptNasPlan 半程不触发成本重载风暴，批量操作弹窗逐批追踪错误且重试先查回执',async()=>{
 const changes=Array.from({length:205},(_,i)=>({id:String(i+1),action:'erp_sync'}));
 const plan=buildNasOperationPlan('costs',changes);
 assert.equal(plan.batches.length,3);

 let saved,writes=0,receipts=0;
 const storage={get:async()=>structuredClone(saved),put:async(_,v)=>{saved=structuredClone(v);}};
 const client={
  workspaceReceipt:async opId=>{
   receipts++;
   if(receipts===1)throw new NasApiError('NOT_FOUND',404);
   return {shop_id:'intel',kind:'costs',operation_id:opId,changes:plan.batches[1].body.changes.map(c=>({id:c.id,version:'2'}))};
  },
  workspaceWrite:async(kind,body)=>{
   writes++;
   if(body.operation_id===plan.batches[1].body.operation_id&&writes===2){
    throw new NasApiError('SAVE_STATUS_UNKNOWN',504);
   }
   return {shop_id:'intel',kind,operation_id:body.operation_id,changes:body.changes.map(c=>({id:c.id,version:'2'}))};
  },
 };
 const queue=createNasOperationQueue({client,storage,key:'cost-storm'});
 await queue.add(plan);
 await assert.rejects(queue.submit(),{code:'SAVE_STATUS_UNKNOWN'});

 const midPlan=await queue.read();
 assert.equal(isNasPlanSettled(midPlan),false);
 assert.equal(shouldReloadCostPlanScope(midPlan),false,'Batch 1 为 unknown 且 Batch 2 待发时严禁触发全店成本重载风暴');
 const rows=summarizeNasPlanBatches(midPlan);
 assert.deepEqual(rows.map(r=>r.status),['done','unknown','ready']);
 assert.equal(rows[0].confirmedCount,100);
 assert.equal(rows[1].operationId,plan.batches[1].body.operation_id);
 assert.match(rows[1].errorSummary,/SAVE_STATUS_UNKNOWN/);

 // 重试 Batch 1（先查原回执 404 再按原号原正文重试）后，Batch 2 仍为 ready -> 仍不触发重载风暴。
 const afterRetry=await queue.retry(plan.id);
 assert.equal(receipts,1,'重试前必须先查原回执');
 assert.equal(shouldReloadCostPlanScope(afterRetry),false,'尚有 ready 批次待续时不触发全店重载');
 assert.equal(summarizeNasPlanBatches(afterRetry)[1].errorSummary,'','确认后应清空旧错误摘要');

 // 续发 Batch 2 完成全部批次后才允许统一刷新。
 const finished=await queue.submit(undefined,plan.id);
 assert.equal(isNasPlanSettled(finished),true);
 assert.equal(shouldReloadCostPlanScope(finished),true,'全部批次闭合后统一刷新一次');
});

test('主卡 570：原生目录模式结构化进度（snapshot 与 missing）、写盘回执确认前绝不提前 +1、失败独立统计且原记录零修改',async()=>{
 const writeCalls=[];
 const forbid=name=>(...args)=>{writeCalls.push({name,args});throw Error('禁止调用写或同步接口: '+name);};
 const store=stockHistoryStore('intel-570-folder',{indexedDB:fakeIndexedDB,legacyStorage:null});
 const configs=[
  makeConfig('f1','fp1','主机A',{shopId:'intel-570-folder'}),
  makeConfig('f2','fp1','主机B',{shopId:'intel-570-folder'}),
 ];
 const originalRecord={
  id:'rec-folder-1',shopId:'intel-570-folder',shopName:'英特尔',savedAt:'2026-12-27T10:00:00.000Z',
  savePhase:'confirmed',hasSnapshot:true,
  configs:configs.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
  tasks:[],exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
  imagePhase:'idle',imageBatch:null,images:0,directory:'',
 };
 await store.save(originalRecord,configs);

 // 历史重导不注入 updateImageReceipt，且带入全部禁止写方法挂桩，验证零调用、零篡改。
 let appendSeq=0;
 const folderDir='C:/mock-570/批量替换_2026-12-27';
 const exporter=createStockImageExporter({
  readSnapshots:id=>store.getSnapshots(id),
  renderImage:async()=>({canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>true,
  openFolder:async()=>({
   directory:folderDir,
   openSubfolder:async()=>{},
   append:async file=>{
    if(file.name.endsWith('.json'))return {ok:true,directory:folderDir,files:[file.name]};
    appendSeq++;
    // 第 2 张模拟显式写盘失败，第 3 张模拟缺失 files 回执；只有第 1、4 张真正确认落盘。
    if(appendSeq===2)return {ok:false,error:'磁盘空间不足'};
    if(appendSeq===3)return {ok:true,directory:folderDir,files:[]};
    return {ok:true,directory:folderDir,files:[file.name]};
   },
   finish:async()=>({ok:true}),
  }),
  locks:null,
  apply:forbid('apply'),
  commitNasConfigs:forbid('commitNasConfigs'),
  rematch:forbid('rematch'),
  notifyDetailReplaceSaved:forbid('notifyDetailReplaceSaved'),
  workspaceWrite:forbid('workspaceWrite'),
 });

 const events=[],statuses=[];
 const res=await exporter.run(await store.get('rec-folder-1'),{
  source:'snapshot',mode:'full',layouts:['long','square'],
  onStatus:t=>statuses.push(t),
  onProgress:ev=>events.push(ev),
 });

 // 1) 准备阶段算出清单前 total 必须为 null，选目录阶段才出现真实 total=4。
 assert.equal(events[0].phase,'preparing');
 assert.equal(events[0].subphase,'reading_snapshot');
 assert.equal(events[0].total,null,'真实清单算出前不得展示假总数');
 assert.equal(events[0].completed,0);
 const selectEv=events.find(e=>e.subphase==='selecting_folder');
 assert.equal(selectEv.total,4);
 assert.equal(selectEv.completed,0);

 // 2) 渲染与写盘前 completed 绝不提前 +1；仅收到有效写盘回执后才 +1。
 const renderEvents=events.filter(e=>e.phase==='rendering'&&e.subphase==='rendering_image');
 assert.equal(renderEvents.length,4);
 assert.deepEqual(renderEvents.map(e=>e.completed),[0,1,1,1],'第 2、3 张未确认写盘成功，completed 绝不提前递增');
 assert.equal(renderEvents[0].currentItem.configName,'主机A');
 assert.equal(renderEvents[0].currentItem.layoutLabel,'配置图');
 assert.equal(renderEvents[1].currentItem.layoutLabel,'SKU 图');

 const preWriteEvents=events.filter(e=>e.subphase==='writing_image');
 const postWriteEvents=events.filter(e=>e.subphase==='wrote_image');
 assert.deepEqual(preWriteEvents.map(e=>e.completed),[0,1,1,1],'调用 native.append 前 completed 未提前 +1');
 assert.deepEqual(postWriteEvents.map(e=>e.completed),[1,2],'仅 2 张收到有效写盘回执，completed 仅递增 2 次');

 const manifestEv=events.find(e=>e.subphase==='writing_manifest');
 assert.equal(manifestEv.phase,'writing');
 assert.equal(manifestEv.currentItem.fileName,'导出结果.json');
 assert.equal(manifestEv.completed,2);

 // 3) 终态精确回报计数与失败明细，原持久化历史记录零修改。
 const terminal=events.at(-1);
 assert.equal(terminal.phase,'partial');
 assert.equal(terminal.total,4);
 assert.equal(terminal.completed,2);
 assert.equal(terminal.savedCount,2);
 assert.equal(terminal.failedCount,2);
 assert.equal(terminal.skippedCount,0);
 assert.equal(terminal.directory,folderDir);
 assert.equal(terminal.zipDownloaded,false);
 assert.equal(terminal.failures.length,2);
 assert.match(terminal.failures[0].error,/磁盘空间不足/);
 assert.match(terminal.failures[1].error,/未收到图片保存回执/);
 assert.equal(res.phase,'partial');
 assert.equal(res.total,4);
 assert.equal(res.completed,2);
 assert.equal(res.source,'snapshot');
 assert.equal(res.mode,'full');
 assert.ok(statuses.length>0,'保留 onStatus 完全向后兼容');
 assert.equal(writeCalls.length,0,'业务写/同步接口调用次数必须严格为 0');

 const persistedAfter=await store.get('rec-folder-1');
 assert.equal(persistedAfter.imagePhase,'idle','历史本机重导严禁修改原保存图片阶段');
 assert.equal(persistedAfter.imageBatch,null,'历史本机重导严禁覆盖原保存回执');
 assert.equal(persistedAfter.images,0);

 // 4) missing 补缺模式：原记录有 2 张已交付 + 2 张失败，补缺只导出缺失的 2 张并写导出清单_补缺.json。
 const partialRecord={
  ...persistedAfter,
  imagePhase:'partial',
  images:2,
  imageBatch:{
   id:'orig-batch-1',source:'snapshot',directory:'C:/orig',total:4,savedCount:2,failedCount:2,skippedCount:0,
   files:[
    {key:stockImageEntryKey('f1','long'),state:'saved',name:'f1-long.png'},
    {key:stockImageEntryKey('f1','square'),state:'failed',name:'f1-square.png',error:'旧失败'},
    {key:stockImageEntryKey('f2','long'),state:'failed',name:'f2-long.png',error:'旧失败'},
    {key:stockImageEntryKey('f2','square'),state:'saved',name:'f2-square.png'},
   ],
  },
 };
 const missingEvents=[],missingWritten=new Map();
 const missingExporter=createStockImageExporter({
  readSnapshots:id=>store.getSnapshots(id),
  renderImage:async()=>({canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>true,
  openFolder:async()=>({
   directory:'C:/mock-570/补缺',
   openSubfolder:async()=>{},
   append:async file=>{missingWritten.set(file.name,file.bytes);return {ok:true,directory:'C:/mock-570/补缺',files:[file.name]};},
   finish:async()=>({ok:true}),
  }),
  locks:null,
 });
 const missingRes=await missingExporter.run(partialRecord,{
  source:'snapshot',mode:'missing',layouts:['long','square'],
  onProgress:ev=>missingEvents.push(ev),
 });
 assert.equal(missingRes.phase,'completed');
 assert.equal(missingRes.total,2,'补缺模式真实总数应为缺失的 2 张');
 assert.equal(missingRes.completed,2);
 assert.equal(missingRes.savedCount,2,'历史本机补缺仅计本次实际写入 2 张，不混入原目录旧图');
 assert.equal(missingRes.historicalSavedCount,2,'历史已交付数应单独列示');
 assert.equal(missingRes.failedCount,0);
 assert.equal(missingRes.mode,'missing');
 assert.equal(missingEvents.find(e=>e.subphase==='writing_manifest').currentItem.fileName,'导出清单_补缺.json');
 assert.doesNotMatch(missingEvents.at(-1).message,/共 4 张/,'补缺 2/2 正文严禁误写共 4 张');
 assert.match(missingEvents.at(-1).message,/本次写盘 2\/2 张/);
 const missingManifest=JSON.parse(new TextDecoder().decode(missingWritten.get('导出清单_补缺.json')));
 assert.equal(missingManifest.expected,2);
 assert.equal(missingManifest.delivered.length,2,'补缺清单 delivered 仅列本次写入新目录的 2 张');
 assert.equal(missingManifest.previousDelivered.length,2,'原目录已交付旧图单独归入 previousDelivered 并标明原目录');
 assert.ok(missingManifest.previousDelivered.every(item=>item.directory==='C:/orig'));
});

test('主卡 570 返修：单图种补缺不混未选历史失败、补缺全失败不报部分完成、全跳过/无需补缺/空集零输出不报100%且区分清单写盘失败',async()=>{
 const store=stockHistoryStore('intel-570-rework',{indexedDB:fakeIndexedDB,legacyStorage:null});
 const configs=[
  makeConfig('m1','mp1','办公版1',{shopId:'intel-570-rework'}),
  makeConfig('m2','mp1','办公版2',{shopId:'intel-570-rework'}),
 ];
 const partialRecord={
  id:'rec-rework-1',shopId:'intel-570-rework',shopName:'英特尔',savedAt:'2026-12-27T14:00:00.000Z',
  savePhase:'confirmed',hasSnapshot:true,
  configs:configs.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
  tasks:[],exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},
  imagePhase:'partial',images:2,directory:'D:/OrigSaved/批量替换',
  imageBatch:{
   id:'orig-rw-1',source:'snapshot',directory:'D:/OrigSaved/批量替换',total:4,savedCount:2,failedCount:2,skippedCount:0,
   files:[
    {key:stockImageEntryKey('m1','long'),name:'办公版1_配置图.png',layout:'long',state:'saved',directory:'D:/OrigSaved/批量替换'},
    {key:stockImageEntryKey('m1','square'),name:'办公版1_SKU图.png',layout:'square',state:'failed',error:'原保存时磁盘超时'},
    {key:stockImageEntryKey('m2','long'),name:'办公版2_配置图.png',layout:'long',state:'failed',error:'原保存时权限拒绝'},
    {key:stockImageEntryKey('m2','square'),name:'办公版2_SKU图.png',layout:'square',state:'saved',directory:'D:/OrigSaved/批量替换'},
   ],
  },
 };
 await store.save(partialRecord,configs);

 // 1) 单图种补缺（仅选配置图 long）：只补 m2 long（1/1），严禁混入未选的 m1 square 历史失败。
 const singleEvents=[];
 const singleExporter=createStockImageExporter({
  readSnapshots:id=>store.getSnapshots(id),
  renderImage:async()=>({canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>true,
  openFolder:async()=>({
   directory:'D:/LocalReexport/single',
   openSubfolder:async()=>{},
   append:async file=>({ok:true,directory:'D:/LocalReexport/single',files:[file.name]}),
   finish:async()=>({ok:true}),
  }),
  locks:null,
 });
 const singleRes=await singleExporter.run(partialRecord,{
  source:'snapshot',mode:'missing',layouts:['long'],onProgress:ev=>singleEvents.push(ev),
 });
 assert.equal(singleRes.phase,'completed','仅选配置图 1/1 成功必须判为 completed');
 assert.equal(singleRes.total,1);
 assert.equal(singleRes.completed,1);
 assert.equal(singleRes.failedCount,0,'严禁混入未勾选的原 SKU 历史失败');
 assert.deepEqual(singleRes.failures,[]);
 assert.equal(singleEvents.at(-1).stageLabel,'重导完成');

 // 2) 补缺 2/2 写图全拒：本次 0/2 成功、2 失败，必须明确判为 failed，严禁因原批次已有 2 张已交付而报 partial。
 const allFailEvents=[];
 const allFailExporter=createStockImageExporter({
  readSnapshots:id=>store.getSnapshots(id),
  renderImage:async()=>({canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>true,
  openFolder:async()=>({
   directory:'D:/LocalReexport/allfail',
   openSubfolder:async()=>{},
   append:async file=>file.name.endsWith('.json')
    ?{ok:true,directory:'D:/LocalReexport/allfail',files:[file.name]}
    :{ok:false,files:[],error:'合成写盘拒绝 '+file.name},
   finish:async()=>({ok:true}),
  }),
  locks:null,
 });
 const allFailRes=await allFailExporter.run(partialRecord,{
  source:'snapshot',mode:'missing',layouts:['long','square'],onProgress:ev=>allFailEvents.push(ev),
 });
 assert.equal(allFailRes.phase,'failed','补缺 2 张写图全拒必须判为 failed，严禁报 partial');
 assert.equal(allFailRes.total,2);
 assert.equal(allFailRes.completed,0);
 assert.equal(allFailRes.failedCount,2);
 assert.equal(allFailRes.imageFailedCount,2);
 assert.equal(allFailRes.directory,'','0 张落盘时严禁展示输出目录');
 assert.equal(allFailRes.zeroOutput,true);
 assert.equal(allFailEvents.at(-1).stageLabel,'重导失败');

 // 3) latest 全删除/全跳过（在 missing 模式下）：0 目录会话、0 输出、绝不报「无需补缺」或「重导完成」、不带旧目录。
 let folderOpenCalls=0;
 const skippedEvents=[];
 const allSkippedExporter=createStockImageExporter({
  readSnapshots:async()=>[],
  readLatestConfigs:async rec=>({configs:[],skipped:rec.configs.map(c=>({id:c.id,name:c.name,reason:'配置已删除，已跳过'}))}),
  renderImage:async()=>{throw Error('全跳过不应触发渲染');},
  canOpenFolder:()=>true,
  openFolder:async()=>{folderOpenCalls++;return {cancelled:true};},
  locks:null,
 });
 const skippedRes=await allSkippedExporter.run(partialRecord,{
  source:'latest',mode:'missing',layouts:['long','square'],onProgress:ev=>skippedEvents.push(ev),
 });
 assert.equal(folderOpenCalls,0,'全跳过不得弹窗选文件夹');
 assert.equal(skippedRes.phase,'skipped');
 assert.equal(skippedRes.subphase,'all_skipped');
 assert.equal(skippedRes.zeroOutput,true);
 assert.equal(skippedRes.total,0);
 assert.equal(skippedRes.completed,0);
 assert.equal(skippedRes.skippedCount,2,'仅补缺下统计尚未交付的 2 个跳过目标');
 assert.equal(skippedRes.directory,'','全跳过严禁把原旧目录冒充为本次输出');
 assert.doesNotMatch(skippedEvents.at(-1).message,/无需补缺|均已导出完成/);
 assert.equal(skippedEvents.at(-1).stageLabel,'无可导出项');

 // 4) 真正「无需补缺」与「空集」：均零输出、不带旧目录。
 const allDoneRecord={
  ...partialRecord,
  imagePhase:'completed',images:4,
  imageBatch:{
   ...partialRecord.imageBatch,savedCount:4,failedCount:0,
   files:partialRecord.imageBatch.files.map(f=>({...f,state:'saved',error:''})),
  },
 };
 const noMissingEvents=[];
 const noMissingRes=await singleExporter.run(allDoneRecord,{
  source:'snapshot',mode:'missing',layouts:['long','square'],onProgress:ev=>noMissingEvents.push(ev),
 });
 assert.equal(noMissingRes.subphase,'no_missing');
 assert.equal(noMissingRes.zeroOutput,true);
 assert.equal(noMissingRes.total,0);
 assert.equal(noMissingRes.completed,0);
 assert.equal(noMissingRes.directory,'','无需补缺零输出不得把旧目录当作本次输出');
 assert.equal(noMissingEvents.at(-1).stageLabel,'无需补缺');

 const emptyExporter=createStockImageExporter({
  readSnapshots:async()=>[makeConfig('other','other-prod','其他配置',{shopId:'other-shop'})],
  renderImage:async()=>{throw Error('空集不应渲染');},
  canOpenFolder:()=>false,
  download:()=>{throw Error('空集不应下载');},
  locks:null,
 });
 const emptyRes=await emptyExporter.run(partialRecord,{source:'snapshot',mode:'full',layouts:['long']});
 assert.equal(emptyRes.phase,'skipped');
 assert.equal(emptyRes.subphase,'empty');
 assert.equal(emptyRes.zeroOutput,true);
 assert.equal(emptyRes.directory,'');

 // 5) 图片 2/2 全部写盘成功，但导出清单写盘被拒：明确区分图片已写盘 2/2 与清单写入失败。
 const manifestEvents=[];
 const manifestExporter=createStockImageExporter({
  readSnapshots:id=>store.getSnapshots(id),
  renderImage:async()=>({canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>true,
  openFolder:async()=>({
   directory:'D:/LocalReexport/manifest-fail',
   openSubfolder:async()=>{},
   append:async file=>file.name.endsWith('.json')
    ?{ok:false,files:['a.png','b.png'],error:'清单拒绝写入'}
    :{ok:true,directory:'D:/LocalReexport/manifest-fail',files:[file.name]},
   finish:async()=>({ok:true}),
  }),
  locks:null,
 });
 const manifestRes=await manifestExporter.run(partialRecord,{
  source:'snapshot',mode:'missing',layouts:['long','square'],onProgress:ev=>manifestEvents.push(ev),
 });
 assert.equal(manifestRes.phase,'partial');
 assert.equal(manifestRes.subphase,'manifest_failed');
 assert.equal(manifestRes.total,2);
 assert.equal(manifestRes.completed,2);
 assert.equal(manifestRes.imageFailedCount,0,'图片全部写盘成功，图片失败数必须为 0');
 assert.equal(manifestRes.manifestFailedCount,1,'清单失败必须独立计数');
 assert.equal(manifestRes.failures.length,1);
 assert.equal(manifestRes.failures[0].kind,'manifest');
 assert.equal(manifestRes.failures[0].name,'导出清单_补缺.json');
 assert.equal(manifestRes.directory,'D:/LocalReexport/manifest-fail','2 张图片已真实落盘，应保留真实输出目录');
 assert.equal(manifestEvents.at(-1).stageLabel,'图片已完成（清单写入失败）');
 assert.match(manifestEvents.at(-1).message,/图片已全部写盘（2\/2 张），但导出清单（导出清单_补缺\.json）写入失败/);
});

test('主卡 570：ZIP 模式区分渲染装包、ZIP 打包与发起浏览器下载，且全失败时不触发下载',async()=>{
 const configs=[makeConfig('z1','zp1','配置Z1',{shopId:'intel-570-zip'})];
 const record={
  id:'rec-zip-1',shopId:'intel-570-zip',shopName:'英特尔',savedAt:'2026-12-27T11:00:00.000Z',
  savePhase:'confirmed',hasSnapshot:true,
  configs:configs.map(c=>({id:c.id,name:c.name,productId:c.productId,product:c.product})),
  tasks:[],exportOptions:{exportScope:'changed',layouts:['long','square'],skuMode:'padded'},imagePhase:'idle',
 };
 const downloads=[];
 const events=[];
 const exporter=createStockImageExporter({
  readSnapshots:async()=>configs,
  renderImage:async()=>({canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>false,
  download:(blob,name)=>downloads.push({size:blob.size,name}),
  locks:null,
 });

 const res=await exporter.run(record,{source:'snapshot',mode:'full',layouts:['long','square'],onProgress:ev=>events.push(ev)});
 assert.equal(res.phase,'completed');
 assert.equal(res.total,2);
 assert.equal(res.completed,2);
 assert.equal(res.zipDownloaded,true);
 assert.equal(res.directory,'','ZIP 模式严禁冒充本地目录已落盘');
 assert.equal(downloads.length,1);
 assert.match(downloads[0].name,/\.zip$/);

 const renderStarts=events.filter(e=>e.subphase==='rendering_image');
 const packedEvents=events.filter(e=>e.subphase==='packed_image');
 const zipPackEv=events.find(e=>e.subphase==='packing_zip');
 assert.deepEqual(renderStarts.map(e=>e.completed),[0,1]);
 assert.deepEqual(packedEvents.map(e=>e.completed),[1,2]);
 assert.equal(zipPackEv.phase,'writing');
 assert.equal(zipPackEv.stageLabel,'ZIP 打包中');
 assert.equal(events.at(-1).stageLabel,'已发起 ZIP 下载');
 assert.equal(events.at(-1).zipDownloaded,true);

 // 全部图片失败场景：严禁触发 ZIP 下载，终态为 failed 且 completed === 0。
 const failDownloads=[];
 const failEvents=[];
 const failExporter=createStockImageExporter({
  readSnapshots:async()=>configs,
  renderImage:async()=>{throw Error('模拟画布渲染失败');},
  canOpenFolder:()=>false,
  download:(blob,name)=>failDownloads.push({blob,name}),
  locks:null,
 });
 const failRes=await failExporter.run(record,{source:'snapshot',mode:'full',layouts:['long','square'],onProgress:ev=>failEvents.push(ev)});
 assert.equal(failRes.phase,'failed');
 assert.equal(failRes.completed,0);
 assert.equal(failRes.savedCount,0);
 assert.equal(failRes.failedCount,2);
 assert.equal(failRes.zipDownloaded,false);
 assert.equal(failDownloads.length,0,'全部失败时不得发起空 ZIP 下载');
 assert.equal(failEvents.at(-1).phase,'failed');
});

test('主卡 570：latest 模式分批拉取进度、草稿/删除跳过独立统计与取消选目录（cancelled）',async()=>{
 const liveConfig=makeConfig('l1','lp1','正常配置1',{shopId:'intel-570-latest'});
 const draftConfig=makeConfig('l2','lp1','草稿配置2',{shopId:'intel-570-latest',productDraft:true});
 const record={
  id:'rec-latest-1',shopId:'intel-570-latest',shopName:'英特尔',savedAt:'2026-12-27T12:00:00.000Z',
  savePhase:'confirmed',hasSnapshot:false,
  configs:[
   {id:'l1',name:'正常配置1',productId:'lp1',product:'链接-lp1'},
   {id:'l2',name:'草稿配置2',productId:'lp1',product:'链接-lp1'},
   {id:'l3',name:'已删配置3',productId:'lp1',product:'链接-lp1'},
  ],
  tasks:[],exportOptions:{exportScope:'changed',layouts:['long'],skuMode:'padded'},imagePhase:'idle',
 };
 const client={
  detail:async id=>{
   if(id==='l1')return {document:liveConfig};
   if(id==='l2')return {document:draftConfig};
   throw new NasApiError('NOT_FOUND',404);
  },
 };
 const events=[];
 let cancelFolder=false;
 const exporter=createStockImageExporter({
  readSnapshots:async()=>[],
  readLatestConfigs:async(rec,{signal,onProgress})=>readLatestSavedConfigsBatched(
   client,rec.shopId,rec.configs.map(c=>c.id),{batchSize:2,concurrency:1,signal,onProgress,retryOptions:{baseDelayMs:1,sleep:async()=>{}}}
  ),
  renderImage:async()=>({canvas:{width:1400,height:2000,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>true,
  openFolder:async()=>cancelFolder?{cancelled:true}:{
   directory:'C:/mock-570/latest',
   openSubfolder:async()=>{},
   append:async file=>({ok:true,directory:'C:/mock-570/latest',files:[file.name]}),
   finish:async()=>({ok:true}),
  },
  locks:null,
 });

 const res=await exporter.run(record,{source:'latest',mode:'full',layouts:['long'],onProgress:ev=>events.push(ev)});
 const fetchEvents=events.filter(e=>e.subphase==='reading_latest'&&e.fetchProgress);
 assert.ok(fetchEvents.length>=2,'latest 模式应持续上报分批拉取进度');
 assert.ok(fetchEvents.every(e=>e.total===null),'拉取最新配置阶段真实导出总数尚未算出，total 必须保持 null');
 assert.equal(fetchEvents.at(-1).fetchProgress.loaded,3);
 assert.equal(fetchEvents.at(-1).fetchProgress.total,3);

 assert.equal(res.phase,'completed');
 assert.equal(res.total,1,'仅 1 套正常配置进入真实导出总数');
 assert.equal(res.completed,1,'跳过项绝不混入已完成数');
 assert.equal(res.savedCount,1);
 assert.equal(res.skippedCount,2);
 assert.equal(res.skippedItems.length,2);
 assert.match(res.skippedItems[0].reason,/草稿/);
 assert.match(res.skippedItems[1].reason,/删除|归档/);

 // 取消选择文件夹：精确落入 cancelled 终态。
 cancelFolder=true;
 const cancelEvents=[];
 const cancelRes=await exporter.run(record,{source:'latest',mode:'full',layouts:['long'],onProgress:ev=>cancelEvents.push(ev)});
 assert.equal(cancelRes.phase,'cancelled');
 assert.equal(cancelRes.total,1);
 assert.equal(cancelRes.completed,0);
 assert.equal(cancelRes.skippedCount,2);
 assert.equal(cancelRes.directory,'');
 assert.equal(cancelRes.zipDownloaded,false);
 assert.equal(cancelEvents.at(-1).phase,'cancelled');
 assert.equal(cancelEvents.at(-1).stageLabel,'已取消');
});

test('主卡 570：无 navigator.locks 环境下 snapshot 与 latest 跨实例复用共享记录锁严格互斥',async()=>{
 const c1=makeConfig('m1','mp1','配置M1',{shopId:'intel-570-lock'});
 const c2=makeConfig('m2','mp2','配置M2',{shopId:'intel-570-lock'});
 const c3=makeConfig('m1','mp1','配置M1',{shopId:'jonsbo-570-lock'});
 const rec1={
  id:'same-rec',shopId:'intel-570-lock',shopName:'英特尔',savedAt:'2026-12-27T13:00:00.000Z',
  savePhase:'confirmed',hasSnapshot:true,configs:[{id:'m1',name:'配置M1',productId:'mp1',product:'链接-mp1'}],tasks:[],imagePhase:'idle',
 };
 const rec2={...rec1,id:'other-rec',configs:[{id:'m2',name:'配置M2',productId:'mp2',product:'链接-mp2'}]};
 const recOtherShop={...rec1,shopId:'jonsbo-570-lock',shopName:'乔思伯'};

 let releaseFirst,enteredFirst;
 const firstEntered=new Promise(resolve=>{enteredFirst=resolve;});
 const firstGate=new Promise(resolve=>{releaseFirst=resolve;});

 const snapshotExporter=createStockImageExporter({
  readSnapshots:async()=>[c1],
  renderImage:async()=>({canvas:{width:100,height:100,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>true,
  openFolder:async()=>{
   enteredFirst();
   await firstGate;
   return {cancelled:true};
  },
  locks:null,
 });
 const latestExporter=createStockImageExporter({
  readSnapshots:async()=>[c2],
  readLatestConfigs:async rec=>({configs:[rec.shopId==='jonsbo-570-lock'?c3:rec.id==='other-rec'?c2:c1],skipped:[]}),
  renderImage:async()=>({canvas:{width:100,height:100,toBlob:cb=>cb(new Blob(['png']))},overflow:false}),
  canOpenFolder:()=>false,
  download:()=>{},
  locks:null,
 });

 // 1) snapshot 实例占住 (intel-570-lock, same-rec) 锁。
 const p1=snapshotExporter.run(rec1,{source:'snapshot',mode:'full',layouts:['long']});
 await firstEntered;

 // 2) 另一独立 latest 实例对同一 (shopId, recordId) 必须立即被共享锁互斥拒绝。
 await assert.rejects(
  latestExporter.run(rec1,{source:'latest',mode:'full',layouts:['long']}),
  /正在导出中/
 );

 // 3) 不同记录或不同店铺互不阻塞。
 const otherRecRes=await latestExporter.run(rec2,{source:'latest',mode:'full',layouts:['long']});
 assert.equal(otherRecRes.phase,'completed');
 const otherShopRes=await latestExporter.run(recOtherShop,{source:'latest',mode:'full',layouts:['long']});
 assert.equal(otherShopRes.phase,'completed');

 // 4) 首个任务结束后锁释放，后续可再次正常启动。
 releaseFirst();
 assert.equal((await p1).phase,'cancelled');
 const afterRelease=await latestExporter.run(rec1,{source:'latest',mode:'full',layouts:['long']});
 assert.equal(afterRelease.phase,'completed');
});
