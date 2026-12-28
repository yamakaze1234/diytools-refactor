import test from 'node:test';
import assert from 'node:assert/strict';
import {createNasApiClient,NasApiError} from '../public/workbench/nas-api-client.js';
import {lastSharedErpSync,buildNasOperationPlan,createNasOperationQueue,pendingCrossBatchProducts,verifyCrossBatchReceipt} from '../public/workbench/nas-operation-plan.js';
import {nasErrorText} from '../public/workbench/nas-main-workspace.js';

const maxBody=1024*1024;
const size=value=>Buffer.byteLength(JSON.stringify(value));
const change=(i,productId='link')=>({id:'cfg-'+i,action:'replace',expected_version:'1',
 document:{productId,shortName:'配置'+i}});
const readableReceipt=(operation_id,changes,shop_id='intel')=>({operation_id,shop_id,kind:'configurations',
 changes:changes.map(({id})=>({configuration_id:id,operation_id,shop_id,version:'2',archived:false}))});

// 模拟原生层超时。重新打开计划后只能查询原号，明确缺失才可按原文重放。
for(const mode of ['success','lost-response','not-found','unavailable','invalid-receipt']){
 test('配置保存与原批重试 '+mode,async()=>{
  let value;
  const writes=[],reads=[];
  const client=createNasApiClient({nativeRequest:async(path,options)=>{
   if(options.method==='POST'){
    writes.push(options.body);
    if(mode!=='success'&&writes.length===1)return Response.json({error:'REQUEST_TIMEOUT'},{status:504});
   }else{
    reads.push(path);
    if(mode==='not-found')return Response.json({error:'NOT_FOUND'},{status:404});
    if(mode==='unavailable')return Response.json({error:'REQUEST_TIMEOUT'},{status:504});
   }
   const body=JSON.parse(writes[0]);
   return Response.json({ok:true,data:readableReceipt(mode==='invalid-receipt'?'other':body.operation_id,body.changes)});
  }});
  const storage={get:()=>structuredClone(value),put:(_,row)=>{value=structuredClone(row);}};
  const open=()=>createNasOperationQueue({client,storage,key:'isolated'});
  const plan=buildNasOperationPlan('configurations',[change(1)]);
  await open().add(plan);
  const pending=['unavailable','invalid-receipt'].includes(mode);
  if(mode==='success')await open().submit();
  else{
   await assert.rejects(open().submit(),{code:'SAVE_STATUS_UNKNOWN'});
   assert.equal(value.batches[0].status,'unknown');
   await assert.rejects(open().submit(),{code:'SAVE_STATUS_UNKNOWN'});
   if(pending)await assert.rejects(open().retry(plan.id));
   else await open().retry(plan.id);
   assert.deepEqual(reads,['/api/v1/operations/workspace/receipts/'+plan.batches[0].body.operation_id+'?shop_id=intel']);
  }
  assert.equal(value.batches[0].status,pending?'unknown':'done');
  assert.equal(writes.length,mode==='not-found'?2:1);
  assert.ok(writes.every(body=>body===JSON.stringify(plan.batches[0].body)));
 });
}

test('只在锁内清理同一计划持久化的零确认依赖冲突，部分成功和未知回执保留',async()=>{
 const rejected=new NasApiError('DEPENDENCY_CONFLICT',409,{field:'costs',resource_id:'009'});
 for(const scenario of ['first','later','unknown','lost-receipt','disk-error','retry','old-rejected','wrong-id']){
  let value,locked=false,sends=0,failStorage=false;
  const plan=buildNasOperationPlan('configurations',Array.from({length:101},(_,i)=>change(i)));
  const storage={get:()=>structuredClone(value),put:(key,row)=>{
   assert.equal(locked,true);
   if(failStorage&&row?.batches.some(batch=>batch.status==='rejected'))throw Error('disk-error');
   value=structuredClone(row);
  }};
  const client={
   workspaceReceipt:async()=>{throw scenario==='lost-receipt'?new NasApiError('REQUEST_TIMEOUT',504):new NasApiError('NOT_FOUND',404);},
   workspaceWrite:async(kind,body)=>{
    sends++;
    if(scenario==='later'&&sends===1)return readableReceipt(body.operation_id,body.changes);
    if(['unknown','lost-receipt'].includes(scenario)||scenario==='retry'&&sends===1)throw new NasApiError('REQUEST_TIMEOUT',504);
    throw rejected;
   },
  };
  const lock={async request(key,run){assert.equal(locked,false);locked=true;try{return await run();}finally{locked=false;}}};
  const queue=()=>createNasOperationQueue({client,storage,key:'round',lock});
  const a=queue();
  if(scenario==='old-rejected')Object.assign(plan.batches[0],{status:'rejected',error:{code:rejected.code,details:rejected.details}});
  await a.add(plan);
  failStorage=scenario==='disk-error';
  if(scenario!=='old-rejected')await assert.rejects(a.submit());
  const reopened=queue();
  if(['retry','lost-receipt'].includes(scenario))await assert.rejects(reopened.retry(plan.id));
  const safe=['first','retry','old-rejected'].includes(scenario);
  assert.equal(await reopened.clearDependencyConflict(scenario==='wrong-id'?'another-plan':plan.id),safe,scenario);
  if(safe)assert.equal(await reopened.read(),null);
  else{
   const current=await reopened.read();
   assert.equal(current.id,plan.id);
   assert.equal(current.batches[0].body.operation_id,plan.batches[0].body.operation_id);
   assert.equal(current.batches[0].status,scenario==='later'?'done':scenario==='wrong-id'?'rejected':'unknown');
  }
 }
});

