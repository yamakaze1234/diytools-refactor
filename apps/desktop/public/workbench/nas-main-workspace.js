/** 将原主编辑器数据接到 NAS。保留原业务文档，显示兼容值不自动变成保存内容。 */
import {compareShipmentGroup,shipmentReceipt,checkShipmentBatch,readSavedSkuAudit,readSavedSkuPreview,prepareCompanyShipment} from './cq360-saved-preview.js';
import {createNasApiClient,NasApiError,nasShopIds,nasOperationsCapability,nasWorkbenchCapability,nasWorkbenchEndpoint} from './nas-api-client.js';
import {createNasDraftController,dependencyParts,ensureNasPartLineIds,nasDependencies} from './nas-draft-controller.js';
import {setWorkbenchPreferenceOwner} from './workbench-preferences.js';
import {createNasDetailCache,nasVersionNumber as versionNumber,newerNasVersion as newer} from './nas-detail-cache.js';
import {effectiveNasAddons} from './addon-data.js';
import {applyNasRenumber,validateRenumberFields} from './nas-renumber-receipt.js';
import {createNasCatalogController} from './nas-catalog-controller.js';
import {createNasOperationQueue,nasPlanStorage,verifyCrossBatchReceipt} from './nas-operation-plan.js';
import {syncPosterAddonText} from './batch-content.js';
import {isPosterExtraRow} from './config-extras.js';
import {visibleNasCosts} from './nas-cost-overlay.js';
import {isSpecialComponent} from './special-components.js';
import {actualParts} from './actual-parts.js';
import {totals} from './core.js';
import {targetArrival} from './profit-target-price.js';
import {summaryOf} from './lazy-workspace.js';
import {restoreConfigNumbering,numberedBaseAction} from './config-order.js';
import {setRuntimeShopShortNames} from './shops.js';
const dup=value=>structuredClone(value);
const obj=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const own=(o,k)=>Object.hasOwn(o,k);
const equal=(a,b)=>{
 if(Object.is(a,b))return true;
 if(Array.isArray(a)&&Array.isArray(b))return a.length===b.length&&a.every((v,i)=>equal(v,b[i]));
 if(obj(a)&&obj(b))return Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>own(b,k)&&equal(a[k],b[k]));
 return false;
};
export const sameNasDocument=equal;
export const visibleNasAddons=(list,fallback)=>Array.isArray(list)&&list.length===fallback.length?list.map(row=>dup(row.addon)):fallback;
const itemId=value=>obj(value)?(value.lineId??value.id):undefined;
const keyed=array=>array.length>0&&array.every(x=>typeof itemId(x)==='string'&&itemId(x))&&new Set(array.map(itemId)).size===array.length;

// 只改底部独立文案时，沿用保存原文中的配件加购，避免把展开的跟随组写成独立记录。
function projectPosterAddons(raw,visible,edited){
 if(![raw,visible,edited].every(Array.isArray))return;
 const manual=row=>isPosterExtraRow(row,'addons');
 const saved=raw.filter(row=>!manual(row)),shown=visible.filter(row=>!manual(row));
 if(equal(saved,shown)||!equal(shown,edited.filter(row=>!manual(row))))return;
 const group=row=>row.followPolicy==='follow'&&row.followAll===true;
 const result=[],emitted=new Set();
 let cursor=0;
 for(const row of edited){
  if(manual(row)){result.push(row);continue;}
  if(group(row)&&emitted.has(row.sourceId))continue;
  const index=saved.findIndex((item,i)=>i>=cursor&&item.sourceId===row.sourceId&&group(item)===group(row)&&
   (group(row)||(item.variantId||'')===(row.variantId||'')));
  if(index>=0){result.push(...saved.slice(cursor,index+1));cursor=index+1;}
  else if(group(row))result.push({sourceId:row.sourceId,text:'',items:[],followPolicy:'follow',followAll:true});
  else return;
  if(group(row))emitted.add(row.sourceId);
 }
 result.push(...saved.slice(cursor));
 return dup(result);
}

/** 只写编辑器输入相对显示基线改变的节点；按行 ID 对齐 BOM、素材、模块，重排不丢未显示字段。 */
export function projectNasEdits(raw,visible,edited){
 if(equal(visible,edited))return dup(raw);
 if(obj(visible)&&obj(edited)){
  const next=obj(raw)?dup(raw):{};
  for(const key of new Set([...Object.keys(visible),...Object.keys(edited)])){
   if(['__proto__','prototype','constructor'].includes(key)||equal(visible[key],edited[key])&&own(visible,key)===own(edited,key))continue;
   if(!own(edited,key))delete next[key];
   else if(key==='addons'&&Array.isArray(edited.parts)&&equal(visible.parts,edited.parts)){
    next[key]=projectPosterAddons(raw?.[key],visible[key],edited[key])??projectNasEdits(raw?.[key],visible[key],edited[key]);
   }else next[key]=own(visible,key)?projectNasEdits(raw?.[key],visible[key],edited[key]):dup(edited[key]);
  }
  // 来源暂时无方案时，可见数组不含跟随组；编辑独立文案也要保留原文中的组身份。
  if(Array.isArray(raw?.addons)&&Array.isArray(next.addons)&&Array.isArray(edited.parts)){
   const following=new Set(edited.parts.filter(part=>part.sourceFollow?.upgrade?.mode==='follow'&&part.sourceFollow.upgrade.structured===true).map(part=>part.sourceId));
   const visibleGroups=new Set((visible.addons??[]).filter(addon=>addon.followAll===true).map(addon=>addon.sourceId));
   const previous=new Map((visible.parts??[]).map(part=>[part.lineId??part.slot,part.sourceFollow?.upgrade]));
   const manualGroups=new Set(edited.parts.filter(part=>part.sourceFollow?.upgrade?.mode==='manual'&&
    !equal(previous.get(part.lineId??part.slot),part.sourceFollow.upgrade)).map(part=>part.sourceId));
   // 空来源的整组标记可能仅存在于原文；切换到手改时也要移除这个不可见标记。
   next.addons=next.addons.filter(addon=>addon.followAll!==true||following.has(addon.sourceId)||visibleGroups.has(addon.sourceId)||!manualGroups.has(addon.sourceId));
   for(const addon of raw.addons)if(addon.followPolicy==='follow'&&addon.followAll===true&&following.has(addon.sourceId)&&
    !next.addons.some(row=>row.sourceId===addon.sourceId&&row.followPolicy==='follow'&&row.followAll===true)){
    next.addons.push({sourceId:addon.sourceId,text:'',items:[],followPolicy:'follow',followAll:true});
   }
  }
  return next;
 }
 if(Array.isArray(visible)&&Array.isArray(edited)){
  if(keyed(visible)&&(edited.length===0||keyed(edited))){
   const byId=new Map(visible.map(row=>[itemId(row),row])),byRaw=new Map((Array.isArray(raw)?raw:[]).map(row=>[itemId(row),row]));
   return edited.map(row=>byId.has(itemId(row))?projectNasEdits(byRaw.get(itemId(row)),byId.get(itemId(row)),row)??dup(row):dup(row));
  }
  if(visible.length===edited.length&&Array.isArray(raw)&&raw.length===visible.length)
   return edited.map((row,i)=>projectNasEdits(raw[i],visible[i],row));
 }
 return dup(edited);
}
const guard=(data,condition,details)=>{if(!condition)throw new NasApiError(data,503,details);};
export const nasMainMode=search=>new URLSearchParams(search).get('workspace')==='nas';
const latestVersion=(...versions)=>versions.reduce((latest,value)=>newer(value,latest)?value:latest,null);
// 单套及旧批量回执可直接带配置 ID；目录资源的通用 id/version 不是配置版本。
function configurationVersions(rows,shop){
 const versions=new Map();
 for(const {configuration_id:id,version,shop_id} of rows.filter(obj)){
  if(typeof id==='string'&&id&&(!shop_id||shop_id===shop)&&newer(version,versions.get(id)))versions.set(id,version);
 }
 return versions;
}
export function nasTimeStamp(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))return null;
 const time=Date.parse(value);return Number.isFinite(time)?new Date(time).toISOString():null;
}

// 每套独立确认。只读核验旧回执优先；有结果未知或全局失败时不再发送新正文。
const independentSaveRejections=new Set(['VERSION_CONFLICT','DEPENDENCY_CONFLICT','VALIDATION_FAILED',
 'INVALID_DEPENDENCY','NOT_FOUND','QUOTATION_REVIEW_REQUIRED','SKU_ALREADY_USED','PAYLOAD_TOO_LARGE','PRICE_PREVIEW_STALE']);
export async function submitNasDraftSet(rows,{submit,isPending,onProgress=()=>{}}){
 const ordered=[...rows.filter(row=>row.pending),...rows.filter(row=>!row.pending)];
 const results=[];let stopped=false;
 for(const row of ordered){
  let result;
  if(stopped)result={...row,status:'unsent'};
  else try{result={...row,status:'saved',receipt:await submit(row)};}
  catch(error){
   const pending=isPending(row.id)??row.pending;
   if(error.code==='NO_CHANGES'&&!pending)result={...row,status:'unchanged'};
   else{
    result={...row,status:pending?'pending':'failed',error};
    stopped=pending||!independentSaveRejections.has(error.code);
   }
  }
  results.push(result);
  // 进度呈现不参与回执确认，界面更新失败也不能改写本次逐项结果。
  try{onProgress(results.length);}catch{}
 }
 return results;
}

// 首屏和保存后后台读取各最多尝试三次，首页协议协商属于同一次尝试。
// 原生桥接撤销在途读取后，仍由当前世代确认返回值，防止迟到回包覆盖新店铺。
function startupOptions(signal,onProgress,subject){
 return {signal,async startupRead(read){
  for(let attempt=1;;attempt++){
   signal.throwIfAborted();
   try{
    const value=await read();
    signal.throwIfAborted();
    return value;
   }catch(error){
    signal.throwIfAborted();
    const transient=error instanceof NasApiError&&(
     error.code==='REQUEST_TIMEOUT'&&(error.status===0||error.status===504)||
     error.code==='SERVICE_UNAVAILABLE'&&error.status===503);
    if(!transient||attempt>=3)throw error;
    onProgress?.(`${subject}${error.code==='REQUEST_TIMEOUT'?'读取超时':'服务暂不可用'}，${attempt} 秒后重试（${attempt+1}/3）…`);
    await new Promise((resolve,reject)=>{
     signal.throwIfAborted();
     const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},attempt*1000);
     function cancel(){clearTimeout(timer);reject(signal.reason);}
     signal.addEventListener('abort',cancel,{once:true});
    });
    signal.throwIfAborted();
    onProgress?.(`正在重新读取${subject}（${attempt+1}/3）…`);
   }
  }
 }};
}

