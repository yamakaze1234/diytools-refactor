import test from 'node:test';
import assert from 'node:assert/strict';
import {buildAgentPlan,validateAgentPlan} from '../public/workbench/agent-changes.js';
import {createNasAgentWorkflow} from '../public/workbench/nas-agent-workflow.js';
import {NasApiError} from '../public/workbench/nas-api-client.js';

const part={lineId:'cpu',slot:'CPU',name:'Intel i5 12400F',sourceId:'old',goodsId:'101',qty:1};
const config=(id,productId,shortName)=>({id,shopId:'intel',productId,name:'配置 '+id,shortName,spu:'100',
 skuId:'',price:6999,addons:[],parts:[structuredClone(part)],actualParts:[structuredClone(part)]});
const configTarget=(row,price=7099)=>({configId:row.id,expected:{spu:row.spu,shortName:row.shortName,price:row.price},changes:{price}});
const partTarget={configId:'a',partIndex:0};
function fixture(readRevision){
 const configs=[config('a','link-a','配置1'),config('b','link-a','配置2'),config('c','link-b','配置3')];
 const sourceCatalog=[{sourceId:'new',shopId:'intel',goodsId:'102',name:'Intel i7 14700F'}];
 const calls={writes:[],lookups:[]};
 const client={
  workspaceIndex:async()=>({revision:'baseline',summaries:configs.map(({id,productId})=>({id,productId,nasVersion:'1'}))}),
  workspaceCatalog:async()=>({sourceCatalog,costSource:[]}),
  detail:async id=>({document:structuredClone(configs.find(row=>row.id===id)),version:'1',dependencies:{sources:{old:'1'},costs:{101:'1'}}}),
  resource:async()=>({version:'1'}),
  async workspaceReceipt(id){
   calls.lookups.push(id);
   if(!calls.receipt)throw new NasApiError('NOT_FOUND',404);
   return calls.receipt;
  },
  async workspaceWrite(kind,body){
   assert.equal(kind,'configurations');
   calls.writes.push(JSON.stringify(body));
   return {operation_id:body.operation_id,kind:'configurations',shop_id:'intel',
    changes:body.changes.map(row=>({configuration_id:row.id,shop_id:'intel',operation_id:body.operation_id,archived:false,version:'2'}))};
  },
 };
 const run=createNasAgentWorkflow({access:async()=>({client,readRevision,assertWritable(){},assertDrafts:async()=>{}}),
  lock:()=>()=>{},blocked:()=>false,refresh:async()=>true,native:async()=>{}});
 const previewId=crypto.randomUUID(),operationId=crypto.randomUUID();
 const preview=request=>run({method:'changes.preview',params:{request,operationId:previewId}});
 const apply=(plan,nasRetry=false)=>run({id:'job',method:'changes.apply',params:{plan,operationId,nasRetry}});
 return {configs,sourceCatalog,calls,previewId,operationId,preview,apply};
}

test('五类变更都交叉验证 holdSales 与 200 个 UTF-16 单元以内的 batchLabel',()=>{
 const {configs,sourceCatalog}=fixture(),state={revision:1,configs,sourceCatalog};
 const operations=[
  [{type:'configFields'},[configTarget(configs[0])]],
  [{type:'replace',sourceId:'new'},[partTarget]],
  [{type:'quantity',quantity:2},[partTarget]],
  [{type:'displayName',value:'新名'},[partTarget]],
  [{type:'upgrade',value:'+100 元'},[partTarget]],
 ];
 for(const [action,targets] of operations){
  const request={shopId:'intel',action,targets};
  const unflagged=buildAgentPlan(state,request);
  assert.equal(Object.hasOwn(unflagged.summary,'holdSales'),false);
  assert.equal(Object.hasOwn(unflagged.summary,'batchLabel'),false);
  for(const holdSales of [true,false]){
   const batchLabel='🚀'.repeat(100),plan=buildAgentPlan(state,{...request,holdSales,batchLabel});
   assert.deepEqual([plan.summary.holdSales,plan.summary.batchLabel],[holdSales,batchLabel]);
   assert.equal(validateAgentPlan(state,JSON.parse(JSON.stringify(plan))),true);
  }
  for(const holdSales of [null,'true',0,[]])assert.throws(()=>buildAgentPlan(state,{...request,holdSales}),/holdSales/);
  for(const batchLabel of [null,0,'',' \t','🚀'.repeat(101)])
   assert.throws(()=>buildAgentPlan(state,{...request,batchLabel}),/batchLabel/);
 }
});

