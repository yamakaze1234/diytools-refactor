import test from 'node:test';
import assert from 'node:assert/strict';
import {createNasOperationQueue} from '../public/workbench/nas-operation-plan.js';
import {captureBatchBasis,linkSavedBatch} from '../public/workbench/detail-replace-batch-link.js';
import {stockHistoryStore} from '../public/workbench/inventory-check-history.js';
import {IDBFactory} from 'fake-indexeddb';
import {assertStockOwner,freezeStockPlan,stockHistoryPatch,stockProgress} from '../public/workbench/inventory-plan.js';

import {stockVault,createStockRunner,STOCK_TTL,boundedStockStep} from '../public/workbench/inventory-recovery.js';
const owner='deployment/intel/account',sizes=[46,42,43,46,46,48,45,45,39,36];
// 用合成编号重放相同分批，任何保存和回执都只经过内存客户端。
import {sample} from './inventory-sample.mjs';
import {createReplaceStore} from '../public/workbench/detail-replace-store.js';
async function fixture(action='replace',rows=[]){
 let seq=0,value=null,tail=Promise.resolve();
 const plan={id:'original',kind:'configurations',total:436,batches:sizes.map((size,i)=>({status:'ready',body:{
  change_source:'inventory_replace',operation_id:'op-'+i,changes:Array.from({length:size},()=>{
   const id='cfg-'+seq++;
   return {id,action:'replace',expected_version:'1',...(rows.length?{id:rows[seq-1].id,document:rows[seq-1]}:{document:{id,productId:'p'+(seq%61),shopId:'intel',spu:'123'}})};
  })}}))};
 const original=structuredClone(plan.batches.map(b=>b.body));
 const before=original.flatMap(b=>b.changes.map(c=>c.document));
 const basis=captureBatchBasis(plan,'intel',before,x=>x,()=>'1',action);
 await freezeStockPlan(plan,{owner,shopId:'intel',recordId:'r',action,basis});
 const indexedDB=new IDBFactory(),vault=stockVault(indexedDB);
 if(action==='replace')await vault.save(plan,basis);
 const history=()=>stockHistoryStore('intel',{indexedDB,legacyStorage:null,owner});
 let bytes=0,puts=0;const writes=[],reads=[],receipts=new Map();
 const storage={get:()=>structuredClone(value),put:(_,p)=>{if(p){puts++;bytes+=Buffer.byteLength(JSON.stringify(p));}value=structuredClone(p);}};
 const lock={request:(_,fn)=>{const task=tail.then(fn);tail=task.catch(()=>{});return task;}};
 const client={workspaceWrite:async(kind,body)=>{
  const op=body.operation_id;
  assert.deepEqual(body,original[writes.length]);
  writes.push(op);
  const result={kind,shop_id:'intel',operation_id:op,changes:body.changes.map(c=>({configuration_id:c.id,version:'2',archived:false}))};
  receipts.set(op,result);
  if(op==='op-0'||op==='op-5')throw Object.assign(Error('中断'),{status:op==='op-0'?503:504,code:'SAVE_STATUS_UNKNOWN'});
  return result;
 },workspaceReceipt:async op=>{reads.push(op);return receipts.get(op);}};
 const open=()=>createNasOperationQueue({client,storage,key:'intel',lock});
 await open().add(plan);
 return {stats:()=>({puts,bytes}),indexedDB,vault,history,open,writes,reads,basis,plan};
}
async function complete(f){
 const {open,reads,writes}=f;
 for(const [status,count,total] of [[503,1,46],[504,6,271]]){
  let phase;
  await assert.rejects(open().submit(()=>{},'original',(p,state)=>{phase=stockProgress(p,state).text;}),{status});
  assert.match(phase,/已发出，等待回执/);
  const pending=await open().read();
  assert.equal(pending.batches[count-1].lastError.status,status);
  assert.match(stockProgress(pending).text,/待查回执/);
  await assert.rejects(open().submit(),{code:'SAVE_STATUS_UNKNOWN'});
  const current=await open().receipt('original');
  assert.equal(stockProgress(current).confirmed,total);
  assert.equal(stockHistoryPatch(current).operationIds.length,count);
  assert.equal(writes.length,count);
  assert.equal(current.batches[count].status,'ready');
 }
 const saved=await open().submit();
 assert.equal(stockProgress(saved).confirmed,436);
 assert.equal(stockHistoryPatch(saved,true).pendingNasPlanId,null);
 assert.equal(stockHistoryPatch(saved,true).savePhase,'confirmed');
 assert.deepEqual(reads,['op-0','op-5']);assert.equal(new Set(writes).size,10);
 return saved;
}
// 独立保存交接后，换图失败不再占用保存队列。
async function handoff(f){
 const plan=await complete(f);
 await f.open().settleStock(plan.id,async p=>{
  assert.ok(await f.vault.handoff(p));
  p.stockIntent.notice='待后台生成';
  await f.history().save({id:'r',shopId:'intel',createdAt:new Date().toISOString(),configs:[],tasks:[],...stockHistoryPatch(p,true)});
  return true;
 });
 assert.equal(await f.open().read(),null);
 return (await f.history().get('r')).stockTicket;
}
const runner=(f,linkSavedBatch,scope=owner)=>createStockRunner({owner:()=>scope,store:f.history,vault:stockVault(f.indexedDB),
 tools:()=>({captureBatchBasis,linkSavedBatch}),changed:()=>{}});