test('已拒绝的 409 和 404 保留原计划，删除失败区分已确认配置和待保存草稿',async()=>{
 for(const rejection of [null,new NasApiError('VERSION_CONFLICT',409),new NasApiError('NOT_FOUND',404),new NasApiError('DEPENDENCY_CONFLICT',409)]){
  let data,sends=0,fail=true;
  const queue=createNasOperationQueue({key:'test',storage:{get:()=>structuredClone(data),put:(key,value)=>{
   if(fail&&value===null)throw Error('模拟删除事务回滚');
   data=structuredClone(value);
  }},client:{workspaceWrite:async(kind,body)=>{
   sends++;
   if(rejection)throw rejection;
   return readableReceipt(body.operation_id,body.changes);
  }}});
  const original=await queue.add(buildNasOperationPlan('configurations',[change(1)]));
  if(rejection)await assert.rejects(queue.submit(),rejection);else await queue.submit();
  if(rejection&&rejection.status!==409)assert.equal(await queue.clearDependencyConflict(original.id),false);
  const end=rejection?.code==='DEPENDENCY_CONFLICT'?queue.clearDependencyConflict(original.id):queue.clear(original.id);
  await assert.rejects(end,error=>{
   assert.equal(error.code,'NAS_PLAN_CLEANUP_FAILED');
   assert.equal(error.nasPlanId,original.id);
   assert.equal(error.nasPlanProgress.confirmed,rejection?0:1);
   for(const pendingDrafts of [1,31])assert.match(nasErrorText(error,[],{pendingDrafts}),new RegExp(`本次 ${pendingDrafts} 项草稿待保存.*服务端批量操作`));
   if(rejection)assert.match(nasErrorText(Object.assign(rejection,{nasPlanId:original.id,nasPlanProgress:error.nasPlanProgress})),/0 \/ 1.*核对原回执并点击「结束计划」.*重新预览和提交/);
   else assert.match(nasErrorText(error),/1 \/ 1.*0 项待保存.*服务端批量操作/);
   return true;
  });
  assert.equal((await queue.read()).batches[0].body.operation_id,original.batches[0].body.operation_id);
  await assert.rejects(queue.add(buildNasOperationPlan('configurations',[change(2)])),{code:'WORKSPACE_PLAN_PENDING'});
  fail=false;
  await queue.clear(original.id);
  assert.equal(sends,1);
  assert.equal(await queue.read(),null);
 }
});

test('典型 NAS 错误显示中文原因、目标状态和操作方向，只有确有草稿才提示保留',()=>{
 const reasons={DEPENDENCY_CONFLICT:/配件成本/,VERSION_CONFLICT:/已保存版本/,PRICE_PREVIEW_STALE:/目标利润/,
  WORKSPACE_PLAN_PENDING:/未结束的批量计划/,SAVE_STATUS_UNKNOWN:/查询回执/,INVALID_DEPENDENCY:/来源已归档/,
  INVALID_API_RESPONSE:/返回的配置/,SKU_ALREADY_USED:/已被在用配置/,QUOTATION_REVIEW_REQUIRED:/维护表报价/,
  PAYLOAD_TOO_LARGE:/大小上限/,NOT_FOUND:/找不到对应配置/};
 for(const [code,reason] of Object.entries(reasons)){
  const error=new NasApiError(code,409,{configuration_id:'cfg-1',field:'costs'});
  const text=nasErrorText(error,[{id:'cfg-1',name:'配置一'}],{total:102,confirmed:100});
  assert.match(text,/配置「配置一」.*已确认 100 \/ 102 项。请/);
  assert.match(text,reason);
  assert.doesNotMatch(text,/草稿已保留|[A-Z]{3,}_[A-Z_]+/);
 }
 const source=new NasApiError('DEPENDENCY_CONFLICT',409,{field:'sources',resource_id:'source-4'});
 assert.match(nasErrorText(source,[],{draft:true}),/source-4.*配件来源.*本机草稿已保留。请/);
});

