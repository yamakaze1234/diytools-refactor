/** NAS Agent 长任务只消费正式服务端文档；与人工前台共用权限和图片渲染。 */
import {listCategories,previewCategories,applyCategories} from './agent-categories.js';
import {agentProgress} from './task-progress.js';
import {isProductDraft} from './product-drafts.js';
import {previewActual,readActual,applyRematch,previewRemoval,readRemovals,previewBound,applyBound} from './agent-actual.js';
import {buildAgentPlan} from './agent-changes.js';
import {exportAgentSnapshot} from './agent-export.js';
import {receiptNotFound,retryReadOnlyGet} from './nas-api-client.js';
import {moneyCents} from './pricing.js';
import {nasDependencies} from './nas-draft-controller.js';
import {checkInventory,inventoryCounts} from './inventory-check-data.js';
import {inventoryLinks} from './inventory-export.js';
import {ordinaryConfigs} from './template-library.js';
import {previewAgentDraft,applyAgentDraft} from './agent-drafts.js';
import {createAgentSources} from './agent-sources.js';
import {buildSalesHold} from './nas-operation-plan.js';

const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
const stale=()=>fail('REVISION_CONFLICT','服务端配置或工作区已变化，请重新查询、预览');
const goodVersion=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
const size=value=>new TextEncoder().encode(JSON.stringify(value)).length;
const saveBody=(operation_id,changes,hold_sales_products)=>({operation_id,changes,...(hold_sales_products?{hold_sales_products}:{})});
const batchLabels={replace:'AI 批量换件',quantity:'AI 批量改数量',displayName:'AI 批量改展示名',upgrade:'AI 批量改加购'};

async function agentRevision(indexes,withCoupon=false){
 // 与管道只读查询使用同一摘要，保持 CLI 原有整数分页/导出合同。
 const encoded=new TextEncoder().encode(JSON.stringify(indexes.map(([shop,head])=>withCoupon?[shop,head.revision,moneyCents(head.shopCoupon)]:[shop,head.revision])));
 const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',encoded));
 return Number.parseInt([...digest.slice(0,7)].map(byte=>byte.toString(16).padStart(2,'0')).join('').slice(0,13),16);
}

// 分批只读拉取详情：每批 ≤12 套、并发 ≤3，并对只读 GET 的 503/超时做有限次数指数退避重试。
async function readDocuments(client,shop,ids,head,project=row=>row,{batchSize=12,concurrency=3,retryDelayMs=300,sleep}={}){
 const summaries=new Map(head.summaries.map(row=>[row.id,row]));
 const rows=[];
 const step=Math.max(1,Math.min(12,batchSize));
 const width=Math.max(1,Math.min(4,concurrency));
 for(let start=0;start<ids.length;start+=step){
  const batch=ids.slice(start,start+step);
  for(let i=0;i<batch.length;i+=width){
   rows.push(...await Promise.all(batch.slice(i,i+width).map(async id=>{
    if(!summaries.has(id))fail('NOT_FOUND','配置已删除或不属于该店');
    const row=await retryReadOnlyGet(()=>client.detail(id),{maxRetries:3,baseDelayMs:retryDelayMs,sleep});
    if(row?.document?.id!==id||row.document.shopId!==shop||!goodVersion(row.version))
     fail('INVALID_API_RESPONSE','服务端返回的配置身份或版本无效');
    const version=summaries.get(id).nasVersion;
    if(version&&version!==row.version)stale();
    return project(row);
   })));
  }
 }
 return rows;
}

// 仅从轻量索引取出同链接未变动兄弟配置的占位信息用于整链编号，不再全量拉取 200+ 套详情。
function mergeLinkOrderConfigs(head,shop,presented){
 const byId=new Map(presented.map(c=>[c.id,c]));
 const products=new Set(presented.map(c=>c.productId));
 const ordered=[];
 for(const summary of head.summaries){
  if(!products.has(summary.productId))continue;
  if(byId.has(summary.id)){ordered.push(byId.get(summary.id));byId.delete(summary.id);}
  else ordered.push({id:summary.id,shopId:summary.shopId??shop,productId:summary.productId,
   product:summary.product??'',spu:summary.spu??'',name:summary.name??'',workspaceOrder:summary.workspaceOrder});
 }
 for(const extra of byId.values())ordered.push(extra);
 return ordered;
}

function verifiedReceipt(receipt,shop,operationId,changes){
 if(receipt?.shop_id!==shop||receipt.operation_id!==operationId||receipt.kind!=='configurations'||
    receipt.changes?.length!==changes.length||changes.some((change,i)=>{
     const row=receipt.changes[i];
     return row?.configuration_id!==change.id||row.shop_id!==shop||row.operation_id!==operationId||
      row.archived!==false||!goodVersion(row.version)||BigInt(row.version)!==BigInt(change.expected_version)+1n;
    }))fail('SAVE_UNCONFIRMED','服务端保存回执与原计划不符，请按原 operationId 核对');
 return receipt;
}

