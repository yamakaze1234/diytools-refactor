/** 轻量切区按原编号恢复，超百套成员也只切换一次。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {NasApiError} from '../../public/workbench/nas-api-client.js';
import {buildNasLinkPlan,createNasOperationQueue} from '../../public/workbench/nas-operation-plan.js';

const review={settingsVersion:null,sourceDigest:'a'.repeat(32)};
const members=Array.from({length:123},(_,i)=>({id:'cfg-'+i,expected_version:'7',workspaceOrder:i*100}));
function fixture(){
 let record=null;
 const storage={get:async()=>structuredClone(record),put:async(_,value)=>{record=structuredClone(value);}};
 const writes=[],receipts=new Map();
 const client={
  async workspaceWrite(route,body){
   assert.equal(route,'link-zone');writes.push(structuredClone(body));
   const result={shop_id:'intel',operation_id:body.operation_id,kind:'configurations',
    changes:body.members.map(row=>({configuration_id:row.id,version:'8',archived:body.action==='delete'}))};
   receipts.set(body.operation_id,result);return result;
  },
  async workspaceReceipt(id){
   if(!receipts.has(id))throw new NasApiError('NOT_FOUND',404);
   return receipts.get(id);
  }
 };
 const open=()=>createNasOperationQueue({client,storage,key:'fixture',shopId:'intel'});
 return {writes,receipts,client,open};
}
test('123 套一次提交，不发送正文，复核摘要和排序使用原值',async()=>{
 const f=fixture(),queue=f.open(),plan=buildNasLinkPlan('p','thaw',members,review,'移回');
 assert.equal(plan.batches.length,1);
 assert.equal(plan.batches[0].body.members.length,members.length);
 assert.ok(JSON.stringify(plan.batches[0].body).length<10000);
 await queue.add(plan);
 await assert.rejects(queue.submit(undefined,'other-window-plan'),{code:'WORKSPACE_PLAN_PENDING'});
 assert.equal(f.writes.length,0);
 const saved=await queue.submit(undefined,plan.id);
 assert.equal(saved.batches[0].status,'done');assert.deepEqual(f.writes[0],{operation_id:plan.batches[0].body.operation_id,
  action:'thaw',product_id:'p',members,settingsVersion:null,sourceDigest:review.sourceDigest});
 await queue.clear('other-window-plan');assert.equal((await queue.read()).id,plan.id);
 // 先看到旧计划的窗口不能查回执或重试另一个窗口的操作。
 await assert.rejects(queue.receipt('other-window-plan'),{code:'WORKSPACE_PLAN_PENDING'});
 await assert.rejects(queue.retry('other-window-plan'),{code:'WORKSPACE_PLAN_PENDING'});
 assert.equal(f.writes.length,1);
 assert.throws(()=>buildNasLinkPlan('p','freeze',members,{},'移入'),{code:'LINK_ZONE_UNAVAILABLE'});
 assert.throws(()=>buildNasLinkPlan('p','thaw',[{id:'blank',expected_version:null}],review,'移回'),{code:'PRODUCT_MEMBERS_CHANGED'});
});
test('断开连接后重新打开回执队列，只读确认已成功的整链删除',async()=>{
 const f=fixture(),queue=f.open(),submit=f.client.workspaceWrite;
 f.client.workspaceWrite=async(...args)=>{await submit(...args);throw new NasApiError('SAVE_STATUS_UNKNOWN');};
 await queue.add(buildNasLinkPlan('p','delete',members,review,'整链删除'));
 await assert.rejects(queue.submit(),{code:'SAVE_STATUS_UNKNOWN'});
 const restored=f.open();await assert.rejects(restored.clear(),{code:'SAVE_STATUS_UNKNOWN'});
 const completed=await restored.receipt();
 assert.equal(completed.batches[0].status,'done');
 assert.equal(completed.batches[0].result.changes.filter(row=>row.archived).length,123);
 assert.equal(f.writes.length,1);
});
test('未找到回执才重发原编号、动作及复核版本，明确回滚可结束计划',async()=>{
 for(const reject of [null,'SALES_PROJECTION_EMPTY','NAS_SALES_FREEZE_NOT_INSTALLED']){
  const f=fixture(),queue=f.open(),submit=f.client.workspaceWrite;
  f.client.workspaceWrite=async(route,body)=>{f.writes.push(structuredClone(body));throw new NasApiError('SAVE_STATUS_UNKNOWN');};
  await queue.add(buildNasLinkPlan('p','freeze',members,review,'移入'));await assert.rejects(queue.submit());
  f.client.workspaceWrite=async(route,body)=>{
   assert.deepEqual(body,f.writes[0]);
   if(reject)throw new NasApiError(reject,reject==='SALES_PROJECTION_EMPTY'?409:503);
   return submit(route,body);
  };
  if(reject){await assert.rejects(queue.retry(),{code:reject});assert.equal((await queue.read()).batches[0].status,'rejected');}
  else assert.equal((await queue.retry()).batches[0].status,'done');
  await queue.clear();
 }
});