export function createNasMainWorkspace({nativeRequest:transportRequest,storage,draftStorage=null,editorWindow=null,onDraftStorageError=null,onSaved,onStartupProgress,webLite=false,detailCache=webLite?null:createNasDetailCache(),createClient=createNasApiClient,planStorage=nasPlanStorage(),requestedShop=null,onTemplateSettingsLoad}){
 let member=null,endpoint=null,catalogScope=null,identity=null,lookup=null,index=null,meta=null,closed=false,begin=null,catalogController=null;
 let shipmentSync=false,companyErp=false,projectTest=false,companyLive=false,companyLocalEdits=false,savedSkuAuditReadOnly=false;
 let sampleScope=null;
 const nativeRequest=(path,options)=>{
  // 使用回环服务确认的范围，旧页面即使碰上原生自动换票也只能请求旧副本。
  if(sampleScope&&(path.startsWith('/api/v1/operations/')||path==='/upload'))
   path+=(path.includes('?')?'&':'?')+'sample_scope='+sampleScope;
  return transportRequest(path,options);
 };
 let queue=null,shopId=null,availableShops=[],capability=null;
 let client=createClient({nativeRequest,onSaved:recordSave});
 let costById=new Map(),sourceById=new Map(),indexById=new Map(),refreshSequence=0,indexRefresh=null;
 const observedVersions=new Map();
 let cachedIds=null,cacheFence,catalogGeneration=0,backgroundRead=null;
 function observeVersion(id,version){
  if(newer(version,observedVersions.get(id)))observedVersions.set(id,version);
 }
 const cacheScope=()=>[catalogScope,member.workspace_id,member.uid,shopId];
 const knownVersion=id=>latestVersion(indexById.get(id)?.nasVersion,observedVersions.get(id));
 async function recordSave(receipt){
  if(!closed&&member&&receipt.shop_id===shopId){
   const changes=Array.isArray(receipt.changes)?receipt.changes.filter(obj):[];
   const rows=[receipt,...changes.map(row=>receipt.kind==='configurations'?{...row,configuration_id:row.configuration_id??row.id}:row),
    ...[receipt,...changes].flatMap(row=>Array.isArray(row.reordered)?row.reordered:[])];
   const versions=configurationVersions(rows,shopId);
   for(const [id,version] of versions)observeVersion(id,version);
   // 提示写盘失败也继续广播；开始编辑时仍向 NAS 查验完整详情。
   if(versions.size)try{await detailCache?.confirmVersions?.(cacheScope(),versions);}catch{}
   onSaved?.(receipt,{scope:cacheScope().slice(0,3),versions:Array.from(versions,([configuration_id,version])=>({configuration_id,version}))});
  }
 }
 function receiveConfigurationVersions(update){
  if(closed||!member||update.shop!==shopId||!equal(update.scope,cacheScope().slice(0,3))||!Array.isArray(update.versions))return;
  for(const [id,version] of configurationVersions(update.versions,shopId))observeVersion(id,version);
 }
 // 保存只校准业务上已有修改的草稿正文。价格与依赖版本配对，旧回执重放不走此路径。
 async function alignDraftCosts(document,versions,readCost,profitReview){
  const ids=new Set([...document.parts,...document.actualParts].filter(part=>part.goodsId&&!isSpecialComponent(part)).map(part=>part.goodsId));
  const costs=new Map();
  for(const id of ids){
   if(!versions[id])continue;
   const cached=costById.get(id);
   if(cached&&meta?.costVersions?.[id]===versions[id])costs.set(id,cached);
   else{
    const resource=await readCost(id);
    if(profitReview&&resource?.version!==versions[id])throw new NasApiError('PRICE_PREVIEW_STALE',409,{configuration_id:document.id});
    if(resource)costs.set(id,resource.document);
   }
  }
  if(profitReview){
   // 利润定价草稿可在重启后继续保存。以本次读取的实际 BOM 成本复算，涨跌导致到手价变化时保留草稿并要求复核。
   const priced=visibleNasCosts({...document,parts:[],actualParts:actualParts(document).map(part=>({...part}))},costs);
   if(targetArrival(priced,totals(priced),profitReview,profitReview.kind,profitReview.target)!==document.price)
    throw new NasApiError('PRICE_PREVIEW_STALE',409,{configuration_id:document.id});
  }
  visibleNasCosts(document,costs,{erpOnly:true});
 }
 function dependenciesCurrent(detail,catalog){
  if(!obj(detail.dependencies?.sources)||!obj(detail.dependencies?.costs))return false;
  const parts=dependencyParts(detail.document);
  if(Array.isArray(detail.effective_addons))parts.push(...dependencyParts({parts:[],actualParts:[],
   addons:detail.effective_addons.filter(row=>row.available).map(row=>row.addon)}));
  // 已存在的签名还含有实时加购展开后的货号。缺项只有在已加载完整目录后才有意义。
  for(const [kind,field] of [['sources','sourceId'],['costs','goodsId']]){
   const versions=catalog[kind==='sources'?'sourceVersions':'costVersions'];
   if(!obj(versions))continue;
   const observed=detail.dependencies[kind];
   const refs=new Set([...Object.keys(observed),...parts.map(part=>part[field]).filter(Boolean)]);
   for(const id of refs){
    if(own(versions,id)!==own(observed,id)||versions[id]!==observed[id])return false;
    if(kind==='sources'&&own(observed,id)&&obj(catalog.sourceArchives)&&
     Boolean(catalog.sourceArchives[id])!==Boolean(detail.source_archives?.[id]))return false;
   }
  }
  return true;
 }
 async function adoptCatalog(catalog,{ticket,current=()=>true,head}={}){
  const generation=++catalogGeneration;
  const signature=JSON.stringify([catalog.costVersions,catalog.sourceVersions,catalog.sourceArchives]);
  const versions=head?new Map(head.summaries.map(row=>[row.id,row.nasVersion])):null;
  const fence=await detailCache?.reconcile?.(cacheScope(),signature,(detail,id)=>{
   if(!validDetail(detail,id))return false;
   const version=versions?.get(id);
   // 滞后目录可以淘汰低版本，但不能用旧配置或旧依赖否定另一窗口已落盘的新版本。
   return versions?.has(id)&&versionNumber(version)&&newer(detail.version,version)||
    (!versions||version===detail.version)&&dependenciesCurrent(detail,catalog);
  },current,ticket,head?.revision).catch(()=>undefined);
  if(!current()||generation!==catalogGeneration||fence===null)throw new DOMException('目录读取已被刷新','AbortError');
  cacheFence=fence;
  meta={...catalog,dataVersion:3};
  costById=new Map(catalog.costSource.map(row=>[row.goodsId,row]));
  sourceById=new Map(catalog.sourceCatalog.map(row=>[row.sourceId,row]));
 }
 // 测试与旧宿主仍支持同步存储；IndexedDB 的元数据回执则必须按原顺序等待提交。
 const after=(result,fn)=>result?.then?result.then(fn):fn(result);
 function each(rows,apply){
  let task;
  for(const row of rows)task=after(task,()=>apply(row));
  return task;
 }
 const draftOptions={storage,draftStorage,editorWindow,onStorageError:onDraftStorageError,alignDraftCosts};
 const controllers=new Map(),openings=new Map(),editors=new Map();
 const validate=()=>{if(closed)throw new NasApiError('MEMBER_CHANGED',403);};
 const ready=()=>{validate();if(!member)throw new NasApiError('UNAUTHENTICATED',401);return member;};
 let startup=new AbortController();
 async function initialize(){
  validate();
  if(begin)return begin;
  const {signal}=startup;
  const pending=(async()=>{
   const response=await nativeRequest('/settings',{method:'GET',signal}),settings=await response.json();
   shipmentSync=settings.company_nas===true&&settings.shipment_sync===true&&!settings.saved_sku_audit_read_only;
   // 试点仅验证公司载荷，始终在窗口中标明没有向公司提交。
   if(settings.deployment_id==='intel-production-pilot346'&&!document.getElementById('nas-pilot-badge')){
    const badge=document.createElement('div');
    badge.id='nas-pilot-badge';
    badge.textContent='内网试点 · 合成数据 · 公司商品仅本机模拟回读';
    badge.style.cssText='position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:2147483647;background:#854000;color:white;padding:3px 14px;border-radius:0 0 8px 8px;pointer-events:none;font-size:13px';
    document.body.append(badge);
   }
   projectTest=settings.dingtalk_test===true;
   // 正式库存切换不启用试点只读模式，也不改变成本表入口。
   companyErp=settings.company_erp===true;
   companyLive=settings.company_inventory===true;
   companyLocalEdits=settings.company_local_edits===true;
   savedSkuAuditReadOnly=settings.saved_sku_audit_read_only===true;
   signal.throwIfAborted();
   if(!response.ok&&settings?.error)throw new NasApiError(settings.error,response.status);
   guard('NAS_NOT_CONFIGURED',response.ok&&settings.configured&&settings.main_editor&&typeof settings.endpoint_id==='string');
   if(companyLocalEdits)setRuntimeShopShortNames(settings.shop_short_names);
   const me=await client.me(startupOptions(signal,onStartupProgress,'账号信息'));
   signal.throwIfAborted();validate();
   if(typeof settings.deployment_id==='string'&&me.deployment_id!==settings.deployment_id)
    throw new NasApiError('NAS_DEPLOYMENT_MISMATCH',409);
   availableShops=nasShopIds.filter(shop=>nasWorkbenchCapability(me,shop));
   guard('FORBIDDEN',typeof me.uid==='string'&&me.uid&&typeof me.workspace_id==='string'&&me.workspace_id&&availableShops.length);
   // 已撤销的店铺不发送业务请求；切回第一个仍获授权的店铺。
   shopId=availableShops.includes(requestedShop)?requestedShop:availableShops[0];
   capability=editorCapability(me);
   if(editorWindow==='price-profit'&&capability.configuration_writes===true&&!draftStorage)
    throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');
   if(shopId!=='intel')client=createClient({nativeRequest,shopId,onSaved:recordSave});
   // 保留原英特尔的持久草稿键；新店采用各自键，重叠 ID 不会串店。
   if(companyLocalEdits){
    guard('FORBIDDEN',typeof me.sample_scope==='string'&&/^[a-f0-9]{64}$/.test(me.sample_scope));
    sampleScope=me.sample_scope;
   }
   // 详情、草稿、保存计划沿用相同的端点命名空间，旧无组记录留在原位。
   catalogScope=sampleScope?settings.endpoint_id+':'+sampleScope:settings.endpoint_id;
   endpoint=nasWorkbenchEndpoint(catalogScope,shopId);
   identity=JSON.stringify([me.workspace_id,me.uid]);
   if(projectTest)setWorkbenchPreferenceOwner(me.workspace_id,me.uid);
   // 仅清除当前端点和成员的废键，存储不可用不影响登录。
   try{storage.removeItem('diy-nas-price-draft:'+JSON.stringify([endpoint,identity]));}catch{}
   member=me;client.bindIdentity(me.workspace_id,me.uid);
   lookup=createNasDraftController({client:owned,...draftOptions,endpointId:endpoint,shopId});
   catalogController=createNasCatalogController({client:owned,storage,scope:[endpoint,me.workspace_id,me.uid],shopId});
   queue=createNasOperationQueue({client:owned,storage:planStorage,key:JSON.stringify([endpoint,me.workspace_id,me.uid]),shopId});
   await lookup.verify({verified:me});
   // 仅消费已确认且正文仍匹配的持久记录。存储不可用时保留计划供手动核对。
   if(capability.workspace_writes&&capability.configuration_writes)
    await queue.recoverDrafts(async plan=>{
     const ids=new Set(Object.keys(plan.draftDocuments));
     if((await lookup.draftsFresh()).some(row=>ids.has(row.id)&&row.foreign))return false;
     await acceptBatchDrafts(plan);
    }).catch(()=>{});
   signal.throwIfAborted();
   return member;
  })().catch(error=>{if(begin===pending)begin=null;throw error;});
  begin=pending;
  return begin;
 }
 async function call(fn){
  ready();
  try{const value=await fn();validate();return value;}
  catch(error){if(error.code==='MEMBER_CHANGED'||error.code==='UNAUTHENTICATED')closed=true;throw error;}
 }
 // 原生桥接在实际送出每个请求前核对预期成员；此处禁止活跃主工作台重新绑定到另一成员。
 // 同一批并发详情共享正在进行的身份查询，完成即失效，下一批仍重新核权。
 let memberFlight=null;
 function editorCapability(me){
  const grant=nasWorkbenchCapability(me,shopId);
  // 只限制本机编辑界面。审计仍用服务端返回的实际店铺读取与导出授权。
  return grant&&savedSkuAuditReadOnly?{...grant,viewer:true,workspace_writes:false,
   configuration_writes:false,catalog_writes:false,shared_sources:false,image_upload:false}:grant;
 }
 function confirmMember(verified){
  if(JSON.stringify([verified.workspace_id,verified.uid])!==identity||sampleScope&&verified.sample_scope!==sampleScope){
   closed=true;throw new NasApiError('MEMBER_CHANGED',403);
  }
  const latest=editorCapability(verified);
  // 已经打开的编辑器仍可能持有原授权下的数据。撤回任一已用能力后终止整个旧会话；
  // 从一开始就只读的合法运营则继续读。新会话会按最新权限重新装载。
  const grants=['configuration_writes','workspace_writes','catalog_writes','image_upload','shared_sources','cost_view','export_allowed','sync_allowed'];
  if(!latest||grants.some(key=>capability?.[key]===true&&latest[key]!==true)){
   closed=true;capability=null;throw new NasApiError('FORBIDDEN',403);
  }
  // 运营与只读之间变更时，旧编辑器不能继续展示草稿或操作。
  if(Boolean(latest.viewer)!==Boolean(capability.viewer)){closed=true;throw new NasApiError('MEMBER_CHANGED',403);}
  member=verified;capability=latest;availableShops=nasShopIds.filter(shop=>nasWorkbenchCapability(verified,shop));
  return verified;
 }
 // 审计首尾使用新 GET，取消可传给桥接；其他普通调用仍共享一次在途复核。
 const verifyMember=options=>call(()=>client.me(options)).then(confirmMember);
 const owned={
  me:()=>memberFlight??=verifyMember().finally(()=>{memberFlight=null;}),
  bindIdentity:()=>{},
  detail:(...args)=>call(()=>client.detail(...args)),
  resource:(...args)=>call(()=>client.resource(...args)),
  receipt:(...args)=>call(()=>client.receipt(...args)),
  save:(...args)=>call(()=>client.save(...args)),
  catalog:(...args)=>call(()=>client.catalog(...args)),
  saveCatalog:(...args)=>call(()=>client.saveCatalog(...args)),
  catalogReceipt:(...args)=>call(()=>client.catalogReceipt(...args)),
  workspaceWrite:(...args)=>call(()=>client.workspaceWrite(...args)),
  salesPublish:body=>call(()=>client.salesPublish(body)),
  workspaceReceipt:(...args)=>call(()=>client.workspaceReceipt(...args)),
  uploadImage:(...args)=>call(()=>client.uploadImage(...args))
 };
 const controller=id=>{
  if(!controllers.has(id))controllers.set(id,createNasDraftController({client:owned,...draftOptions,endpointId:endpoint,shopId}));
  return controllers.get(id);
 };
 const validDetail=(detail,id)=>detail&&!detail.archived&&detail.document?.id===id&&detail.document?.shopId===shopId&&
  ['parts','actualParts','addons'].every(key=>Array.isArray(detail.document[key]));
 // 旧 NAS 摘要没有版本时只能向服务器读。缓存失败等同未命中，不改变网络鉴权和版本校验。
 async function savedDetail(row,ctx,{strictSnapshot=false,verifyClean=false}={}){
  const cachedVersion=versionNumber(row.nasVersion),scope=cacheScope();
  const cached=!verifyClean&&cachedVersion&&(!cachedIds||cachedIds.has(row.id))&&!newer(observedVersions.get(row.id),row.nasVersion)&&detailCache?
   await detailCache.get(scope,row.id,cacheFence).catch(()=>null):null;
  ctx.check();
  if(!newer(observedVersions.get(row.id),row.nasVersion)&&cached?.version===row.nasVersion&&validDetail(cached,row.id)&&dependenciesCurrent(cached,meta)){
   // 来源可独立于配置版本更新。显示沿用与服务端相同的展开规则，提交依赖保留原版本锁。
   if(!meta.sourceVersions&&cached.document.addons.some(addon=>addon.followPolicy==='follow'))
    return {...cached,effective_addons:effectiveNasAddons(cached.document.addons,sourceById,cached.document.parts)};
   // 旧缓存未存归档位。仅在严格快照中由未归档索引及同一版本证明，结束时再核对全店摘要。
   if(strictSnapshot&&!Object.hasOwn(cached,'archived'))return {...cached,archived:false};
   return cached;
  }
  let detail,fence=ctx.fence,floor=latestVersion(row.nasVersion,observedVersions.get(row.id)),reloaded=false;
  for(let attempt=0;;attempt++){
   try{detail=await owned.detail(row.id);}
   catch(error){
    if(error.status===401||error.status===403)closed=true;
    throw error;
   }
   ctx.check();guard('INVALID_API_RESPONSE',validDetail(detail,row.id));
   const latest=await detailCache?.currentDetailVersion?.(scope,row.id).catch(()=>null);
   ctx.check();
   floor=latestVersion(floor,cachedVersion||verifyClean||reloaded?latest?.version:latest?.confirmed,observedVersions.get(row.id));
   if((!latest||latest.fence===fence)&&!newer(floor,detail.version))break;
   // 其他窗口已经读取了新目录或版本。重新向 NAS 取正文，旧响应不进入控制器或回调。
   if(strictSnapshot||attempt>=2)throw new NasApiError('VERSION_CONFLICT',409,{configuration_id:row.id,current_version:floor});
   fence=latest?.fence;reloaded=true;
  }
  // 当前索引尚未刷新时，保存/编号回执已经证明旧版本失效。需向服务器核实新原文，不能按旧索引写缓存。
  const observed=observedVersions.get(row.id);
  const newerStored=cachedVersion&&newer(floor,row.nasVersion);
  if(strictSnapshot||!verifyClean&&cachedVersion&&!reloaded&&!newer(observed,row.nasVersion)&&!newerStored)
   guard('VERSION_CONFLICT',detail.version===row.nasVersion,{configuration_id:row.id});
  if(verifyClean||reloaded||newerStored)observeVersion(row.id,detail.version);
  if(!reloaded&&cachedVersion&&detail.version===row.nasVersion&&dependenciesCurrent(detail,meta))ctx.queue(row.id,detail);
  ctx.check();return detail;
 }
 // 工人完成一个就领取下一个。展开链接或搜索输入会在下一次领取时改变待选顺序。
 async function drain(ids,ctx,priority,process){
  const remaining=new Set(ids);
  let yielded=performance.now(),ordering=[],rankVersion;
  async function run(){
   while(remaining.size){
    ctx.check();
    let id=remaining.values().next().value;
    if(priority?.version){
     const nextVersion=priority.version();
     if(ordering.length===0||nextVersion!==rankVersion){
      // 排序稳定；相同优先级沿用索引顺序。仅实际交互改变优先级时重排尚未领取的任务。
      ordering=Array.from(remaining,id=>({id,score:priority(id)??0})).sort((a,b)=>b.score-a.score).reverse();
      rankVersion=nextVersion;
     }
     id=ordering.pop().id;
    }else if(priority){
     let best=-Infinity;
     for(const next of remaining){const score=priority(next)??0;if(score>best){id=next;best=score;}}
    }
    remaining.delete(id);
    await process(id);
    if(performance.now()-yielded>=16){yielded=performance.now();await new Promise(resolve=>setTimeout(resolve,0));}
   }
  }
  await Promise.all(Array.from({length:Math.min(6,remaining.size)},()=>run()));
 }
 let activeReads=0;
 function readContext(current){
  activeReads++;
  const epoch=detailCache?.epoch(),scope=cacheScope(),writes=new Set(),generation=catalogGeneration,fence=cacheFence;
  let stopped=false,batch=[];
  const valid=()=>!stopped&&!closed&&current()&&detailCache?.epoch()===epoch&&generation===catalogGeneration;
  function check(){validate();if(!valid())throw new DOMException('详情加载已取消','AbortError');}
  function flush(){
   if(!batch.length)return;
   const entries=batch;batch=[];
   const done=detailCache.putMany(scope,entries,epoch,valid,fence).then(saved=>{
    if(saved&&valid())for(const [id] of entries)cachedIds?.add(id);
   }).catch(()=>{}).finally(()=>writes.delete(done));
   writes.add(done);
  }
  return {check,fence,queue(id,detail){
   if(!detailCache)return;
   batch.push([id,detail]);
   // 同一事务落多套原文，不占用正在接续 NAS 请求的工人。
   if(batch.length>=32)flush();
  },async finish(){check();flush();await Promise.all(writes);check();},
  async stop(){if(!stopped)activeReads--;stopped=true;batch=[];await Promise.all(writes);}};
 }
 // 对照窗按索引版本读取已保存正文，沿用同一缓存、身份锁和并发池，跳过主窗草稿。
 async function loadSavedPriceDetails(ids,{revision,signal,onRow,priority}={}){
  ready();
  const head=index;
  guard('INVALID_API_RESPONSE',head&&revision===head.revision&&ids.every(id=>indexById.has(id)));
  const ctx=readContext(()=>!signal?.aborted&&index===head);
  try{
   await owned.me();ctx.check();
   await drain(ids,ctx,priority,async id=>{
    const detail=await savedDetail(indexById.get(id),ctx);ctx.check();
    await onRow(detail,id);
   });
   await ctx.finish();
  }finally{await ctx.stop();}
 }
 async function loadPriceDetails(ids,{revision,signal,onRow,priority,verifyClean=false}={}){
  ready();
  const head=index;
  guard('INVALID_API_RESPONSE',head&&revision===head.revision&&Array.isArray(ids)&&ids.every(id=>indexById.has(id)));
  const ctx=readContext(()=>!signal?.aborted&&index===head);
  try{
   ctx.check();
   const verified=await owned.me();ctx.check();
   const draftText=await lookup.snapshotDrafts();ctx.check();
   await drain(ids,ctx,priority,async id=>{
    const row=indexById.get(id);
    async function openRow(){
     const ctrl=controller(id),old=editors.get(id);
     if(verifyClean&&ctrl.hasEdits())return {raw:ctrl.read().document,replace:false};
     if(verifyClean==='observed'&&old?.visible){
      const hint=await detailCache?.currentDetailVersion?.(cacheScope(),id).catch(()=>null);
      ctx.check();
      if(!newer(latestVersion(serverVersion(id),hint?.version),ctrl.baseVersion()))return {raw:ctrl.baseRef(),replace:false};
     }
     // 批次快照优化浏览，主动编辑按配置重读原字节，落盘时仍用原 CAS。
     const text=verifyClean&&!capability.viewer?await lookup.draftText(id):await draftText(id);ctx.check();
     let remote;
     try{remote=await savedDetail(row,ctx,{verifyClean});}
     catch(error){
      if(error.status===401||error.status===403)throw error;
      ctx.check();
      // 与单套草稿恢复一致，仅在临时离线时显示可恢复的原草稿。
      if(!text||!['NETWORK_OR_RESPONSE_ERROR','REQUEST_TIMEOUT','NOT_FOUND'].includes(error.code))throw error;
     }
     ctx.check();
     if(old?.visible){
      if(ctrl.hasEdits()){
       old.remoteVersion=remote?.version??old.remoteVersion;
       return {raw:ctrl.read().document,replace:false};
      }
      if(!text&&remote&&ctrl.baseVersion()===remote.version&&equal(ctrl.baseRef(),remote.document)&&
       equal(old.dependencies,remote.dependencies)&&equal(old.sourceArchives,remote.source_archives))
       return {raw:dup(remote.document),replace:false};
     }
     const {record}=ctrl.openVerified(id,verified,text,remote);
     const document=record?.document;
     guard('INVALID_API_RESPONSE',validDetail({document},id));
     const effective=remote&&(remote.document===document||equal(remote.document,document))?remote.effective_addons:null;
     editors.set(id,{raw:dup(document),visible:null,remoteVersion:remote?.version??null,effective,
      dependencies:remote?.dependencies,sourceArchives:remote?.source_archives});
     return {raw:dup(document),replace:!!old?.visible};
    }
    // 同套请求串行化；旧批次取消后可由新批次立即重读，保存也会等待已领取的详情。
    const previous=openings.get(id);
    const load=(async()=>{if(previous)try{await previous;}catch{}ctx.check();return openRow();})();
    openings.set(id,load);
    try{const {raw,replace}=await load;ctx.check();await onRow?.(raw,id,replace);}
    finally{if(openings.get(id)===load)openings.delete(id);}
   });
   await ctx.finish();
  }finally{await ctx.stop();}
 }
 // 只有本次实际读取的店铺进入加载状态，目录中的其他店铺信息不参加模板承诺解析。
 // 仅在服务器声明支持时请求精简目录，完整写表和冻结恢复不使用清单摘要。
 function summaryOptions(options){return member?.workspace_views===1?{...options,view:'summary'}:options;}
 async function trackedCatalog(options){
  const ticket=onTemplateSettingsLoad?.(shopId);
  try{
   const catalog=await call(()=>client.workspaceCatalog(options));
   options?.signal?.throwIfAborted();
   ticket?.succeed(catalogSettings(catalog,shopId));
   return catalog;
  }catch(error){ticket?.fail(error);throw error;}
 }
 function catalogSettings(catalog,shop){
  const settings=catalog?.shopSettings;
  guard('INVALID_API_RESPONSE',obj(settings)&&Object.hasOwn(settings,shop)&&obj(settings[shop]),{field:'shopSettings'});
  return settings[shop];
 }
 async function readTemplateSettings(shop,signal){
  const verified=await owned.me();
  signal?.throwIfAborted();
  if(!nasWorkbenchCapability(verified,shop))throw new NasApiError('FORBIDDEN',403);
  const reader=shop===shopId?client:createClient({nativeRequest,shopId:shop});
  if(reader!==client)reader.bindIdentity(verified.workspace_id,verified.uid);
  const result=await call(()=>reader.workspaceCatalog({signal}));
  signal?.throwIfAborted();
  return catalogSettings(result,shop);
 }
 async function refresh(background=null){
  validate();
  if(background&&indexRefresh)throw new DOMException('已有更新的工作台读取','AbortError');
  const generation=++refreshSequence;
  if(indexRefresh){
   indexRefresh.abort();
   if(!index){startup=new AbortController();begin=null;}
  }
  const initial=!index;
  const controller=initial?startup:new AbortController();
  const signal=background?AbortSignal.any([controller.signal,background.signal]):controller.signal;
  const options=subject=>initial||background?startupOptions(signal,background?.retry??onStartupProgress,subject):{signal};
  const current=()=>!closed&&generation===refreshSequence&&!controller.signal.aborted&&(!background||background.current());
  indexRefresh=controller;
  if(background)backgroundRead=controller;
  try{
   await initialize();
   controller.signal.throwIfAborted();
   const ticket=await detailCache?.beginCatalogRead?.(cacheScope()).catch(()=>undefined);
   controller.signal.throwIfAborted();
   const [head,catalog]=await Promise.all([
    background?.index===false?index:call(()=>client.workspaceIndex(options('配置索引'))),
    background?.catalog===false?meta:trackedCatalog(summaryOptions(options('店铺目录')))]);
   guard('INVALID_API_RESPONSE',typeof head?.revision==='string'&&Array.isArray(head.summaries)&&
     head.summaries.every(c=>c?.shopId===shopId&&typeof c.id==='string'&&Array.isArray(c.parts))&&
     new Set(head.summaries.map(row=>row.id)).size===head.summaries.length,{field:'workspaceIndex'});
   guard('INVALID_API_RESPONSE',catalog?.shopSettings?.[shopId]&&Array.isArray(catalog.sourceCatalog)&&Array.isArray(catalog.costSource),
    {field:'workspaceCatalog'});
   controller.signal.throwIfAborted();
   if(!current())throw new DOMException('工作台已变化','AbortError');
   if(background){
    // 前台版本预检、详情和导出共用目录代次，后台不抢占其读取上下文。
    if(activeReads||!background.canApply())throw new DOMException('前台正在使用当前索引','AbortError');
    // 后台快照不得倒退已确认版本。被他人移除的草稿仍在当前列表中等待手动复核。
    const present=new Set(head.summaries.map(row=>row.id));
    if(head.summaries.some(row=>newer(knownVersion(row.id),row.nasVersion))||
     [...editors.keys()].some(id=>!present.has(id))||
     lookup.drafts().some(row=>indexById.has(row.id)&&!present.has(row.id)))
     throw new NasApiError('VERSION_CONFLICT',409);
   }
   await adoptCatalog(catalog,{ticket,head,current});
   controller.signal.throwIfAborted();
   index=head;indexById=new Map(head.summaries.map(row=>[row.id,row]));
   if(background){
    // 保持两层索引同步，后台不为清理整店磁盘缓存阻塞交互。
    cachedIds=null;
    return {...head,metadata:meta};
   }
   const retained=await detailCache?.prune(cacheScope(),new Set(indexById.keys()),()=>!closed&&index===head,cacheFence).catch(()=>null);
   validate();
   if(generation!==refreshSequence||index!==head)throw new DOMException('索引读取已被刷新','AbortError');
   cachedIds=retained??null;
   return {...head,metadata:meta};
  }finally{
   // 目录读取失败或退出时，停止请求尚未读取的索引页。
   controller.abort();
   if(backgroundRead===controller)backgroundRead=null;
   if(indexRefresh===controller){
    indexRefresh=null;
    if(initial&&!index){startup=new AbortController();begin=null;}
   }
  }
 }
 // 依赖自动刷新后只重读目录；不重开详情、不覆盖其它配置的显示态和持久草稿。
 async function refreshDependencies({adopt=true,summary=false}={}){
  ready();
  if(adopt)backgroundRead?.abort();
  const ticket=adopt?await detailCache?.beginCatalogRead?.(cacheScope()).catch(()=>undefined):undefined;
  const catalog=await (adopt?trackedCatalog():call(()=>client.workspaceCatalog(summary?summaryOptions():undefined)));
  guard('INVALID_API_RESPONSE',catalog?.shopSettings?.[shopId]&&Array.isArray(catalog.sourceCatalog)&&Array.isArray(catalog.costSource),
   {field:'workspaceCatalog'});
  if(adopt)await adoptCatalog(catalog,{ticket,current:()=>!closed});
  return dup({...catalog,dataVersion:3});
 }
 // 按服务器目录顺序读取已保存正文。缓存只在版本吻合时复用，不从正在编辑的 document 取值。
 const shipmentSnapshots=new WeakMap();
 async function maintenanceSnapshot(){
  await owned.me();
  const head=await call(()=>client.workspaceIndex());
  guard('INVALID_API_RESPONSE',Array.isArray(head.summaries)&&head.summaries.every(row=>
   row.shopId===shopId&&versionNumber(row.nasVersion))&&new Set(head.summaries.map(row=>row.id)).size===head.summaries.length);
  const initialIndex=index,ctx=readContext(()=>index===initialIndex),configs=[];
  const details=shipmentSync&&member?.workspace_views===1?new Map():null;
  try{await drain(head.summaries.keys(),ctx,null,async i=>{
   const row=head.summaries[i],ctrl=controllers.get(row.id),base=ctrl?.baseRef();
   let document=base;
   if(ctrl?.baseVersion()!==row.nasVersion||!validDetail({document:base},row.id)){
    const detail=await savedDetail(row,ctx,{strictSnapshot:true});
    document=detail.document;
    // 私有副本与表格计价、编辑器草稿隔离，缺少依赖证明的编辑器基线走实时读取。
    if(details)details.set(row.id,structuredClone({document,version:detail.version,archived:detail.archived,
     dependencies:detail.dependencies,source_archives:detail.source_archives}));
   }
   configs[i]={...document,nasVersion:row.nasVersion};
  });await ctx.finish();}finally{await ctx.stop();}
  // 目录先读，索引再验证正文版本，避免恰逢另一批挂起或提交而拼接两个时点的写表数据。
  const catalog=await call(()=>client.workspaceCatalog());
  const latest=await call(()=>member?.workspace_views===1?client.workspaceRevision():client.workspaceIndex());
  guard('VERSION_CONFLICT',latest.revision===head.revision);
  guard('INVALID_API_RESPONSE',catalog.shopSettings?.[shopId]&&Array.isArray(catalog.sourceCatalog)&&Array.isArray(catalog.costSource));
  const shipmentToken=details?{}:null;
  if(details)shipmentSnapshots.set(shipmentToken,{details,shop:shopId,identity});
  return {...catalog,configs,revision:head.revision,deployment:ready().deployment_id,shipmentToken};
 }
 async function request(path,options={}){
  if(path==='/api/workspace/index')return refresh();
  if(path==='/catalog.json')return [];
  if(path==='/api/session'){
   const user=await initialize();return {defaultOperator:user.uid,configured:true};
  }
  if(path==='/api/configs/load'&&options.method==='POST'){
   const {ids,revision}=JSON.parse(options.body);
   guard('INVALID_API_RESPONSE',index&&revision===index.revision&&Array.isArray(ids)&&ids.length<=64&&ids.every(id=>index.summaries.some(row=>row.id===id)));
   const result=new Map();
   await loadPriceDetails(ids,{revision,onRow:(raw,id)=>result.set(id,raw)});
   return {revision,configs:ids.map(id=>result.get(id))};
  }
  throw new NasApiError('NAS_FEATURE_UNAVAILABLE',403);
 }
 function attach(config){
  const row=editors.get(config.id);if(row&&!row.visible)row.visible=dup(config);
 }
 // 店铺显示偏好不是逐套重写文档；同时调整编辑投影基线，避免下次改名误提交显示值。
 function applyPresentation(config,transform){
  const row=editors.get(config.id);if(row?.visible)transform(row.visible);transform(config);
 }
 // Web 表格仍按原文做差量投影。图片布局字段即使被显示态规范化，也沿用服务器原值。
 const posterKeys=['caseImage','fontFamily','footer','layout','modules','palette','posterDesignVersion',
  'showUpgrades','showWarranty','textStyles','theme','themePalettes','upgradeColor','upgradeSize','upgradeWeight',
  'fixedInitialFormat','freeCanvasLayouts','caseTransforms','skuExportMode','textTransforms','moduleTransforms',
  'productTheme','posterImages','previousSquareLayout','skuTextStyles','posterFields','posterSubtitle','autoWidth'];
 function projectConfig({raw,visible},edited){
  if(!webLite)return projectNasEdits(raw,visible,edited);
  const business={...edited};
  for(const key of posterKeys){
   if(own(visible,key))business[key]=visible[key];else delete business[key];
  }
  return projectNasEdits(raw,visible,business);
 }
 function stage(config,profitReview=undefined){
  ready();
  if(capability.viewer)throw new NasApiError('WRITES_DISABLED',405);
  const row=editors.get(config.id),ctrl=controllers.get(config.id);
  if(!row?.visible||!ctrl||config.shopId!==shopId)throw new NasApiError('INVALID_DRAFT');
  const proposed=projectConfig(row,config);
  if(ctrl.needsRetry()||profitReview!==undefined||!equal(proposed,ctrl.read().document))ctrl.edit(proposed,profitReview);
  // 后续批量文案编辑以先前已暂存的配件加购为基线，撤销也走同一份原文投影。
  if(!equal(row.visible.addons,config.addons)){
   row.raw.addons=dup(proposed.addons);
   row.visible.addons=dup(config.addons);
  }
  return ctrl.read();
 }
 // 滚动与只读标记频繁查询，只读取回执标志，不复制整套配置。
 function pendingState(id){return controllers.get(id)?.pendingState()??null;}
 const pending=id=>pendingState(id)===true;
 function serverVersion(id){
  // 配置原文里的 version 是业务版号，草稿基线也可能落后；显示值只取服务端观测。
  return latestVersion(editors.get(id)?.remoteVersion,knownVersion(id));
 }
 async function serverDataTime({includeActivity=false,background=null}={}){
  if(capability?.viewer)return {updatedAt:nasTimeStamp(index?.updatedAt),firstImport:true,...(includeActivity?{activity:[]}:{})};
  const activity=await call(()=>background?startupOptions(background.signal,background.retry,'操作记录').startupRead(()=>client.activity({signal:background.signal})):client.activity());
  guard('INVALID_API_RESPONSE',Array.isArray(activity));
  // 审计首条覆盖同工作区所有运营的已入库写入；仅在成功确认没有操作时才采用导入时间。
  const firstImport=activity.length===0;
  const updatedAt=nasTimeStamp(firstImport?index?.updatedAt:activity[0]?.created_at);
  guard('INVALID_API_RESPONSE',firstImport||updatedAt!==null);
  return {updatedAt,firstImport:Boolean(updatedAt&&firstImport),...(includeActivity?{activity}:{})};
 }
 function conflict(id){
  const ctrl=controllers.get(id);
  return !!ctrl&&newer(serverVersion(id),ctrl.baseVersion());
 }
 async function submitDraft(id,{config=null,retry=false,onRequest=null}={}){
  ready();
  if(capability.viewer)throw new NasApiError('WRITES_DISABLED',405);
  if(openings.has(id))await openings.get(id);
  const ctrl=controller(id);
  let current=ctrl.read()||await ctrl.resume(id);
  // 仅允许完整详情的已登记显示态参与投影；未载入的草稿直接使用持久原文。
  if(!editors.get(id)?.visible)config=null;
  const matches=document=>document?.id===id&&document.shopId===shopId&&
   ['parts','actualParts','addons'].every(key=>Array.isArray(document[key]));
  guard('INVALID_DRAFT',typeof id==='string'&&id&&current?.id===id&&matches(current.document)&&versionNumber(current.version)&&
   (!config||matches(config))&&(!retry||current.pending)&&
   (!current.pending||current.pending.action==='replace'&&matches(current.pending.body?.document)&&
    typeof current.pending.body.operation_id==='string'&&current.pending.body.expected_version===current.version));
  if(!current.pending){
   const latest=serverVersion(id);
   if(newer(latest,current.version))throw versionConflict(id,current.version,latest);
   if(config)current=stage(config);
  }
  const submittedVisible=config&&dup(config);
  let result;
  try{result=current.pending?await (retry?ctrl.retry():ctrl.receipt()):await ctrl.save(undefined,onRequest);}
  catch(error){
   if(error.code==='VERSION_CONFLICT'&&error.details?.current_version){
    observeVersion(id,error.details.current_version);
    if(editors.has(id))editors.get(id).remoteVersion=error.details.current_version;
   }
   throw error;
  }
  // 保存回执已确认后再更新编辑器兼容投影的基线；未知状态保留原基线。
  observeVersion(id,result.version);
  if(editors.has(id))editors.set(id,{raw:ctrl.read().document,visible:submittedVisible,remoteVersion:result.version});
  if(config&&!equal(submittedVisible,config))stage(config);
  return result;
 }
 const submit=(config,{retry=false}={})=>submitDraft(config.id,{config,retry});
 async function compare(id){
  const ctrl=controller(id);
  if(!ctrl.read())await ctrl.resume(id);
  for(let attempt=0;;attempt++){
   const result=await ctrl.compare();
   const hint=await detailCache?.currentDetailVersion?.(cacheScope(),id).catch(()=>null);
   const latest=latestVersion(serverVersion(id),hint?.confirmed);
   if(!newer(latest,result.remote.version)){
    observeVersion(id,result.remote.version);
    if(editors.has(id))editors.get(id).remoteVersion=result.remote.version;
    return result;
   }
   if(attempt>=2)throw versionConflict(id,ctrl.baseVersion(),latest);
  }
 }
 async function useServer(id){
  const ctrl=controllers.get(id);if(!ctrl)throw new NasApiError('INVALID_DRAFT');
  // 只有仍匹配比较时所用原字节的草稿才能放弃，落盘确认后才交还服务端正文。
  const rec=await ctrl.abandonForRemote({immediate:true});
  editors.set(id,{raw:dup(rec.document),visible:null,remoteVersion:rec.version});
  return dup(rec.document);
 }
 const drafts=()=>lookup?.drafts().filter(row=>!row.foreign)||[];
 function sourceDraftStates(){
  // 未打开的配置没有编辑器状态，也要用刚刷新的服务端索引比对草稿版本。
  return new Map(drafts().map(row=>{
   const staleRemote=newer(serverVersion(row.id),row.version);
   return [row.id,{pending:row.pending,staleRemote}];
  }));
 }
 function discardLocalDrafts(ids){
  ready();
  if(ids.some(id=>controllers.get(id)?.isWorking()))throw new NasApiError('SAVE_IN_PROGRESS');
  return after(lookup.discardLocalDrafts(ids),()=>{
   for(const id of ids){editors.delete(id);controllers.delete(id);}
  });
 }
 const release=id=>{if(!openings.has(id)){editors.delete(id);controllers.delete(id);}};
 const close=()=>{closed=true;startup.abort();indexRefresh?.abort();editors.clear();controllers.clear();openings.clear();};
 function documentFor(config){
  const row=editors.get(config.id);
  if(!row?.visible)throw new NasApiError('INVALID_DRAFT');
  return projectConfig(row,config);
 }
 function editorAddons(id,fallback){
  return visibleNasAddons(editors.get(id)?.effective,fallback);
 }
 // 目录刷新和差异提交都查当前成员的持久记录，另一窗口的草稿可能晚于本窗口打开详情。
 async function sourceSyncDraftIds(){
  return new Set((await lookup.draftsFresh()).map(row=>row.id));
 }
 // 整链切换涵盖未打开的配置、跨窗口落盘草稿以及价格页的独立草稿。
 async function checkLinkDrafts(ids){
  ready();
  const drafts=await sourceSyncDraftIds();
  for(const id of ids){
   const ctrl=controllers.get(id),row=ctrl?.read();
   if(ctrl?.isWorking()||row?.pending)throw new NasApiError('SAVE_STATUS_UNKNOWN',409,{configuration_id:id});
   if(drafts.has(id)||row&&!equal(row.document,row.base))throw new NasApiError('UNSAVED_DRAFT',409,{configuration_id:id});
  }
 }
 async function acceptObservedDependencies(versions,stageFailures){
  ready();
  // 一次校验本店的目录快照，再按每套配置实际引用的货号和来源接续版本。
  for(const kind of ['sources','costs'])if(!Object.values(versions[kind]??{}).every(versionNumber))throw new NasApiError('INVALID_API_RESPONSE');
  const drafts=await sourceSyncDraftIds(),accepted=new Set();
  for(const [id,ctrl] of controllers)if(!drafts.has(id)&&!stageFailures?.has(id)&&ctrl.acceptObservedDependencies(versions))accepted.add(id);
  return accepted;
 }
 async function currentSaveDetail(id,version){
  if(!versionNumber(version))throw new NasApiError('VERSION_CONFLICT',409,{configuration_id:id});
  const current=await owned.detail(id);
  guard('INVALID_API_RESPONSE',validDetail(current,id)&&versionNumber(current.version)&&
   ['sources','costs'].every(kind=>obj(current.dependencies?.[kind])&&Object.values(current.dependencies[kind]).every(versionNumber)));
  if(current.version!==version)
   throw versionConflict(id,version,current.version);
  return current;
 }
 function versionConflict(id,version,current){
  observeVersion(id,current);
  return new NasApiError('VERSION_CONFLICT',409,{configuration_id:id,expected_version:version,current_version:current});
 }
 // 每个 ID 单独取证，区分详情不存在和依赖资料读取失败。归档必须经回收站同一 ID 确认。
 async function inspectDraft(row,ctx,prepare,index){
  const {id,version}=row,result={id};
  try{
   const record=lookup.cachedDraft(id);
   if(record?.base&&(record.base.id!==id||record.base.shopId!==shopId))throw new NasApiError('INVALID_DRAFT');
   result.record=record;
   guard('DRAFT_CHANGED',record&&!record.pending&&record.version===version&&
    (!row.reviewed||equal(row.reviewed,record)));
   guard('INVALID_DRAFT',versionNumber(version)&&record.base&&validDetail({document:record.document},id));
   let detail;
   try{detail=await owned.detail(id);}
   catch(error){
    if(error.code!=='NOT_FOUND'||error.status!==404)throw error;
    try{
     const archived=await owned.detail(id,{archived:true});
     guard('INVALID_API_RESPONSE',archived?.archived===true&&archived.document?.id===id&&
      archived.document.shopId===shopId&&versionNumber(archived.version));
     result.remote=archived;
     result.reason='archived';
    }catch(check){
     if(check.code!=='NOT_FOUND'||check.status!==404)throw check;
     result.reason='missing';
    }
    throw error;
   }
   guard('INVALID_API_RESPONSE',validDetail(detail,id)&&versionNumber(detail.version));
   result.remote=detail;
   const persisted=await detailCache?.currentDetailVersion?.(cacheScope(),id).catch(()=>null);
   const latest=latestVersion(detail.version,serverVersion(id),persisted?.version);
   if(latest!==version||detail.version!==version){
    result.reason='version';
    throw versionConflict(id,version,latest);
   }
   ctx.check();
   if(prepare)await prepare(index,record,detail);
  }catch(error){result.error=error;}
  return result;
 }
 async function preflightDraftVersions(rows,ctx,prepare){
  await lookup.flush();
  const results=new Array(rows.length);
  await drain(rows.keys(),ctx,null,async index=>{
   results[index]=await inspectDraft(rows[index],ctx,prepare,index);
  });
  // 预检期间本机或另一窗口可能改动。只检查本次范围，不拿新内容替换已经核对的快照。
  await drain(results.keys(),ctx,null,async index=>{
   const result=results[index],{id,record}=result;
   if(result.error)return;
   try{
    const loaded=controllers.get(id)?.read();
    // 比较实际持久化的 JSON，忽略编辑器中不会写盘的 undefined 占位字段。
    const expected=JSON.stringify(record),fresh=await lookup.draftText(id);
    guard('DRAFT_CHANGED',expected===fresh&&(!loaded||expected===JSON.stringify(loaded)));
    const latest=serverVersion(id);
    if(newer(latest,record.version)){
     result.reason='version';
     throw versionConflict(id,record.version,latest);
    }
   }catch(error){result.error=error;}
  });
  ctx.check();
  const failures=results.filter(item=>item.error);
  if(!failures.length)return;
  const first=failures.find(item=>item.reason==='version')??failures[0];
  const error=new NasApiError(first.error.code||'DRAFT_CHECK_FAILED',first.error.status||0,
   {...first.error.details,configuration_id:first.id});
  error.draftChecks=results;
  throw error;
 }
 async function checkDraftVersions(rows){
  // 小批仍沿用逐套提交和原回执，但多套时先校验全部依赖，不能先写正常项再发现坏引用。
  if(rows.length>1){await draftBatchChanges(rows);return;}
  const ctx=readContext(()=>true);
  try{await preflightDraftVersions(rows,ctx);ctx.check();}finally{await ctx.stop();}
 }
 function dependencyBasis(catalog=meta){
  if(!obj(catalog?.sourceVersions)||!obj(catalog?.costVersions))return null;
  return {sources:catalog.sourceVersions,costs:catalog.costVersions,sourceRows:new Map(catalog.sourceCatalog.map(row=>[row.sourceId,row])),
   candidates:Map.groupBy(Object.entries(catalog.sourceGoods??{}),([,goods])=>goods),settings:catalog.settingsVersion??null};
 }
 function advanceDependencyBasis(basis,confirmed){
  if(!basis)return null;
  const latest=dependencyBasis(),sourceRows=new Map(basis.sourceRows),candidates=new Map(basis.candidates);
  // 自己刚保存的来源可以接续原预览。其它来源的近况不能替代预览观察值。
  for(const [id,version] of Object.entries(confirmed.sources)){
   if(latest?.sources[id]!==version)continue;
   const row=latest.sourceRows.get(id);
   if(row)sourceRows.set(id,row);else sourceRows.delete(id);
   for(const [goods,entries] of candidates)if(entries.some(([source])=>source===id))
    candidates.set(goods,entries.filter(([source])=>source!==id));
   for(const [goods,entries] of latest.candidates)if(entries.some(([source])=>source===id))
    candidates.set(goods,[...candidates.get(goods)??[],[id,goods]]);
  }
  return {...basis,sources:{...basis.sources,...confirmed.sources},costs:{...basis.costs,...confirmed.costs},sourceRows,candidates};
 }
 function observeDependencies(basis,docs,{sources=true,costs=true,candidates=false,goodsIds=[],sourceIds=[],configurations,settings=false}={}){
  if(!basis)return undefined;
  const goods=new Set(goodsIds),refs=new Set(sourceIds);
  const observeAddons=addons=>{
   for(const addon of addons??[]){
    if(addon?.goodsId)goods.add(addon.goodsId);
    if(addon?.sourceId)refs.add(addon.sourceId);
    if(addon)for(const key of ['items','choices','variants'])if(Array.isArray(addon[key]))observeAddons(addon[key]);
   }
  };
  for(const document of docs.filter(Boolean)){
   const addons=effectiveNasAddons(document.addons??[],basis.sourceRows,document.parts??[]).filter(row=>row.available).map(row=>row.addon);
   observeAddons([...document.addons??[],...addons]);
   const parts=dependencyParts({parts:document.parts??[],actualParts:document.actualParts??[],addons:[...document.addons??[],...addons]});
   for(const part of parts){
    if(part.goodsId)goods.add(part.goodsId);
    if(part.sourceId)refs.add(part.sourceId);
   }
  }
  const versions=(ids,known)=>Object.fromEntries([...ids].filter(Boolean).map(id=>[id,own(known,id)?known[id]:null]));
  return {...(sources?{sources:versions(refs,basis.sources)}:{}),...(costs?{costs:versions(goods,basis.costs)}:{}),
   ...(candidates?{candidates:Object.fromEntries([...goods].filter(Boolean).map(id=>[id,Object.fromEntries(
    (basis.candidates.get(id)??[]).map(([source])=>[source,basis.sources[source]]))]))}:{}),
   ...(configurations?{configurations:Object.fromEntries(configurations)}:{}),...(settings?{settings:basis.settings}:{})};
 }
 async function configurationChanges(rows,{sourceSync=false,dependencySnapshot=null,refreshCosts=false}={}){
  const existing=rows.filter(row=>(numberedBaseAction(row.action)??row.action)!=='create').map(row=>row.id);
  await Promise.all(existing.map(id=>lookup.assertEditable(id)));
  if(dependencySnapshot)for(const kind of ['sources','costs'])
   guard('INVALID_API_RESPONSE',obj(dependencySnapshot[kind])&&Object.values(dependencySnapshot[kind]).every(versionNumber));
  // 非金额操作共用一份成本版本目录，整店更新服务文案时不必逐套读取详情。
  const latest=refreshCosts?await call(()=>client.workspaceCatalog()):null;
  const costs=latest?.costVersions??null;
  if(refreshCosts)guard('INVALID_API_RESPONSE',obj(costs)&&Object.values(costs).every(versionNumber));
  const memo=new Map();
  const resolved=[];
  for(const row of rows){
   const {id,action:requested}=row,record=controllers.get(id)?.read();
   const action=numberedBaseAction(requested)??requested;
   if(action==='archive'||action==='replace'){
    // 删除只提交原服务端版本，不提交草稿；若已有保存请求在途，仍需先核实结果。
    if(action==='archive'&&record?.pending)throw new NasApiError('ARCHIVE_SAVE_PENDING');
    if(!record)throw new NasApiError('CONFIG_DETAIL_REQUIRED',409,{configuration_id:id});
    if(action==='replace'&&(record.pending||!equal(record.base,record.document)))throw new NasApiError('UNSAVED_DRAFT',409,{configuration_id:id});
    if(row.expected_version!=null&&record.version!==row.expected_version)throw new NasApiError('VERSION_CONFLICT',409,{configuration_id:id});
   }
   if(action==='restore'||action==='archive'||action==='purge'){
    resolved.push({id,action:requested,expected_version:row.expected_version||record?.version});continue;
   }
   if(action==='service'){
    resolved.push({id,action,expected_version:row.expected_version,service:row.service,previous_service:row.previous_service});continue;
   }
   const document=action==='create'||row.rawDocument?dup(row.document):documentFor(row.document);
   guard('INVALID_DRAFT',document?.shopId===shopId);
   // 历史回放使用原始文档中的编号叶值，避免总表投影或图片显示默认值盖掉原样式。
   if(action==='replace'&&row.numberingFields)restoreConfigNumbering(document,row.numberingFields);
   if(action==='replace'&&row.posterAddonText){
    // 按服务端原文同步底部文案，避免条目增减时把界面派生的加购值写回配件记录。
    const savedAddons={addons:dup(editors.get(id).raw.addons)};
    syncPosterAddonText({addons:row.posterAddonText},savedAddons);
    document.addons=savedAddons.addons;
   }
   ensureNasPartLineIds(document,record?.base);
   const prior=record?.dependencies||{sources:{},costs:{}};
   // 仅接受本次已确认维护回执中关联来源/成本的新版本；其余依赖保持录入时版本。
   const known=row.dependencyOverrides?Object.fromEntries(['sources','costs'].map(kind=>
    [kind,{...prior[kind],...Object.fromEntries(Object.entries(row.dependencyOverrides[kind]).filter(([id])=>Object.hasOwn(prior[kind],id)))}])):prior;
   // 新目录可以接续来源和成本版本，预览使用的旧依赖由 observed 单独校验。
   // 旧目录没有完整来源版本时，沿用原来源锁，只接续可核对的成本版本。
   const current=costs?{...known,costs:Object.fromEntries(Object.keys(known.costs).filter(id=>own(costs,id)).map(id=>[id,costs[id]]))}:known;
   const basis=dependencySnapshot??dependencyBasis(latest);
   const dependencies=await nasDependencies(owned,document,current,memo,null,basis);
   resolved.push({id,action:requested,document,dependencies,...(row.observed?{observed:row.observed}:{}),
    ...(action==='create'?{}:{expected_version:record.version})});
  }
  if(sourceSync){
   // 读取依赖期间也可能产生新草稿或开始保存；入队前按实际命中的配置再检查一次。
   const drafts=await sourceSyncDraftIds();
   for(const {id} of resolved){
    const ctrl=controllers.get(id),record=ctrl?.read();
    if(drafts.has(id)||ctrl?.isWorking()||!record||record.pending||!equal(record.base,record.document))
     throw new NasApiError('UNSAVED_DRAFT',409,{configuration_id:id});
   }
  }
  if(dependencySnapshot||refreshCosts||rows.some(row=>row.action==='service'))await checkLinkDrafts(existing);
  await Promise.all(existing.map(id=>lookup.assertEditable(id)));
  return resolved;
 }
 async function savedFieldChanges(rows,{costVersions=null}={}){
  const ids=rows.map(row=>row.id),changes=new Array(rows.length),ctx=readContext(()=>true);
  try{
   await checkLinkDrafts(ids);
   if(costVersions)guard('INVALID_API_RESPONSE',obj(costVersions)&&Object.values(costVersions).every(versionNumber));
   // 平台 ID 和其他独立字段直接合入服务端保存原文，并采用同一详情返回的当前配件依赖。
   await drain(rows.keys(),ctx,null,async i=>{
    const {id,fields,expected_version}=rows[i];
    const current=await currentSaveDetail(id,expected_version);
    ctx.check();
    // 调价预览使用的实际 BOM 成本和提交正文必须来自相同版本，避免在两次读取间换用新金额。
    if(costVersions&&actualParts(current.document).some(part=>part.goodsId&&!isSpecialComponent(part)&&
     current.dependencies.costs[part.goodsId]!==costVersions[part.goodsId]))
     throw new NasApiError('PRICE_PREVIEW_STALE',409,{configuration_id:id});
    changes[i]={id,action:'replace',expected_version,dependencies:current.dependencies,document:{...current.document,...fields}};
   });
   await checkLinkDrafts(ids);
   await ctx.finish();
   return changes;
  }finally{await ctx.stop();}
 }
 async function draftBatchChanges(rows){
  const changes=new Array(rows.length),draftDocuments={},memo=new Map(),ctx=readContext(()=>true);
  try{
   // 逐套核对依赖，任何一套出错都不入队。人工缩小范围后仍完整重验。
   await preflightDraftVersions(rows,ctx,async(index,record,current)=>{
    const {id,version}=rows[index];
    guard('INVALID_API_RESPONSE',['sources','costs'].every(kind=>obj(current.dependencies?.[kind])&&Object.values(current.dependencies[kind]).every(versionNumber)));
    const original=record.document;
    const document=ensureNasPartLineIds(dup(original),record.base);
    const dependencies=await nasDependencies(owned,document,current.dependencies,memo,
     (doc,versions,readCost)=>alignDraftCosts(doc,versions,readCost,record.profitReview));
    changes[index]={id,action:'replace',document,dependencies,expected_version:version};
    draftDocuments[id]=original;
   });
   await ctx.finish();
  }finally{await ctx.stop();}
  return {changes,draftDocuments};
 }
 async function acceptBatchDrafts(plan,visible=null){
  if(!plan.draftDocuments)return;
  const saved=new Map();
  for(const batch of plan.batches.filter(batch=>batch.status==='done')){
   for(const [i,change] of batch.body.changes.entries()){
    const {id,document,dependencies}=change,row=batch.result.changes[i],ctrl=controllers.get(id);
    // 重开恢复和部分完成也先核对原操作号与逐套回执，未证实的结果不能消费草稿。
    const trusted=batch.result.operation_id===batch.body.operation_id&&batch.result.shop_id===shopId&&
     batch.result.kind==='configurations'&&change.action==='replace'&&validDetail({document},id)&&
     row?.archived===false&&!row.purged&&(row.configuration_id??row.id)===id&&newer(row.version,change.expected_version)&&
     plan.draftDocuments[id]?.id===id&&obj(dependencies?.sources)&&obj(dependencies?.costs);
    guard('SAVE_STATUS_UNKNOWN',trusted);
    const consumed=await (ctrl??lookup).acceptBatchDraft(change,plan.draftDocuments[id],visible?row:null);
    if(!visible||newer(indexById.get(id)?.nasVersion,row.version))continue;
    observeVersion(id,row.version);
    // 回执只证明提交的版本。若已获知更新版本，保留版本差异供冲突检查。
    if(consumed&&editors.has(id)){
     editors.set(id,{raw:dup(document),visible:dup(visible.get(id)??null),remoteVersion:row.version,dependencies});
    }
    const summary={...summaryOf(document),nasVersion:row.version};
    saved.set(id,{document,summary,version:row.version,consumed,needsCatalog:!dependenciesCurrent(change,meta)});
   }
  }
  if(saved.size){
   index={...index,summaries:index.summaries.map(row=>{
    const entry=saved.get(row.id);
    if(!entry||newer(row.nasVersion,entry.version))return row;
    const {summary}=entry;
    indexById.set(row.id,summary);
    return summary;
   })};
  }
  return saved;
 }
 // 跟随来源的加购展开值不在写回执里。只补这一套，且不覆盖后续输入或更高版本。
 async function refreshSavedAddon(id,version,background){
  const editor=editors.get(id),ctrl=controllers.get(id);
  const current=()=>background.current()&&editor&&editors.get(id)===editor&&!ctrl.hasEdits()&&ctrl.baseVersion()===version;
  if(!current())return;
  const detail=await startupOptions(background.signal,background.retry,'加购详情').startupRead(()=>owned.detail(id,{signal:background.signal}));
  guard('INVALID_API_RESPONSE',validDetail(detail,id)&&versionNumber(detail.version));
  observeVersion(id,detail.version);
  if(current()&&detail.version===version&&serverVersion(id)===version)editor.effective=detail.effective_addons;
 }
 async function archived(){
  const result=[];
  for(let offset=0;;offset+=100){
   const page=await call(()=>client.list({archived:true,limit:100,offset}));
   if(!Array.isArray(page))throw new NasApiError('INVALID_API_RESPONSE');
   result.push(...page);if(page.length<100)return result;
  }
 }
 function discardArchivedDrafts(changes){
  if(!changes.length)return;
  const archived=new Map(changes.map(({configuration_id,version})=>[configuration_id,version]));
  return after(each(archived,([id,version])=>lookup.discardArchived(id,version)),()=>{
   // 服务端已确认移除，立即淘汰旧原文。下一次索引刷新也会清掉离线时移除的配置。
   if(detailCache)return detailCache.remove(cacheScope(),archived.keys()).catch(()=>{});
  });
 }
 function savedSkuReader(shop){
  const {workspace_id,uid}=ready();
  const reader=shop===shopId?client:createClient({nativeRequest,shopId:shop});
  if(reader!==client)reader.bindIdentity(workspace_id,uid);
  return {
   detail:(...args)=>call(()=>reader.detail(...args)),
   workspaceIndex:options=>call(()=>reader.workspaceIndex(member?.workspace_views===1?{...options,shipment:true}:options)),
   workspaceCatalog:options=>call(()=>reader.workspaceCatalog(member?.workspace_views===1?{...options,view:"shipment"}:options))
  };
 }
 // 严格只读读取器：仅暴露 GET 索引与详情，供「仅重新导出图片（最新配置模式）」使用，绝不含任何写方法。
 function readOnlyReader(shop=shopId){
  const {workspace_id,uid}=ready();
  const reader=shop===shopId?client:createClient({nativeRequest,shopId:shop});
  if(reader!==client)reader.bindIdentity(workspace_id,uid);
  return Object.freeze({
   detail:(...args)=>call(()=>reader.detail(...args)),
   workspaceIndex:options=>call(()=>reader.workspaceIndex(options)),
  });
 }
 // Agent 使用当前页面的部署和身份；跨店仍重新核对 NAS 授权，并使用各店原有草稿键。
 async function agentAccess(shop){
  const verified=await owned.me(),permissions=nasOperationsCapability(verified,shop);
  if(!permissions)throw new NasApiError('FORBIDDEN',403);
  const reader=shop===shopId?client:createClient({nativeRequest,shopId:shop});
  if(reader!==client)reader.bindIdentity(member.workspace_id,member.uid);
  const scope=catalogScope+':main'+(shop==='intel'?'':':'+shop);
  // 由本次核验的服务能力决定读取方式；旧版 NAS 仍执行完整索引核对。
  return {client:reader,readRevision:()=>verified.workspace_views===1?reader.workspaceRevision():reader.workspaceIndex(),assertWritable(){
   if(permissions.workspace_writes!==true||permissions.configuration_writes!==true)throw new NasApiError('WRITES_DISABLED',405);
  },async assertDrafts(ids){
   const draft=shop===shopId?lookup:createNasDraftController({client:reader,...draftOptions,endpointId:scope,shopId:shop});
   if(draft!==lookup)await draft.verify({preload:false});
   if((await draft.draftsFresh()).some(row=>ids.includes(row.id)))
    throw new NasApiError('UNSAVED_DRAFT',409);
   const plans=shop===shopId?queue:createNasOperationQueue({client:reader,storage:planStorage,key:JSON.stringify([scope,member.workspace_id,member.uid]),shopId:shop});
   if(await plans.read())throw new NasApiError('WORKSPACE_PLAN_PENDING',409);
  }};
 }
 async function agentIndexes(shop,head){
  const verified=await owned.me();
  return Promise.all(nasShopIds.filter(id=>nasOperationsCapability(verified,id)).map(async id=>{
   if(id===shop)return [id,head];
   const reader=createClient({nativeRequest,shopId:id});
   reader.bindIdentity(member.workspace_id,member.uid);
   return [id,await call(()=>reader.workspaceIndex())];
  }));
 }
 // 仅消费确认回执中的自动名称调整，显示投影与持久草稿一起接续新版本。
 function acceptRenumber(rows,onAccepted){
  const accepted=[];
  const updates=each(rows,row=>{
   if(!versionNumber(row.previous_version)||!versionNumber(row.version)||typeof row.before!=='string'||typeof row.name!=='string')throw new NasApiError('INVALID_API_RESPONSE');
   validateRenumberFields(row);
   observeVersion(row.configuration_id,row.version);
   return after((controllers.get(row.configuration_id)??lookup).acceptRenumber(row),applied=>{
    if(!applied)return;
    const editor=editors.get(row.configuration_id);
    if(editor){for(const key of ['raw','visible'])applyNasRenumber(editor[key],row);editor.remoteVersion=row.version;}
    onAccepted?.(row);
    accepted.push(row.configuration_id);
   });
  });
  return after(updates,()=>accepted);
 }
 return {initialize,request,refreshDependencies,attach,applyPresentation,stage,pending,pendingState,conflict,submit,submitDraft,compare,useServer,drafts,sourceDraftStates,discardLocalDrafts,release,close,documentFor,acceptRenumber,checkDraftVersions,receiveConfigurationVersions,
  loadSavedPriceDetails,loadPriceDetails,priceDetailReady(id){
   const ctrl=controllers.get(id);
   return !!(!closed&&editors.get(id)?.visible&&ctrl&&
    (ctrl.hasEdits()||versionNumber(ctrl.baseVersion())&&!newer(knownVersion(id),ctrl.baseVersion())));
  },clearDetailCache:()=>{ready();return detailCache?.clear(cacheScope());},
  staleDetails(){
   return [...editors].filter(([id,row])=>!controllers.get(id)?.hasEdits()&&
    (!indexById.has(id)||newer(knownVersion(id),controllers.get(id)?.baseVersion())||
     !dependenciesCurrent({document:row.raw,dependencies:row.dependencies,source_archives:row.sourceArchives},meta))).map(([id])=>id);
  },
  assertEditable:ids=>Promise.all(ids.map(id=>lookup.assertEditable(id))),
  maintenanceSnapshot,maintenanceDetail:id=>owned.detail(id),maintenanceDrafts:sourceSyncDraftIds,readTemplateSettings,readOnlyReader,
  settleDrafts:()=>draftStorage?.settle()??Promise.resolve(),
  flushDrafts:()=>draftStorage?.flush()??Promise.resolve(),hasPendingDraftWrites:()=>!!draftStorage?.hasPendingWrites(),
  // 角标读取已确认 base，不能把飞行期间的新草稿当作保存回执。
  acceptedDocument:id=>dup(controllers.get(id)?.read()?.base??null),
  acceptedBaseRef:id=>controllers.get(id)?.baseRef()??null,
  acceptSourceVersions:(ids,versions)=>{ready();return each(ids,id=>after(controllers.get(id)?.acceptSourceVersions(versions),ok=>{if(!ok)throw new NasApiError('UNSAVED_DRAFT');}));},
  acceptObservedDependencies,
  agentAccess,agentIndexes,agentActor:()=>closed||!member?null:[member.workspace_id,member.uid],
  shop:()=>shopId,shops:()=>[...availableShops],isViewer:()=>capability?.viewer===true,
  serverVersion,serverDataTime,refreshSavedAddon,refreshAfterSave:refresh,isCommitting:()=>client.isCommitting?.()===true,serverDisplayScope:()=>JSON.stringify([endpoint,identity]),
  deploymentId:()=>ready().deployment_id,
  editorAddons,configurationVersion:id=>controllers.get(id)?.baseVersion(),
  configurationChanges,dependencyBasis,advanceDependencyBasis,observeDependencies,savedFieldChanges,draftBatchChanges,acceptBatchDrafts,checkLinkDrafts,archived,discardArchivedDrafts,checkImportImages:images=>call(()=>client.importPreview(images)),
  async readErp(kind,goodsIds=[],connection,targetShop=shopId,requireSyncSnapshot=false){
   return call(async()=>{
    // Agent 可针对另一家已授权店铺建源，原生桥按实际目标店与当前账号再验权。
    if(targetShop!==shopId)await agentAccess(targetShop);
    const r=await nativeRequest('/erp-read',{method:'POST',headers:{'Content-Type':'application/json','x-workbench-nas-owner':encodeURIComponent(identity)},
     body:JSON.stringify({kind,goodsIds,shopId:targetShop,...(connection?{connection}:{}),...(requireSyncSnapshot?{requireSyncSnapshot}:{})})});
    const data=await r.json().catch(()=>{throw new NasApiError('INVALID_API_RESPONSE',r.status,{field:kind});});
    if(!r.ok||!data?.ok)throw new NasApiError(data?.error||'INVALID_API_RESPONSE',r.status,data?.details??{field:kind});
    return data;
   });
  },
  // 后台 ERP 提交核对服务端最新版本和成本名称，读取期间不接续本机草稿。
/* DETAIL_LAB_ONLY */  // 定位只使用已保存索引，不切换主表商品或加载、覆盖编辑草稿。
  detailMapIndex:(target,options)=>{
   // 直传只查询对应店铺。当前已载入的索引直接复用，不触发切店；仅在明确要求强制刷新时拉取远端最新索引。
   if(target===shopId&&index?.summaries&&!options?.forceFresh)return index;
   const reader=!target||target===shopId?client:createClient({nativeRequest,shopId:target});
   return call(()=>reader.workspaceIndex());
  },/* END_DETAIL_LAB_ONLY */
  async matchingBasis(){
   const [head,catalog]=await Promise.all([call(()=>client.workspaceIndex()),call(()=>client.workspaceCatalog())]);
   guard('INVALID_API_RESPONSE',Array.isArray(head?.summaries)&&catalog?.shopSettings?.[shopId]&&Array.isArray(catalog?.costSource));
   return {versions:new Map(head.summaries.filter(row=>!row.productDraft&&!row.emptyLinkDraft).map(row=>[row.id,row.nasVersion])),
    shopSettings:catalog.shopSettings,costs:catalog.costSource};
  },
  sourceReferenceSnapshot:()=>call(()=>client.sourceReferenceSnapshot()),
  costSyncSnapshot:()=>call(()=>client.costSyncSnapshot()),
  costVersion:id=>meta?.costVersions?.[id]??null,settingsVersion:()=>meta?.settingsVersion??null,
  salesBatchVersion:()=>meta?.salesBatchVersion??0,
  pendingImageFreezes:(summaryOnly=false)=>dup(summaryOnly?
   (meta?.pendingImageFreezes??[]).map(({frozenConfigs,frozenAddons,...row})=>row):meta?.pendingImageFreezes??[]),
  salesReviewBasis:()=>({settingsVersion:meta?.settingsVersion??null,sourceDigest:meta?.sourceDigest??null}),
  salesPublish:owned.salesPublish,salesReceipt:owned.workspaceReceipt,
  // 即使原店运营权限撤回，也可由原生预期身份核对本人原操作的终态。
  salesRecovery:(id,cancel)=>client.salesRecovery(id,cancel),verifySalesActor:owned.me,
  verifyCrossBatchReceipt:operationIds=>verifyCrossBatchReceipt(owned,operationIds,shopId),
  // 预览不读工作台草稿或缓存，也不开放任意原生请求。
  savedSkuPreview:(productId,{signal}={})=>readSavedSkuPreview(
   {me:verifyMember,...savedSkuReader(shopId)},{shop:shopId,productId,signal}),
  savedSkuAudit:options=>readSavedSkuAudit({me:verifyMember,clientForShop:savedSkuReader},options),
  shipmentSyncEnabled:()=>shipmentSync,
  async syncSavedShipment(proof,submit,cache=new Map(),shipmentToken){
   const shop=shopId,identity=ready(),actor=[identity.workspace_id,identity.uid];
   if(!shipmentSync||!nasOperationsCapability(identity,shop))throw Error('本店没有公司同步权限。');
   // 同店同货号只查询一次；不得将其他店铺的原名带入本次提交。
   const invoke=input=>{
    const current=ready();
    if(shop!==shopId||current.uid!==actor[1]||current.workspace_id!==actor[0])throw Error('账号或店铺已变化，请重新核对。');
    return submit({shop,actor,input});
   };
   const lookupName=(_,id)=>{
    if(!cache.has(id))cache.set(id,invoke({lookup:id}).then(reply=>reply.name));
    return cache.get(id);
   };
   const snapshot=shipmentSnapshots.get(shipmentToken);
   const owner=JSON.stringify(actor);
   if(snapshot&&(snapshot.shop!==shop||snapshot.identity!==owner))throw new NasApiError('MEMBER_CHANGED',403);
   const reader=savedSkuReader(shop);
   if(identity.workspace_views===1)reader.workspaceRevision=()=>call(()=>client.workspaceRevision());
   // 只有正式部署会产生可复用回执，模拟结果不能影响正式提交。
   const namespace=identity.deployment_id&&JSON.stringify([identity.deployment_id,identity.workspace_id,shop]);
   // 分组预检仅在同一批次使用，组尾复核 NAS 版本后再发起只读比对。
   if(Array.isArray(proof)){
    const hits=new Map();
    if(!companyErp||identity.workspace_views!==1)return hits;
    for(let start=0;start<proof.length;start+=12){
     const group=[],part=proof.slice(start,start+12);
     for(const row of part){
      const product=await prepareCompanyShipment({me:verifyMember,...reader},{
       shop,productId:row.product_id,members:row.members,lookupName,batch:cache,
       owner:JSON.stringify([identity.deployment_id,...actor]),savedDetails:snapshot?.details,
       deferBasisCheck:row!==part.at(-1)});
      group.push({key:row.product_id,product,local:await shipmentReceipt(namespace,product)});
     }
     checkShipmentBatch(cache);
     const result=await compareShipmentGroup(group,invoke);
     if(shop!==shopId||JSON.stringify([ready().workspace_id,ready().uid])!==owner)throw Error('店铺或账号已变化，请重新核对。');
     for(const [key,value] of result)hits.set(key,value);
    }
    return hits;
   }
   const product=await prepareCompanyShipment({me:verifyMember,...reader},
    {shop,productId:proof.product_id,members:proof.members,lookupName,batch:cache,
     owner:JSON.stringify([identity.deployment_id,...actor]),savedDetails:snapshot?.details});
   checkShipmentBatch(cache);
   const local=await shipmentReceipt(namespace,product);
   if(shop!==shopId||JSON.stringify([ready().workspace_id,ready().uid])!==owner)throw Error('账号或店铺已变化，请重新核对。');
   checkShipmentBatch(cache);
   if(local?.skipped)return local;
   const result=await invoke(product);
   if(result.verified!==product.SPU编码)throw Error(product.SPU编码+' 公司商品回读未确认');
   local?.confirm(result);
   return result;
  },
  companyPreview:ids=>call(()=>client.companyPreview(ids)),
  simulateCompanySync:(ids,revision)=>call(()=>client.simulateCompanySync(ids,revision)),
  supportsAddonPacks:()=>meta?.addonPacksSupported===true,
  quotation:id=>call(()=>client.quotation(id)),activity:()=>call(()=>client.activity()),activityPage:query=>call(()=>client.activityPage(query)),
  memberUid:()=>member?.uid,purgeActivity:body=>call(()=>client.purgeActivity(body)),
  sourceUsage:(sources,goods)=>call(()=>client.sourceUsage(sources,goods)),
  priceHistory:(action,input)=>call(()=>client.priceHistory(action,input)),
  queue:()=>{ready();return queue;},canPlan:()=>Boolean(capability?.workspace_writes===true),
  hasSharedSources:()=>capability?.shared_sources===true,
  projectTest:()=>projectTest,savedSkuAuditReadOnly:()=>savedSkuAuditReadOnly,
  companyErp:()=>companyErp,
  companyLive:()=>companyLive,
  companyLocalEdits:()=>companyLocalEdits,
  companyReadonly:()=>companyLive&&!companyLocalEdits,
  async companyGroups(){
   const response=await nativeRequest('/test-company-groups',{method:'GET'});
   if(!response.ok)throw Error('项目组权限暂无法核验，请重新读取。');
   return (await response.json()).groups;
  },
  canViewCost:()=>!projectTest||capability?.cost_view===true,
  canSync:()=>!projectTest||capability?.sync_allowed===true,
  canExport:()=>!projectTest||capability?.export_allowed===true,
  async requireTestPermission(right,shops=[shopId]){
   if(!projectTest)return;
   for(const shop of new Set(shops)){
    const response=await nativeRequest('/test-permission/'+shop+'/'+right,{method:'GET'});
    guard('FORBIDDEN',response.ok&&(await response.json()).ok===true);
   }
  },
  sharedPreviewScope:()=>JSON.stringify([catalogScope,identity]),
  sharedPreviewSnapshot:async()=>Object.fromEntries(await Promise.all(availableShops.map(async shop=>{
   const reader=shop===shopId?client:createClient({nativeRequest,shopId:shop});
   if(reader!==client)reader.bindIdentity(member.workspace_id,member.uid);
   return [shop,await call(()=>reader.workspaceCatalog())];
  }))),
  catalog:()=>{ready();return catalogController;},canManage:()=>Boolean(capability?.catalog_writes===true),canUpload:()=>Boolean(capability?.image_upload===true),
  canWrite:()=>!closed&&Boolean(capability?.configuration_writes===true)};
}

