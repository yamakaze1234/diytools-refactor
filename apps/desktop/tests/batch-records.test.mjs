// 仅合成回执。写调用的范围、顺序和断线恢复都在本机核对。
import test from 'node:test';
import assert from 'node:assert/strict';
import {matchRecord,matchChoice} from '../public/workbench/batch-record-erp.js';

function fixture(n=3){
 const rows=Array.from({length:n},(_,i)=>({id:String(i),sku:String(i),spu:'9',bom:[],state:'pending'}));
 const picked=new Set(rows.map(r=>r.id)),record={id:'record-1',shopId:'intel',rows},calls=[],saved=[];
 const job={id:'id',phase:'preview',total:n,matchingProtocol:2,supportsShopMatching:true,supportsRecordBindingHold:true,recordId:record.id,bindingBlocks:{goodsIds:[],skus:[]},previewDigest:'frozen',
  items:rows.map(r=>({configId:r.id,action:'update',state:'previewed'})),actionCounts:{update:n},conflictIds:[],hasConflicts:false};
 let current=null;
 const api={signal:new AbortController().signal,confirm:async()=>true,progress:()=>{},save:async()=>saved.push(structuredClone(record)),
  snapshots:async ids=>ids.map(id=>({configId:id,localShopId:'intel',sku:id,spu:'9',actualParts:[]})),
  request:async({action,payload})=>{
   calls.push({action,payload});
   if(action==='status')return {connected:true,supportsShopMatching:true,supportsRecordBindingHold:true};
   if(action==='match_preview')current=job;
   if(action==='match_execute'){
    assert.equal(saved.at(-1).rows.some(r=>r.state==='pending'),false);
    job.phase='needs_review';
    Object.assign(job.items[0],{state:'needs_review',pendingStep:{operation:'save_bom'}});
   }
   if(action==='match_recover'){
    job.phase='partial';Object.assign(job.items[0],{state:'verified',pendingStep:null});
   }
   return {job:current&&{...current,offset:payload.offset||0,items:current.items.slice(payload.offset||0,(payload.offset||0)+50)}};
  }};
 return {job,api,record,picked,calls,rows,saved,run:()=>matchRecord(record,picked,api)};
}
test('清空禁用、选择子集、成功锁定、仅重试失败项',()=>{
 const {rows,picked}=fixture();
 picked.clear();assert.equal(matchChoice(rows,picked).rows.length,0);
 picked.add('1');assert.equal(matchChoice(rows,picked).label,'匹配所选');
 rows[0].state='done';rows[1].state='retry';rows[2].state='blocked';
 assert.equal(matchChoice(rows,picked).label,'重试失败项');
});
test('旧组件在任何预览之前停止',async()=>{
 const f=fixture();f.api.request=async({action})=>{assert.equal(action,'status');return {connected:true};};
 await assert.rejects(f.run(),/更新/);
});
test('翻页的同店下架共用阻断，未知只读回执先于重试',async()=>{
 const f=fixture(51);
 Object.assign(f.job.items[50],{action:'conflict',state:'conflict',reason:'本店另一下架 SKU 共用套餐'});
 f.job.items[1].action='already';
 Object.assign(f.job,{conflictIds:['50'],hasConflicts:true,actionCounts:{already:1,update:49,conflict:1}});
 await f.run();
 assert.equal(f.rows[50].state,'blocked');assert.equal(f.rows[1].state,'done');
 assert.equal(f.rows[0].state,'unknown');assert.equal(f.rows[2].state,'retry');
 assert.deepEqual(f.calls.at(-2).payload,{matchingProtocol:2,jobId:'id',previewDigest:'frozen',confirmRematch:true,recordId:'record-1',skipConflicts:true});
 f.calls.length=0;await f.run();
 assert.equal(f.rows[0].state,'done');assert.ok(f.calls.some(c=>c.action==='match_recover'));
 assert.ok(!f.calls.some(c=>['match_execute','match_preview'].includes(c.action)));
});
test('共用和旧式确认、预览能力缺失、配置变化均不可执行',async()=>{
 for(const change of [f=>f.job.items[0].action='shared',f=>f.job.supportsShopMatching=false,f=>f.rows[0].sku='99']){
  const f=fixture();change(f);await assert.rejects(f.run());assert.ok(!f.calls.some(c=>c.action==='match_execute'));
 }
});
test('全部共用或取消确认均不发写请求',async()=>{
 for(const blocked of [true,false]){
  const f=fixture(1);
  if(blocked){
   Object.assign(f.job.items[0],{action:'conflict',state:'conflict'});Object.assign(f.job,{conflictIds:['0'],hasConflicts:true,actionCounts:{conflict:1}});
  }
  f.api.confirm=async()=>{assert.equal(blocked,false);return false;};
  await f.run();assert.ok(!f.calls.some(c=>c.action==='match_execute'));
 }
});
test('停止预览只发送一次停止请求，不进入执行',async()=>{
 const f=fixture(),controller=new AbortController(),request=f.api.request;
 f.api.signal=controller.signal;
 f.api.request=async input=>{
  if(input.action==='match_preview'){controller.abort();f.job.active=true;f.job.phase='previewing';}
  if(input.action==='match_stop'){f.job.active=false;f.job.phase='stopped';}
  return request(input);
 };
 await f.run();
 assert.equal(f.calls.filter(c=>c.action==='match_stop').length,1);
 assert.ok(!f.calls.some(c=>c.action==='match_execute'));
});
test('执行丢回执仍保留未知，原任务丢失时禁止重新预览或写入',async()=>{
 const f=fixture(),request=f.api.request;
 f.api.request=async input=>{
  if(input.action==='match_execute')throw Error('模拟掉线');
  return request(input);
 };
 await assert.rejects(f.run(),/模拟掉线/);
 assert.ok(f.rows.every(r=>r.state==='unknown'));
 f.calls.length=0;f.job.id='other';
 await assert.rejects(f.run(),/原回执不可用/);
 assert.deepEqual(f.calls.map(c=>c.action),['status','match_status']);
});