test('跨窗口恢复与60成功1缺定位，已有项不再绘制',async()=>{
 const f=await fixture(),ticket=await handoff(f);
 const ids=Array.from({length:61},(_,i)=>'p'+i),reads=[];
 let existing=ids.slice(1);
 const store={getJob:async id=>({batchId:id,shopId:'intel',jobId:id,links:existing.map(workbenchProductId=>({workbenchProductId}))}),listJobs:async()=>[]};
 const link=(p,active,_,incremental)=>linkSavedBatch(p,{shop:()=>({id:'intel'}),canUse:active,store,incremental,readLink:async(_,pid)=>{reads.push(pid);throw Error('定位读取失败');}});
 const one=runner(f,link);
 await Promise.all([one.execute(ticket),one.execute(ticket)]);
 const first=await f.history().get('r');
 assert.equal(first.stockReport.length,61,first.stockNotice);
 assert.equal(first.stockPending,true);assert.match(first.stockLinkProgress,/异常 1/);
 existing=ids;await runner(f,link).execute(ticket);
 const done=await f.history().get('r');
 assert.equal(done.stockPending,false);assert.deepEqual(reads,['p0']);assert.equal(f.writes.length,10);
 await assert.rejects(f.vault.restore(ticket,owner,captureBatchBasis));
});
test('快照过期、归属、完整性及无标记计划',async()=>{
 const f=await fixture(),plan=await complete(f);
 assert.throws(()=>assertStockOwner(plan,'other'));
 const mixed=structuredClone(plan);mixed.batches[0].body.changes[0].document.shopId='jonsbo';
 assert.throws(()=>assertStockOwner(mixed,owner));
 mixed.batches[0].body.changes[0].expected_version='9';
 assert.equal(await f.vault.handoff(mixed),false);
 assert.ok(await f.vault.handoff(plan));
 const ticket=plan.stockIntent;
 await assert.rejects(f.vault.restore(ticket,'other',captureBatchBasis));
 await assert.rejects(f.vault.restore({...ticket,proofDigest:'bad'},owner,captureBatchBasis));
 await assert.rejects(stockVault(f.indexedDB,()=>Date.now()+STOCK_TTL).restore(ticket,owner,captureBatchBasis),/过期/);
 delete plan.stockIntent;assert.match(stockProgress(plan).text,/旧计划/);
});
test('系统异常、停止与放弃均不误报完成，迟到结果不写',async()=>{
 const f=await fixture(),ticket=await handoff(f);
 await runner(f,async()=>{throw Error('系统异常');}).execute(ticket);
 assert.match((await f.history().get('r')).stockNotice,/系统异常/);
 let release,ready;
 const started=new Promise(r=>ready=r);
 const one=runner(f,(_,a,b,i)=>i.step(()=>new Promise(r=>{release=r;ready();})));
 const task=one.execute(ticket);await started;one.stop(ticket.planId);await task;release({});
 assert.match((await f.history().get('r')).stockNotice,/已停止/);
 await one.execute(ticket,true);assert.equal((await f.history().get('r')).stockPending,false);
 await assert.rejects(f.vault.restore(ticket,owner,captureBatchBasis));
 await assert.rejects(boundedStockStep(()=>new Promise(()=>{}),null,5),/超时/);
});
for(const action of ['save','local'])test(action+' 保持原动作且不生成任务',async()=>{
 const plan=await complete(await fixture(action));
 assert.equal(plan.stockIntent.action,action);
 assert.equal(stockHistoryPatch(plan,true).stockTicket,undefined);
});

test('61链接436套真实分批、独立交接、每链事务和跨窗回读',async()=>{
 const data=sample(),start=performance.now(),f=await fixture('replace',data.flatMap(d=>d.rows.map(c=>({...c,nasVersion:'2'}))));
 const ticket=await handoff(f),released=performance.now();
 const open=()=>createReplaceStore('intel',{dbFactory:f.indexedDB}),store=open();
 let reads=0,draws=0,checks=0;
 const run=runner(f,(p,active,_,incremental)=>linkSavedBatch(p,{shop:()=>({id:'intel',name:'英特尔官方旗舰店'}),store,canUse:active,dirty:()=>[],
  incremental:{...incremental,checkpoint:async report=>{
   await incremental.checkpoint(report);
   assert.equal((await open().getJob('batch:intel:original'))?.links.length,++checks,report.at(-1).reason);
  }},
  readLink:async(_,pid)=>{
   reads++;const {p,rows,rec}=data.find(d=>d.p.workbenchProductId===pid);
   return {product:p,record:rec,full:rows.map(c=>({...c,nasVersion:'2'}))};
  },
  render:async({targets,batchId,workbenchProductId:pid})=>{
   const spu=data.find(d=>d.p.workbenchProductId===pid).p.spu;
   const assets=new Map();
   for(const t of targets)for(const kind of ['detail','sku']){
    const hash=(kind==='detail'?'a':'b').repeat(64);
    assets.set(kind+':'+t.configId,{batchId,kind,width:1000,height:kind==='sku'?1000:1350,bytes:90000,
     sha256:hash,previousHash:'c'.repeat(64),mime:'image/png',configId:t.configId,skuId:t.skuId,
     shopId:'intel',productId:pid,spu});
   }

   draws+=assets.size;return assets;
  }}));
 await run.execute(ticket);
 const row=await f.history().get('r');
 assert.equal(row.stockPending,false,row.stockNotice+JSON.stringify(row.stockReport?.[0]));
 assert.deepEqual([reads,checks,draws],[61,61,872]);
 console.log({handoffMs:released-start,backgroundMs:performance.now()-released,reads,checks,draws,...f.stats()});
});
