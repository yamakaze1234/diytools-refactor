/** 跨批操作按原工作区、服务和账号持久保存；重试仅重放选中的原批次。 */
import {NasApiError,nasShopIds,receiptNotFound,receiptLookupError,originalVersionRejected,migrationNotInstalled} from './nas-api-client.js';
import {applyNasRenumber} from './nas-renumber-receipt.js';
const known=new Set(['INVALID_REQUEST','INVALID_CONTENT_TYPE','PAYLOAD_TOO_LARGE','VALIDATION_FAILED','PRODUCT_MEMBERS_CHANGED',
 'LINK_ZONE_REQUIRED','LINK_DELETE_REQUIRED','SALES_PROJECTION_INVALID','SALES_PROJECTION_EMPTY','DEPENDENCY_CONFLICT','INVALID_DEPENDENCY','VERSION_CONFLICT','QUOTATION_REVIEW_REQUIRED','CONFIGURATION_EXISTS',
 'NOT_FOUND','INVALID_CONFIGURATION_STATE','OPERATION_REUSED','WRITES_DISABLED','FORBIDDEN','UNAUTHENTICATED','SKU_ALREADY_USED',
 'QUOTATION_NOT_AVAILABLE','QUOTATION_IDENTITY_MISMATCH','ERP_WORKER_OUTDATED']);
const size=value=>new TextEncoder().encode(JSON.stringify(value)).length;
const maxBody=1024*1024;
const batchLimit=100;

// 三店 ERP 同步逐批串行提交，上一批回执通过后才发送下一批。服务端在同一事务
// 把操作号和时间记入三店审计。用自定义 UUIDv8 区分中间批与末批，保留其余随机位，
// 不附加业务字段，也不重写已经入队的操作号。满 100 条的末批同样可以识别。
function markErpBatch(id,last){
 return id.slice(0,14)+(last?'8e1':'8e0')+id.slice(17);
}

// 旧版 UUIDv4 没有末批标志。合法 ERP 行的名称和编码各限 512 字，分类限 100 字，
// 100 行仍小于 1 MiB，故旧版只有末批可能少于 100 条。旧满批无法判定，继续向前查。
export async function lastSharedErpSync(readPage){
 const pageSize=30;
 for(let page=0;;page++){
  const data=await readPage({kind:'costs',page,pageSize});
  if(data?.page!==page||!Array.isArray(data.rows)||!data.rows.length)return null;
  for(const row of data.rows){
   if(row.kind!=='costs'||row.action!=='erp_sync'||row.batch!==true||row.skipped_count!==0||
      !Number.isInteger(row.item_count)||row.item_count<1||row.item_count>batchLimit||row.updated_count!==row.item_count)continue;
   const id=row.resource_id;
   if(typeof id!=='string'||!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(id))continue;
   if(id.slice(14,17)!=='8e1'&&!(id[14]==='4'&&row.item_count<batchLimit))continue;
   if(typeof row.created_at==='string'&&Number.isFinite(Date.parse(row.created_at)))return row.created_at;
  }
  if(!Number.isSafeInteger(data.total)||(page+1)*data.pageSize>=data.total||data.pageSize!==pageSize)return null;
 }
}
// 完整文档自带链接身份；归档等轻量变更可以由调用方传入配置与链接的对应关系。
function holdChanges(changes,{products=[]},group){
 const name=value=>typeof value==='string'?value.trim():'';
 const hints=new Map(products.flatMap(product=>(product.configIds??[]).map((id,index)=>
  [id,{productId:product.productId,shortName:product.configShortNames?.[index]}])));
 const groupIds=new Set(group?.configuration_ids);
 return new Map(changes.map(change=>{
  const doc=change.document,hint=hints.get(change.id);
  const productId=doc?.productId??hint?.productId??(groupIds.has(change.id)?group.product_id:null);
  if(!productId)throw new NasApiError('INVALID_SALES_HOLD');
  const shortName=name(hint?.shortName)||name(doc?.shortNameAuto===true?doc?.name:doc?.shortName)||name(doc?.name);
  return [change.id,{productId,shortName:shortName?.replaceAll('\u0000','').slice(0,256).toWellFormed()}];
 }));
}