test('NAS 预览默认挂起、只聚合有变化的配置，重试原操作号和全文，核对失败保持严格',async()=>{
 const f=fixture(),request={shopId:'intel',action:{type:'configFields'},targets:[
  configTarget(f.configs[0]),configTarget(f.configs[1],6999),configTarget(f.configs[2],7199),
 ]};
 const {plan,summary}=await f.preview(request);
 assert.equal(f.calls.writes.length,0);
 assert.deepEqual([summary.holdSales,summary.batchLabel],[true,'AI 批量调价']);
 const hold=plan.hold_sales_products;
 assert.deepEqual([hold.source,hold.batch_id,hold.batch_label],['ai_batch',f.previewId,summary.batchLabel]);
 assert.deepEqual(hold.products.map(row=>[row.product_id,row.config_ids,row.config_short_names,row.summary]),[
  ['link-a',['a'],['配置1'],'AI 批量调价（1 套）'],['link-b',['c'],['配置3'],'AI 批量调价（1 套）'],
 ]);
 const saved=await f.apply(plan);
 assert.equal(saved.nasSave,'saved');
 assert.deepEqual(JSON.parse(f.calls.writes[0]),{operation_id:f.operationId,changes:plan.changes,hold_sales_products:hold});
 const serialized=JSON.parse(JSON.stringify(plan));
 await f.apply(serialized,true);
 assert.deepEqual(f.calls.writes,[f.calls.writes[0],f.calls.writes[0]]);
 assert.deepEqual(f.calls.lookups,[f.operationId]);
 f.calls.receipt={...saved.receipt,changes:saved.receipt.changes.slice(1)};
 await assert.rejects(f.apply(serialized,true),{code:'SAVE_UNCONFIRMED'});
 f.calls.receipt=saved.receipt;
 assert.deepEqual((await f.apply(serialized,true)).receipt,saved.receipt);
 assert.equal(f.calls.writes.length,2);
});

test('NAS 接受自定义标签、跳过无变化与显式关闭，旧计划可继续原样提交',async()=>{
 const f=fixture(),request={shopId:'intel',action:{type:'quantity',quantity:2},targets:[partTarget]};
 const custom=await f.preview({...request,batchLabel:'直播间批量修改'});
 assert.equal(custom.plan.hold_sales_products.batch_label,'直播间批量修改');
 assert.equal(custom.summary.batchLabel,'直播间批量修改');
 assert.equal((await f.preview(request)).summary.batchLabel,'AI 批量改数量');
 const off=await f.preview({...request,holdSales:false,batchLabel:'这批无需换图'});
 assert.deepEqual([off.summary.holdSales,off.summary.batchLabel],[false,'这批无需换图']);
 assert.equal(Object.hasOwn(off.plan,'hold_sales_products'),false);
 await f.apply(off.plan);
 assert.equal(Object.hasOwn(JSON.parse(f.calls.writes[0]),'hold_sales_products'),false);
 const unchanged=await f.preview({...request,action:{type:'configFields'},targets:[configTarget(f.configs[0],6999)]});
 assert.equal(Object.hasOwn(unchanged.plan,'hold_sales_products'),false);
 assert.equal((await f.apply(unchanged.plan)).nasSave,'unchanged');
 assert.equal(f.calls.writes.length,1);
});

test('AI 计算包含冻结字段的 UTF-8 请求大小，附加元数据超过上限时拒绝预览',async()=>{
 const f=fixture(),request={shopId:'intel',action:{type:'configFields'},targets:[configTarget(f.configs[0])]};
 f.configs[0].notes='汉'.repeat(80000);
 const off={...request,holdSales:false};
 const {plan}=await f.preview(off);
 const bytes=Buffer.byteLength(JSON.stringify({operation_id:f.operationId,changes:plan.changes}));
 f.configs[0].anotherField='a'.repeat(1024*1024-bytes-50);
 assert.equal((await f.preview(off)).plan.changes.length,1);
 await assert.rejects(f.preview(request),{code:'PLAN_TOO_LARGE'});
 assert.equal(f.calls.writes.length,0);
});

test('换件预览先查全量身份，草稿不进保存计划',async()=>{
 const {configs,preview,calls}=fixture();
 configs[1].productDraft=true;
 const task={shopId:'intel',action:{type:'replace',sourceId:'new'},targets:[partTarget,{...partTarget,configId:'b'}]};
 const result=await preview(task);
 assert.deepEqual(result.plan.ids,['a']);
 assert.deepEqual(result.summary.skippedDraftIds,['b']);
 configs[0].productDraft=true;
 await assert.rejects(preview(task),/全部为商品草稿/);
 assert.equal(calls.writes.length,0);
});

test('保存前后仅查版本，版本不符禁止写入，成功后读取新版本',async()=>{
 const revisions=['changed','baseline','saved'];
 const f=fixture(async()=>({revision:revisions.shift()}));
 const {plan}=await f.preview({shopId:'intel',action:{type:'configFields'},targets:[configTarget(f.configs[0])]});
 await assert.rejects(f.apply(plan),{code:'REVISION_CONFLICT'});
 assert.equal(f.calls.writes.length,0);
 const result=await f.apply(plan);
 assert.equal(result.nasSave,'saved');
 assert.equal(f.calls.writes.length,1);
 assert.equal(revisions.length,0);
 assert.ok(Number.isSafeInteger(result.revision)&&result.revision!==plan.revision);
});