export const nasErrorText=(error,configs=[],{draft=false,subject='',loading=false,
 confirmed=error?.nasPlanProgress?.confirmed,total=error?.nasPlanProgress?.total,pendingDrafts}={})=>{
 const raw=typeof error==='string'?error:error?.message??'';
 const literal=raw.trim().replace(/^Error:\s*/,'');
 const code=error?.code??(/^[A-Z][A-Z0-9_]+$/.test(literal)?literal:null);
 const details=error?.details??{};
 const id=details.configuration_id,resource=details.resource_id;
 const name=configs.find(row=>row.id===id)?.name??id;
 const object=name?`配置「${name}」`:details.product_id?`链接「${details.product_id}」`:subject||'本次操作';
 const progress=error?.nasPlanProgress;
 const rejected=progress?.rejected&&!progress.unknown;
 const item=progress?.kind==='costs'?'成本项目':'配置';
 const state=total!==undefined?`${rejected&&confirmed===0?`本次没有${item}保存成功。`:''}已确认 ${confirmed??0} / ${total} 项。`:
  draft?'本机草稿已保留。':loading?'当前工作台未完成载入。':'';
 const field=details.field;
 const detail=resource?`（${resource}）`:'';
 if(code==='RESPONSE_TOO_LARGE'){
  // 来源引用使用独立上限，优先显示原生返回的实际预算。
  const limit=Number.isSafeInteger(details.limitBytes)&&details.limitBytes>0?details.limitBytes/(1024*1024):64;
  return `${object}：服务端返回的数据超过单次读取上限（${limit} MiB），本次数据未载入。${state}请联系工作台管理员检查店铺资料量，处理后刷新重试。`;
 }
 const queryPlan='请打开顶栏「服务端批量操作」点击「查询原回执」或「重试原批次」，回执确认后再点击「结束计划」。';
 const endPlan='原计划仍留在本机。请打开顶栏「服务端批量操作」核对原回执并点击「结束计划」，再刷新、重新预览和提交。';
 if(code==='NAS_PLAN_CLEANUP_FAILED'){
  const pending=typeof pendingDrafts==='number'?`本次 ${pendingDrafts} 项草稿待保存。`:
   progress?.rejected?`原计划有 ${total-confirmed} 项未保存。`:`原计划有 ${total-confirmed} 项待保存。`;
  return `原批量计划记录删除失败。原计划已确认 ${confirmed} / ${total} 项保存。${pending}原计划仍留在本机。${progress?.unknown?queryPlan:'请打开顶栏「服务端批量操作」核对原回执，或点击「结束计划」。'}`;
 }
 const reasons={
  SERVICE_UNAVAILABLE:['服务端暂时不可用',loading?'请稍后点击「重新载入」。':'请稍后重试读取，已提交的操作请先查询原回执。'],
  AUTH_UNAVAILABLE:['服务端登录验证服务暂时不可用','请稍后重新连接。'],
  NAS_UNAVAILABLE:['无法连接服务端','请检查网络连接和服务状态。'],
  INVALID_REQUEST:['服务端无法识别本次请求','请检查工作台与服务端版本是否兼容。'],
  TLS_ERROR:['无法验证服务端安全连接','请联系管理员检查 HTTPS 证书。'],
  CERTIFICATE_ERROR:['服务端证书验证失败','请联系管理员检查 HTTPS 证书。'],
  DEPENDENCY_CONFLICT:[({costs:'预览使用的配件成本已变化',sources:'预览使用的配件来源资料已变化',
   candidates:'同货号的配件来源候选已变化',settings:'预览使用的店铺设置已变化',salesReview:'销售复核使用的来源或本链接加购包已变化'})[field]??'预览使用的配件资料已变化','请刷新相关资料并重新预览，再提交。'],
  VERSION_CONFLICT:[field==='coverage'?'符合批量改价条件的配置范围已变化':'已保存版本发生变化','请刷新并核对服务端版本，再提交。'],
  PRICE_PREVIEW_STALE:['配件成本已更新','请按原目标利润重新预览并核对到手价，再保存。'],
  WORKSPACE_PLAN_PENDING:['当前店铺已有一项未结束的批量计划',queryPlan],
  NAS_PLAN_STORAGE_UNAVAILABLE:['本机批量计划的读取或写入失败','请在顶栏「服务端批量操作」核对原计划及确认数，再决定是否继续。'],
  SAVE_STATUS_UNKNOWN:['服务器是否保存尚未确认','请在保存结果或顶栏「服务端批量操作」按原编号查询回执。'],
  INVALID_DEPENDENCY:[({'display.sourceId':'展示配件引用的来源不存在或已归档','actual.sourceId':'实际配件引用的来源不存在或已归档',
   'addons.sourceId':'跟随的加购方案或来源已不可用','sources.sourceId':'配件或加购引用的来源未找到有效版本'})[field]??'关联配件或加购来源已归档、缺失或不可用','请刷新输出源，选择有效来源后重新预览。'],
  WORKSPACE_INDEX_CHANGED:['读取期间店铺配置索引发生变化','请刷新工作台，重新载入整份配置索引。'],
  INVALID_API_RESPONSE:[field==='workspaceCatalog'?'服务端返回的目录资料不完整':field==='workspaceIndex'?'服务端返回的配置目录不完整':
   '服务端返回的配置、目录或回执不完整',loading?'请刷新工作台后重新载入。':'请刷新后重新读取。提交过的操作请先查原回执。'],
  SKU_ALREADY_USED:['当前 SPU 下的 SKU 已被在用配置或冻结链接占用','请在商品链接中核对 SPU 和 SKU 的对应关系，再保存。'],
  QUOTATION_REVIEW_REQUIRED:['配置使用已核对的维护表报价，平台码变更需要重新核价','请按新 SPU 和 SKU 核对维护表价格后再保存。'],
  PAYLOAD_TOO_LARGE:['提交内容超出服务端大小上限','请缩小操作范围或精简该配置的图片资料后重试。'],
  NOT_FOUND:['服务端上找不到对应配置或资料，可能已被移动或归档','请刷新列表并检查回收站，再重新选择。'],
 };
 if(reasons[code]){
  const [reason,next]=reasons[code];
  const action=rejected&&error.nasPlanId&&!error.nasPlanCleared?endPlan:next;
  return `${object}${detail}：${reason}。${state}${action}`;
 }
 if(error?.code==='DRAFT_STORAGE_UNAVAILABLE'&&error.details?.quota)return '本机磁盘或草稿空间不足，草稿未能写入，请保留窗口并清理磁盘空间后重试。';
 // 批量入口可能接到旧版仅含 message 的异常，同样映射中文并补充可定位的配置名。
 if(error?.code==='UNSAVED_DRAFT'||/\bUNSAVED_DRAFT\b/.test(error?.message??'')){
  const ids=new Set([error?.details?.configuration_id,...(error?.details?.configuration_ids??[])].filter(Boolean));
  const names=configs.filter(c=>ids.has(c.id)).map(c=>c.name||c.shortName).filter(Boolean);
  return '存在未保存的本地草稿，请先保存到服务端后再执行批量修改。'+(names.length?'涉及配置：'+[...new Set(names)].slice(0,8).join('、')+(names.length>8?' 等':'')+'。':'');
 }
 if(error?.code==='SALES_PROJECTION_INVALID'){
  const id=error.details?.configuration_id,config=configs.find(row=>row.id===id);
  return '销售配置校验未通过，请复核'+(id?'「'+(config?.name||id)+'」':'整条链接')+'后重试。';
 }
 if(error?.code==='VALIDATION_FAILED'&&typeof field==='string'&&/^[A-Za-z][A-Za-z0-9._/]{0,119}$/.test(field))
  return '配置内容未通过校验（'+field+'）。';
 return ({
 ERP_WORKER_OUTDATED:'请将桌面工作台和 ERP 组件更新后，再重新读取 ERP 同步预览。',
 DRAFT_OTHER_WINDOW:'该配置正在另一窗口编辑，请先在原窗口保存，再刷新此窗口。',
 MEMBER_CHANGED:'当前操作使用的账号已切换，请使用对应账号重新登录。',UNAUTHENTICATED:'工作台的登录状态已失效，请重新登录后再操作。',
 EMPLOYEE_PERMISSION_UNVERIFIED:'公司员工身份或权限暂时无法核验，请检查网络后刷新重试。',
 COMPANY_SESSION_REJECTED:'公司登录凭据已失效，请重新登录工作台后再试。',
 COMPANY_VERIFIER_UNAVAILABLE:'公司身份核验服务暂时不可用，请稍后重试。',
 COMPANY_SESSION_REQUIRED:'当前尚未完成公司员工登录，请重新登录后再操作。',
 COMPANY_IDENTITY_INVALID:'当前公司员工登录状态无效，请重新登录后再操作。',
 FORBIDDEN:'此账号没有执行当前工作台操作的权限。',NAS_NOT_CONFIGURED:'请检查服务端工作区的可信 HTTPS 地址。',
 NAS_FEATURE_UNAVAILABLE:'此功能暂未接入服务端工作区。',WRITES_DISABLED:'当前服务端接口只读。',
 SAVED_SKU_AUDIT_READ_ONLY:'三店核对实例只读，未发送写入请求。',
 NAS_DEPLOYMENT_MISMATCH:'当前服务端部署与本机工作区标识不同，请使用对应的工作台重新连接。',
 PROFIT_RESULT_STALE:'配置、成本或更新的检测结果已变化，请重新检测后重设基准。',
 NAS_PROFIT_NOT_INSTALLED:'服务器尚未启用利润检测历史。',
 NAS_PRICE_HISTORY_NOT_INSTALLED:'服务器尚未启用价格变化记录。',
 NAS_SOURCE_CREATION_NOT_INSTALLED:'服务端尚未安装新建配件核算价迁移（033），请在安装后重试。',
 NAS_SALES_PENDING_IMAGE_NOT_INSTALLED:'服务端尚未安装待同步图片迁移（038），请在安装后重试。',
 NAS_SALES_RECOVERY_NOT_INSTALLED:'服务端尚未安装销售同步恢复迁移（039），待办已保留。',
 SALES_OPERATION_NOT_RESERVED:'服务端无法确认原销售操作的登记信息，请核对原操作。',
 SALES_OPERATION_RESOLVED:'原销售操作已有最终状态，请核对原操作。',
 LINK_IN_DRAFT:'该链接仍在草稿区，请先移回链接区再同步至销售端。',
 CROSS_BATCH_UNCONFIRMED:'该链接还有批次未确认，请先核对原操作回执。',
 INVALID_SALES_HOLD:'找不到待同步配置所属的链接，请刷新后重试。',
 NAS_ERP_ADOPTION_NOT_INSTALLED:'服务器尚未启用从 ERP 新建输出源。',
 ERP_SOURCE_ARCHIVED:'本店同货号的输出源已归档，请先到输出源维护恢复。',
 RECEIPT_NOT_FOUND:'暂未查到回执。请求可能仍在途中；可以稍后查询，或使用原编号重试。',
 NO_CHANGES:'当前配置没有需要提交的修改。',INVALID_DRAFT:'这份本机草稿无法按原版本提交，请保留后核对。',
 DRAFT_STORAGE_UNAVAILABLE:'本机草稿未能写入，请保留窗口并重试。',
 REQUEST_TIMEOUT:loading?'读取服务端数据超时，请检查连接后点击「重新载入」。':'连接服务端超时，请检查连接后查询原回执或重试读取。',NETWORK_OR_RESPONSE_ERROR:'暂时无法连接服务端，请检查连接后重试。',
 VALIDATION_FAILED:loading?'工作台启动数据未通过校验，请联系管理员检查店铺资料。':'请检查要保存的配置内容。',
 CATALOG_SHARED_READ_ONLY:'此资料为共享或其他店铺所有，当前账号只能查看。',
 SHARED_SOURCE_VALUE_REQUIRED:'该字段还没有三店共用值。请先维护共用值。',
 SHARED_SOURCE_EDITOR_REQUIRED:'请使用新版输出源维护窗口。',
 CATALOG_IN_USE:'资料仍被配置或模板引用，无法删除。',
 NAS_RETENTION_NOT_INSTALLED:'服务端尚未安装回收站清理迁移（032），请在安装后重试。',
 NAS_ACTIVITY_NOT_INSTALLED:'服务端尚未安装操作记录迁移（034），当前仅支持日期筛选和分页。',
 INVALID_CATALOG_STATE:'输出源停用状态已变化，请刷新列表后重试。',
 CATALOG_PENDING_RESOLVED:'原提交已确认，请查看最新资料后再提交这次更改。',
 INVALID_IMAGE:'图片无法解码，或超过支持的尺寸。',
 IMAGE_UPLOAD_DISABLED:'当前服务端没有开放图片上传。',
 ORIGINAL_IMAGE_REQUIRED:'要重试上传，请选择最初提交的同一张 PNG 或 JPG 原图。',
 UNSAVED_DRAFT:'操作范围含未保存的配置草稿。请先保存或放弃这些草稿。',
 CONFIG_DETAIL_REQUIRED:'配置详情尚未载入，请重新打开操作并预览。',
 ARCHIVE_SAVE_PENDING:'所选配置有未确认的保存请求，请先查询保存结果，再移入回收站。',
 SALES_PROJECTION_EMPTY:'移回后将没有可供销售的配置。请核对 SPU 和有效配置；如需整条下架，请使用“删除链接”。',
 NAS_SALES_FREEZE_NOT_INSTALLED:'服务端尚未完成销售冻结快照迁移，请更新后重试。',
 LINK_ZONE_UNAVAILABLE:'服务端尚不支持销售冻结快照，请更新后刷新工作台再移动链接。',
 LINK_ZONE_REQUIRED:'链接区域需要通过整条链接的移动菜单修改，请刷新后重新操作。',
 LINK_DELETE_REQUIRED:'这条链接仍保留销售快照。要撤下整条链接，请使用链接菜单中的“删除链接”。',
 PRODUCT_MEMBERS_CHANGED:'商品链接的配置范围已变化，请刷新后重新核对。',
 PLAN_ITEM_TOO_LARGE:'存在单项数据超过 1 MiB 的安全提交上限，请缩小该项后重试。',
 GROUP_PLAN_TOO_LARGE:'商品链接超出单笔原子变更上限，请缩小操作范围。',
 QUOTATION_NOT_AVAILABLE:'未确认维护表到手价，或缺少准确的 SPU/SKU。未发布给销售。',
 QUOTATION_IDENTITY_MISMATCH:'维护表行的 SPU / SKU 和当前配置不一致。',
 })[code]||(loading?`工作台载入失败，请检查连接后重新载入。${/^[A-Z_]{1,64}$/.test(code)?'错误代码：'+code:''}`:
  raw&&(!code||literal!==code)?raw:`${object}未完成，服务端未返回可读原因。请刷新后重试或查询原回执。${state}`);
};