test('NAS 大目录保留超限错误和字节预算，并提示载入影响与处理步骤',async()=>{
 const details={limitBytes:64*1024*1024};
 const client=createNasApiClient({shopId:'jonsbo',nativeRequest:async route=>{
  assert.equal(route,'/api/v1/operations/workspace-catalog?shop_id=jonsbo');
  return new Response(JSON.stringify({ok:false,error:'RESPONSE_TOO_LARGE',details}),{status:503});
 }});
 await assert.rejects(client.workspaceCatalog(),error=>{
  assert.deepEqual({code:error.code,status:error.status,details:error.details},{code:'RESPONSE_TOO_LARGE',status:503,details});
  const text=nasErrorText(error,[],{loading:true});
  assert.match(text,/超过单次读取上限（64 MiB）.*当前工作台未完成载入.*联系工作台管理员.*刷新重试/);
  assert.doesNotMatch(text,/RESPONSE_TOO_LARGE/);
  return true;
 });
 assert.match(nasErrorText(new NasApiError('RESPONSE_TOO_LARGE',503,{limitBytes:16*1024*1024})),/16 MiB/);
});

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
 assert.equal(Object.hasOwn(buildNasOperationPlan('configurations',changes).batches[0].body,'change_source'),false);
 const sourced=buildNasOperationPlan('configurations',[change(1)],{changeSource:'inventory_replace',changeSourceLabel:'库存检查批量换件'});
 assert.equal(sourced.batches[0].body.change_source,'inventory_replace');
 assert.equal(sourced.batches[0].body.change_source_label,'库存检查批量换件');
 assert.equal(Object.hasOwn(buildNasOperationPlan('costs',[{id:'1'}],{changeSource:'inventory_replace'}).batches[0].body,'change_source'),false);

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
// 结果未知时原计划不能直接结束，先引导用户查原回执。
test('未知计划和清理失败提示先查回执或原批次重试',()=>{
 for(const code of ['WORKSPACE_PLAN_PENDING','NAS_PLAN_CLEANUP_FAILED']){
  assert.match(nasErrorText({code,nasPlanProgress:{unknown:true,confirmed:0,total:1}}),/查询原回执.*重试原批次.*回执确认后.*结束计划/);
 }
});

// 直接构造服务端审计页和队列回执，不连接真实工作台。
test('ERP 工作台时间只认已提交末批，三店不同账号均取同一服务器时间',async()=>{
 const changes=Array.from({length:200},(_,i)=>({id:String(i+1),action:'erp_sync'}));
 const plan=buildNasOperationPlan('costs',changes),[first,last]=plan.batches;
 const audit=(batch,created_at)=>({kind:'costs',action:'erp_sync',batch:true,resource_id:batch.body.operation_id,
  created_at,item_count:batch.body.changes.length,skipped_count:0,updated_count:batch.body.changes.length});
 const stamp='2026-12-23T17:22:47.382466+08:00',earlier='2026-12-23T09:30:37+08:00';
 const legacy={...audit(first,earlier),resource_id:crypto.randomUUID(),item_count:93,updated_count:93};
 const load=rows=>lastSharedErpSync(async query=>{
  assert.deepEqual(query,{kind:'costs',page:0,pageSize:30});
  return {rows,page:0,pageSize:30,total:rows.length};
 });
 assert.equal(await load([]),null);
 assert.equal(await load([audit(first,stamp)]),null);
 assert.equal(await load([{...audit(first,stamp),resource_id:crypto.randomUUID()}]),null);
 assert.equal(await load([{...audit(last,stamp),action:'tax_sync'},{...audit(last,stamp),action:'tax_edit'},
  {...audit(last,stamp),action:'erp_snapshot'},{...audit(last,stamp),skipped_count:1},
  {...audit(last,stamp),updated_count:99},audit(first,stamp),legacy]),earlier);
 for(const shop_id of ['intel','gigabyte','jonsbo']){
  // 两台客户端只拿到各自店铺的同事务审计，不依赖发起人的本机缓存。
  for(const own_operation of [true,false]){
   assert.equal(await load([{...audit(last,stamp),shop_id,own_operation},legacy]),stamp);
  }
 }
 let saved;
 const rows=[];
 const queue=createNasOperationQueue({key:'offline',storage:{get:async()=>saved,put:async(_,v)=>{saved=v;}},
  client:{workspaceWrite:async(kind,body)=>{
   if(body.operation_id===last.body.operation_id)throw Error('第二批失败');
   rows.unshift(audit(first,stamp));
   return {kind,operation_id:body.operation_id,shop_id:'intel',changes:body.changes.map(({id})=>({id,version:'2'}))};
  }}});
 await queue.add(plan);
 await assert.rejects(queue.submit(),/第二批失败/);
 assert.equal(await load([...rows,legacy]),earlier);
});
test('三店 ERP 同步可翻页找到历史末批，普通改价和无时间记录不计',async()=>{
 const row={kind:'costs',batch:true,resource_id:crypto.randomUUID(),action:'erp_sync',item_count:2,updated_count:2,skipped_count:0};
 const stamp='2026-12-23T09:22:47Z';
 const date=await lastSharedErpSync(async({page,pageSize})=>({page,pageSize,total:32,rows:page?
  [row,{...row,created_at:stamp}]:Array(30).fill({...row,action:'tax_edit'})}));
 assert.equal(date,stamp);
});