export function createNasAgentWorkflow(api){
 const sources=createAgentSources(api);
 // 逐批读已保存的实际 BOM，不打开库存页，不把当前编辑器的草稿并入结果。
 async function inventory(params){
  const shop=params.shopId,{client,readRevision=()=>client.workspaceIndex()}=await api.access(shop);
  const [head,catalog]=await Promise.all([client.workspaceIndex(),client.workspaceCatalog()]);
  const groups=inventoryLinks(ordinaryConfigs(head.summaries),shop);
  const selected=groups.filter(group=>!params.productId||params.productId===group.id).flatMap(group=>group.configs);
  // 海报和加购大字段不参与巡检，处理完一批详情即可释放。
  const configs=await readDocuments(client,shop,selected.map(c=>c.id),head,({document:c})=>({
   id:c.id,name:c.name,product:c.product,productId:c.productId,shopId:shop,spu:c.spu,actualParts:c.actualParts??c.parts
  }));
  if((await readRevision()).revision!==head.revision)stale();
  const report=checkInventory(configs,catalog.costSource,shop,params.threshold??5,catalog.sourceCatalog);
  const items=report.issues.filter(row=>!params.status||row.status===params.status).map(({sources,...row})=>{
   const links=new Map(sources.map(s=>[s.productId,{id:s.productId,name:s.product}]));
   return {...row,affectedConfigCount:new Set(sources.map(s=>s.configId)).size,
    affectedLinkCount:links.size,affectedLinks:[...links.values()].slice(0,20),affectedLinksTruncated:links.size>20};
  });
  return {shopId:shop,threshold:report.threshold,checkedAt:report.checkedAt,linkCount:report.linkCount,configCount:report.configCount,
   counts:inventoryCounts(report.issues),total:items.length,items};
 }
 async function preview(params,api){
  let request=params.request;
  const shop=request.shopId,{client,assertWritable,assertDrafts}=await api.access(shop);
  assertWritable();
  let ids=[...new Set(request.targets.map(row=>row.configId))];
  await assertDrafts(ids);
  const head=await client.workspaceIndex();
  let details=await readDocuments(client,shop,ids,head);
  // 先核对全部原始身份，再从新预览移除草稿。已生成的操作及其回执不改写。
  const skippedDraftIds=[];
  if(['replace','rematchActual','updateBoundErp'].includes(request.action.type)){
   for(const {document} of details){
    if(document.deletedAt)stale();
    if(isProductDraft(document))skippedDraftIds.push(document.id);
   }
   if(skippedDraftIds.length){
    const skip=new Set(skippedDraftIds);
    ids=ids.filter(id=>!skip.has(id));
    details=details.filter(row=>!skip.has(row.document.id));
    request={...request,targets:request.targets.filter(t=>!skip.has(t.configId))};
    if(!ids.length)fail('INVALID_PLAN','全部为商品草稿，已跳过 '+skip.size+' 套。');
   }
  }
  const versions=new Map(details.map(row=>[row.document.id,row]));
  if(request.action.type==='updateBoundErp'){
   const result=await previewBound(api,client,request,details,await agentRevision([[shop,head]]));
   if(skippedDraftIds.length)result.summary.skippedDraftIds=skippedDraftIds;
   return result;
  }
  if(request.action.type==='removePart'){
   const result=await previewRemoval(client,request,details,await agentRevision([[shop,head]]));
   if(size(saveBody(params.operationId,result.plan.changes))>1024*1024)fail('PLAN_TOO_LARGE','请缩小删除批次');
   return result;
  }
  if(['appendActual','rematchActual'].includes(request.action.type)){
   const result=await previewActual(api,client,request,details,await agentRevision([[shop,head]]));
   if(skippedDraftIds.length)result.summary.skippedDraftIds=skippedDraftIds;
   if(size(saveBody(params.operationId,result.plan.changes))>1024*1024)fail('PLAN_TOO_LARGE','请缩小补件批次');
   return result;
  }
  const configs=head.summaries.map(row=>versions.get(row.id)?.document??{...row,__workbenchSummary:true});
  const catalog=request.action.type==='replace'?await client.workspaceCatalog():null;
  const revision=await agentRevision([[shop,head]]);
  let proposed;
  try{
   proposed=buildAgentPlan({revision,configs,sourceCatalog:catalog?.sourceCatalog,costSource:catalog?.costSource},request);
  }catch(error){fail('INVALID_PLAN',error.message);}
  const memo=new Map();
  const changes=await Promise.all(proposed.changes.map(async change=>{
   const original=versions.get(change.id);
   return {id:change.id,action:'replace',expected_version:original.version,document:change.after,
    dependencies:await nasDependencies(client,change.after,original.dependencies,memo)};
  }));
  const holdSales=request.holdSales!==false;
  const batchLabel=request.batchLabel??(request.action.type==='configFields'?
   (request.targets.some(row=>Object.hasOwn(row.changes,'price'))?'AI 批量调价':'AI 批量修改配置字段'):
   batchLabels[request.action.type]);
  let hold;
  if(holdSales&&changes.length){
   const counts=new Map();
   for(const {productId} of proposed.changes)counts.set(productId,(counts.get(productId)??0)+1);
   hold=buildSalesHold(changes,{batchId:params.operationId,source:'ai_batch',batchLabel,summary:`${batchLabel}（${changes.length} 套）`,
    products:[...counts].map(([productId,count])=>({productId,summary:`${batchLabel}（${count} 套）`}))});
  }
  if(size(saveBody(params.operationId,changes,hold))>1024*1024)
   fail('PLAN_TOO_LARGE','单笔服务端修改超过 1 MiB，请缩小批次');
  // 冻结完整正文及原版本。同 operationId 回查失败后也只能显式重放原正文。
  return {plan:{shop,revision,ids,changes,...(hold?{hold_sales_products:hold}:{})},summary:{...proposed.summary,shopId:shop,revision,holdSales,batchLabel,...(skippedDraftIds.length?{skippedDraftIds}:{}),
   configs:changes.map(change=>({id:change.id,nasVersion:change.expected_version}))}};
 }

 async function apply(job,api){
  const params=job.params;
  const {shop,revision,ids,changes,hold_sales_products}=params.plan;
  const {client,assertWritable,assertDrafts,readRevision=()=>client.workspaceIndex()}=await api.access(shop);
  const operationId=params.operationId;
  // ERP 单独确认，只读正式工作区；已发出任务可以核对结果，不允许跨版本重发。
  if(params.plan.erp){
   api.stage?.('核对服务端配置');
   assertWritable();
   await assertDrafts(ids);
   const head=await client.workspaceIndex();
   if(await agentRevision([[shop,head]])!==revision)stale();
   const details=await readDocuments(client,shop,ids,head);
   const catalog=await client.workspaceCatalog();
   if((await readRevision()).revision!==head.revision)stale();
   await assertDrafts(ids);
   api.stage?.(params.plan.erp.direct?'更新原套餐':'ERP 重匹配');
   if(params.plan.erp.direct)return applyBound(api,job,details,catalog);
   return applyRematch(api,job,details,catalog);
  }
  let receipt=null;
  if(params.nasRetry&&changes.length){
   try{receipt=verifiedReceipt(await client.workspaceReceipt(operationId),shop,operationId,changes);}
   catch(error){if(!receiptNotFound(error))throw error;}
  }
  if(!receipt){
   assertWritable();
   await assertDrafts(ids);
   if(await agentRevision([[shop,await readRevision()]])!==revision)stale();
   if(!changes.length)return {localSave:'unchanged',nasSave:'unchanged',revision,
    ...(params.plan.actual?{actualReadback:await readActual(client,params.plan,null)}:{}),
    snapshot:{shopId:shop,revision,configIds:ids}};
   // 查已有回执不产生写入；只有确实需要发送新正文时才再向宿主核对这一领取标识。
   await api.native('preflight',{id:job.id,shopId:shop});
   receipt=verifiedReceipt(await client.workspaceWrite('configurations',saveBody(operationId,changes,hold_sales_products)),shop,operationId,changes);
  }
  // 正式回执已经确认，刷新失败不能把一次成功写入谎报为可再次保存。
  let savedRevision=null,uiRefreshed=false;
  try{
   savedRevision=await agentRevision([[shop,await readRevision()]]);
   uiRefreshed=await api.refresh(shop,receipt);
  }catch{/* 保存状态仍由已确认回执决定。 */}
  return {localSave:'unchanged',nasSave:'saved',revision:savedRevision,receipt,uiRefreshed,
   ...(params.plan.removals?{removalReadback:await readRemovals(client,params.plan,receipt)}:{}),
   ...(params.plan.actual?{actualReadback:await readActual(client,params.plan,receipt)}:{}),
   snapshot:{shopId:shop,revision:savedRevision??revision,configIds:changes.map(row=>row.id),
    versions:receipt.changes.map(({configuration_id,version})=>[configuration_id,version])}};
 }

 async function exportSaved(job){
  const opts=job.params,source=opts.snapshot;
  if(source?.shopId&&opts.shopId&&source.shopId!==opts.shopId)fail('INVALID_PARAMS','导出店铺与来源回执不一致');
  const shop=source?.shopId??opts.shopId??api.activeShop(),{client,readRevision=()=>client.workspaceIndex()}=await api.access(shop);
  const ids=opts.configIds??source?.configIds;
  if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||
     (source&&ids.some(id=>!source.configIds.includes(id))))
   fail('INVALID_PARAMS','导出须选择唯一配置 ID，且须属于保存回执范围');
  const head=await client.workspaceIndex(),revision=await agentRevision([[shop,head]]);
  if(!source&&opts.revision!==revision){
   // 全店搜索版本也能导出单店所选项；调用方可用 shopId 消除配置 ID 歧义。
   const indexes=await api.indexes(shop,head);
   if(opts.revision!==await agentRevision(indexes)){
    // 兼容旧图片导出编号，也接受含券的新版配置查询编号。
    const withCoupon=await Promise.all(indexes.map(async([id,index])=>{
     if(Object.hasOwn(index,'shopCoupon'))return [id,index];
     const {client}=await api.access(id),catalog=await client.workspaceCatalog();
     return [id,{...index,shopCoupon:catalog.shopSettings?.[id]?.coupon??0}];
    }));
    if(opts.revision!==await agentRevision(withCoupon,true)&&opts.revision!==await agentRevision(withCoupon.filter(([id])=>id===shop),true))stale();
   }
  }
  const versions=new Map(source?.versions??[]);
  if(source&&!versions.size&&source.revision!==revision)stale();
  // 先拉目录再按需分批拉取实际待导出配置详情，不再把整链 200+ 套未变动配置全部拉完整详情。
  const catalog=await retryReadOnlyGet(()=>client.workspaceCatalog(),{maxRetries:3,baseDelayMs:api.retryDelayMs??300,sleep:api.sleep});
  const rows=await readDocuments(client,shop,ids,head,row=>row,{batchSize:12,concurrency:3,retryDelayMs:api.retryDelayMs??300,sleep:api.sleep});
  if(rows.some(row=>versions.has(row.document.id)&&versions.get(row.document.id)!==row.version))stale();
  if((await readRevision()).revision!==head.revision)stale();
  const configs=mergeLinkOrderConfigs(head,shop,api.present(rows,catalog,shop));
  return exportAgentSnapshot({configs,revision,snapshotKind:'nasSaved',params:{...opts,configIds:ids},render:api.render,
   progress:p=>api.native('progress',{id:job.id,...p}),
   writeFile:file=>api.native('export.write',{jobId:job.id,shopId:shop,...file}),
   finish:value=>api.native('export.finish',{jobId:job.id,shopId:shop,...value})});
 }

 return async job=>{
  if(job.method==='categories.list')return listCategories(job.params,api);
  if(job.method==='inventory.check')return inventory(job.params);
  // 草稿与来源预览仅读取已保存快照。输出源工作表的人工修改可继续保留。
  if(job.method==='sources.preview')return sources.preview(job.params);
  if(job.method==='draft.preview')return previewAgentDraft(job.params,api);
  if(api.blocked(job.method))fail('UI_BUSY','当前正在编辑或执行任务，请关闭弹窗并等待编辑器就绪');
  const release=api.lock();
  let progress;
  try{
   progress=agentProgress(job,api);
   const scoped=progress?{...api,receipt:progress.receipt,stage:progress.stage}:api;
   switch(job.method){
    case 'categories.preview':
    case 'categories.apply':
     // 等待编辑器的本机暂存完成，随后通过 assertDrafts 检查当前店或后台店铺。
     await api.flushConfigDrafts?.();
     return await (job.method==='categories.preview'?previewCategories(job.params.request,api):
      applyCategories(job,api,readDocuments,verifiedReceipt));
    case 'draft.apply':return await applyAgentDraft(job,api);
    case 'sources.apply':return await sources.apply(job);
    case 'changes.preview':return await preview(job.params,scoped);
    case 'changes.apply':return await apply(job,scoped);
    case 'export.start':return await exportSaved(job);
    case 'sync.run':{
     const shop=api.activeShop();
     if(job.params.shopId&&job.params.shopId!==shop)fail('MEMBER_CHANGED','当前店铺已切换，请在目标店铺重新刷新');
     await api.access(shop);
     await api.native('preflight',{id:job.id,shopId:shop});
     await api.refresh(shop);
     return {localSave:'unchanged',nasRefresh:'completed',shopId:shop};
    }
    default:fail('METHOD_NOT_FOUND','不支持此服务端 Agent 任务');
   }
  }finally{try{progress?.close();}finally{release();}}
 };
}
