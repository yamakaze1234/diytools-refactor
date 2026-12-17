/** 模拟本机草稿、并发保存和旧组件，证明所有冲突均在送出写请求之前结束。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createNasAgentWorkflow} from '../public/workbench/nas-agent-workflow.js';

function fixture(overrides={}){
 const source={sourceId:'shared-src:77',goodsId:'77',name:'模组线',shopId:'intel'};
 const target={configId:'a',nasVersion:'3',spu:'999',skuId:'123'};
 const doc={id:'a',shopId:'intel',productId:'p',spu:'999',skuId:'123',name:'配置1',price:8299,
  parts:[{slot:'配件1',name:'独立展示',goodsId:'1',qty:1}],actualParts:[{slot:'配件1',goodsId:'2',name:'旧件',qty:2}],addons:[]};
 const request={shopId:'intel',targets:[target],action:{type:'appendActual',sourceId:source.sourceId,goodsId:'77',quantity:1}};
 const context={revision:'1',draft:false,writes:0,checks:0};
 const client={
  workspaceIndex:async()=>({revision:context.revision,summaries:[{id:'a',nasVersion:'3'}]}),
  detail:async()=>({version:'3',document:doc}),
  workspaceCatalog:async()=>({sourceCatalog:[source],costSource:[],shopSettings:{intel:{}}}),
  resource:async(_,id)=>({id,document:source,version:'1'}),
  workspaceWrite:async()=>{context.writes++;throw Error('不应写入');}
 };
 const run=createNasAgentWorkflow({access:async()=>({client,assertWritable(){},assertDrafts:async()=>{
  if(context.draft)throw Error('UNSAVED_DRAFT');
 }}),blocked:()=>false,lock:()=>()=>{},native:async()=>{context.checks++;},
 erp:async({action})=>{assert.equal(action,'match_status');return {job:null};},...overrides});
 return {context,doc,source,request,preview:()=>run({method:'changes.preview',params:{request,operationId:crypto.randomUUID()}}),
  apply:plan=>run({id:'apply-job',method:'changes.apply',params:{plan,operationId:crypto.randomUUID()}})};
}

test('预览和保存之间出现未保存修改或工作区变化时不提交',async()=>{
 const {preview,apply,context,doc}=fixture();
 const {plan}=await preview();
 assert.equal(plan.changes[0].document.actualParts[1].slot,'配件2');
 assert.deepEqual(plan.changes[0].document.parts,doc.parts);
 context.draft=true;
 await assert.rejects(preview,/UNSAVED_DRAFT/);
 await assert.rejects(apply(plan),/UNSAVED_DRAFT/);
 context.draft=false;context.revision='2';
 await assert.rejects(apply(plan),{code:'REVISION_CONFLICT'});
 assert.equal(context.writes+context.checks,0);
});
test('版本、SKU、来源、展示区和实际件数量冲突均拒绝补件',async()=>{
 for(const mutate of [
  f=>f.request.targets[0].nasVersion='2',f=>f.request.targets[0].skuId='999',
  f=>f.source.shopId='gigabyte',f=>f.doc.parts.push({...f.source,qty:1}),
  f=>f.doc.actualParts.push({...f.source,qty:2}),f=>f.doc.shopId='jonsbo',
  f=>f.doc.actualParts.push({goodsId:77,qty:1}),
  f=>{f.source.goodsId=f.request.action.goodsId='89675';f.doc.actualParts.push({goodsId:'89676',qty:1});},f=>f.doc.productDraft=true
 ]){
  const f=fixture();mutate(f);
  await assert.rejects(f.preview);
  assert.equal(f.context.writes+f.context.checks,0);
 }
});
test('旧 ERP 组件缺少后台补件协议时不发起预览或执行',async()=>{
 const {preview,doc,source,request}=fixture();
 request.action.type='rematchActual';
 doc.actualParts.push({...source,qty:1});
 await assert.rejects(preview,{code:'ERP_COMPONENT_REQUIRED'});
});

// 同货号两侧同槽、实际同货号不同行，均只能移除目标数组中的一条。
function removalFixture(side='actualParts'){
 const f=fixture(),part={slot:'配件6',goodsId:'77',name:'直连线',qty:1};
 f.doc.parts.push({...part,displayName:'手工名称',upgrade:'手工文案'});
 f.doc.actualParts.push({...part,slot:'配件5'},part);
 f.request.action={type:'removePart'};
 Object.assign(f.request.targets[0],{side,slot:part.slot,expectedGoodsId:'77',expectedQty:1});
 return f;
}
test('定点删除逐侧核验，保留相同货号、手工名称及其他内容',async()=>{
 for(const side of ['actualParts','parts']){
  const f=removalFixture(side),expected=structuredClone(f.doc);
  expected[side].pop();
  const {plan,summary}=await f.preview();
  assert.deepEqual(plan.changes[0].document,expected);
  assert.equal(summary.configs[0].side,side);
  f.context.draft=true;
  await assert.rejects(f.preview,/UNSAVED_DRAFT/);
  await assert.rejects(f.apply(plan),/UNSAVED_DRAFT/);
  f.context.draft=false;f.context.revision='2';
  await assert.rejects(f.apply(plan),{code:'REVISION_CONFLICT'});
  assert.equal(f.context.writes+f.context.checks,0);
 }
});
test('定点删除拒绝错位、重复槽位、错货号、数量、版本和身份变化',async()=>{
 for(const patch of [{slot:'配件7'},{expectedGoodsId:'1'},{expectedQty:2},{nasVersion:'2'},{skuId:'1234'},{spu:'1'},{side:'both'},{}]){
  const f=removalFixture();
  Object.assign(f.request.targets[0],patch);
  if(!Object.keys(patch).length)f.doc.actualParts.push({...f.doc.actualParts.at(-1)});
  await assert.rejects(f.preview);
  assert.equal(f.context.writes+f.context.checks,0);
 }
});

test('仅更新原套餐要求当前店铺和独立 ERP 会话，拒绝旧组件、账号变化与草稿',async()=>{
 let shop='jonsbo';
 const session={connected:false,user:'A',domain:'mock.invalid',supportsShopMatching:true};
 const f=fixture({activeShop:()=>shop,erp:async({action})=>{assert.equal(action,'status');return session;}});
 f.request.action={type:'updateBoundErp'};
 await assert.rejects(f.preview,{code:'MEMBER_CHANGED'});
 shop='intel';await assert.rejects(f.preview,{code:'ERP_LOGIN_REQUIRED'});
 session.connected=true;await assert.rejects(f.preview,{code:'ERP_COMPONENT_REQUIRED'});
 session.supportsDirectUpdate=true;
 const {plan}=await f.preview();
 f.context.draft=true;await assert.rejects(f.apply(plan),/UNSAVED_DRAFT/);
 f.context.draft=false;session.user='B';
 await assert.rejects(f.apply(plan),{code:'REVISION_CONFLICT'});
 assert.equal(f.context.checks+f.context.writes,0);
});

import {agentProgress,receiptSummary} from '../public/workbench/task-progress.js';

test('44 套按回执互斥计数，筛选页不冒充全批',()=>{
 const items=Array.from({length:44},(_,i)=>({action:i<10?'update':'already',
  state:i<12?'verified':i<19?'skipped':i<21?'conflict':'pending'}));
 const task={total:44,finished:21,items,phase:'running',direct:true,updateOnly:true};
 assert.equal(receiptSummary(task).completed,21);
 assert.equal(receiptSummary(task).detail,'已更新 10 · 已一致 2 · 跳过 7 · 冲突 2 · 失败 0 · 待核 0 · 待处理 23');
 items[21].state='failed';items[22].state='needs_review';
 assert.match(receiptSummary(task).detail,/失败 1 · 待核 1 · 待处理 21/);
 assert.equal(receiptSummary({...task,items:items.slice(0,3)}).detail,'');
});

test('仅上报同编号的变化，进度桥异常不重发，超时与换号都释放顶栏',async()=>{
 for(const mode of ['done','timeout','changed','error']){
  const calls=[],events=[],views=[];
  let task,clock=Date.now;
  const f=fixture({activeShop:()=> 'intel',
   showTask:label=>({update:p=>views.push(p.completed??p.label),close:()=>views.push('close')}),
   native:async(action,p)=>{if(action==='progress'){events.push(p);throw Error('模拟进度异常');}},
   erp:async({action,payload})=>{
    calls.push(action);
    if(action==='status')return {connected:true,user:'A',supportsShopMatching:true,supportsDirectUpdate:true};
    if(action==='match_direct'){
     task={id:payload.jobId,phase:'running',direct:true,updateOnly:true,active:true,total:1,matchingProtocol:2,supportsUpdateOnly:true,
      items:payload.items.map(row=>({...row,state:'pending'}))};
     if(mode==='timeout'){let t=clock();Date.now=()=>t+=1000000;}
     return {job:task};
    }
    assert.equal(action,'match_status');
    if(!task)return {job:{id:'old',total:1,finished:1,phase:'done'}};
    if(mode==='error')throw Error('模拟轮询异常');
    return {job:{...task,id:mode==='changed'?'other':task.id,phase:'done',active:false,
     items:task.items.map(row=>({...row,action:'update',state:'verified',goodsId:'9'}))}};
   }});
  f.request.action={type:'updateBoundErp'};
  const {plan}=await f.preview();views.length=0;
  try{
   if(mode==='done')assert.equal((await f.apply(plan)).erpResult.complete,true);
   else await assert.rejects(f.apply(plan),mode==='timeout'?{code:'ERP_UNCONFIRMED'}:mode==='changed'?{code:'REVISION_CONFLICT'}:/模拟轮询异常/);
  }finally{Date.now=clock;}
  assert.deepEqual(views.splice(0,2),['核对 NAS 配置','更新原套餐']);
  assert.deepEqual(views,mode==='done'?[0,1,'close']:[0,'close']);
  assert.deepEqual(events.map(p=>p.completed),views.slice(0,-1));
  assert.equal(calls.filter(a=>a==='match_direct').length,1);
  assert.equal(calls.filter(a=>a==='match_status').length,mode==='timeout'?1:2);
 }
});

// 同一工作台先后处理不同来源时，结束后的迟到回执不能影响下一任务。
test('仅 Agent 的两类 ERP 预览与执行接管顶栏，普通请求和旧回执不接管',()=>{
 const events=[],api={showTask:label=>{
  events.push(label);
  return {update:p=>events.push(p.completed),close:()=>events.push('关闭')};
 }};
 const preview=type=>agentProgress({method:'changes.preview',params:{request:{action:{type}}}},api);
 for(const type of ['configFields','replace','appendActual','removePart'])assert.equal(preview(type),undefined);
 for(const method of ['changes.apply','sync.run','export.start','draft.apply','sources.apply'])
  assert.equal(agentProgress({method,params:{plan:{}}},api),undefined);
 const old=preview('updateBoundErp');
 old.close();
 const current=preview('rematchActual');
 old.receipt({phase:'running',total:44,finished:21});
 current.receipt({phase:'previewing',total:3,finished:1});
 current.close();
 const apply=agentProgress({method:'changes.apply',params:{plan:{erp:{direct:false}}}},api);
 apply.close();
 assert.deepEqual(events,['预览原套餐','关闭','ERP 预览',1,'关闭','ERP 重匹配','关闭']);
});