const definedFields=fields=>Object.fromEntries(Object.entries(fields).filter(([,value])=>value!==undefined));
function holdBody(changes,hold,byId,productBatchOps,planId){
 const products=new Map(),summaries=new Map((hold.products??[]).map(row=>[row.productId,row.summary]));
 for(const {id} of changes){
  const {productId,shortName}=byId.get(id);
  if(!products.has(productId))products.set(productId,{product_id:productId,config_ids:[],config_short_names:new Set()});
  const row=products.get(productId);
  row.config_ids.push(id);
  if(shortName)row.config_short_names.add(shortName);
 }
 return {...definedFields({batch_id:hold.batchId,source:hold.source,batch_label:hold.batchLabel,summary:hold.summary,plan_id:planId}),
  products:[...products.values()].map(row=>({...row,config_short_names:[...row.config_short_names],
   ...definedFields({summary:summaries.get(row.product_id)??hold.summary,batch_operation_ids:productBatchOps?.get(row.product_id)})}))};
}

export function buildSalesHold(changes,hold){
 return holdBody(changes,hold,holdChanges(changes,hold));
}

export function buildNasOperationPlan(kind,changes,{group=null,title='',holdSales=null,coverage=null,changeSource=null,changeSourceLabel='',uuid=()=>crypto.randomUUID()}={}){
 if(!changes.length)throw new NasApiError('NO_CHANGES');
 // 仅在显式提供业务来源时附带轻量审计字段，保持旧计划字节预算与兼容行为不变。
 const sourceMeta=kind==='configurations'&&typeof changeSource==='string'&&changeSource
  ?{change_source:changeSource,...(typeof changeSourceLabel==='string'&&changeSourceLabel.trim()?{change_source_label:changeSourceLabel.trim().slice(0,128)}:{})}
  :{};
 const id=uuid(),body=(changes,operation_id)=>({operation_id,changes,...(group?{group}:{}),...(coverage?{coverage}:{}),...sourceMeta});
 const hold=kind==='configurations'&&holdSales&&typeof holdSales==='object'?{...holdSales,batchId:holdSales.batchId??id}:null;
 const byId=hold?holdChanges(changes,hold,group):null;
 const itemBytes=new Map(changes.map(item=>[item,size(item)]));
 let batches=[],operationId=uuid(),items=[],bytes=size(body([],operationId));
 for(const item of changes){
  const count=itemBytes.get(item);
  if(items.length&&(items.length===batchLimit||bytes+count+1>maxBody)){
   batches.push({status:'ready',body:body(items,operationId)});
   operationId=uuid();items=[];bytes=size(body([],operationId));
  }
  if(bytes+count>maxBody)throw new NasApiError('PLAN_ITEM_TOO_LARGE');
  bytes+=count+(items.length?1:0);items.push(item);
 }
 batches.push({status:'ready',body:body(items,operationId)});
 if(kind==='costs'&&changes.every(item=>item.action==='erp_sync')){
  batches.forEach(({body},i)=>{body.operation_id=markErpBatch(body.operation_id,i===batches.length-1);});
 }
 if(group&&batches.length!==1)throw new NasApiError('GROUP_PLAN_TOO_LARGE');
 const plan={id,kind,title,batches,total:changes.length};
 if(!hold)return plan;
 // 后续拆批会为前面的同链接批次增加操作号。每一轮重新计算，直到所有最终正文均满足上限。
 for(;;){
  const productBatchOps=new Map();
  for(const {body:{changes,operation_id}} of batches){
   for(const productId of new Set(changes.map(row=>byId.get(row.id).productId))){
    if(!productBatchOps.has(productId))productBatchOps.set(productId,[]);
    productBatchOps.get(productId).push(operation_id);
   }
  }
  let split=false;
  const next=[];
  for(const batch of batches){
   const {changes,operation_id}=batch.body;
   const withHold=items=>({...body(items,operation_id),hold_sales_products:holdBody(items,hold,byId,productBatchOps,id)});
   const full=withHold(changes);
   if(size(full)<=maxBody){next.push({...batch,body:full});continue;}
   if(changes.length===1)throw new NasApiError('PLAN_ITEM_TOO_LARGE');
   if(group)throw new NasApiError('GROUP_PLAN_TOO_LARGE');
   // 附带元数据后的 JSON 大小随前缀增长，可二分查找本批容纳的最多配置数。
   let low=1,high=changes.length-1;
   if(size(withHold(changes.slice(0,1)))>maxBody)throw new NasApiError('PLAN_ITEM_TOO_LARGE');
   while(low<high){
    const middle=Math.ceil((low+high)/2);
    if(size(withHold(changes.slice(0,middle)))<=maxBody)low=middle;
    else high=middle-1;
   }
   split=true;
   next.push({...batch,body:body(changes.slice(0,low),operation_id)},
    {status:'ready',body:body(changes.slice(low),uuid())});
  }
  batches=next;
  if(!split)return {...plan,batches,holdSales:{batchId:hold.batchId,source:hold.source,batchLabel:hold.batchLabel,
   productBatches:Object.fromEntries(productBatchOps)}};
 }
}

