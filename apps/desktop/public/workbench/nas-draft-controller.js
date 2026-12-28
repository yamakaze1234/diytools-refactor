/** NAS 试验入口草稿：按服务和成员隔离，保留服务器版本、提交编号和完整原提交正文。 */
import {NasApiError,nasWorkbenchCapability,receiptNotFound,receiptLookupError,originalVersionRejected} from './nas-api-client.js';
import {effectiveNasAddons} from './addon-data.js';
import {applyNasRenumber} from './nas-renumber-receipt.js';
import {collectActualGoodsIds} from './sidebar-search.js';
const clone=value=>structuredClone(value);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const knownRejection=new Set(['VALIDATION_FAILED','VERSION_CONFLICT','DEPENDENCY_CONFLICT','INVALID_DEPENDENCY',
 'OPERATION_REUSED','NOT_FOUND','CONFIGURATION_EXISTS','INVALID_CONFIGURATION_STATE','QUOTATION_REVIEW_REQUIRED','SKU_ALREADY_USED',
 'FORBIDDEN','UNAUTHENTICATED','WRITES_DISABLED','INVALID_REQUEST','INVALID_CONTENT_TYPE','PAYLOAD_TOO_LARGE']);
/** 补齐此前编辑产生的空行编号。对重复编号优先保留原来所属槽位的行。 */
export function ensureNasPartLineIds(document,base){
 for(const key of ['parts','actualParts']){
  if(!Array.isArray(document[key]))continue;
  const originalSlots=new Map((base?.[key]||[]).map(part=>[part.lineId,part.slot]));
  const owners=new Map();
  for(const part of document[key]){
   if(part.lineId&&(!owners.has(part.lineId)||owners.get(part.lineId).slot!==originalSlots.get(part.lineId)&&part.slot===originalSlots.get(part.lineId)))
    owners.set(part.lineId,part);
  }
  for(const part of document[key]){
   if(!part.lineId||owners.get(part.lineId)!==part)part.lineId=crypto.randomUUID();
  }
 }
 return document;
}
export const dependencyParts=document=>{
 const parts=[...document.parts,...document.actualParts];
 const add=addon=>{
  for(const item of [addon,...(addon?.items||[]),...(addon?.choices||[])])if(typeof item?.goodsId==='string'&&item.goodsId)
   parts.push({goodsId:item.goodsId});
  for(const child of (addon?.variants||[]))if(child&&typeof child==='object')add(child);
 };
 for(const addon of document.addons)add(addon);
 for(const addon of document.addons)if(addon.followPolicy==='follow'&&addon.sourceId)parts.push({sourceId:addon.sourceId});
 return parts;
};
/** 已见依赖版本保留；只读取新引用，避免准备批处理时把已过时的版本换成新版本。 */
export async function nasDependencies(client,document,prior={sources:{},costs:{}},memo=new Map(),alignDraftCosts=null,snapshot=null){
 const result=snapshot?{sources:{},costs:{}}:clone(prior),parts=dependencyParts(document);
 // 跟随组的商品由来源实时展开，必须与服务端核算使用相同规则；404 来源交由保存接口判断是否有效。
 const resource=(type,id)=>{
  const key=JSON.stringify([type,id]);
  if(!memo.has(key))memo.set(key,client.resource(type,id).catch(error=>{
   if(error.status===404)return null;
   throw error;
  }));
  return memo.get(key);
 };
 const sources=new Map();
 const following=[...document.addons.filter(addon=>addon.followPolicy==='follow').map(addon=>addon.sourceId),
  ...document.parts.filter(part=>part.sourceFollow?.upgrade?.mode==='follow'&&part.sourceFollow.upgrade.structured===true).map(part=>part.sourceId)];
 for(const id of new Set(following.filter(Boolean))){
  const source=snapshot?.sourceRows?snapshot.sourceRows.get(id):(await resource('sources',id))?.document;
  if(source)sources.set(id,source);
 }
 parts.push(...dependencyParts({parts:[],actualParts:[],addons:effectiveNasAddons(document.addons,sources,document.parts).filter(row=>row.available).map(row=>row.addon)}));
 for(const [type,field] of [['sources','sourceId'],['costs','goodsId']]){
  const known=result[type];
  for(const id of new Set(parts.map(x=>x[field]).filter(Boolean)))if(!Object.hasOwn(known,id)){
   // 库存批次只提交本次核对的版本。目录里尚无成本时留空，由服务端拦截随后新增的成本。
   const version=snapshot?(Object.hasOwn(snapshot[type],id)?snapshot[type][id]:null):(await resource(type,id))?.version;
   // 原配件的归档来源可由详情提供权威版本；新选的无效来源仍交给服务端明确拒绝。
   if(!version&&type==='sources')throw new NasApiError('INVALID_DEPENDENCY',400,{field:'sources.sourceId'});
   if(version)Object.defineProperty(known,id,{value:version,writable:true,enumerable:true,configurable:true});
  }
 }
 // 新提交及明确冲突后重建的提交，共用同一批依赖版本与成本读取结果。
 if(alignDraftCosts)await alignDraftCosts(document,result.costs,id=>resource('costs',id));
 return result;
}

