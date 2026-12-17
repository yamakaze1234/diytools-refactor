// 合成回执，覆盖直接匹配、断线恢复、跨页核验与导图隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import {matchRecord,matchChoice} from '../public/workbench/batch-record-erp.js';

function fixture(n=3){
 const rows=Array.from({length:n},(_,i)=>({id:String(i),sku:String(i),spu:'9',bom:[],state:'pending'}));
 const picked=new Set(rows.map(r=>r.id)),record={id:'record-1',shopId:'intel',rows},calls=[],saved=[];
 const status={connected:true,supportsShopMatching:true,supportsRecordBindingHold:true,supportsDirectUpdate:true,supportsDirectCreate:true};
 const job={phase:'done',matchingProtocol:2,direct:true,updateOnly:true,...status,recordId:record.id,bindingBlocks:{goodsIds:[],skus:[]},
  items:rows.map(r=>({configId:r.id,action:'update',state:'verified'}))};
 let current=null;
 const api={signal:new AbortController().signal,progress:()=>{},save:async()=>saved.push(structuredClone(record)),
  snapshots:async ids=>ids.map(id=>({configId:id,localShopId:'intel',sku:id,spu:'9',actualParts:[]})),
  request:async({action,payload})=>{
   calls.push({action,payload});
   if(action==='status')return status;
   if(action==='match_direct'){
    assert.equal(payload.allowCreate,undefined);
    assert.match(payload.jobId,/^[a-f0-9]{32}$/);
    assert.deepEqual([payload.recordId,payload.mode,payload.updateOnly,payload.matchingProtocol],[record.id,'rematch',true,2]);
    const ids=payload.items.map(i=>i.configId);
    assert.deepEqual(saved.at(-1).rows.filter(r=>r.state==='unknown'&&r.jobId===payload.jobId).map(r=>r.id),ids);
    current={...job,id:payload.jobId,items:job.items.filter(i=>ids.includes(i.configId))};
   }else if(action==='match_recover'){
    assert.equal(payload.jobId,current.id);current.phase='done';
    for(const item of current.items)if(item.pendingStep)Object.assign(item,{state:'verified',pendingStep:null});
   }else assert.equal(action,'match_status');
   const offset=payload.offset||0;
   return {job:current&&{...current,total:current.items.length,offset,items:current.items.slice(offset,offset+50)}};
  }};
 return {job,status,api,record,picked,calls,rows,saved,run:()=>matchRecord(record,picked,api)};
}
test('勾选后只直接提交一次，清空和已成功均不可写',async()=>{
 const f=fixture();f.picked.clear();await f.run();assert.equal(f.calls.length,0);
 f.picked.add('1');await f.run();await f.run();
 assert.deepEqual(f.calls.map(c=>c.action),['status','match_status','match_direct']);
 assert.deepEqual(f.rows.map(r=>r.state),['pending','done','pending']);
});
test('分页标记已核验、未绑、冲突和未发项，只重试未发项',async()=>{
 const f=fixture(55);
 Object.assign(f.job.items[50],{action:'unbound',state:'skipped'});
 Object.assign(f.job.items[51],{action:'conflict',state:'conflict',reason:'机器人改绑',blockCode:'BINDING_CONFLICT'});
 f.job.bindingBlocks.skus=['51'];f.job.phase='partial';
 f.job.items[52].state='pending';f.job.items[53].state='not_run';
 await f.run();
 assert.deepEqual(f.rows.slice(50).map(r=>r.state),['unbound','blocked','retry','retry','done']);
 assert.equal(matchChoice(f.rows,f.picked).label,'重试失败项');
 f.job.items[52].state=f.job.items[53].state='verified';await f.run();
 assert.deepEqual(f.calls.at(-1).payload.items.map(i=>i.configId),['52','53']);
 assert.equal(f.rows[51].reason,'机器人改绑');
});
test('断线预落未知，回读前禁止重发，回读不调用写接口',async()=>{
 const f=fixture(),request=f.api.request;
 f.job.phase='needs_review';Object.assign(f.job.items[0],{state:'running',pendingStep:{operation:'save_bom'}});
 f.api.request=async input=>{const result=await request(input);if(input.action==='match_direct')throw Error('断线');return result;};
 await assert.rejects(f.run(),/断线/);assert.ok(f.rows.every(r=>r.state==='unknown'));
 await f.run();assert.ok(f.rows.every(r=>r.state==='done'));
 assert.equal(f.calls.filter(c=>c.action==='match_direct').length,1);assert.equal(f.calls.at(-1).action,'match_recover');
});
test('找不到原任务或直接匹配标记不符时保留未知',async()=>{
 const f=fixture();f.job.direct=false;await assert.rejects(f.run(),/回执/);
 const g=fixture();g.record.rows=f.rows;await assert.rejects(g.run(),/原回执/);
 assert.ok(f.rows.every(r=>r.state==='unknown'));assert.ok(!g.calls.some(c=>c.action==='match_direct'));
});
test('旧能力、历史未核实重试、保存后配置漂移均不允许写入',async()=>{
 for(const field of ['supportsDirectUpdate','supportsRecordBindingHold','supportsShopMatching']){
  const f=fixture();delete f.status[field];await assert.rejects(f.run(),/更新/);assert.equal(f.calls.length,1);
 }
 const legacy=fixture(1);legacy.rows[0].state='retry';await legacy.run();assert.equal(legacy.rows[0].state,'blocked');assert.equal(legacy.calls.length,0);
 const f=fixture();f.rows[1].sku='100';await assert.rejects(f.run(),/已变化/);assert.ok(!f.calls.some(c=>c.action==='match_direct'));
});
test('写前停止不发送，轮询中停止只发一次停止命令',async()=>{
 const f=fixture(),stop=new AbortController();f.api.signal=stop.signal;
 f.api.save=async()=>stop.abort();await f.run();assert.ok(f.rows.every(r=>r.state==='retry'));assert.ok(!f.calls.some(c=>c.action==='match_direct'));
 const g=fixture(1),request=g.api.request,controller=new AbortController();g.api.signal=controller.signal;
 let stops=0;
 g.api.request=async input=>{
  if(input.action==='match_stop'){stops++;return {};}
  const result=await request(input);
  if(input.action==='match_direct'){controller.abort();result.job.active=true;}
  return result;
 };
 await g.run();assert.equal(stops,1);
});

