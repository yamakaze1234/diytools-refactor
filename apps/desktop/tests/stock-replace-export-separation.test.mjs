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
