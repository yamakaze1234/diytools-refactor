/** 将原主编辑器数据接到 NAS。保留原业务文档，显示兼容值不自动变成保存内容。 */
import {createNasApiClient,NasApiError,nasShopIds,nasOperationsCapability,nasWorkbenchCapability} from './nas-api-client.js';
import {createNasDraftController,ensureNasPartLineIds,nasDependencies} from './nas-draft-controller.js';
import {createNasDetailCache} from './nas-detail-cache.js';
import {effectiveNasAddons} from './addon-data.js';
import {applyNasRenumber,validateRenumberFields} from './nas-renumber-receipt.js';
import {createNasCatalogController} from './nas-catalog-controller.js';
import {createNasOperationQueue,nasPlanStorage,verifyCrossBatchReceipt} from './nas-operation-plan.js';
import {syncPosterAddonText} from './batch-content.js';
import {isPosterExtraRow} from './config-extras.js';
import {visibleNasCosts} from './nas-cost-overlay.js';
import {isSpecialComponent} from './special-components.js';
import {restoreConfigNumbering,numberedBaseAction} from './config-order.js';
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
const guard=(data,condition)=>{if(!condition)throw new NasApiError(data,503);};
export const nasMainMode=search=>new URLSearchParams(search).get('workspace')==='nas';
const versionNumber=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
export function nasTimeStamp(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))return null;
 const time=Date.parse(value);return Number.isFinite(time)?new Date(time).toISOString():null;
}

// 每套独立确认。只读核验旧回执优先；有结果未知或全局失败时不再发送新正文。
const independentSaveRejections=new Set(['VERSION_CONFLICT','DEPENDENCY_CONFLICT','VALIDATION_FAILED',
 'INVALID_DEPENDENCY','NOT_FOUND','QUOTATION_REVIEW_REQUIRED','SKU_ALREADY_USED','PAYLOAD_TOO_LARGE']);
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

