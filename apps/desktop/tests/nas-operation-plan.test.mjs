import test from 'node:test';
import assert from 'node:assert/strict';
import {createNasApiClient,NasApiError} from '../public/workbench/nas-api-client.js';
import {buildNasOperationPlan,createNasOperationQueue,pendingCrossBatchProducts,verifyCrossBatchReceipt} from '../public/workbench/nas-operation-plan.js';

const maxBody=1024*1024;
const size=value=>Buffer.byteLength(JSON.stringify(value));
const change=(i,productId='link')=>({id:'cfg-'+i,action:'replace',expected_version:'1',
 document:{productId,shortName:'配置'+i}});
const readableReceipt=(operation_id,changes,shop_id='intel')=>({operation_id,shop_id,kind:'configurations',
 changes:changes.map(({id})=>({configuration_id:id,operation_id,shop_id,version:'2',archived:false}))});

test('计划最多每批 100 套，只发送当批的配置，并给每条商品带齐它涉及的原操作号',()=>{
 const changes=Array.from({length:102},(_,i)=>change(i,i===99?'single':'link'));
 const options={holdSales:{batchId:'batch-1',source:'batch_price',batchLabel:'批量调价',summary:'核对前台'}};
 const plan=buildNasOperationPlan('configurations',changes,options);
 const [first,last]=plan.batches.map(batch=>batch.body),ids=[first.operation_id,last.operation_id];
 assert.deepEqual([first.changes.length,last.changes.length],[100,2]);
 assert.deepEqual(plan.holdSales,{batchId:'batch-1',source:'batch_price',batchLabel:'批量调价',productBatches:{link:ids,single:[ids[0]]}});
 assert.equal(first.hold_sales_products.plan_id,plan.id);
 assert.deepEqual(first.hold_sales_products.products[0].config_ids,changes.slice(0,99).map(row=>row.id));
 assert.deepEqual(last.hold_sales_products.products,[{product_id:'link',config_ids:['cfg-100','cfg-101'],
  config_short_names:['配置100','配置101'],summary:'核对前台',batch_operation_ids:ids}]);
 assert.deepEqual(first.hold_sales_products.products[1].batch_operation_ids,[ids[0]]);
 assert.equal(Object.hasOwn(buildNasOperationPlan('costs',[{id:'1'}],options).batches[0].body,'hold_sales_products'),false);
 assert.equal(Object.hasOwn(buildNasOperationPlan('configurations',changes).batches[0].body,'hold_sales_products'),false);

 const archive={id:'cfg-old',action:'archive',expected_version:'2'};
 const lightweight=buildNasOperationPlan('configurations',[archive],{holdSales:{products:[
  {productId:'legacy',configIds:[archive.id],configShortNames:['配置2'],summary:'归档'},]}});
 assert.deepEqual(lightweight.batches[0].body.hold_sales_products.products[0],{
  product_id:'legacy',config_ids:[archive.id],config_short_names:['配置2'],summary:'归档',
  batch_operation_ids:[lightweight.batches[0].body.operation_id],
 });
});

test('完整 UTF-8 正文精确卡在 1 MiB，加冻结字段后自动拆批并重算跨批操作号',()=>{
 const changes=[change(1),change(2),change(3)];
 for(const row of changes)row.document.notes='汉'.repeat(80000);
 const options={holdSales:{source:'global_batch',batchLabel:'图片待同步',summary:'待核对'}};
 const initial=buildNasOperationPlan('configurations',changes).batches[0].body;
 changes[0].document.notes+='x'.repeat(maxBody-size(initial));
 assert.equal(size(buildNasOperationPlan('configurations',changes).batches[0].body),maxBody);
 const plan=buildNasOperationPlan('configurations',changes,options);
 const ids=plan.batches.map(row=>row.body.operation_id);
 assert.equal(plan.batches.length,2);
 assert.deepEqual(plan.batches.flatMap(row=>row.body.changes),changes);
 for(const {body} of plan.batches){
  assert.ok(size(body)<=maxBody);
  assert.deepEqual(body.hold_sales_products.products[0].batch_operation_ids,ids);
 }
 const huge=change(4);
 huge.document.notes='';
 huge.document.notes='a'.repeat(maxBody-size(buildNasOperationPlan('configurations',[huge]).batches[0].body));
 assert.throws(()=>buildNasOperationPlan('configurations',[huge],options),{code:'PLAN_ITEM_TOO_LARGE'});
 assert.throws(()=>buildNasOperationPlan('configurations',changes,{...options,group:{product_id:'link',configuration_ids:[]}}),
  {code:'GROUP_PLAN_TOO_LARGE'});
});