export function createNasDraftController({client,storage,draftStorage=null,editorWindow=null,endpointId,shopId='intel',uuid=()=>crypto.randomUUID(),onStorageError=null,alignDraftCosts=null}){
 let owner=null,key=null,record=null,configurationId=null,remote=null,working=false,foreign=false,viewer=false;
 const read=()=>record?clone(record):null;
 // 价格表仅按引用读取已保存基线，调用方不得修改这份对象。
 const baseRef=()=>record?.base??null;
 // 链接列表只需版本号，避免渲染时复制全部配件和设计正文。
 const baseVersion=()=>record?.version;
 const hasEdits=()=>working||!!record?.pending||!!record&&record.base!==record.document&&!same(record.document,record.base);
 let serialized=null;
 const summaries=new Map();
 const isForeign=value=>Boolean(editorWindow&&value?.editorWindow&&value.editorWindow!==editorWindow);
 const assertOwned=()=>{if(foreign)throw new NasApiError('DRAFT_OTHER_WINDOW',409,{configuration_id:configurationId});};
 async function assertEditable(id){
  if(viewer)throw new NasApiError('WRITES_DISABLED',405);
  if(!editorWindow||!draftStorage)return;
  const text=await draftStorage.getFresh(prefix()+JSON.stringify(id));
  if(isForeign(JSON.parse(text||'null')))throw new NasApiError('DRAFT_OTHER_WINDOW',409,{configuration_id:id});
 }
 const persist=(value,immediate=false)=>{
  if(viewer)throw new NasApiError('WRITES_DISABLED',405);
  assertOwned();
  if(value&&editorWindow)value={...value,editorWindow};

  if(!key)throw new NasApiError('UNAUTHENTICATED',401);
  const text=value?JSON.stringify(value):null;
  if(draftStorage){
   const id=configurationId;
   const options={expected:serialized,...(editorWindow?{conflictCode:'DRAFT_OTHER_WINDOW'}:{}),notify:(_,error)=>onStorageError?.(id,error)};
   if(immediate){
    const task=value?draftStorage.setNow(key,text,options):draftStorage.removeNow(key,options);
    return task.then(()=>{record=value;serialized=text;});
   }
   if(value)draftStorage.enqueueSet(key,text,options);else draftStorage.enqueueRemove(key,options);
   serialized=text;
  }else try{if(value)storage.setItem(key,text);else storage.removeItem(key);serialized=text;}
  catch{throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
  record=value;
 };
 function bindMember(me){
  const capability=nasWorkbenchCapability(me,shopId);
  if(!capability)
   throw new NasApiError('FORBIDDEN',403);
  const next=JSON.stringify([endpointId,me.workspace_id,me.uid]);
  if(owner&&owner!==next)throw new NasApiError('MEMBER_CHANGED',403);
  owner=next;viewer=capability.viewer===true;client.bindIdentity?.(me.workspace_id,me.uid);
  // 旧顶层写能力仅表示英特尔；保存与原回执重试必须使用本店的最新授权。
  return {...me,configuration_writes:capability.configuration_writes===true};
 }
 async function verify({preload=true,verified=null}={}){
  const result=bindMember(verified??await client.me());
  if(preload&&!viewer&&draftStorage){await draftStorage.migrateLegacy(prefix());await draftStorage.loadPrefix(prefix());}
  return result;
 }
 function useText(id,text){
  const saved=JSON.parse(text||'null');
  key=prefix()+JSON.stringify(id);configurationId=id;serialized=text??null;remote=null;
  foreign=isForeign(saved);
  record=!foreign&&saved&&saved.id===id&&saved.document?.id===id&&saved.document?.shopId===shopId&&saved.format===1?saved:null;
 }
 // 预检读取当前窗口见过的原文。不能用另一窗口刚写入的正文代替用户选择的草稿。
 function cachedDraft(id){
  const name=prefix()+JSON.stringify(id);
  const text=draftStorage?draftStorage.getCached(name):storage.getItem(name);
  const value=JSON.parse(text??'null');
  if(isForeign(value))throw new NasApiError('DRAFT_OTHER_WINDOW',409,{configuration_id:id});
  if(value?.format!==1||value.id!==id||value.document?.id!==id||value.document.shopId!==shopId)return null;
  return value;
 }
 function draftText(id){
  const name=prefix()+JSON.stringify(id);
  return draftStorage?draftStorage.getFresh(name):storage.getItem(name);
 }
 async function useKey(id){
  try{
   useText(id,await draftText(id));
  }catch(error){throw error instanceof NasApiError?error:new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
 }
 const prefix=()=>'diy-nas-draft:'+owner+':';
 // 批次只扫描一次帐号草稿。保留原字节作持久化 CAS，另一窗口随后修改会在写盘时被发现。
 async function snapshotDrafts(){
  if(!owner)throw new NasApiError('UNAUTHENTICATED',401);
  // 浏览账号加载保存版详情时，批次不打开草稿存储，也不识别另一窗的编辑锁。
  if(viewer)return ()=>null;
  const p=prefix(),entries=draftStorage?await draftStorage.listFresh(p):new Map();
  if(!draftStorage)for(let i=0;i<storage.length;i++){
   const name=storage.key(i);
   if(name?.startsWith(p))entries.set(name,storage.getItem(name));
  }
  return id=>{
   const name=p+JSON.stringify(id);
   // 空项免去逐套事务；已知草稿或刚在本窗出现的草稿取最新原文并更新同步镜像。
   if(draftStorage)return entries.has(name)||draftStorage.getCached(name)!=null?draftStorage.getFresh(name):null;
   return entries.has(name)?storage.getItem(name)??null:null;
  };
 }
 function openVerified(id,member,text,detail){
  if(working)throw new NasApiError('SAVE_IN_PROGRESS');
  bindMember(member);
  try{useText(id,viewer?null:text);}catch{throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
  if(detail){
   if(detail.document?.shopId!==shopId||detail.document.id!==id)throw new NasApiError('INVALID_API_RESPONSE');
   remote=detail;
   if(!record)record={format:1,id,version:detail.version,dependencies:detail.dependencies,base:detail.document,document:detail.document,pending:null};
  }
  return {record,remote};
 }
 // 两种存储返回相同的草稿摘要，链接名称采用草稿内的实际文案。
 function draftSummary(value){
  if(value?.format!==1||value.id!==value.document?.id||value.document?.shopId!==shopId)return null;
  return {id:value.id,name:value.document.name,product:value.document.product,version:value.version,
   actualGoodsIds:collectActualGoodsIds(value.document),pending:!!value.pending,...(isForeign(value)?{foreign:true}:{})};
 }
 function listEntries(entries,memo){
  const result=[];
  for(const [key,text] of entries){
   let entry=memo?.get(key);
   if(entry?.text!==text){
    const summary=draftSummary(JSON.parse(text));
    entry={text,summary};memo?.set(key,entry);
   }
   if(entry.summary)result.push({...entry.summary});
  }
  if(memo)for(const key of memo.keys())if(!entries.has(key))memo.delete(key);
  return result;
 }
 async function draftsFresh(){
  if(!draftStorage)return drafts();
  if(!owner)await verify({preload:false});
  if(viewer)return [];
  return listEntries(await draftStorage.listFresh(prefix()));
 }
 function drafts(){
  if(!owner||viewer)return [];
  const result=[];
  try{
   if(draftStorage)return listEntries(draftStorage.listCached(prefix()),summaries);
   for(let i=0;i<storage.length;i++){
    const name=storage.key(i);
    if(!name?.startsWith(prefix()))continue;
    const summary=draftSummary(JSON.parse(storage.getItem(name)));
    if(summary)result.push(summary);
   }
  }catch{throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
  return result;
 }
 // 回收站确认后，仅清本账号、本店且早于归档版本的草稿。保留待查回执及恢复后新建的草稿。
 function discardLocalDrafts(ids){
  if(viewer)throw new NasApiError('WRITES_DISABLED',405);
  // 仅供已明确确认放弃草稿的缓存清理使用；先整批检查，未知提交绝不丢弃。
  if(!owner||working)throw new NasApiError('SAVE_IN_PROGRESS');
  const targets=[...new Set(ids)].map(id=>({id,key:prefix()+JSON.stringify(id)}));
  if(draftStorage)return draftStorage.discardBatch(targets,(text,{id})=>{
   const value=JSON.parse(text);
   if(isForeign(value))throw new NasApiError('DRAFT_OTHER_WINDOW',409,{configuration_id:id});
   if(value&&(value.format!==1||value.id!==id||value.document?.id!==id||value.document?.shopId!==shopId||value.pending))throw new NasApiError('SAVE_STATUS_UNKNOWN');
   return true;
  }).then(()=>{if(ids.includes(configurationId)){record=null;remote=null;serialized=null;}});
  try{
   const saved=targets.map(row=>({...row,value:JSON.parse(storage.getItem(row.key)||'null')}));
   if(saved.some(row=>row.value&&(row.value.id!==row.id||row.value.document?.id!==row.id||row.value.document?.shopId!==shopId||row.value.pending)))throw new NasApiError('SAVE_STATUS_UNKNOWN');
   for(const row of saved)storage.removeItem(row.key);
   if(ids.includes(configurationId)){record=null;remote=null;}
  }catch(error){if(error instanceof NasApiError)throw error;throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
 }
 function discardArchived(id,archivedVersion){
  if(!owner||viewer)return;
  const name=prefix()+JSON.stringify(id);
  const older=text=>{
   const saved=JSON.parse(text);
   return !isForeign(saved)&&saved?.format===1&&saved.id===id&&saved.document?.id===id&&saved.document.shopId===shopId&&
    !saved.pending&&/^[1-9]\d{0,18}$/.test(saved.version)&&BigInt(saved.version)<BigInt(archivedVersion);
  };
  if(draftStorage)return draftStorage.discardIf(name,older);
  try{
   if(older(storage.getItem(name)))storage.removeItem(name);
  }catch{throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
 }
 async function open(id,{archived=false}={}){
  if(working)throw new NasApiError('SAVE_IN_PROGRESS');
  await verify();
  if(viewer)useText(id,null);
  else await useKey(id);
  try{
   const detail=await client.detail(id,{archived});
   if(detail?.document?.shopId!==shopId||detail?.document?.id!==id)throw new NasApiError('INVALID_API_RESPONSE');
   remote=detail;
   if(!record)record={format:1,id,version:remote.version,dependencies:remote.dependencies,base:remote.document,document:remote.document,pending:null};
  }catch(error){if(!record)throw error;}
  return {record:read(),remote:remote?clone(remote):null};
 }
 // 保存未打开的持久草稿只取该账号的本机原版本，不以远端详情覆盖草稿。
 async function resume(id){
  if(working)throw new NasApiError('SAVE_IN_PROGRESS');
  if(!owner)await verify();
  if(viewer)throw new NasApiError('WRITES_DISABLED',405);
  if(draftStorage||configurationId!==id||!record)await useKey(id);
  assertOwned();return read();
 }
 async function create(document){
  if(document?.shopId!==shopId)throw new NasApiError('INVALID_DRAFT');
  await verify();
  if(viewer)throw new NasApiError('WRITES_DISABLED',405);
  await useKey(document.id);
  if(record)throw new NasApiError('DRAFT_ALREADY_EXISTS');
  await persist({format:1,id:document.id,version:null,base:null,dependencies:{sources:{},costs:{}},document:clone(document),pending:null},true);
  return read();
 }
 function edit(document,profitReview=undefined){
  if(viewer)throw new NasApiError('WRITES_DISABLED',405);
  assertOwned();
  if(!record||record.pending||working||document?.id!==configurationId||document?.shopId!==shopId)throw new NasApiError('INVALID_DRAFT');
  const next={...record,document:clone(document)};
  // 继续编辑其他字段时保留定价依据；手工改价或改分期和尾数时采用新的手工值。
  if(profitReview)next.profitReview=clone(profitReview);
  else if(profitReview===null||['price','installment','overviewPrice99'].some(key=>!same(document[key],record.document[key])))delete next.profitReview;
  if(next.version&&same(next.base,next.document)){persist(null);record=next;}
  else persist(next);
  return read();
 }
 async function compare(){
  await verify();
  if(!record||!record.version)throw new NasApiError('INVALID_DRAFT');
  const detail=await client.detail(record.id,{archived:remote?.archived===true});
  if(detail?.document?.shopId!==shopId||detail?.document?.id!==record.id)throw new NasApiError('INVALID_API_RESPONSE');
  remote=detail;
  return {base:clone(record.base),remote:clone(remote),draft:clone(record.document)};
 }
 function abandonForRemote({immediate=false}={}){
  if(working||record?.pending||!remote)throw new NasApiError('INVALID_DRAFT');
  const next={format:1,id:record.id,version:remote.version,dependencies:remote.dependencies,base:remote.document,document:remote.document,pending:null};
  const saved=persist(null,immediate);
  const accept=()=>{record=next;return read();};
  return saved?.then?saved.then(accept):accept();
 }
 async function finish(receipt){
  if(receipt?.configuration_id!==record?.id||receipt?.shop_id!==shopId||
   receipt?.operation_id!==record?.pending?.body.operation_id||
   typeof receipt.version!=='string'||!/^[1-9]\d{0,18}$/.test(receipt.version)||
   receipt.archived!==(record.pending.action==='archive'))
   throw new NasApiError('SAVE_STATUS_UNKNOWN');
  // 已确认回执后先落本机检查点；详情回读中断也不能把已提交误判为未保存。
  const submitted=record.pending.body.document||record.document;
  const next={...record,version:receipt.version,dependencies:record.pending.body.dependencies||record.dependencies,base:submitted,document:submitted,pending:null};
  delete next.profitReview;
  await persist(null,true);record=next;
  return receipt;
 }
 async function submitPending(replay=false){
  const pending=record.pending;
  let receipt;
  try{receipt=await client.save(pending.action,record.id,pending.body);}
  catch(error){
   if(replay?originalVersionRejected(error):knownRejection.has(error.code)&&error.status>=400&&error.status<500)
    await persist({...record,pending:null},true);
   throw error;
  }
  return finish(receipt);
 }
 async function save(action=record?.version?'replace':'create',onRequest=null){
  assertOwned();
  if(working||!record||record.pending)throw new NasApiError('SAVE_IN_PROGRESS');
  if(['archive','restore'].includes(action)&&!same(record.base,record.document))throw new NasApiError('UNSAVED_DRAFT');
  working=true;
  try{
   const member=await verify();
   if(!member.configuration_writes)throw new NasApiError('WRITES_DISABLED',405);
   if(action==='replace'&&same(record.base,record.document))throw new NasApiError('NO_CHANGES');
   const body={operation_id:uuid(),...(record.version?{expected_version:record.version}:{})};
   const original=['create','replace'].includes(action)?ensureNasPartLineIds(clone(record.document),record.base):null;
   // 普通保存只提交配置。已有待查操作保留原请求，批量任务另走原有销售挂起流程。
   async function prepareDocument(dependencies){
    // 只补新请求的正文。已经提交或待查回执的原请求保持原字节。
    body.document=clone(original);
    const align=alignDraftCosts?(doc,versions,readCost)=>alignDraftCosts(doc,versions,readCost,record.profitReview):null;
    body.dependencies=await nasDependencies(client,body.document,dependencies,new Map(),align);
   }
   async function freshDependencies(){
    const detail=await client.detail(record.id,{archived:remote?.archived===true});
    if(detail?.document?.id!==record.id||detail.document.shopId!==shopId)throw new NasApiError('INVALID_API_RESPONSE');
    if(detail.version!==record.version)throw new NasApiError('VERSION_CONFLICT',409,{current_version:detail.version});
    return detail.dependencies;
   }
   if(original)await prepareDocument(record.profitReview&&action==='replace'?await freshDependencies():record.dependencies);
   for(let refreshed=0;;refreshed++){
    await persist({...record,pending:{action,body:clone(body)}},true);
    try{
     // 只把最终发送的原请求交给本窗口，依赖冲突重新组装时同步更换操作号。
     onRequest?.(clone(body),clone(record.base));
     const result=await submitPending();
     return refreshed?{...result,dependenciesRefreshed:true}:result;
    }catch(error){
     // 仅重建明确拒绝且已清除 pending 的请求；未知回执和 retry() 永远保留原编号、原正文。
     if(error.code!=='DEPENDENCY_CONFLICT'||error.status!==409||record.pending||refreshed>=2||
        !['create','replace'].includes(action))throw error;
     let freshBase={sources:{},costs:{}};
     if(action==='replace'){
      if(typeof record.version!=='string'||!/^[1-9]\d{0,18}$/.test(record.version))throw error;
      // 不推进配置基线；同一套配置被别人保存时必须转回人工处理。
      freshBase=await freshDependencies();
     }else if(record.version!==null)throw error;
     await prepareDocument(freshBase);
     await persist({...record,dependencies:clone(body.dependencies)},true);
     body.operation_id=uuid();
    }
   }
  }finally{working=false;}
 }
 async function receipt(){
  if(working||!record?.pending)throw new NasApiError('INVALID_DRAFT');
  working=true;
  try{await verify();return await finish(await client.receipt(record.pending.body.operation_id).catch(error=>{throw receiptLookupError(error);}));}
  finally{working=false;}
 }
 async function retry(){
  assertOwned();
  if(working||!record?.pending)throw new NasApiError('INVALID_DRAFT');
  working=true;
  try{
   await verify();
   const original=record.pending;
   let found;
   try{found=await client.receipt(original.body.operation_id);}
   catch(error){
    // 仅明确无回执才可重放。身份切换、原草稿改变或回执本机登记失败均不重发。
    if(!receiptNotFound(error))throw error;
    const member=await verify();
    if(record.pending!==original||await draftText(record.id)!==serialized)
     throw new NasApiError('DRAFT_OTHER_WINDOW');
    if(!member.configuration_writes)throw new NasApiError('WRITES_DISABLED',405);
    return await submitPending(true);
   }
   return await finish(found);
  }finally{working=false;}
 }
 // 编号事务只推进名称基线，价格、数量和其它本机编辑继续保留。
 function persistConfirmedMetadata(name,before,next){
  if(draftStorage){
   // 干净的已打开配置可以没有磁盘记录；只允许接续当前窗口实际见过的版本。
   const expected=name===key?serialized:draftStorage.getCached(name);
   const value=same(next.base,next.document)?null:JSON.stringify(next);
   working=true;
   return draftStorage.compareAndSet(name,expected,value).then(matched=>{
    if(!matched)throw new NasApiError('UNSAVED_DRAFT',409);
    if(name===key)serialized=value;
   }).finally(()=>{working=false;});
  }
  try{
   const saved=JSON.parse(storage.getItem(name)||'null');
   // 其它窗口可能已经保存新的草稿或未知请求，只更新仍与当前基线一致的持久记录。
   if(saved&&same(saved,before)){
    if(same(next.base,next.document))storage.removeItem(name);else storage.setItem(name,JSON.stringify(next));
   }
  }catch{throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
 }
 function acceptRenumber(row){
  if(!owner||working)return false;
  const loaded=record?.id===row.configuration_id,name=prefix()+JSON.stringify(row.configuration_id);
  let saved=loaded?record:null;
  if(!loaded)try{saved=JSON.parse((draftStorage?draftStorage.getCached(name):storage.getItem(name))||'null');}catch{throw new NasApiError('DRAFT_STORAGE_UNAVAILABLE');}
  if(foreign&&loaded||isForeign(saved)||!saved||saved.format!==1||saved.id!==row.configuration_id||saved.document?.id!==saved.id||saved.document.shopId!==shopId||
     saved.pending||saved.version!==row.previous_version||saved.base?.name!==row.before)return false;
  // 干净记录的 base 与 document 可能共用同一对象；分别生成基线和可编辑快照。
  const next={...saved,version:row.version,base:clone(saved.base),document:clone(saved.document)};
  applyNasRenumber(next.base,row,false);
  applyNasRenumber(next.document,row);
  // 重开后尚未载入的草稿也接续确认版本，不读取远端来覆盖本机输入。
  const accept=()=>{
   if(loaded)record=next;
   if(loaded&&remote?.version===row.previous_version){
    const document=clone(remote.document);applyNasRenumber(document,row,false);
    remote={...remote,version:row.version,document};
   }
   return true;
  };
  const commit=persistConfirmedMetadata(name,saved,next);
  return commit?commit.then(accept):accept();
 }
 // 批量回执仅消费与提交时内容完全一致的持久草稿，其他窗口的新改动继续保留。
 async function acceptBatchDraft(change,original,confirmed=null){
  if(!owner||viewer)return;
  const name=prefix()+JSON.stringify(change.id);
  const matches=text=>{
   const value=JSON.parse(text||'null');
   return !!value&&!isForeign(value)&&!value.pending&&value.version===change.expected_version&&same(value.document,original);
  };
  // 内存里已有新编辑时即使落盘还没完成，也不能删掉它的存储基线。
  if(key===name&&(working||!matches(serialized)))return false;
  const before=record;
  if(draftStorage){
   if(!await draftStorage.discardIf(name,matches))return false;
  }else{
   if(!matches(storage.getItem(name)))return false;
   storage.removeItem(name);
  }
  // 只有持久层和本窗口仍为送出时的同一份草稿，才接续原提交正文和版本。
  if(!confirmed||key!==name||working||record!==before||!matches(serialized))return false;
  const document=clone(change.document);
  serialized=null;
  remote={document,version:confirmed.version,dependencies:clone(change.dependencies)};
  record={format:1,id:change.id,...remote,base:document,pending:null};
  return true;
 }
 // 明确同步输出源时只接续本次预览核实的来源依赖；配置版本、其它成本和本机输入保持原样。
 function acceptSourceVersions(versions){
  if(!record||record.pending||working)return false;
  if(Object.values(versions).some(value=>typeof value!=='string'||!/^[1-9]\d{0,18}$/.test(value)))throw new NasApiError('INVALID_API_RESPONSE');
  const next=clone(record);
  for(const [id,version] of Object.entries(versions))if(Object.hasOwn(next.dependencies.sources,id))next.dependencies.sources[id]=version;
  const accept=()=>{record=next;return true;};
  const commit=persistConfirmedMetadata(key,record,next);
  return commit?commit.then(accept):accept();
 }
 /** 本次来源保存后的已读投影只接续干净配置；草稿和未知请求仍保持原依赖。 */
 function acceptObservedDependencies(versions){
  if(!record||record.pending||working||record.base!==record.document&&!same(record.base,record.document))return false;
  const dependencies=clone(record.dependencies);
  for(const kind of ['sources','costs']){
   const observed=versions[kind]??{};
   for(const id of Object.keys(dependencies[kind]))if(Object.hasOwn(observed,id))dependencies[kind][id]=observed[id];
  }
  // 只替换当前窗口的依赖映射，保留配置原文和其他窗口的持久草稿。
  record={...record,dependencies};return true;
 }
 return {pendingState:()=>record?!!record.pending:null,verify,open,openVerified,assertEditable,draftText,cachedDraft,snapshotDrafts,resume,create,edit,compare,abandonForRemote,save,receipt,retry,read,baseRef,baseVersion,hasEdits,drafts,draftsFresh,flush:()=>draftStorage?.flush()??Promise.resolve(),isWorking:()=>working,needsRetry:()=>!!draftStorage?.hasFailure(key),discardArchived,discardLocalDrafts,acceptRenumber,acceptSourceVersions,acceptObservedDependencies,acceptBatchDraft};
}