export function createNasMainWorkspace({nativeRequest,storage,draftStorage=null,editorWindow=null,onDraftStorageError=null,onSaved,webLite=false,detailCache=webLite?null:createNasDetailCache(),createClient=createNasApiClient,planStorage=nasPlanStorage(),requestedShop=null}){
 let member=null,endpoint=null,catalogScope=null,identity=null,lookup=null,index=null,meta=null,closed=false,begin=null,catalogController=null;
 let queue=null,shopId=null,availableShops=[],capability=null;
 let client=createClient({nativeRequest,onSaved});
 let costById=new Map(),sourceById=new Map(),indexById=new Map(),refreshSequence=0;
 const observedVersions=new Map();
 let cachedIds=null;
 const newer=(a,b)=>versionNumber(a)&&(!versionNumber(b)||BigInt(a)>BigInt(b));
 function observeVersion(id,version){
  if(newer(version,indexById.get(id)?.nasVersion)&&newer(version,observedVersions.get(id)))observedVersions.set(id,version);
 }
 const cacheScope=()=>[catalogScope,member.workspace_id,member.uid,shopId];
 // 保存只校准业务上已有修改的草稿正文。价格与依赖版本配对，旧回执重放不走此路径。
 async function alignDraftCosts(document,versions,readCost){
  const ids=new Set([...document.parts,...document.actualParts].filter(part=>part.goodsId&&!isSpecialComponent(part)).map(part=>part.goodsId));
  const costs=new Map();
  for(const id of ids){
   if(!versions[id])continue;
   const cached=costById.get(id);
   if(cached&&meta?.costVersions?.[id]===versions[id])costs.set(id,cached);
   else{
    const resource=await readCost(id);
    if(resource)costs.set(id,resource.document);
   }
  }
  visibleNasCosts(document,costs,{erpOnly:true});
 }
 function adoptCatalog(catalog){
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
 async function initialize(){
  if(begin)return begin;
  begin=(async()=>{
   const response=await nativeRequest('/settings',{method:'GET'}),settings=await response.json();
   guard('NAS_NOT_CONFIGURED',response.ok&&settings.configured&&settings.main_editor&&typeof settings.endpoint_id==='string');
   const me=await client.me();validate();
   if(typeof settings.deployment_id==='string'&&me.deployment_id!==settings.deployment_id)
    throw new NasApiError('NAS_DEPLOYMENT_MISMATCH',409);
   availableShops=nasShopIds.filter(shop=>nasWorkbenchCapability(me,shop));
   guard('FORBIDDEN',typeof me.uid==='string'&&me.uid&&typeof me.workspace_id==='string'&&me.workspace_id&&availableShops.length);
   // 已撤销的店铺不发送业务请求；切回第一个仍获授权的店铺。
   shopId=availableShops.includes(requestedShop)?requestedShop:availableShops[0];
   capability=nasWorkbenchCapability(me,shopId);
   if(editorWindow==='price-profit'&&capability.configuration_writes===true&&!draftStorage)
    throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');
   if(shopId!=='intel')client=createClient({nativeRequest,shopId,onSaved});
   // 保留原英特尔的持久草稿键；新店采用各自键，重叠 ID 不会串店。
   catalogScope=settings.endpoint_id;
   endpoint=settings.endpoint_id+':main'+(shopId==='intel'?'':':'+shopId);
   identity=JSON.stringify([me.workspace_id,me.uid]);
   member=me;client.bindIdentity(me.workspace_id,me.uid);
   lookup=createNasDraftController({client:owned,...draftOptions,endpointId:endpoint,shopId});
   catalogController=createNasCatalogController({client:owned,storage,scope:[endpoint,me.workspace_id,me.uid],shopId});
   queue=createNasOperationQueue({client:owned,storage:planStorage,key:JSON.stringify([endpoint,me.workspace_id,me.uid]),shopId});
   await lookup.verify({verified:me});
   return member;
  })().catch(error=>{begin=null;throw error;});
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
 const owned={
  me:()=>memberFlight??=(async()=>{
   const verified=await call(()=>client.me());
   if(JSON.stringify([verified.workspace_id,verified.uid])!==identity){closed=true;throw new NasApiError('MEMBER_CHANGED',403);}
   const latest=nasWorkbenchCapability(verified,shopId);
   // 已经打开的编辑器仍可能持有原授权下的数据。撤回任一已用能力后终止整个旧会话；
   // 从一开始就只读的合法运营则继续读。新会话会按最新权限重新装载。
   const grants=['configuration_writes','workspace_writes','catalog_writes','image_upload','shared_sources'];
   if(!latest||grants.some(key=>capability?.[key]===true&&latest[key]!==true)){
    closed=true;capability=null;throw new NasApiError('FORBIDDEN',403);
   }
   // 运营与只读之间变更时，旧编辑器不能继续展示草稿或操作。
   if(Boolean(latest.viewer)!==Boolean(capability.viewer)){closed=true;throw new NasApiError('MEMBER_CHANGED',403);}
   member=verified;capability=latest;availableShops=nasShopIds.filter(shop=>nasWorkbenchCapability(verified,shop));
   return verified;
  })().finally(()=>{memberFlight=null;}),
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
 async function savedDetail(row,ctx,{strictSnapshot=false}={}){
  const cachedVersion=versionNumber(row.nasVersion),scope=cacheScope();
  const cached=cachedVersion&&(!cachedIds||cachedIds.has(row.id))&&!newer(observedVersions.get(row.id),row.nasVersion)&&detailCache?
   await detailCache.get(scope,row.id).catch(()=>null):null;
  ctx.check();
  if(!newer(observedVersions.get(row.id),row.nasVersion)&&cached?.version===row.nasVersion&&validDetail(cached,row.id)&&obj(cached.dependencies)){
   // 来源可独立于配置版本更新。显示沿用与服务端相同的展开规则，提交依赖保留原版本锁。
   if(cached.document.addons.some(addon=>addon.followPolicy==='follow'))
    return {...cached,effective_addons:effectiveNasAddons(cached.document.addons,sourceById)};
   return cached;
  }
  let detail;
  try{detail=await owned.detail(row.id);}
  catch(error){
   if(error.status===401||error.status===403)closed=true;
   throw error;
  }
  ctx.check();guard('INVALID_API_RESPONSE',validDetail(detail,row.id));
  // 当前索引尚未刷新时，保存/编号回执已经证明旧版本失效。需向服务器核实新原文，不能按旧索引写缓存。
  const observed=observedVersions.get(row.id);
  if(strictSnapshot||cachedVersion&&!newer(observed,row.nasVersion))guard('VERSION_CONFLICT',detail.version===row.nasVersion);
  if(newer(observed,detail.version))throw new NasApiError('VERSION_CONFLICT',409);
  if(cachedVersion&&detail.version===row.nasVersion)ctx.queue(row.id,detail);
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
 function readContext(current){
  const epoch=detailCache?.epoch(),scope=cacheScope(),writes=new Set();
  let stopped=false,batch=[];
  const valid=()=>!stopped&&!closed&&current()&&detailCache?.epoch()===epoch;
  function check(){validate();if(!valid())throw new DOMException('详情加载已取消','AbortError');}
  function flush(){
   if(!batch.length)return;
   const entries=batch;batch=[];
   const done=detailCache.putMany(scope,entries,epoch,valid).then(saved=>{
    if(saved&&valid())for(const [id] of entries)cachedIds?.add(id);
   }).catch(()=>{}).finally(()=>writes.delete(done));
   writes.add(done);
  }
  return {check,queue(id,detail){
   if(!detailCache)return;
   batch.push([id,detail]);
   // 同一事务落多套原文，不占用正在接续 NAS 请求的工人。
   if(batch.length>=32)flush();
  },async finish(){check();flush();await Promise.all(writes);check();},
  async stop(){stopped=true;batch=[];await Promise.all(writes);}};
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
 async function loadPriceDetails(ids,{revision,signal,onRow,priority}={}){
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
     const text=await draftText(id);ctx.check();
     let remote;
     try{remote=await savedDetail(row,ctx);}
     catch(error){
      if(error.status===401||error.status===403)throw error;
      ctx.check();
      // 与单套草稿恢复一致，仅在临时离线时显示可恢复的原草稿。
      if(!text||!['NETWORK_OR_RESPONSE_ERROR','REQUEST_TIMEOUT','NOT_FOUND'].includes(error.code))throw error;
     }
     ctx.check();
     const ctrl=controller(id),old=editors.get(id);
     if(old?.visible){
      if(ctrl.hasEdits()){
       old.remoteVersion=remote?.version??old.remoteVersion;
       return {raw:ctrl.read().document,replace:false};
      }
      if(!text&&remote&&ctrl.baseVersion()===remote.version&&equal(ctrl.baseRef(),remote.document))
       return {raw:dup(remote.document),replace:false};
     }
     const {record}=ctrl.openVerified(id,verified,text,remote);
     const document=record?.document;
     guard('INVALID_API_RESPONSE',validDetail({document},id));
     const effective=remote&&(remote.document===document||equal(remote.document,document))?remote.effective_addons:null;
     editors.set(id,{raw:dup(document),visible:null,remoteVersion:remote?.version??null,effective});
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
 async function refresh(){
  const generation=++refreshSequence;
  await initialize();
  const [head,catalog]=await Promise.all([call(()=>client.workspaceIndex()),call(()=>client.workspaceCatalog())]);
  guard('INVALID_API_RESPONSE',typeof head?.revision==='string'&&Array.isArray(head.summaries)&&
    head.summaries.every(c=>c?.shopId===shopId&&typeof c.id==='string'&&Array.isArray(c.parts))&&
    new Set(head.summaries.map(row=>row.id)).size===head.summaries.length&&catalog?.shopSettings?.[shopId]&&
    Array.isArray(catalog?.sourceCatalog)&&Array.isArray(catalog?.costSource));
  if(generation!==refreshSequence)throw new DOMException('索引读取已被刷新','AbortError');
  index=head;indexById=new Map(head.summaries.map(row=>[row.id,row]));adoptCatalog(catalog);
  for(const [id,version] of observedVersions)if(!indexById.has(id)||!newer(version,indexById.get(id).nasVersion))observedVersions.delete(id);
  const retained=await detailCache?.prune(cacheScope(),new Set(indexById.keys()),()=>!closed&&index===head).catch(()=>null);
  validate();
  if(generation!==refreshSequence||index!==head)throw new DOMException('索引读取已被刷新','AbortError');
  cachedIds=retained??null;
  return {...head,metadata:meta};
 }
 // 依赖自动刷新后只重读目录；不重开详情、不覆盖其它配置的显示态和持久草稿。
 async function refreshDependencies(){
  ready();
  const catalog=await call(()=>client.workspaceCatalog());
  guard('INVALID_API_RESPONSE',catalog?.shopSettings?.[shopId]&&Array.isArray(catalog.sourceCatalog)&&Array.isArray(catalog.costSource));
  adoptCatalog(catalog);return dup(meta);
 }
 // 按服务器目录顺序读取已保存正文。缓存只在版本吻合时复用，不从正在编辑的 document 取值。
 async function maintenanceSnapshot(){
  await owned.me();
  const head=await call(()=>client.workspaceIndex());
  guard('INVALID_API_RESPONSE',Array.isArray(head.summaries)&&head.summaries.every(row=>
   row.shopId===shopId&&versionNumber(row.nasVersion))&&new Set(head.summaries.map(row=>row.id)).size===head.summaries.length);
  const initialIndex=index,ctx=readContext(()=>index===initialIndex),configs=[];
  try{await drain(head.summaries.keys(),ctx,null,async i=>{
   const row=head.summaries[i],ctrl=controllers.get(row.id),base=ctrl?.baseRef();
   const document=ctrl?.baseVersion()===row.nasVersion&&validDetail({document:base},row.id)?base:(await savedDetail(row,ctx,{strictSnapshot:true})).document;
   configs[i]={...document,nasVersion:row.nasVersion};
  });await ctx.finish();}finally{await ctx.stop();}
  // 目录先读，索引再验证正文版本，避免恰逢另一批挂起或提交而拼接两个时点的写表数据。
  const catalog=await call(()=>client.workspaceCatalog());
  const latest=await call(()=>client.workspaceIndex());
  guard('VERSION_CONFLICT',latest.revision===head.revision);
  guard('INVALID_API_RESPONSE',catalog.shopSettings?.[shopId]&&Array.isArray(catalog.sourceCatalog)&&Array.isArray(catalog.costSource));
  return {...catalog,configs,revision:head.revision,deployment:ready().deployment_id};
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
 function stage(config){
  ready();
  if(capability.viewer)throw new NasApiError('WRITES_DISABLED',405);
  const row=editors.get(config.id),ctrl=controllers.get(config.id);
  if(!row?.visible||!ctrl||config.shopId!==shopId)throw new NasApiError('INVALID_DRAFT');
  const proposed=projectConfig(row,config);
  if(ctrl.needsRetry()||!equal(proposed,ctrl.read().document))ctrl.edit(proposed);
  // 后续批量文案编辑以先前已暂存的配件加购为基线，撤销也走同一份原文投影。
  if(!equal(row.visible.addons,config.addons)){
   row.raw.addons=dup(proposed.addons);
   row.visible.addons=dup(config.addons);
  }
  return ctrl.read();
 }
 function pendingState(id){const record=controllers.get(id)?.read();return record?!!record.pending:null;}
 const pending=id=>pendingState(id)===true;
 function serverVersion(id){
  // 配置原文里的 version 是业务版号，草稿基线也可能落后；显示值只取服务端观测。
  const details=editors.get(id)?.remoteVersion;
  const summary=index?.summaries.find(row=>row.id===id)?.nasVersion;
  if(!versionNumber(details))return versionNumber(summary)?summary:null;
  if(!versionNumber(summary))return details;
  return BigInt(details)>=BigInt(summary)?details:summary;
 }
 async function serverDataTime({includeActivity=false}={}){
  if(capability?.viewer)return {updatedAt:nasTimeStamp(index?.updatedAt),firstImport:true,...(includeActivity?{activity:[]}:{})};
  const activity=await call(()=>client.activity());
  guard('INVALID_API_RESPONSE',Array.isArray(activity));
  // 审计首条覆盖同工作区所有运营的已入库写入；仅在成功确认没有操作时才采用导入时间。
  const firstImport=activity.length===0;
  const updatedAt=nasTimeStamp(firstImport?index?.updatedAt:activity[0]?.created_at);
  guard('INVALID_API_RESPONSE',firstImport||updatedAt!==null);
  return {updatedAt,firstImport:Boolean(updatedAt&&firstImport),...(includeActivity?{activity}:{})};
 }
 function conflict(id){
  const row=editors.get(id),rec=controllers.get(id)?.read();
  return Boolean(row?.remoteVersion&&rec&&row.remoteVersion!==rec.version);
 }
 async function submitDraft(id,{config=null,retry=false}={}){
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
  if(!current.pending&&config)current=stage(config);
  const submittedVisible=config&&dup(config);
  let result;
  try{result=current.pending?await (retry?ctrl.retry():ctrl.receipt()):await ctrl.save();}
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
  const ctrl=controllers.get(id);
  if(!ctrl)throw new NasApiError('INVALID_DRAFT');
  const result=await ctrl.compare();
  observeVersion(id,result.remote.version);
  if(editors.has(id))editors.get(id).remoteVersion=result.remote.version;
  return result;
 }
 function useServer(id){
  const ctrl=controllers.get(id);if(!ctrl)throw new NasApiError('INVALID_DRAFT');
  const rec=ctrl.abandonForRemote();
  editors.set(id,{raw:dup(rec.document),visible:null,remoteVersion:rec.version});
  return dup(rec.document);
 }
 const drafts=()=>lookup?.drafts().filter(row=>!row.foreign)||[];
 function sourceDraftStates(){
  // 未打开的配置没有编辑器状态，也要用刚刷新的服务端索引比对草稿版本。
  const versions=new Map(index?.summaries.map(row=>[row.id,row.nasVersion]));
  return new Map(drafts().map(row=>{
   const observed=versions.get(row.id);
   const staleRemote=conflict(row.id)||(versionNumber(row.version)&&versionNumber(observed)&&BigInt(observed)>BigInt(row.version));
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
 const close=()=>{closed=true;editors.clear();controllers.clear();openings.clear();};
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
  return new Set([...await lookup.draftsFresh(),...priceDraft()].map(row=>row.id));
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
 async function configurationChanges(rows,{sourceSync=false,dependencySnapshot=null}={}){
  const existing=rows.filter(row=>(numberedBaseAction(row.action)??row.action)!=='create').map(row=>row.id);
  await Promise.all(existing.map(id=>lookup.assertEditable(id)));
  if(dependencySnapshot)for(const kind of ['sources','costs'])
   guard('INVALID_API_RESPONSE',obj(dependencySnapshot[kind])&&Object.values(dependencySnapshot[kind]).every(versionNumber));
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
    if(row.expected_version!=null&&record.version!==row.expected_version)throw new NasApiError('VERSION_CONFLICT',409);
   }
   if(action==='restore'||action==='archive'||action==='purge'){
    resolved.push({id,action:requested,expected_version:row.expected_version||record?.version});continue;
   }
   const document=action==='create'?dup(row.document):documentFor(row.document);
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
   const dependencies=await nasDependencies(owned,document,known,memo,null,dependencySnapshot);
   resolved.push({id,action:requested,document,dependencies,...(action==='create'?{}:{expected_version:record.version})});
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
  if(dependencySnapshot)await checkLinkDrafts(existing);
  await Promise.all(existing.map(id=>lookup.assertEditable(id)));
  return resolved;
 }
 async function draftBatchChanges(rows){
  await lookup.flush();
  const changes=new Array(rows.length),draftDocuments={},memo=new Map(),ctx=readContext(()=>true);
  try{
   // 来源和成本会独立改版。每套重新读取服务端详情，只在配置仍是草稿基线时采用最新依赖。
   await drain(rows.keys(),ctx,null,async index=>{
    const {id,version}=rows[index];
    await lookup.assertEditable(id);
    const ctrl=controller(id),record=ctrl.read()??await ctrl.resume(id);
    guard('UNSAVED_DRAFT',record?.version===version&&!record.pending&&record.document?.shopId===shopId);
    const current=await owned.detail(id);
    ctx.check();
    guard('INVALID_API_RESPONSE',validDetail(current,id)&&versionNumber(current.version)&&
     ['sources','costs'].every(kind=>obj(current.dependencies?.[kind])&&Object.values(current.dependencies[kind]).every(versionNumber)));
    if(current.version!==version)
     throw new NasApiError('VERSION_CONFLICT',409,{configuration_id:id,current_version:current.version});
    const original=record.document;
    const document=ensureNasPartLineIds(dup(original),record.base);
    const dependencies=await nasDependencies(owned,document,current.dependencies,memo,alignDraftCosts);
    changes[index]={id,action:'replace',document,dependencies,expected_version:version};
    draftDocuments[id]=original;
   });
   await Promise.all(rows.map(({id})=>lookup.assertEditable(id)));
   await ctx.finish();
  }finally{await ctx.stop();}
  return {changes,draftDocuments};
 }
 async function acceptBatchDrafts(plan){
  if(!plan.draftDocuments)return;
  for(const batch of plan.batches.filter(batch=>batch.status==='done')){
   for(const change of batch.body.changes)await lookup.acceptBatchDraft(change,plan.draftDocuments[change.id]);
  }
 }
 async function archived(){
  const result=[];
  for(let offset=0;;offset+=100){
   const page=await call(()=>client.list({archived:true,limit:100,offset}));
   if(!Array.isArray(page))throw new NasApiError('INVALID_API_RESPONSE');
   result.push(...page);if(page.length<100)return result;
  }
 }
 function priceDraft(next,scope=endpoint){
  ready();
  if(capability.viewer){
   if(next!==undefined&&next.length)throw new NasApiError('WRITES_DISABLED',405);
   return [];
  }
  const key='diy-nas-price-draft:'+JSON.stringify([scope,identity]);
  try{
   if(next!==undefined){if(next.length)storage.setItem(key,JSON.stringify(next));else storage.removeItem(key);}
   const rows=JSON.parse(storage.getItem(key)||'[]');
   if(!Array.isArray(rows))throw Error('invalid');
   return rows;
  }catch{throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
 }
 function canMergePriceDraft({id,expected_version,fields}){
  const record=controllers.get(id)?.read();
  return Boolean(record&&!record.pending&&record.version===expected_version&&fields&&Object.keys(fields).length&&
   Object.entries(fields).every(([key,value])=>['price','skuId','spu','priceUpdatedAt','priceImportedAt'].includes(key)&&
    (equal(record.base[key],record.document[key])||equal(value,record.document[key]))));
 }
 function discardArchivedDrafts(changes){
  if(!changes.length)return;
  const archived=new Map(changes.map(({configuration_id,version})=>[configuration_id,version]));
  return after(each(archived,([id,version])=>lookup.discardArchived(id,version)),()=>{
   const oldPrices=priceDraft(),remaining=oldPrices.filter(({id,expected_version})=>
    !archived.has(id)||!versionNumber(expected_version)||BigInt(expected_version)>=BigInt(archived.get(id)));
   if(remaining.length!==oldPrices.length)priceDraft(remaining);
   // 服务端已确认移除，立即淘汰旧原文。下一次索引刷新也会清掉离线时移除的配置。
   if(detailCache)return detailCache.remove(cacheScope(),archived.keys()).catch(()=>{});
  });
 }
 // Agent 使用当前页面的部署和身份；跨店仍重新核对 NAS 授权，并使用各店原有草稿键。
 async function agentAccess(shop){
  const verified=await owned.me(),permissions=nasOperationsCapability(verified,shop);
  if(!permissions)throw new NasApiError('FORBIDDEN',403);
  const reader=shop===shopId?client:createClient({nativeRequest,shopId:shop});
  if(reader!==client)reader.bindIdentity(member.workspace_id,member.uid);
  const scope=catalogScope+':main'+(shop==='intel'?'':':'+shop);
  return {client:reader,assertWritable(){
   if(permissions.workspace_writes!==true||permissions.configuration_writes!==true)throw new NasApiError('WRITES_DISABLED',405);
  },async assertDrafts(ids){
   const draft=shop===shopId?lookup:createNasDraftController({client:reader,...draftOptions,endpointId:scope,shopId:shop});
   if(draft!==lookup)await draft.verify({preload:false});
   if([...await draft.draftsFresh(),...priceDraft(undefined,scope)].some(row=>ids.includes(row.id)))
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
  return after(updates,()=>{
   // 价格利润表有独立草稿，编号回执只推进相同基线的版本。
   const prices=priceDraft();let changed=false;
   for(const row of rows)for(const draft of prices)if(draft.id===row.configuration_id&&draft.expected_version===row.previous_version){draft.expected_version=row.version;changed=true;}
   if(changed)priceDraft(prices);
   return accepted;
  });
 }
 return {initialize,request,refreshDependencies,attach,applyPresentation,stage,pending,pendingState,conflict,submit,submitDraft,compare,useServer,drafts,sourceDraftStates,discardLocalDrafts,release,close,documentFor,acceptRenumber,
  loadSavedPriceDetails,loadPriceDetails,priceDetailReady(id){
   const ctrl=controllers.get(id),v=indexById.get(id)?.nasVersion;
   return !!(!closed&&editors.get(id)?.visible&&ctrl&&
    (ctrl.hasEdits()||versionNumber(v)&&ctrl.baseVersion()===v&&!newer(observedVersions.get(id),v)));
  },clearDetailCache:()=>{ready();return detailCache?.clear(cacheScope());},
  assertEditable:ids=>Promise.all(ids.map(id=>lookup.assertEditable(id))),
  maintenanceSnapshot,maintenanceDetail:id=>owned.detail(id),maintenanceDrafts:sourceSyncDraftIds,
  settleDrafts:()=>draftStorage?.settle()??Promise.resolve(),
  flushDrafts:()=>draftStorage?.flush()??Promise.resolve(),hasPendingDraftWrites:()=>!!draftStorage?.hasPendingWrites(),
  // 角标读取已确认 base，不能把飞行期间的新草稿当作保存回执。
  acceptedDocument:id=>dup(controllers.get(id)?.read()?.base??null),
  acceptedBaseRef:id=>controllers.get(id)?.baseRef()??null,
  acceptSourceVersions:(ids,versions)=>{ready();return each(ids,id=>after(controllers.get(id)?.acceptSourceVersions(versions),ok=>{if(!ok)throw new NasApiError('UNSAVED_DRAFT');}));},
  acceptObservedDependencies,
  agentAccess,agentIndexes,agentActor:()=>closed||!member?null:[member.workspace_id,member.uid],
  shop:()=>shopId,shops:()=>[...availableShops],isViewer:()=>capability?.viewer===true,
  serverVersion,serverDataTime,isCommitting:()=>client.isCommitting?.()===true,serverDisplayScope:()=>JSON.stringify([endpoint,identity]),
  deploymentId:()=>ready().deployment_id,
  editorAddons,configurationVersion:id=>controllers.get(id)?.baseVersion(),
  configurationChanges,draftBatchChanges,acceptBatchDrafts,checkLinkDrafts,archived,canMergePriceDraft,discardArchivedDrafts,checkImportImages:images=>call(()=>client.importPreview(images)),
  async readErp(kind,goodsIds=[],connection,targetShop=shopId,requireSyncSnapshot=false){
   return call(async()=>{
    // Agent 可针对另一家已授权店铺建源，原生桥按实际目标店与当前账号再验权。
    if(targetShop!==shopId)await agentAccess(targetShop);
    const r=await nativeRequest('/erp-read',{method:'POST',headers:{'Content-Type':'application/json','x-workbench-nas-owner':encodeURIComponent(identity)},
     body:JSON.stringify({kind,goodsIds,shopId:targetShop,...(connection?{connection}:{}),...(requireSyncSnapshot?{requireSyncSnapshot}:{})})});
    const data=await r.json();if(!r.ok||!data.ok)throw Object.assign(Error(data.error||'ERP 只读查询失败'),{code:data.error});
    return data;
   });
  },
  // 后台 ERP 提交核对服务端最新版本和成本名称，读取期间不接续本机草稿。
  async matchingBasis(){
   const [head,catalog]=await Promise.all([call(()=>client.workspaceIndex()),call(()=>client.workspaceCatalog())]);
   guard('INVALID_API_RESPONSE',Array.isArray(head?.summaries)&&catalog?.shopSettings?.[shopId]&&Array.isArray(catalog?.costSource));
   return {versions:new Map(head.summaries.filter(row=>!row.productDraft&&!row.emptyLinkDraft).map(row=>[row.id,row.nasVersion])),
    shopSettings:catalog.shopSettings,costs:catalog.costSource};
  },
  sourceReferenceSnapshot:()=>call(()=>client.sourceReferenceSnapshot()),
  costSyncSnapshot:()=>call(()=>client.costSyncSnapshot()),
  costVersion:id=>meta?.costVersions?.[id]??null,settingsVersion:()=>meta?.settingsVersion??null,
  pendingImageFreezes:(summaryOnly=false)=>dup(summaryOnly?
   (meta?.pendingImageFreezes??[]).map(({frozenConfigs,frozenAddons,...row})=>row):meta?.pendingImageFreezes??[]),
  salesReviewBasis:()=>({settingsVersion:meta?.settingsVersion??null,sourceDigest:meta?.sourceDigest??null}),
  salesPublish:owned.salesPublish,verifyCrossBatchReceipt:operationIds=>verifyCrossBatchReceipt(owned,operationIds,shopId),
  supportsAddonPacks:()=>meta?.addonPacksSupported===true,
  priceDraft,
  quotation:id=>call(()=>client.quotation(id)),activity:()=>call(()=>client.activity()),activityPage:query=>call(()=>client.activityPage(query)),
  memberUid:()=>member?.uid,purgeActivity:body=>call(()=>client.purgeActivity(body)),
  profit:(action,input)=>call(()=>client.profit(action,input)),
  sourceUsage:(sources,goods)=>call(()=>client.sourceUsage(sources,goods)),
  priceHistory:(action,input)=>call(()=>client.priceHistory(action,input)),
  queue:()=>{ready();return queue;},canPlan:()=>Boolean(capability?.workspace_writes===true),
  hasSharedSources:()=>capability?.shared_sources===true,
  sharedPreviewScope:()=>JSON.stringify([catalogScope,identity]),
  sharedPreviewSnapshot:async()=>Object.fromEntries(await Promise.all(availableShops.map(async shop=>{
   const reader=shop===shopId?client:createClient({nativeRequest,shopId:shop});
   if(reader!==client)reader.bindIdentity(member.workspace_id,member.uid);
   return [shop,await call(()=>reader.workspaceCatalog())];
  }))),
  catalog:()=>{ready();return catalogController;},canManage:()=>Boolean(capability?.catalog_writes===true),canUpload:()=>Boolean(capability?.image_upload===true),
  canWrite:()=>!closed&&Boolean(capability?.configuration_writes===true)};
}

export const nasErrorText=(error,configs=[])=>{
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
 const field=error?.details?.field;
 if(error?.code==='VALIDATION_FAILED'&&typeof field==='string'&&/^[A-Za-z][A-Za-z0-9._/]{0,119}$/.test(field))
  return '配置内容未通过校验（'+field+'）。';
 return ({
 ERP_WORKER_OUTDATED:'请将桌面工作台和 ERP 组件更新后，再重新读取 ERP 同步预览。',
 DRAFT_OTHER_WINDOW:'该配置正在另一窗口编辑，请先在原窗口保存，再刷新此窗口。',
 MEMBER_CHANGED:'账号已切换。请重新登录；原账号草稿仍保留在本机。',UNAUTHENTICATED:'请重新登录工作台账号，草稿仍保留。',
 FORBIDDEN:'此账号没有执行当前工作台操作的权限。',NAS_NOT_CONFIGURED:'请检查 NAS 工作区的可信 HTTPS 地址。',
 NAS_FEATURE_UNAVAILABLE:'此功能暂未接入 NAS 工作区。',WRITES_DISABLED:'当前 NAS 接口只读。',
 NAS_DEPLOYMENT_MISMATCH:'NAS 部署标识不匹配，请使用对应的独立工作台。原草稿仍保留。',
 VERSION_CONFLICT:'服务器版本已更新，草稿已保留。请比较服务器版本后再处理。',
 PROFIT_RESULT_STALE:'配置、成本或更新的检测结果已变化，请重新检测后重设基准。',
 NAS_PROFIT_NOT_INSTALLED:'服务器尚未启用利润检测历史。',
 NAS_PRICE_HISTORY_NOT_INSTALLED:'服务器尚未启用价格变化记录。',
 NAS_SOURCE_CREATION_NOT_INSTALLED:'NAS 尚未安装新建配件核算价迁移（033），请在安装后重试。',
 NAS_SALES_PENDING_IMAGE_NOT_INSTALLED:'NAS 尚未安装待同步图片迁移（038），请在安装后重试。',
 LINK_IN_DRAFT:'该链接仍在草稿区，请先移回链接区再同步至销售端。',
 CROSS_BATCH_UNCONFIRMED:'该链接还有批次未确认，请先核对原操作回执。',
 INVALID_SALES_HOLD:'找不到待同步配置所属的链接，请刷新后重试。',
 NAS_ERP_ADOPTION_NOT_INSTALLED:'服务器尚未启用从 ERP 新建输出源。',
 ERP_SOURCE_ARCHIVED:'本店同货号的输出源已归档，请先到输出源维护恢复。',
 DEPENDENCY_CONFLICT:'关联配件来源或成本已更新，草稿已保留。',SAVE_STATUS_UNKNOWN:'尚未确认服务器是否保存，请查询提交结果。',
 RECEIPT_NOT_FOUND:'暂未查到回执。请求可能仍在途中；可以稍后查询，或使用原编号重试。',
 NO_CHANGES:'当前配置没有需要提交的修改。',INVALID_DRAFT:'这份本机草稿无法按原版本提交，请保留后核对。',
 NOT_FOUND:'服务器上找不到这套配置或关联资料，草稿已保留。',PAYLOAD_TOO_LARGE:'这套配置超出服务端的提交大小上限，草稿已保留。',
 DRAFT_STORAGE_UNAVAILABLE:'本机草稿未能写入，请保留窗口并重试。',
 REQUEST_TIMEOUT:'连接 NAS 超时，本机草稿仍保留。',NETWORK_OR_RESPONSE_ERROR:'暂时无法连接 NAS，本机草稿仍保留。',
 QUOTATION_REVIEW_REQUIRED:'修改已有维护表报价的 SPU 或 SKU 前，请先重新核价。',
 INVALID_DEPENDENCY:'选择的配件来源不可用。',VALIDATION_FAILED:'请检查要保存的配置内容。',
 CATALOG_SHARED_READ_ONLY:'此资料为共享或其他店铺所有，当前账号只能查看。',
 SHARED_SOURCE_VALUE_REQUIRED:'该字段还没有三店共用值。请先维护共用值。',
 SHARED_SOURCE_EDITOR_REQUIRED:'请使用新版输出源维护窗口。',
 CATALOG_IN_USE:'资料仍被配置或模板引用，无法删除。',
 NAS_RETENTION_NOT_INSTALLED:'NAS 尚未安装回收站清理迁移（032），请在安装后重试。',
 NAS_ACTIVITY_NOT_INSTALLED:'NAS 尚未安装操作记录迁移（034），当前仅支持日期筛选和分页。',
 INVALID_CATALOG_STATE:'输出源停用状态已变化，请刷新列表后重试。',
 CATALOG_PENDING_RESOLVED:'原提交已确认，请查看最新资料后再提交这次更改。',
 INVALID_IMAGE:'图片无法解码，或超过支持的尺寸。',
 IMAGE_UPLOAD_DISABLED:'当前 NAS 服务没有开放图片上传。',
 ORIGINAL_IMAGE_REQUIRED:'要重试上传，请选择最初提交的同一张 PNG 或 JPG 原图。',
 UNSAVED_DRAFT:'操作范围含未保存的配置草稿。请先保存或放弃这些草稿。',
 CONFIG_DETAIL_REQUIRED:'配置详情尚未载入，请重新打开操作并预览。',
 ARCHIVE_SAVE_PENDING:'所选配置有未确认的保存请求，请先查询保存结果，再移入回收站。',
 SALES_PROJECTION_EMPTY:'移回后将没有可供销售的配置。请核对 SPU 和有效配置；如需整条下架，请使用“删除链接”。',
 NAS_SALES_FREEZE_NOT_INSTALLED:'服务器尚未完成销售冻结快照迁移，请更新 NAS 后重试。',
 LINK_ZONE_UNAVAILABLE:'当前 NAS 尚未支持销售冻结快照，请更新服务并刷新工作台后再移动链接。',
 LINK_ZONE_REQUIRED:'链接区域需要通过整条链接的移动菜单修改，请刷新后重新操作。',
 LINK_DELETE_REQUIRED:'这条链接仍保留销售快照。要撤下整条链接，请使用链接菜单中的“删除链接”。',
 PRODUCT_MEMBERS_CHANGED:'商品链接的配置范围已变化，请刷新后重新核对。',
 WORKSPACE_PLAN_PENDING:'先处理上一项 NAS 批量操作，再建立新计划。',
 PLAN_ITEM_TOO_LARGE:'存在单项数据超过 1 MiB 的安全提交上限，请缩小该项后重试。',
 GROUP_PLAN_TOO_LARGE:'商品链接超出单笔原子变更上限，请缩小操作范围。',
 SKU_ALREADY_USED:'同一 SPU 下该 SKU 已有在用配置，请核对准确对应关系。',
 QUOTATION_NOT_AVAILABLE:'未确认维护表到手价，或缺少准确的 SPU/SKU。未发布给销售。',
 QUOTATION_IDENTITY_MISMATCH:'维护表行的 SPU / SKU 和当前配置不一致。',
 })[error?.code]||error?.message||'操作未完成。';
};