test('跨批锁接受本机 done、服务端确认和原号回执，保留未确认的 ready、unknown、rejected',async()=>{
 const changes=Array.from({length:101},(_,i)=>change(i)),plan=buildNasOperationPlan('configurations',changes,{holdSales:{}});
 const [a,b]=plan.batches;
 const first=a.body.operation_id,last=b.body.operation_id;
 const freeze={productId:'link',operationId:first,frozenMeta:{batch_operation_ids:[first,last],confirmed_batch_operation_ids:[first]}};
 const other=crypto.randomUUID();
 const pending=[freeze,{productId:'other',operationId:other,frozenMeta:{batch_operation_ids:[other]}}];
 a.status='done';
 for(const status of ['ready','unknown','rejected']){
  b.status=status;
  assert.deepEqual([...pendingCrossBatchProducts(plan,pending)],[
   ['link',{reason:'CROSS_BATCH_UNCONFIRMED',pendingOperationIds:[last]}],
  ]);
 }
 assert.equal(pendingCrossBatchProducts(null,pending).size,1);
 const client={workspaceReceipt:async id=>{
  if(id===last)return readableReceipt(id,b.body.changes);
  throw new NasApiError('NOT_FOUND',404);
 }};
 const verified=await verifyCrossBatchReceipt(client,[last,last,other],'intel');
 assert.deepEqual([...verified],[last]);
 assert.equal(pendingCrossBatchProducts(plan,pending,verified).size,0);
 assert.equal(pendingCrossBatchProducts(null,[{...freeze,frozenMeta:{...freeze.frozenMeta,confirmed_batch_operation_ids:[first,last]}}]).size,0);
 b.status='done';
 assert.equal(pendingCrossBatchProducts(plan,pending).size,0);
 await assert.rejects(verifyCrossBatchReceipt({workspaceReceipt:async()=>readableReceipt(last,b.body.changes,'jonsbo')},[last],'intel'),
  {code:'SAVE_STATUS_UNKNOWN'});
 await assert.rejects(verifyCrossBatchReceipt({workspaceReceipt:async()=>{throw new NasApiError('FORBIDDEN',403);}},[last],'intel'),
  {code:'FORBIDDEN'});
});

test('销售发布走原生批准路径，旧库 503 是确定回滚并保留计划原文',async()=>{
 const requests=[];
 const client=createNasApiClient({shopId:'jonsbo',nativeRequest:async(route,options)=>{
  requests.push([route,options.method,JSON.parse(options.body)]);
  return route.includes('sales-publish')?Response.json({ok:true,data:{results:[]}}):
   Response.json({ok:false,error:'NAS_SALES_PENDING_IMAGE_NOT_INSTALLED'},{status:503});
 }});
 const publish={operation_id:crypto.randomUUID(),products:[]};
 assert.deepEqual(await client.salesPublish(publish),{results:[]});
 assert.deepEqual(await client.workspaceWrite('sales-publish',publish),{results:[]});
 assert.deepEqual(requests[0],['/api/v1/operations/workspace/sales-publish?shop_id=jonsbo','POST',publish]);
 const saved=new Map(),storage={get:key=>structuredClone(saved.get(key)),put:(key,value)=>saved.set(key,structuredClone(value))};
 const queue=createNasOperationQueue({client,storage,key:'round1',shopId:'jonsbo'});
 const plan=buildNasOperationPlan('configurations',[change(1)],{holdSales:{}});
 const expected=structuredClone(plan.batches[0].body);
 await queue.add(plan);
 await assert.rejects(queue.submit(),{code:'NAS_SALES_PENDING_IMAGE_NOT_INSTALLED',status:503});
 const batch=(await queue.read()).batches[0];
 assert.equal(batch.status,'rejected');
 assert.deepEqual(batch.body,expected);
});