test('引擎给出结构化阻断时不重试该套餐，独立项取消后保留原原因',async()=>{
 const f=fixture(),request=f.api.request;
 f.job.items.forEach((item,i)=>item.goodsId=String(90+i));
 f.api.request=async input=>{
  const result=await request(input);
  if(input.action==='match_execute'){
   f.job.phase='partial';
   f.job.bindingBlocks={goodsIds:['91'],skus:['1']};
   Object.assign(f.job.items[0],{state:'verified',pendingStep:null});
   Object.assign(f.job.items[1],{state:'not_run',blockCode:'BINDING_CONFLICT',reason:'处置记录 A'});
   Object.assign(f.job.items[2],{state:'not_run',reason:'先前未执行'});
   return {job:f.job};
  }
  return result;
 };
 await f.run();
 assert.deepEqual(f.rows.map(row=>row.state),['done','blocked','retry']);
 assert.equal(f.rows[1].blockCode,'BINDING_CONFLICT');
 assert.equal(f.rows[1].reason,'处置记录 A');
 const reopened=structuredClone(f.saved.at(-1));
 const separate=fixture(1);
 separate.record.rows=reopened.rows;
 separate.job.items=[{configId:'2',goodsId:'92',state:'previewed',action:'update'}];
 separate.job.bindingBlocks={goodsIds:['91'],skus:['1']};
 separate.api.confirm=async()=>false;
 await matchRecord(reopened,new Set(['1','2']),separate.api);
 assert.equal(reopened.rows[1].reason,'处置记录 A');
 assert.equal(reopened.rows[2].reason,'先前未执行');
 assert.ok(!separate.calls.some(call=>call.action==='match_execute'));
});

test('缺少原记录阻断能力或旧版 retry 回执均不可发写请求',async()=>{
 const f=fixture(1);
 f.api.request=async({action})=>{assert.equal(action,'status');return {connected:true,supportsShopMatching:true};};
 await assert.rejects(f.run(),/原记录阻断/);
 const legacy=fixture(1);
 Object.assign(legacy.rows[0],{state:'retry',reason:'原回执用途不明'});
 await legacy.run();
 assert.equal(legacy.rows[0].state,'blocked');
 assert.equal(legacy.rows[0].reason,'原回执用途不明');
 assert.equal(legacy.calls.length,0);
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
