import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './agent-categories-fixture.mjs';

const target=(productId,expectedCategory='',category='日常主推链接')=>({productId,expectedCategory,category});
const batch=[target('A'),target('B','本店专区'),target('E')];
function setup(t){
 const states=[];
 const data=fixture(async(action,{stepIndex,receipt})=>{
  if(action==='preflight'){
   if(data.calls.revoke===stepIndex)throw Object.assign(Error('撤权'),{code:'PERMISSION_REVOKED'});
   states[stepIndex].state='submitted';
  }else Object.assign(states[stepIndex],{state:'confirmed',receipt});
 });
 t.after(()=>data.db.close());
 const preview=async(targets=batch)=>{
  const {plan}=await data.run({method:'categories.preview',params:{request:{shopId:'intel',targets}}});
  for(const step of plan.steps)states.push({operationId:crypto.randomUUID(),state:'pending'});
  return ()=>data.run({id:'job',method:'categories.apply',params:{plan,stepStates:structuredClone(states)}});
 };
 return {...data,preview};
}

test('索引里同链分类有分歧、目标是模板、原值不符、非本店分类都不能写入',async t=>{
 const {preview,calls}=setup(t);
 const apply=await preview([target('M'),target('T','主机模板'),target('A','过期值'),
  target('B','本店专区','外店专区'),target('C','日常主推链接','主机模板'),target('E','','')]);
 assert.deepEqual((await apply()).items.map(v=>v.code),['AMBIGUOUS_LINK','TEMPLATE_LINK','CATEGORY_CHANGED',
  'INVALID_CATEGORY','INVALID_CATEGORY','INVALID_CATEGORY']);
 assert.deepEqual(calls.writes,[]);
});

test('预览后新增本机草稿、并发修改或增减成员均阻止整链写入',async t=>{
 for(const kind of ['draft','version','members']){
  const {preview,db,calls}=setup(t),apply=await preview();
  if(kind==='draft')calls.drafts.add('a2');
  if(kind==='version')db.exec("UPDATE configs SET version=version+1 WHERE id='a1'");
  if(kind==='members')db.exec("UPDATE configs SET doc=json_set(doc,'$.productId','another') WHERE id='a2'");
  const result=await apply();
  assert.equal(result.items[0].code,kind==='draft'?'UNSAVED_DRAFT':'REVISION_CONFLICT');
  assert.deepEqual(calls.writes,[]);
 }
});

test('提交前撤权或服务端版本冲突保留前一笔成功，未执行的链接单列',async t=>{
 for(const code of ['PERMISSION_REVOKED','VERSION_CONFLICT']){
  const {preview,calls}=setup(t),apply=await preview();
  if(code==='PERMISSION_REVOKED')calls.revoke=1;else calls.conflict='B';
  const {items}=await apply();
  assert.deepEqual(items.map(v=>v.status),['saved','failed','skipped']);
  assert.equal(items[1].code,code);
  assert.deepEqual(calls.writes,['A']);
  assert.deepEqual(calls.reads.filter(([,v])=>v===2),[['a1',2],['a2',2]]);
 }
});

test('已确认回执但详情不符时保留未核实结果，再次核对不会重写',async t=>{
 const {preview,calls}=setup(t),apply=await preview();
 calls.corrupt='a2';
 const {items}=await apply();
 assert.equal(items[0].receiptConfirmed,true);
 assert.equal(items[0].code,'READBACK_MISMATCH');
 assert.deepEqual(items.map(v=>v.status),['failed','saved','saved']);
 calls.corrupt=null;
 assert.ok((await apply()).items.every(i=>i.status==='saved'));
 assert.deepEqual(calls.writes,['A','B','E']);
});

test('送出后响应丢失只查原操作号，恢复时不重复提交',async t=>{
 const {preview,calls}=setup(t),apply=await preview([target('A')]);
 calls.lost=true;
 assert.equal((await apply()).items[0].status,'failed');
 const receipt=[...calls.receipts.values()][0];
 calls.receipts.clear();
 assert.equal((await apply()).items[0].code,'RECEIPT_NOT_FOUND');
 calls.receipts.set(receipt.operation_id,receipt);
 assert.equal((await apply()).items[0].verifiedCount,2);
 assert.deepEqual(calls.writes,['A']);
});

test('编辑器忙时可读取已保存数据，禁止预览和保存',async t=>{
 const {run,calls,preview}=setup(t),apply=await preview();
 calls.busy=true;
 const list=await run({method:'categories.list',params:{shopId:'intel',productIds:['A','M','X']}});
 assert.equal(list.items[0].currentCategory,'');
 assert.equal(list.items[1].code,'AMBIGUOUS_LINK');
 assert.equal(list.items[2].code,'NOT_FOUND');
 await assert.rejects(()=>preview(),{code:'UI_BUSY'});
 await assert.rejects(apply,{code:'UI_BUSY'});
 assert.deepEqual(calls.writes,[]);
});