// 冻结元数据列出应确认的全部批次，只有已落库标记、本机已核验状态或原号回执才算确认。
export function pendingCrossBatchProducts(plan,pendingFreezes,confirmedOperationIds=[]){
 const confirmed=new Set(confirmedOperationIds),byProduct=new Map();
 const add=(productId,ids)=>{
  if(!byProduct.has(productId))byProduct.set(productId,new Set());
  for(const id of ids)byProduct.get(productId).add(id);
 };
 for(const batch of plan?.batches??[])if(batch.status==='done')confirmed.add(batch.body.operation_id);
 for(const [id,operations] of Object.entries(plan?.holdSales?.productBatches??{}))
  if(operations.length>1)add(id,operations);
 for(const row of pendingFreezes??[]){
  const meta=row.frozenMeta;
  add(row.productId,meta?.batch_operation_ids??[]);
  if(row.operationId)confirmed.add(row.operationId);
  for(const id of meta?.confirmed_batch_operation_ids??[])confirmed.add(id);
 }
 const locked=new Map();
 for(const [id,operations] of byProduct){
  const pendingOperationIds=[...operations].filter(op=>!confirmed.has(op));
  if(pendingOperationIds.length)locked.set(id,{reason:'CROSS_BATCH_UNCONFIRMED',pendingOperationIds});
 }
 return locked;
}

export async function verifyCrossBatchReceipt(client,operationIds,shopId){
 const confirmed=new Set();
 for(const id of new Set(operationIds)){
  let receipt;
  try{receipt=await client.workspaceReceipt(id);}
  catch(error){if(receiptNotFound(error))continue;throw error;}
  if(receipt?.kind!=='configurations'||receipt.action||receipt.operation_id!==id||
   !nasShopIds.includes(receipt.shop_id)||shopId&&receipt.shop_id!==shopId||
   !Array.isArray(receipt.changes)||!receipt.changes.length||receipt.changes.some(row=>
    row?.operation_id!==id||row.shop_id!==receipt.shop_id||typeof row.configuration_id!=='string'||!/^[1-9]\d{0,18}$/.test(row.version??'')))
   throw new NasApiError('SAVE_STATUS_UNKNOWN');
  confirmed.add(id);
 }
 return confirmed;
}
/** 整链切换只记录已复核版本和位置，用原操作号恢复，成员不按百条拆批。 */
export function buildNasLinkPlan(productId,action,members,{sourceDigest,settingsVersion},title,uuid=()=>crypto.randomUUID()){
 if(!members.length||new Set(members.map(row=>row.id)).size!==members.length||
    members.some(row=>!row.id||typeof row.expected_version!=='string'||!/^[1-9]\d{0,18}$/.test(row.expected_version)))throw new NasApiError('PRODUCT_MEMBERS_CHANGED');
 if(!/^(?:[a-f0-9]{32}|link-v1:[a-f0-9]{64})$/.test(sourceDigest)||settingsVersion!==null&&!/^[1-9]\d*$/.test(settingsVersion??''))
  throw new NasApiError('LINK_ZONE_UNAVAILABLE');
 const body={operation_id:uuid(),product_id:productId,action,members,settingsVersion,sourceDigest};
 if(size(body)>maxBody)throw new NasApiError('GROUP_PLAN_TOO_LARGE');
 return {id:uuid(),kind:'configurations',route:'link-zone',title,total:members.length,batches:[{status:'ready',body}]};
}
/** IndexedDB 保存大型批次正文，不让全店操作挤占配置草稿的本机存储。 */
export function nasPlanStorage(driver=globalThis.indexedDB){
 let connected;
 const connect=()=>connected??=new Promise((resolve,reject)=>{
  if(!driver)return reject(new NasApiError('NAS_PLAN_STORAGE_UNAVAILABLE'));
  const request=driver.open('diy-nas-operation-plans',1);
  request.onupgradeneeded=()=>request.result.createObjectStore('plans');
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(new NasApiError('NAS_PLAN_STORAGE_UNAVAILABLE'));
 });
 const use=async(key,value,mode)=>{
  const db=await connect();
  return new Promise((resolve,reject)=>{
   const tx=db.transaction('plans',mode),store=tx.objectStore('plans');
   const fail=()=>reject(new NasApiError('NAS_PLAN_STORAGE_UNAVAILABLE'));
   let req;
   tx.oncomplete=()=>resolve(mode==='readonly'?req.result??null:undefined);
   tx.onerror=tx.onabort=fail;
   try{req=mode==='readonly'?store.get(key):value===null?store.delete(key):store.put(value,key);}
   catch{fail();}
  });
 };
 return {get:key=>use(key,null,'readonly'),put:(key,value)=>use(key,value,'readwrite')};
}
export function nasPlanProgress(plan){
 const confirmed=plan.batches.reduce((count,batch)=>count+(batch.status==='done'?batch.result.changes.length:0),0);
 const unknown=plan.batches.some(batch=>batch.status==='unknown');
 const rejected=plan.batches.some(batch=>batch.status==='rejected');
 const ready=plan.batches.some(batch=>batch.status==='ready');
 return {kind:plan.kind,confirmed,total:plan.total,unknown,rejected,ready,settled:!unknown&&!ready,retryable:unknown||!rejected&&confirmed<plan.total};
}
// 批量计划仍有未知回执或待续批次时视为未闭合，成本同步半程不触发全店详情重载风暴。
export const isNasPlanSettled=plan=>Array.isArray(plan?.batches)&&!plan.batches.some(batch=>batch?.status==='unknown'||batch?.status==='ready');
export const shouldReloadCostPlanScope=plan=>plan?.kind==='costs'&&isNasPlanSettled(plan);

