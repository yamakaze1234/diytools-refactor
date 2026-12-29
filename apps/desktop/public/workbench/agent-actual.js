/** 只读正式版本，单侧删除、工作台追加与 ERP 操作分别确认，各自保留原操作回执。 */
import {preferredSourceRows} from './source.js';
import {insertPartBySlot} from './part-slot-order.js';
import {selectableComponents} from './component-policy.js';
import {matchingSnapshots} from './erp-matching-model.js';
import {nasDependencies} from './nas-draft-controller.js';

const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
const stale=()=>fail('REVISION_CONFLICT','已保存配置、配件或 ERP 预览已变化，请重新预览');
// 宿主和 NAS 会重新排列 JSON 键，按内容核对完整文档，保留数组顺序。
function ordered(v){
 if(Array.isArray(v))return v.map(ordered);
 if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])]));
 return v;
}
async function digest(value){
 const bytes=new TextEncoder().encode(JSON.stringify(ordered(value)));
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
}
const matchesPart=(row,a)=>String(row.goodsId??"").trim()===a.goodsId||row.sourceId===a.sourceId;
function inspect(doc,a){
 // 黑白直连线是同一用途，另一颜色已装时留给人工核对，不能再补第二条。
 if(doc.shopId==='intel'&&['89675','89676'].includes(a.goodsId)){
  const opposite=a.goodsId==='89675'?'89676':'89675';
  if(doc.actualParts.some(p=>String(p.goodsId??'').trim()===opposite||p.sourceId==='shared-src:'+opposite))
   fail('INVALID_PLAN',doc.id+' 已有另一颜色的直连线，请核对整机配色');
 }
 const rows=doc.actualParts.filter(p=>matchesPart(p,a));
 if(doc.parts.some(p=>matchesPart(p,a))||rows.length>1||rows.some(p=>p.goodsId!==a.goodsId||p.sourceId!==a.sourceId||p.qty!==a.quantity))
  fail('INVALID_PLAN',doc.id+' 展示区已有目标件，或实际件来源、数量有冲突');
 return rows.length;
}
function validate(doc,version,t,shop){
 if(!doc||doc.shopId!==shop||doc.id!==t.configId||doc.spu!==t.spu||doc.skuId!==t.skuId||version!==t.nasVersion||
    doc.deletedAt||doc.emptyLinkDraft||doc.productDraft||!Array.isArray(doc.actualParts)||!Array.isArray(doc.parts)||
    !/^\d{1,24}$/.test(t.spu)||!/^\d{1,24}$/.test(t.skuId))stale();
}
function snapshots(details,request,catalog){
 const {shopId,targets,action}=request,settings=catalog.shopSettings?.[shopId];
 if(!settings||!Array.isArray(catalog.costSource))stale();
 const entries=details.map(({document,version},i)=>{
  validate(document,version,targets[i],shopId);
  if(action.type!=='updateBoundErp'&&!inspect(document,action))fail('INVALID_PLAN',document.id+' 尚未保存目标实际配件');
  return {config:document,settings,options:{version,costs:catalog.costSource}};
 });
 // 使用桌面相同的已保存快照和默认附加，异常行只传校验说明，不能生成可写 BOM。
 const items=matchingSnapshots(entries,{allowIssues:true});
 if(items.some(item=>item.shopId!==({intel:'76',gigabyte:'32',jonsbo:'33'})[shopId]))fail('INVALID_PLAN','ERP 店铺与配置店铺不一致');
 return items;
}
export async function previewActual(api,client,request,details,revision){
 const {shopId:shop,targets,action:a}=request,ids=targets.map(t=>t.configId);
 if(!/^[1-9]\d{0,19}$/.test(a.goodsId)||!Number.isSafeInteger(a.quantity)||a.quantity<1||a.quantity>10000||
    !ids.length||ids.length>50||new Set(ids).size!==ids.length||new Set(targets.map(t=>t.skuId)).size!==ids.length)
  fail('INVALID_PLAN','请指定唯一的配置、SKU 和有效的目标件');
 const catalog=await client.workspaceCatalog();
 if(a.type==='rematchActual'){
  const items=snapshots(details,request,catalog);
  const guard={goodsId:a.goodsId,qty:a.quantity};
  const status=await api.erp({action:'match_status',payload:{probeActual:true}});
  if(!status.supportsActualAppend)fail('ERP_COMPONENT_REQUIRED','请使用支持后台补件的 ERP 组件');
  if(!(await api.erp({action:'status'})).connected)fail('ERP_LOGIN_REQUIRED','请在工作台连接 ERP');
  const {job}=await api.erp({action:'match_preview',payload:{matchingProtocol:2,mode:'rematch',items,actualAppend:guard}});
  const task=await waitJob(api,job,job?.id);
  if(task.phase!=='preview'||!task.previewDigest||!task.supportsUpdateOnly||task.matchingProtocol!==2||
     task.actualAppend?.goodsId!==a.goodsId||task.actualAppend.qty!==a.quantity)stale();
  const rows=report(task,targets,a);
  return {plan:{shop,ids,revision,erp:{request,stamp:await digest(items),jobId:task.id,previewDigest:task.previewDigest,guard}},
   summary:{shopId:shop,action:a.type,jobId:task.id,configs:rows,updateCount:rows.filter(r=>r.action==='update').length}};
 }
 // 来源正文和版本同读，始终新增独立行，避免改动已有空行、海报或自定义名称。
 const source=await client.resource('sources',a.sourceId),raw=source.document;
 if(source.id!==a.sourceId||raw?.sourceId!==a.sourceId||raw.goodsId!==a.goodsId||raw.deletedAt||
    ![shop,'shared'].includes(raw.shopId)||!(/^[1-9]\d*$/.test(source.version))||
    !catalog.sourceCatalog.some(r=>r.sourceId===a.sourceId&&!r.deletedAt&&r.goodsId===a.goodsId))stale();
 const [part]=preferredSourceRows(selectableComponents([raw],catalog.costSource),catalog.costSource);
 if(!part?.name||part.specialComponent)fail('INVALID_PLAN','目标输出源不可选用');
 const memo=new Map([[JSON.stringify(['sources',a.sourceId]),Promise.resolve(source)]]),changes=[],configs=[];
 for(const [i,{document:doc,version,dependencies}] of details.entries()){
  const t=targets[i];validate(doc,version,t,shop);
  const exists=inspect(doc,a),after=structuredClone(doc);
  if(!exists){
   const used=new Set([...doc.parts,...doc.actualParts].map(p=>p.slot));
   let n=1;while(used.has('配件'+n))n++;
   // 补入实际配件行时按规范槽位顺序插入，保证空缺编号或末尾含自定义槽位时仍有序。
   insertPartBySlot(after.actualParts,{lineId:crypto.randomUUID(),slot:'配件'+n,sourceId:a.sourceId,goodsId:a.goodsId,name:part.name,qty:a.quantity});
   const deps=await nasDependencies(client,after,dependencies,memo);
   if(deps.sources[a.sourceId]!==source.version||after.actualParts.length>500)stale();
   changes.push({id:doc.id,action:'replace',expected_version:version,document:after,dependencies:deps});
  }
  configs.push({...t,status:exists?'unchanged':'append',expected:await digest(after)});
 }
 return {plan:{shop,revision,ids,changes,actual:{action:a,configs}},
  summary:{shopId:shop,action:a.type,sourceId:a.sourceId,goodsId:a.goodsId,name:part.name,quantity:a.quantity,
   changedConfigCount:changes.length,configs:configs.map(({expected,...row})=>row)}};
}
export async function readActual(client,plan,receipt){
 const {action:a,configs}=plan.actual,rows=[];
 for(const t of configs){
  const {document,version}=await client.detail(t.configId);
  const expected=receipt?.changes.find(c=>c.configuration_id===t.configId)?.version??t.nasVersion;
  if(version!==expected||await digest(document)!==t.expected||!inspect(document,a))
   fail('SAVE_UNCONFIRMED','回读配置不符，请按原操作号核验 '+t.configId);
  rows.push({shopId:plan.shop,configId:t.configId,spu:t.spu,skuId:t.skuId,nasVersion:version,goodsId:a.goodsId,actualQty:a.quantity,displayQty:0,otherFieldsUnchanged:true});
 }
 return rows;
}
async function waitJob(api,job,id){
 const until=Date.now()+15*60*1000;
 while(id&&job?.id===id&&job.active){
  api.receipt?.(job);
  if(Date.now()>until)fail('ERP_UNCONFIRMED','ERP 仍在执行，请按原操作号查询 '+id);
  await new Promise(resolve=>setTimeout(resolve,300));
  job=(await api.erp({action:'match_status',payload:{limit:50}})).job;
 }
 if(!id||job?.id!==id)stale();
 api.receipt?.(job);
 return job;
}
function report(task,targets,a){
 if(task.total!==targets.length||task.items?.length!==targets.length)stale();
 return task.items.map((r,i)=>{
  const t=targets[i];
  if(r.configId!==t.configId||r.sku!==t.skuId||r.spu!==t.spu||!['already','update','conflict'].includes(r.action))stale();
  if(r.action==='update'&&(!r.goodsId||r.diffTotal!==1||r.diff[0]?.goodsId!==a.goodsId||
    r.diff[0].before!==0||r.diff[0].after!==a.quantity))stale();
  return {configId:r.configId,skuId:r.sku,spu:r.spu,nasVersion:t.nasVersion,packageId:r.goodsId,action:r.action,state:r.state,reason:r.reason,
   diff:r.diff?.slice(0,5),diffTotal:r.diffTotal,verified:r.state==='verified'};
 });
}
export async function applyRematch(api,job,details,catalog){
 const {shop,erp}=job.params.plan,{request,stamp,jobId,previewDigest,guard}=erp;
 if(await digest(snapshots(details,request,catalog))!==stamp)stale();
 let task=await waitJob(api,(await api.erp({action:'match_status',payload:{limit:50}})).job,jobId);
 if(task.previewDigest!==previewDigest||!task.supportsUpdateOnly||task.matchingProtocol!==2)stale();
 const rows=report(task,request.targets,request.action);
 // 已提交过的任务只回查原任务，丢失响应也不重发写请求。
 if(task.phase==='preview'&&rows.some(r=>r.action!=='conflict')){
  if(job.params.nasRetry)fail('ERP_UNCONFIRMED','先前提交状态未知，请重新预览');
  await api.native('preflight',{id:job.id,shopId:shop});
  task=await waitJob(api,(await api.erp({action:'match_execute',payload:{matchingProtocol:2,jobId,previewDigest,
   actualAppend:guard,updateOnly:true,confirmRematch:true,skipConflicts:true}})).job,jobId);
 }
 if(task.previewDigest!==previewDigest)stale();
 const configs=report(task,request.targets,request.action);
 // 队列返回本次核验回执；仅 done 且全部回读一致才算整批业务完成。
 const complete=task.phase==='done'&&configs.every(r=>r.verified);
 return {localSave:'unchanged',nasSave:'unchanged',erpResult:{jobId,complete,phase:task.phase==='preview'?'blocked':task.phase,message:task.message,
  verifiedCount:configs.filter(r=>r.verified).length,configs}};
}