test('导图逐文件回执支持后台补齐、重开只补缺、完整重导和店铺隔离',async()=>{
 const {indexedDB}=await import(process.env.BATCH_RECORD_INDEXEDDB||'fake-indexeddb');
 const {database,recordImageTask}=await import('../public/workbench/batch-records.js');
 const {exportBatchImages}=await import('../public/workbench/global-batch.js');
 const locks=new Set();
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(key,_,run)=>{
  if(locks.has(key))return run(null);
  locks.add(key);try{return await run({});}finally{locks.delete(key);}
 }}}});
 globalThis.indexedDB=indexedDB;
 try{
  const db=database('intel'),other=database('gigabyte');
  const record={id:'image-record',shopId:'intel',rows:[{id:'one',state:'blocked',reason:'共用套餐'}],
   options:{imageKind:'both',skuMode:'dedicated',configIds:['one','two','three']}};
  await db.save(record,[]);
  await other.save({...record,shopId:'gigabyte',image:'idle'},[]);
  const entries=Array.from({length:6},(_,i)=>({
   key:'file-'+i,name:'图片'+i+'.png',config:{id:String(i>>1),shopId:'intel',layout:i%2?'square':'long',style:'fixed'}
  }));
  const plan={entries,name:'合成文件夹'};
  const renderings=[],outputs=[];
  let partial=true,task;
  const api={draftFirst:true,save:async()=>assert.fail('补缺不能保存配置'),loadExportConfigs:async()=>assert.fail('补缺不能读取现用配置'),
   renderImage:async config=>{
    renderings.push([config.id,config.layout,config.style]);
    return {canvas:{toBlob:callback=>callback(new Blob(['png']))}};
   },
   saveFolder:async files=>{
    const names=files.filter(f=>f.name.endsWith('.png')).map(f=>f.name);
    outputs.push(names);
    return {ok:!partial,directory:'合成目录'+outputs.length,files:partial?names.slice(0,1):names};
   }};
  const launch=(owner,prepared,batchId,storage=db)=>exportBatchImages(api,[],()=>{},{
   preparedImages:prepared,prepareImageTask:recordImageTask(storage,owner,owner.options,batchId),onTask:t=>{task=t;}
  });
  await launch(record,plan);
  assert.equal((await db.list())[0].quantity,'1/6 张');
  assert.equal((await db.list())[0].image,'partial');
  partial=false;
  await task.retryFailed();
  assert.deepEqual(outputs[1],entries.slice(1).map(file=>file.name));
  assert.equal((await database('intel').list())[0].quantity,'6/6 张');
  assert.equal((await other.list())[0].image,'idle');
  assert.deepEqual((await db.list())[0].rows,record.rows);

  // 主动完整重导另开批次，晚到的旧批次回执不覆盖新记录。
  const oldBatch=record.imageBatch.id;
  partial=true;
  await launch(record,{...plan,entries:entries.slice(0,2)});
  assert.equal((await db.list())[0].quantity,'1/2 张');
  assert.notEqual(record.imageBatch.id,oldBatch);
  assert.equal(await db.imageReceipt(record.id,oldBatch,{phase:'completed',items:[],directory:'旧目录'}),null);
  const originalPanelTask=task;

  // 重开只读持久化的渲染输入，成功的第一张不进入渲染器或写出列表。
  const reopened=database('intel'),stored=await reopened.imageBatch(record.id);
  const missing=stored.record.imageBatch.files.filter(file=>file.state!=='saved').map(file=>file.key);
  partial=false;renderings.length=0;
  await launch(stored.record,{...stored.plan,entries:stored.plan.entries.filter(file=>missing.includes(file.key))},
   stored.record.imageBatch.id,reopened);
  assert.deepEqual(outputs.at(-1),['图片1.png']);
  assert.deepEqual(renderings,[['0','square','fixed']]);
  assert.equal((await reopened.list())[0].quantity,'2/2 张');
  assert.equal((await reopened.list())[0].image,'completed');
  assert.equal(originalPanelTask.phase,'completed');
  assert.equal(originalPanelTask.message,'已交付 2/2 张图片。');
  assert.ok(originalPanelTask.items.every(file=>file.state==='saved'&&!file.error));
  assert.deepEqual((await reopened.list())[0].rows,record.rows);
  assert.equal((await other.list())[0].image,'idle');

  // 主动完整重导仍可以选择两种图，稳定完成 2/2，导图不会重复保存业务。
  const snapshots=[{id:'one',shopId:'intel',productId:'p',product:'合成链接',spu:'900',name:'配置1',
   parts:[],actualParts:[],modules:[]}];
  await exportBatchImages(api,['p'],()=>{},{snapshots,imageKind:'both',skuMode:'dedicated',
   configIds:['one'],prepareImageTask:recordImageTask(reopened,stored.record,stored.record.options)});
  const full=await reopened.imageBatch(record.id);
  assert.equal(outputs.at(-1).length,2);
  assert.deepEqual(full.plan.entries.map(entry=>entry.key),['["one","long"]','["one","square"]']);
  assert.equal(full.plan.entries[1].config.skuMode,'dedicated');
  assert.equal(full.record.quantity,'2/2 张');

  // 拒锁的旧六图任务和未经锁冲突的过期计划，都不能替换随后完成的一图批次。
  const staleOwner=structuredClone(full.record);
  locks.add('diy-batch-image-run:intel:'+record.id);
  await assert.rejects(launch(staleOwner,plan,undefined,reopened),/正在运行/);
  const denied=task;
  assert.equal(denied.abandoned,true);
  assert.ok(denied.items.every(file=>file.config===null));
  locks.clear();

  const opts={imageKind:'long',skuMode:'padded',configIds:['one']};
  await exportBatchImages(api,['p'],()=>{},{...opts,snapshots,
   prepareImageTask:recordImageTask(reopened,full.record,opts)});
  const pinned=await reopened.imageBatch(record.id);
  assert.equal(pinned.record.quantity,'1/1 张');
  const writes=outputs.length,draws=renderings.length;
  await assert.rejects(denied.resume(),/正在运行/);
  await assert.rejects(denied.retryFailed(),/正在运行/);
  await assert.rejects(launch(staleOwner,plan,undefined,reopened),/新的完整导出/);
  await reopened.imageReceipt(record.id,pinned.record.imageBatch.id,{phase:'saving',items:[
   {key:pinned.plan.entries[0].key,state:'failed'}
  ]});
  assert.deepEqual(await reopened.imageBatch(record.id),pinned);
  assert.equal(outputs.length,writes);
  assert.equal(renderings.length,draws);

 }finally{delete globalThis.indexedDB;delete globalThis.navigator;}
});