const batchStatusLabels={done:'已确认',unknown:'状态未知（待查回执）',rejected:'已拒绝',ready:'待发送'};
// 供「服务端批量操作」弹窗逐批展示确认数、原操作编号与错误摘要，强化失败状态追踪。
export function summarizeNasPlanBatches(plan){
 if(!Array.isArray(plan?.batches))return [];
 const countOf=batch=>plan.route==='link-zone'?(batch.body?.members?.length??0):(batch.body?.changes?.length??0);
 return plan.batches.map((batch,index)=>{
  const issue=batch.error??batch.lastError??null;
  const errorSummary=issue?[issue.code,issue.status?`HTTP ${issue.status}`:'',issue.message&&issue.message!==issue.code?issue.message:''].filter(Boolean).join(' · '):'';
  return {
   index:index+1,
   status:batch.status,
   statusLabel:batchStatusLabels[batch.status]??batch.status,
   operationId:batch.body?.operation_id??'',
   itemCount:countOf(batch),
   confirmedCount:batch.status==='done'?(batch.result?.changes?.length??countOf(batch)):0,
   errorSummary,
  };
 });
}
const batchDiagnostic=error=>({
 code:typeof error?.code==='string'?error.code:'UNKNOWN_ERROR',
 status:Number.isInteger(error?.status)?error.status:undefined,
 message:typeof error?.message==='string'?error.message.slice(0,240):'',
 at:new Date().toISOString(),
});
export function createNasOperationQueue({client,storage,key,shopId='intel',lock=globalThis.navigator?.locks}){
 let busy=false;
 const read=()=>storage.get(key);
 const persist=record=>storage.put(key,record);
 // 在持锁时记录实际已确认数，删除失败保留原计划及操作号。
 const finishPlan=async plan=>{
  try{await persist(null);}
  catch(cause){
   const error=new NasApiError('NAS_PLAN_CLEANUP_FAILED');
   error.cause=cause;error.nasPlanId=plan.id;error.nasPlanProgress=nasPlanProgress(plan);
   throw error;
  }
 };
 const run=async action=>{
  if(busy)throw new NasApiError('SAVE_IN_PROGRESS');
  busy=true;
  try{return await (lock?lock.request('diy-nas-plan:'+key,action):action());}
  finally{busy=false;}
 };
 const verify=(plan,batch,value)=>{
  const zone=plan.route==='link-zone',members=zone?batch.body.members:batch.body.changes;
  if(value?.shop_id!==shopId||value?.kind!==plan.kind||value?.operation_id!==batch.body.operation_id||
   !Array.isArray(value.changes)||value.changes.length!==members.length||
   !value.changes.every((row,i)=>{
    const expected=members[i];
    return (row?.configuration_id??row?.id)===expected.id&&typeof row.version==='string'&&/^[1-9]\d{0,18}$/.test(row.version)&&
     (!plan.draftDocuments||expected.action==='replace'&&/^[1-9]\d{0,18}$/.test(expected.expected_version)&&
      BigInt(row.version)>BigInt(expected.expected_version)&&(!row.shop_id||row.shop_id===shopId))&&
     (plan.kind!=='configurations'||(expected.action==='purge'?row.purged===true:row.archived===(zone?batch.body.action==='delete':['archive','archive_numbered'].includes(expected.action))&&!row.purged));
   }))throw new NasApiError('SAVE_STATUS_UNKNOWN');
  return value;
 };
 async function finish(plan,batch,receipt){
  batch.result=verify(plan,batch,receipt);
  batch.status='done';
  delete batch.error;
  delete batch.lastError;
  // 编号会推进同链接剩余配置的版本，只接续尚未送出的批次；未知/被拒绝正文仍保持原样。
  if(plan.kind==='configurations'&&!plan.route)for(const row of batch.result.changes.flatMap(change=>change.reordered??[])){
   for(const later of plan.batches.filter(next=>next.status==='ready'))for(const change of later.body.changes){
    if(change.id!==row.configuration_id||change.expected_version!==row.previous_version)continue;
    applyNasRenumber(change.document,row);
    change.expected_version=row.version;
   }
  }
  await persist(plan);return batch.result;
 }
 function add(plan){return run(async()=>{
  if(await read())throw new NasApiError('WORKSPACE_PLAN_PENDING');
  await persist(plan);return plan;
 });}
 // 各次访问分别持锁；先前看到的计划若在另一窗口被替换，停止操作。
 async function readExpected(expectedId){
  const plan=await read();
  if(expectedId&&plan?.id!==expectedId)throw new NasApiError('WORKSPACE_PLAN_PENDING');
  return plan;
 }
 // 只根据已落盘的明确失败状态结束整批。401、404、回读或落盘失败均不能证明零写入。
 const dependencyRejected=batch=>batch.status==='rejected'&&batch.error?.code==='DEPENDENCY_CONFLICT'&&
  (batch.error.status===409||batch.error.status===undefined);
 function clearDependencyConflict(expectedId){return run(async()=>{
  const plan=await read();
  if(!expectedId||plan?.id!==expectedId||plan.kind!=='configurations'||plan.route||
   !plan.batches.some(dependencyRejected)||!plan.batches.every(batch=>batch.status==='ready'||dependencyRejected(batch)))return false;
  await finishPlan(plan);
  return true;
 });}
 // 在持久化 unknown 后通知原窗口。只读重开仍按未知待查，不能把崩溃前的请求当作正在发送。
 function submit(onProgress=()=>{},expectedId=null,onFlight=null){return run(async()=>{
  const plan=await readExpected(expectedId);if(!plan)throw new NasApiError('NO_CHANGES');
  if(plan.batches.some(batch=>batch.status==='unknown'))throw new NasApiError('SAVE_STATUS_UNKNOWN');
  for(const batch of plan.batches){
   if(batch.status==='done')continue;
   if(batch.status==='rejected')break;
   // 写入未知检查点完成后才能发请求。关闭窗口也不能丢掉原操作号。
   batch.status='unknown';delete batch.lastError;await persist(plan);
   let receipt;
   try{
    const request=client.workspaceWrite(plan.route??plan.kind,batch.body);
    // 先调用原写入口再通知界面，展示失败不能影响真实回执。
    const notice=onFlight?Promise.resolve().then(()=>onFlight(plan,'sending')).catch(()=>{}):null;
    try{receipt=await request;}finally{await notice;}
   }
   catch(error){
    if(known.has(error?.code)&&error.status>=400&&error.status<500||migrationNotInstalled(error)){
     batch.status='rejected';batch.error={code:error.code,status:error.status,details:error.details};await persist(plan);
    }else{
     batch.lastError=batchDiagnostic(error);
     try{await persist(plan);}catch{/* 诊断落盘失败不覆盖原异常，batch.status 已持久化为 unknown。 */}
    }
    throw error;
   }
   await finish(plan,batch,receipt);await onProgress(plan);
  }
  return plan;
 });}
 function receipt(expectedId=null,onFlight=null){return run(async()=>{
  const plan=await readExpected(expectedId),batch=plan?.batches.find(row=>row.status==='unknown');
  if(!batch)throw new NasApiError('NO_CHANGES');
  if(onFlight)await onFlight(plan,'query');
  await finish(plan,batch,await client.workspaceReceipt(batch.body.operation_id).catch(error=>{throw receiptLookupError(error);}));return plan;
 });}
 // 原提交结果未知时，鉴权、断网或通用 404 无法证明之前的写入已回滚。
 function retry(expectedId=null,onFlight=null){return run(async()=>{
  const plan=await readExpected(expectedId),batch=plan?.batches.find(row=>row.status==='unknown');
  if(!batch)throw new NasApiError('NO_CHANGES');
  // 严格防重复写：仅允许对 unknown 批次先查原回执，绝不重提交已确认批次。
  let result;
  if(onFlight)await onFlight(plan,'query');
  try{result=await client.workspaceReceipt(batch.body.operation_id);}
  catch(error){
   if(!receiptNotFound(error)){
    batch.lastError=batchDiagnostic(error);
    try{await persist(plan);}catch{}
    throw error;
   }
   // 保留原批号和正文；确认后其余批次仍留待用户继续。
   try{
    const request=client.workspaceWrite(plan.route??plan.kind,batch.body);
    // 先调用原写入口再通知界面，展示失败不能影响真实回执。
    const notice=onFlight?Promise.resolve().then(()=>onFlight(plan,'retry')).catch(()=>{}):null;
    try{result=await request;}finally{await notice;}
   }
   catch(rejected){
    if(originalVersionRejected(rejected)||
     plan.route==='link-zone'&&(['PRODUCT_MEMBERS_CHANGED','SKU_ALREADY_USED','SALES_PROJECTION_EMPTY','SALES_PROJECTION_INVALID'].includes(rejected.code)&&rejected.status===409||migrationNotInstalled(rejected))){
     batch.status='rejected';batch.error={code:rejected.code,status:rejected.status,details:rejected.details};await persist(plan);
    }else{
     batch.lastError=batchDiagnostic(rejected);
     try{await persist(plan);}catch{}
    }
    throw rejected;
   }
  }
  await finish(plan,batch,result);return plan;
 });}
 // 库存收尾与续批共用队列锁，竞争窗口只处理仍存在的原计划，不重发业务请求。
 function settleStock(expectedId,consume){return run(async()=>{
  const plan=await readExpected(expectedId);
  if(!expectedId||!plan?.stockIntent||!plan.batches.every(b=>b.status==='done'))throw new NasApiError('WORKSPACE_PLAN_PENDING');
  for(const batch of plan.batches)verify(plan,batch,batch.result);
  const settled=await consume(plan);
  if(settled)await finishPlan(plan);
  else await persist(plan);
  return plan;
 });}
 function clear(expectedId=null){return run(async()=>{
  const plan=await read();
  // 另一窗口已结束原计划并建立新计划时，不清理新操作。
  if(expectedId&&plan?.id!==expectedId)return;
  if(plan?.batches.some(row=>row.status==='unknown'))throw new NasApiError('SAVE_STATUS_UNKNOWN');
  if(plan)await finishPlan(plan);
  return plan;
 });}
 // 进程可能退出在回执落盘与草稿清理之间。按原队列锁复核，切勿重放写请求。
 function recoverDrafts(consume){return run(async()=>{
  const plan=await read();
  if(!plan?.draftDocuments||plan.kind!=='configurations'||plan.route||!plan.batches.length||
   !plan.batches.every(batch=>batch.status==='done')||nasPlanProgress(plan).confirmed!==plan.total)return;
  for(const batch of plan.batches){
   verify(plan,batch,batch.result);
   if(!batch.body.changes.every(change=>change.action==='replace'&&change.document?.shopId===shopId&&
    change.document.id===change.id&&plan.draftDocuments[change.id]?.id===change.id))return;
  }
  if(await consume(plan)===false)return;
  await finishPlan(plan);
 });}
 // 其他窗口只能在原保存锁仍持有时沿用“等待回执”，崩溃重开则恢复为待查。
 const writing=async()=>busy||!!(await lock?.query?.())?.held?.some(l=>l.name==='diy-nas-plan:'+key);
 return {read,writing,add,submit,receipt,retry,clear,clearDependencyConflict,recoverDrafts,settleStock};
}