// 只按一侧唯一槽位删除。展示与实际可同货号、同槽位，绝不联动或按货号批删。
export async function previewRemoval(client,request,details,revision){
 const {shopId:shop,targets}=request,configs=[],changes=[],memo=new Map();
 for(const [i,{document,version,dependencies}] of details.entries()){
  const t=targets[i],{slot,side,expectedGoodsId,expectedQty}=t;
  validate(document,version,t,shop);
  if(!['parts','actualParts'].includes(side)||!slot?.trim()||!/^[1-9]\d{0,19}$/.test(expectedGoodsId)||
     !Number.isSafeInteger(expectedQty)||expectedQty<1)fail('INVALID_PLAN','请指定实际或展示、槽位、预期货号及数量');
  const rows=document[side],matches=rows.filter(p=>p.slot===slot);
  if(matches.length!==1||matches[0].goodsId!==expectedGoodsId||matches[0].qty!==expectedQty)
   fail('REVISION_CONFLICT',t.configId+' 的 '+side+' '+slot+' 不唯一或货号、数量已变');
  const after=structuredClone(document);
  after[side].splice(rows.indexOf(matches[0]),1);
  changes.push({id:t.configId,action:'replace',expected_version:version,document:after,
   dependencies:await nasDependencies(client,after,dependencies,memo)});
  configs.push({...t,beforeCount:rows.length,afterCount:rows.length-1,name:matches[0].name,expected:await digest(after)});
 }
 return {plan:{shop,revision,ids:targets.map(t=>t.configId),changes,removals:configs},
  summary:{shopId:shop,action:'removePart',changedConfigCount:changes.length,configs:configs.map(({expected,...row})=>row)}};
}

