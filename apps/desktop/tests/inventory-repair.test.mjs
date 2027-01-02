// 仅使用合成商品、内存回执和隔离数据库，客户端没有任何远端写入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory} from 'fake-indexeddb';
import {sample} from './inventory-sample.mjs';
import {previewStockRepair,confirmStockRepair} from '../public/workbench/inventory-repair.js';
import {createReplaceStore} from '../public/workbench/detail-replace-store.js';
function fixture(small=false){
 const data=sample(),dbFactory=new IDBFactory(),open=()=>createReplaceStore('intel',{dbFactory}),store=open();
 const configs=small?[data[0].rows[1],data[0].rows[5]]:data.flatMap(d=>d.rows);
 let at=0;
 const ops=(small?[2]:[46,42,43,46,46,48,45,45,39,36]).map((size,i)=>({kind:'configurations',shop_id:'intel',operation_id:'op'+i,
  changes:configs.slice(at,at+=size).map(c=>({configuration_id:c.id,version:c.nasVersion}))}));
 const row={id:'history',nasPlanId:'plan',shopId:'intel',stockOwner:'scope',operationIds:ops.map(o=>o.operation_id),configs};
 const dirty=[],queries=[];
 const api={owner:()=>'scope',receipt:async op=>{queries.push(op);const result=ops.find(o=>o.operation_id===op);if(!result)throw Error();return result;},
  reader:()=>({store,dirty:()=>dirty,allowed:()=>true,shop:()=>({id:'intel',name:'英特尔官方旗舰店'}),
   read:async(_,pid)=>{const d=data.find(d=>d.p.workbenchProductId===pid);
    return {product:d.p,record:d.rec,full:d.rows,load:async()=>{},verify:async()=>{}};}})};
 return {row,data,open,ops,queries,dirty,options:{api,scope:'scope',id:row.id,shopId:'intel',history:{get:async()=>row,getSnapshots:async()=>configs}}};
}
test('完整436套仅建61条待执行，重开回读全部原选区',async()=>{
 const {options,open}=fixture();
 const pre=await previewStockRepair(options);
 await confirmStockRepair(options,pre,'both',true);
 const [job]=await open().listJobs('intel');
 assert.equal(job.links.length,61);
 assert.equal(job.links.flatMap(l=>l.targets).length,436);
 assert.ok(job.links.every(l=>l.status==='queued'&&!l.batchProof));
});
test('436套10批纯查和取消，后四批缺回执不得认领',async()=>{
 const {options,ops,open,queries}=fixture();
 const full=await previewStockRepair(options);
 assert.equal(full.plans.length,61,full.rows[0].reason);
 assert.equal(full.plans.flatMap(p=>p.targets).length,436);
 assert.equal(queries.length,10);
 assert.deepEqual(await open().listJobs('intel'),[]);
 ops.splice(6);
 const partial=await previewStockRepair(options);
 assert.equal(partial.rows.filter(r=>r.reason).flatMap(r=>r.configs).length,168);
 const job=await confirmStockRepair(options,partial,'both',true);
 assert.equal(job.links.flatMap(l=>l.targets).length,268);
 assert.ok(job.links.every(l=>l.status==='queued'&&!l.batchProof));
});
for(const kind of ['detail','sku','both'])test('8选2重开、同时确认、已有任务 '+kind,async()=>{
 const {options,row,open}=fixture(true);
 const pre=await previewStockRepair(options);
 assert.equal(pre.plans.length,1,pre.rows[0].reason);
 await assert.rejects(confirmStockRepair(options,pre,'',true));
 await assert.rejects(confirmStockRepair(options,pre,kind,false));
 const go=()=>confirmStockRepair(options,pre,kind,true);
 const results=await Promise.allSettled([go(),go()]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1,results[0].reason?.message);
 const jobs=await open().listJobs('intel'),job=jobs[0];
 assert.equal(jobs.length,1);assert.equal(job.batchId,undefined);
 assert.deepEqual(job.targetConfigsByPid.link0,row.configs.map(c=>c.id));
 assert.ok(job.links[0].targets.every(t=>t.wantDetail===(kind!=='sku')&&t.wantSku===(kind!=='detail')));
 assert.equal(job.links[0].status,'queued');
 assert.match((await previewStockRepair(options)).rows[0].reason,/已有/);
});
test('缺原号、账号、定位、草稿和版本漂移安全拦截',async()=>{
 const {options,data,dirty,row,ops,open,queries}=fixture(true);
 row.stockOwner=null;
 assert.equal((await previewStockRepair(options)).plans.length,0);
 row.stockOwner='scope';row.operationIds=[];
 assert.equal((await previewStockRepair(options)).plans.length,0);assert.equal(queries.length,0);
 row.operationIds=['op0'];
 const pre=await previewStockRepair(options);
 dirty.push(data[0].rows[7].id);await assert.rejects(confirmStockRepair(options,pre,'sku',true));dirty.pop();
 ops[0].changes[0].version='4';assert.match((await previewStockRepair(options)).rows[0].reason,/版本/);
 ops[0].changes[0].version='3';data[0].rec=null;
 assert.match((await previewStockRepair(options)).rows[0].reason,/定位/);
 assert.deepEqual(await open().listJobs('intel'),[]);
});

// 终态也必须区分原批、其他批和不明来源，预览与写入事务使用同一判断。
for(const [name,status,plan,blocked] of [
 ['其他批已完成','committed','other',false],['其他批手动结束','manual_done','other',false],
 ['同批已完成','committed','plan',true],['其他批在途','unknown_outcome','other',true],
 ['同批人工结束','manual_done','plan',true],['不明来源','committed',null,true]
])test('历史任务冲突 '+name,async()=>{
 const {options,open}=fixture(true);
 await open().saveJob({id:'old',shopId:'intel',recoveryPlan:plan,status:'done',links:[{workbenchProductId:'link0',status}]});
 const pre=await previewStockRepair(options);
 assert.equal(pre.plans.length,blocked?0:1);
 if(!blocked)assert.equal((await confirmStockRepair(options,pre,'detail',true)).links[0].status,'queued');
});
test('无计划、无归属和残留挂起仅列原选区，不发请求',async()=>{
 const {row,options,queries}=fixture(true);
 row.nasPlanId=null;row.stockOwner=null;row.pendingNasPlanId='orphan';row.operationIds=[];
 const pre=await previewStockRepair(options);
 assert.equal(pre.rows[0].configs.length,2);
 assert.match(pre.rows[0].reason,/计划编号.*归属.*操作号.*挂起/);
 assert.equal(pre.plans.length,0);assert.equal(queries.length,0);
});