export async function readRemovals(client,plan,receipt){
 const rows=[];
 for(const {expected,...row} of plan.removals){
  const {document,version}=await client.detail(row.configId);
  if(receipt.changes.find(c=>c.configuration_id===row.configId)?.version!==version||await digest(document)!==expected)
   fail('SAVE_UNCONFIRMED','完整文档回读不符，请核对原操作及版本 '+row.configId);
  rows.push({...row,newVersion:version,otherFieldsUnchanged:true});
 }
 return rows;
}

// 直接匹配的预览只冻结已保存的实际 BOM。原绑定、上架状态和套餐明细由 worker 在执行时复查。
async function directSession(api,shop){
 if(api.activeShop()!==shop)fail('MEMBER_CHANGED','请切换到目标店铺');
 const session=await api.erp({action:'status'});
 if(session.connected!==true||!session.user)fail('ERP_LOGIN_REQUIRED','请在工作台连接 ERP');
 if(session.supportsDirectUpdate!==true||session.supportsShopMatching!==true)
  fail('ERP_COMPONENT_REQUIRED','需要支持单店直接更新原套餐的 ERP 组件');
 return digest([session.domain,session.user]);
}
export async function previewBound(api,client,request,details,revision){
 const {shopId:shop,targets}=request,actor=await directSession(api,shop);
 const items=snapshots(details,request,await client.workspaceCatalog());
 const jobId=crypto.randomUUID().replaceAll('-','');
 return {plan:{shop,revision,ids:targets.map(t=>t.configId),changes:[],
  erp:{direct:true,request,jobId,actor,stamp:await digest(items)}},
  summary:{shopId:shop,action:'updateBoundErp',jobId,updateOnly:true,configs:items.map((item,i)=>({...targets[i],
   erpShopId:item.shopId,partCount:item.actualParts?.length,validationIssue:item.validationIssue}))}};
}
export async function applyBound(api,job,details,catalog){
 const {shop,erp:{request,jobId,actor,stamp}}=job.params.plan;
 const items=snapshots(details,request,catalog);
 if(await digest(items)!==stamp||await directSession(api,shop)!==actor)stale();
 let task=(await api.erp({action:'match_status',payload:{limit:50}})).job;
 if(task?.id!==jobId){
  // 提交前任务号已冻结。回执丢失、被替换或再次应用同计划时，绝不改号重发。
  if(job.params.nasRetry)fail('ERP_UNCONFIRMED','请核对 ERP 原任务 '+jobId);
  if(task?.active||task?.phase==='preview'||task?.phase==='needs_review'&&!task.supportsReviewQueue)fail('ERP_OPERATION_BUSY','请先核对当前 ERP 任务');
  await api.native('preflight',{id:job.id,shopId:shop});
  if(await directSession(api,shop)!==actor)stale();
  task=(await api.erp({action:'match_direct',payload:{matchingProtocol:2,mode:'rematch',jobId,updateOnly:true,items}})).job;
 }
 task=await waitJob(api,task,jobId);
 if(task.direct!==true||task.updateOnly!==true||task.allowCreate||task.matchingProtocol!==2||
    !task.supportsUpdateOnly||task.total!==items.length||task.items?.length!==items.length)stale();
 const configs=task.items.map((r,i)=>{
  const t=items[i];
  if(r.configId!==t.configId||r.sku!==t.sku||r.spu!==t.spu||r.shopId!==t.shopId||
     (r.action&&!['already','update','conflict','unbound'].includes(r.action)))stale();
  const verified=r.state==='verified'&&['already','update'].includes(r.action)&&!!r.goodsId;
  return {...request.targets[i],erpShopId:r.shopId,packageId:r.goodsId,action:r.action,state:r.state,reason:r.reason,
   diff:r.diff,diffTotal:r.diffTotal,verified};
 });
 return {localSave:'unchanged',nasSave:'unchanged',erpResult:{jobId,phase:task.phase,message:task.message,
  complete:task.phase==='done'&&configs.every(r=>r.verified),verifiedCount:configs.filter(r=>r.verified).length,configs}};
}
