import {nasVersionNumber} from './nas-detail-cache.js';
import {isLegacyTemplateConfig} from './template-library.js';
import {captureBatchBasis,linkSavedBatch} from './detail-replace-batch-link.js';
import {transferMap} from './detail-map-transfer.js';
import {layout} from './detail-map-layout.js';
import {bridgeLookup,bridgeDecision,TEMPLATE_ONLY_REASON,buildDoudianEditUrl,createPendingReviewStore,extractNasVersion,formatDetailLabError,formatUpdatedMeta,NAS_META_KEYS,parseDetailLabError,mergeRelocationChanges,products,stripNasMeta,validate,validatePreset,autoSkippedConfigIds,activeConfigs,activeCounts,activeVersionCounts,activeVersionRuns,bandsFromCounts,bandsSpan,bandsTotal,defaultLayoutBands,gapOffsetsFromLayoutBands,hasInterleavedVersionRuns,isLayoutBandsInput,layoutBandsFromGapOffsets,layoutBandsOf,normalizeLayoutBands,orderedActiveConfigs,plan,applyManualBindings,inspectDetailShift,retainedCaptureBindings,bindingDiff,rebindRequired,imageKey,externalId,targetId,detailChanged,requiresReview,ownerOf} from './detail-map-model.js';
import {automaticShiftDraft,shiftSessionIssue,AUTO_LINK_BATCH_EDIT_TASKS,buildFrozenLinkPlan,computeRecordVersion,replaceImageKey,restoreSlotOwners} from './detail-replace-model.js';
import {withRelocateReader} from './detail-relocate-reader.js';
import {createReplaceTaskController} from './detail-replace-ui.js';
import {nasErrorText} from './nas-main-workspace.js';

const UNSUPPORTED_READ_MANY_RE=/不支持|未知|意外请求|unknown|invalid\s+action/i;

const formatLegacyError=e=>{
 if(!e)return '操作未完成，请稍后重试。';
 if(typeof e==='string'){
  const trimmed=e.trim();
  return /^[A-Z][A-Z0-9_]+$/.test(trimmed)?nasErrorText(trimmed):trimmed;
 }
 const hasNasCode=Boolean(e?.code&&typeof e.code==='string'&&/^[A-Z][A-Z0-9_]+$/.test(e.code));
 const literal=typeof e?.message==='string'?e.message.trim().replace(/^Error:\s*/,''):'';
 if(hasNasCode||/^[A-Z][A-Z0-9_]+$/.test(literal))return nasErrorText(e);
 return e?.message||String(e);
};
const formatReadableError=e=>formatDetailLabError(e,formatLegacyError);
// 合并 NAS 回执的元信息（nasVersion/version/updatedByName/updatedAt/previousSnapshot），确保缓存与界面同步刷新。
const mergeNasRecordMeta=(primary,fallback)=>{
 if(!primary||typeof primary!=='object')return primary;
 if(!fallback||typeof fallback!=='object')return primary;
 const merged={...primary};
 for(const key of NAS_META_KEYS){
  if(merged[key]===undefined&&fallback[key]!==undefined)merged[key]=fallback[key];
 }
 return merged;
};

const node=(tag,text,cls='')=>Object.assign(document.createElement(tag),{textContent:text,className:cls});
// 规范化 JSON 序列化：严格保持 JSON.stringify 语义（支持 toJSON、数组空值映射为 null、跳过对象 undefined/函数/Symbol 键），
// 仅按字典序归一对象键序，避免 PostgreSQL jsonb 重排键序导致回读一致性校验与 manualBindings 变更判定误报。
export function canonicalJson(v,key=''){
 if(v&&typeof v==='object'&&typeof v.toJSON==='function')v=v.toJSON(key);
 if(v===null||typeof v!=='object'||v instanceof Number||v instanceof String||v instanceof Boolean)return JSON.stringify(v);
 if(Array.isArray(v)){
  const parts=[];
  for(let i=0;i<v.length;i++){
   const serialized=canonicalJson(v[i],String(i));
   parts.push(serialized===undefined?'null':serialized);
  }
  return '['+parts.join(',')+']';
 }
 const parts=[];
 for(const k of Object.keys(v).sort()){
  const serialized=canonicalJson(v[k],k);
  if(serialized!==undefined)parts.push(JSON.stringify(k)+':'+serialized);
 }
 return '{'+parts.join(',')+'}';
}
const equal=(a,b)=>canonicalJson(a)===canonicalJson(b);
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const readerBusy='请先完成当前读取或手动关闭原窗口';
const replaceBusyMessage='后台自动换图正在使用抖店浏览器，请等待完成或先暂停换图后再采集（浏览器油猴脚本定位不受影响）';
const batchEnded='后台批次已结束，请重新开启';
const publishAction='打开抖店商品管理去新建/发布';
const configName=c=>c.name||c.shortName||c.id;
// 与工作台「配置总览」对齐的完整可读简称：优先使用包含原名的维护表简称，避免出现无意义的假序号前缀。
const configDisplayLabel=(c,includeVersion=false)=>{
 const name=(c?.name||'').trim();
 const short=(c?.shortName||'').trim();
 const ver=(c?.version||'').trim();
 let text='';
 if(short&&(!name||short.includes(name)))text=short;
 else if(short&&name)text=`${name}（${short}）`;
 else text=name||c?.id||'';
 if(includeVersion&&ver&&!text.includes(ver))text=`${text} · ${ver}`;
 return text;
};
const versionGroupTitle=(version,index,total)=>{
 const label=(version||'').trim()||'未分版';
 if(total<=1)return label;
 const prefix=index===0?'一版':index===1?'二版':`第${index+1}版`;
 return label===prefix?label:`${prefix} · ${label}`;
};
const compactSpu=spu=>spu.length>10?spu.slice(0,4)+'…'+spu.slice(-4):spu;
const imageRange=(start,countsOrBands)=>{
 if(!Number.isSafeInteger(start)||start<=0)return '';
 try{
  const bands=isLayoutBandsInput(countsOrBands)?normalizeLayoutBands(countsOrBands):bandsFromCounts(countsOrBands);
  const span=bandsSpan(bands);
  return span>0?'#'+start+'–#'+(start+span-1):'';
 }catch{return '';}
};
const timing=value=>value?.timing?.totalMs>0?' · '+Math.round(value.timing.totalMs)+'ms':'';
const sessionCopy={
 'signed-out':{title:'请先登录当前店铺抖店账号',action:'去登录抖店',pill:'去登录抖店'},
 expired:{title:'当前店铺抖店登录已过期',action:'重新登录抖店',pill:'登录已过期'},
 'security-verification':{title:'抖店要求安全验证',action:'去抖店完成安全验证',pill:'需安全验证'},
 'wrong-shop':{title:'抖店登录店铺与当前店铺不符',action:'去抖店切换店铺',pill:'店铺不符'}
};
const sessionAction=(reason,id)=>reason==='security-verification'&&id?'manual-maintain':'login';
const sessionReturned='已关闭抖店窗口，本机该店持久会话将自动复用';
// 统计和行文案共用判断，跳过时释放部分加载或冲突的快照。
export function skipJob(job){
 job.skip=true;job.error='';job.data=null;delete job.sessionReason;
}
export function queueState(job){
 if(job.skip)return {label:'跳过',done:false};
 if(job.error||job.data?.pending||job.data?.associationConflict)return {label:'异常',done:false};
 if(job.data)return {label:job.data.simulated?'模拟完成':'已读取',done:true};
 return {label:job.active?'处理中':'待处理',done:false};
}
// 备用链有独立定位，真实队列只排除测试专用商品及已保存链接。
export function missing(rows,mock=false){
 return rows.filter(item=>!item.record&&(mock||!item.simulatedOnly));
}
export function clampBatchSize(value){
 const size=Number(value);
 return [10,15,20].includes(size)?size:15;
}
export function selectBatch(rows,size,handled=new Set(),mock=false){
 return missing(rows,mock).filter(item=>!handled.has(item.workbenchProductId)).slice(0,clampBatchSize(size));
}
export function install({product,shop,account=()=>'',readIndex:readWorkspaceIndex,readFullConfigs,readDirtyDraftIds,ensureLinkLoaded,readAddonSnapshot,settingsVersion,renderReplaceAssets,exportHistoryImages,exportManualReplaceImages,allowed,invoke,toast,cooldownMs=1200}){
 const anchor=document.querySelector('#edit-product');
 if(!anchor||document.getElementById('doudian-detail-map-open'))return;
 const currentAccount=()=>String(account?.()||'');
 // 只过滤定位模块的索引副本，不修改主工作区与模板库。混合链接保留普通配置。
 const templateLinks=new Map();
 const visiblePending=item=>!templateLinks.get(item.shopId)?.has(item.boundWorkbenchProductId||item.workbenchProductId);
 const pendingStore=createPendingReviewStore(visiblePending);
 async function readIndex(id=shop().id,options,bridge=false){
  const actor=currentAccount();
  const head=await readWorkspaceIndex(id,options);
  if(!Array.isArray(head?.summaries))return head;
  const templates=new Set();
  const summaries=head.summaries.filter(row=>{
   if(!isLegacyTemplateConfig(row))return true;
   if(row.shopId===id&&row.productId)templates.add(row.productId);
   return false;
  });
  for(const row of summaries)if(row.shopId===id)templates.delete(row.productId);
  if(actor===currentAccount()){
   const changed=templates.size||templateLinks.get(id)?.size;
   templateLinks.set(id,templates);
   if(changed&&shop().id===id)syncPendingBadge();
  }
  // 桥决策需要原始类型证据，候选仍由 products 排除模板。其他页面只接收过滤后的索引。
  return bridge?head:{...head,summaries};
 }
 const entry=node('button','详情图定位 ');
 entry.id='doudian-detail-map-open';entry.style.cssText='border-radius:8px;clip-path:none';
 const tag=node('span','测试版','dd-entry-tag');
 tag.style.cssText='border-radius:5px;background:#fff0e9;color:#b3261e;padding:1px 4px;font-weight:bold';
 const dot=node('span',' ●');dot.style.color='#009765';dot.hidden=true;
 entry.append(tag,dot);anchor.after(entry);
 const sidebarAnchor=document.querySelector('#workspace-tools .nav #global-batch-open');
 const sidebar=node('button','详情图定位（全店） ');
 sidebar.id='doudian-detail-map-sidebar-open';
 sidebar.style.cssText='border-radius:8px;clip-path:none';
 const sidebarPendingBadge=node('span','','dd-sidebar-pending-badge');
 sidebarPendingBadge.id='doudian-detail-map-pending-badge';
 sidebarPendingBadge.hidden=true;
 sidebarPendingBadge.style.cssText='display:none;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 6px;margin-left:6px;border-radius:999px;background:#C81E1E;color:#FFFFFF;font-size:11px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums;vertical-align:middle';
 sidebar.append(tag.cloneNode(true),sidebarPendingBadge);sidebarAnchor?.after(sidebar);
 const replaceSidebar=node('button','抖店自动换图任务 ');
 replaceSidebar.id='doudian-detail-replace-sidebar-open';
 replaceSidebar.style.cssText='border-radius:8px;clip-path:none';
 replaceSidebar.append(tag.cloneNode(true));sidebar.after(replaceSidebar);
 // 实时刷新左侧栏红点与顶部「脚本待核对」页签角标，严格按登录账号与店铺隔离。
 let syncPendingBadgeImpl=()=>{};
 const syncPendingBadge=()=>syncPendingBadgeImpl();
 // 只在当前链接变化时刷新已存标识，不影响主表草稿。
 let lastKey='',dotRequest=0;
 async function updateDot(){
  const id=product(),currentShop=shop().id,token=currentShop+'|'+id;
  sidebar.hidden=!allowed();
  replaceSidebar.hidden=sidebar.hidden;
  entry.hidden=anchor.hidden||sidebar.hidden;
  syncPendingBadge();
  if(!id||entry.hidden){dot.hidden=true;lastKey='';dotRequest++;return;}
  if(token===lastKey)return;
  lastKey=token;dot.hidden=true;
  const request=++dotRequest;
  try{
   const data=await invoke({action:'read',shopId:currentShop,workbenchProductId:id});
   if(request===dotRequest&&shop().id===currentShop&&product()===id&&!anchor.hidden&&allowed())dot.hidden=!data;
  }catch{}
 }
 const heading=document.querySelector('.product-heading');
 new MutationObserver(()=>{
  if(dialog.open&&(shop().id!==lockedShop?.id||!allowed()))closeView();
  if(replaceTasks?.isPending()&&(!allowed()||(replaceTasks.lockedShopId()&&shop().id!==replaceTasks.lockedShopId())))replaceTasks.closeForShopChange();
  void updateDot();
 }).observe(heading,{childList:true,subtree:true});
 const shopPicker=document.querySelector('#shop-picker');
 if(shopPicker)shopPicker.addEventListener('change',()=>syncPendingBadge());
 new MutationObserver(updateDot).observe(anchor,{attributes:true,attributeFilter:['hidden']});
 if(sidebarAnchor)new MutationObserver(updateDot).observe(sidebarAnchor,{attributes:true,attributeFilter:['hidden','disabled']});
 updateDot();
 // 仅真正运行在隔离验收模式时才显示顶栏「隔离测试版」标识；正式工作台内只保留各功能入口的「测试版」标注。
 let runtimeInfo={mode:'formal-local-beta',storage:'local',acceptance:false,appVersion:''};
 const isAcceptanceMode=()=>runtimeInfo.acceptance===true;
 // 账号测试版使用隔离 NAS 的真实版本校验、接管和批量读取。
 const isNasStorage=()=>runtimeInfo.storage==='nas';
 const sharedLabel=()=>isAcceptanceMode()?'本机隔离测试库':'部门 NAS 共享库 · 全员同步';
 const storageLabel=()=>isAcceptanceMode()?'测试库':isNasStorage()?'部门 NAS 共享库':'本地定位';
 let acceptanceBadge=null;
 const syncRuntimeLabels=()=>{
  if(isAcceptanceMode()){
   if(!acceptanceBadge){
    acceptanceBadge=node('strong','隔离测试版');
    acceptanceBadge.style.cssText='border-radius:6px;background:#fffa00;color:#161616;padding:3px 7px;font-size:12px;white-space:nowrap';
    document.querySelector('.topbar .brand')?.after(acceptanceBadge);
   }
  }else if(acceptanceBadge){
   acceptanceBadge.remove();acceptanceBadge=null;
  }
  const pill=root.getElementById('dd-mode-pill');
  if(pill)pill.textContent=isAcceptanceMode()?'测试库':'测试版';
  const savedTitle=root.getElementById('dd-saved-card-title');
  if(savedTitle)savedTitle.textContent=isAcceptanceMode()?'测试库已存记录':isNasStorage()?'部门 NAS 共享库 · 全员同步':'本机已存定位';
  const overviewNote=root.getElementById('dd-overview-note');
  if(overviewNote){
   overviewNote.textContent=isNasStorage()
    ? sharedLabel()+' · 仅已定位商品可勾选'
    : '仅已定位商品可勾选，当前测试版只读不写线上抖店';
  }
  if(dialog?.open){
   if(overview)drawOverview();
   else if(preview)try{updatePlan();}catch{}
  }
 };
 Promise.resolve().then(()=>invoke({action:'runtime-info'})).then(info=>{
  if(info&&typeof info==='object'&&(typeof info.acceptance==='boolean'||typeof info.storage==='string')){
   runtimeInfo={...runtimeInfo,...info};
   syncRuntimeLabels();
  }
 }).catch(()=>{});
 let publishing=false,capture=null,logged=false,needsLogin=false,probeUnconfirmed=false,loginReason='',loginError='',closedWindow=false,simulation=false;
 const host=document.createElement('div');
 host.style.cssText='position:fixed;width:0;height:0;pointer-events:none';
 const root=host.attachShadow({mode:'open'});
 // 使用独立样式域，不覆盖主表或共用弹窗的尺寸与主题。
 root.innerHTML='<link rel="stylesheet" href="/workbench/detail-map.css">'+layout;
 document.body.append(host);
 const $=id=>root.getElementById(id),txt=(id,v)=>{
  $(id).textContent=v;
 };
 const dialog=$('doudian-detail-dialog');
 const loadingParts=dialog.querySelectorAll(':scope > :not(header,footer,#dd-open-error), .dd-head-title, #btn-open-login, #dd-more');
 dialog.style.pointerEvents='auto';
 let lastClick,rows=[],p,m,start,saved,dirty=false,busyKind='',preview,queue=[],paused=false,lockedShop;
 // 采集快照和 NAS 基线独立，禁止用旧回读冒充刚采集的图集。
 let liveCapture=false,versionReview=false,openedBy='';
 let lastOpenFullShop=false;
 let overviewRun=null;
 let probeToken,probeIssue=false,readerRelease,lastCancel=0,lastBackgroundEnd=0,queueRun,singleRead;
 let batch,overview=false,pendingMode=false,activePendingKey=null,pendingUnbound=false,pendingNoticeTimer=null,filter='all',replaceTasks=null;
 const checkedProducts=new Set();
 const sessions=new Map();
 let collected=new Map();
 const batchSize=()=>$('batch-size').value;
 // 主表刷新、切店、关闭与更新都要识别收起的队列和原手动窗口。
 let opening=false,openingReplace=false,epoch=0,editEpoch=0;
 let skippedConfigIds=[],manualBindings=[],manualBindMode=false,presetRead,presetSave,presetError='',presetSaveError='',presetRemembered=false,spuEditing=false;
 let totalCount=0,gapOffsets=[],gapMarkMode=false;
 const presetWrites=new Map();
 const presetKey=item=>JSON.stringify([item.shopId,item.workbenchProductId]);
 // 同一链接重开、来回切模式也会产生新代次。过期响应和异常都不能回写。
 const snapshotView=()=>({epoch,editEpoch,publishing,overview,pendingMode,activePendingKey,shopId:lockedShop?.id,productId:p?.workbenchProductId});
 const isCurrent=snap=>dialog.open&&epoch===snap.epoch&&publishing===snap.publishing&&overview===snap.overview&&
  pendingMode===snap.pendingMode&&activePendingKey===snap.activePendingKey&&
  lockedShop?.id===snap.shopId&&p?.workbenchProductId===snap.productId;
 // 编辑代次独立于窗口代次，同商品的新草稿也能让旧回包失效。
 const sameDraft=snap=>isCurrent(snap)&&editEpoch===snap.editEpoch;
 const markEdited=()=>{editEpoch++;dirty=true;};
 const updatePendingTabBadge=()=>{
  const count=lockedShop?pendingStore.count(currentAccount(),lockedShop.id):0;
  const tabBtn=$('tab-pending'),badge=$('dd-tab-pending-badge');
  if(!tabBtn||!badge)return;
  tabBtn.dataset.hasPending=count>0?'true':'false';
  badge.hidden=!count;
  badge.textContent=count?(count>99?'99+':String(count)):'';
 };
 syncPendingBadgeImpl=()=>{
  const ok=allowed();
  const curShopId=shop()?.id||'';
  const count=ok&&curShopId?pendingStore.count(currentAccount(),curShopId):0;
  sidebarPendingBadge.hidden=!count;
  sidebarPendingBadge.style.display=count?'inline-flex':'none';
  sidebarPendingBadge.textContent=count?(count>99?'99+':String(count)):'';
  if(count)sidebarPendingBadge.setAttribute('aria-label','脚本待核对 '+count+' 条');
  else sidebarPendingBadge.removeAttribute('aria-label');
  if(document.body){
   document.body.dataset.detailLabPendingCount=String(count);
   document.dispatchEvent(new CustomEvent('detail-lab-pending-change',{detail:{count}}));
  }
  if(dialog.open&&lockedShop)updatePendingTabBadge();
 };
 syncPendingBadge();
 const hidePendingNotice=()=>{
  clearTimeout(pendingNoticeTimer);pendingNoticeTimer=null;
  $('dd-pending-notice').hidden=true;
  delete $('dd-pending-notice').dataset.targetKey;
 };
 const showPendingNotice=(message,targetKey='')=>{
  clearTimeout(pendingNoticeTimer);
  txt('dd-pending-notice-text',message);
  $('dd-pending-notice').dataset.targetKey=targetKey||'';
  $('dd-pending-notice').hidden=false;
  pendingNoticeTimer=setTimeout(()=>hidePendingNotice(),8000);
 };
 window.detailMapSyncPendingBadge=syncPendingBadge;
 window.detailMapReplaceRunning=()=>Boolean(replaceTasks?.isRunning?.());
 window.detailMapPending=()=>!!(opening||openingReplace||dialog.open||busyKind||queueRun||readerRelease||dirty||presetWrites.size||replaceTasks?.isPending());
 root.addEventListener('click',e=>{
  for(const id of ['dd-more','dd-batch-settings'])if(!$(id).contains(e.target))$(id).open=false;
 });
 const status=(s,b='待核对')=>{txt('dd-foot-msg',s);txt('dd-foot-pill',b);};
 const hideOpenError=()=>{
  $('dd-open-error').hidden=true;
  txt('dd-open-error-msg','');
  $('dd-item-tools').hidden=false;
  $('dd-body').hidden=false;
 };
 const showOpenError=message=>{
  txt('dd-open-error-msg',message);
  txt('dd-alerts',message);
  $('dd-item-tools').hidden=true;
  $('dd-body').hidden=true;
  $('dd-open-error').hidden=false;
  status(message,'读取失败');
 };
 const clearLoginIssue=()=>{needsLogin=probeIssue=probeUnconfirmed=false;loginReason=loginError='';closedWindow=false;};
 const openDoudianEditPage=async productId=>{
  const safeUrl=buildDoudianEditUrl(productId);
  if(!safeUrl){toast?.('缺少有效的抖店商品编号，无法打开编辑页');return false;}
  const bridgeOpen=globalThis?.window?.detailLabOpenDoudianEdit;
  if(typeof bridgeOpen==='function'){
   try{
    await bridgeOpen(safeUrl);
    toast?.('已在系统浏览器打开抖店编辑页，可用脚本重新定位');
    return true;
   }catch{}
  }
  let opened=false;
  try{opened=Boolean(window.open(safeUrl,'_blank','noopener,noreferrer'));}catch{}
  if(navigator.clipboard?.writeText){
   navigator.clipboard.writeText(safeUrl).catch(()=>{});
  }
  toast?.(opened?'已打开抖店编辑页，可用油猴脚本重新定位':'已复制抖店编辑页链接，可在浏览器打开并用脚本重新定位');
  return opened;
 };
 async function refreshLatestRecordAfterConflict(){
  let snap=snapshotView();
  if(!p||!lockedShop)return;
  busyKind='restore';stage();
  try{
   const latest=restoreSlotOwners(await call('read',p));
   if(!isCurrent(snap))return;
   if(liveCapture&&m&&!pendingMode&&!publishing){
    // 刷新乐观锁只替换比较基线，用户选中的首图、间隔和手工归属继续使用本次采集。
    if(!allowed()||shop().id!==lockedShop.id||currentAccount()!==openedBy)throw Error('账号、店铺或权限已变化，请重新打开');
    if(!latest||latest.productId!==m.productId||latest.shopId!==p.shopId||latest.workbenchProductId!==p.workbenchProductId)
     throw Error('最新定位缺失或商品归属已变，已保留本次采集，请核对商品');
    saved=p.record=latest;
    drawSavedSummary();
    versionReview=true;
    txt('dd-alerts','');
    render();
    status('已刷新定位版本，保留本次采集和图序，请重新核对','已刷新');
    return;
   }
   p.record=latest||null;
   saved=p.record;
   const row=rows.find(r=>r.workbenchProductId===p.workbenchProductId);
   if(row)row.record=p.record;
   if(pendingMode){
    busyKind='';
    await selectPendingItem(activePendingKey,{force:true});
    status('已刷新读取最新定位，可继续核对后保存','已刷新');
    return;
   }
   reset(p);snap=snapshotView();
   if(latest)accept(latest,storageLabel()+'回读',false,true);
   else txt('dd-alerts','');
   status(latest?'已刷新读取最新定位，请核对后再保存':'该商品定位在服务端已不存在，可重新确认保存','已刷新');
  }catch(err){
   if(isCurrent(snap))issue(err);
  }finally{
   if(isCurrent(snap)){busyKind='';if(p)stage();}
  }
 }
 async function refreshLatestProductConfig(){
  let snap=snapshotView();
  if(!p||!lockedShop)return;
  const prevCapture=m?structuredClone(m):null;
  const wasLive=liveCapture;
  const prevStart=start;
  const prevProductId=p.workbenchProductId;
  busyKind='restore';stage();
  try{
   const list=await index(snap,{forceFresh:true});
   if(!isCurrent(snap))return;
   const loadedRecords=await readRecordsBatch(lockedShop.id,list,snap);
   if(!loadedRecords||!isCurrent(snap))return;
   rows=list;
   const nextItem=rows.find(x=>x.workbenchProductId===prevProductId);
   if(!nextItem)throw Error('当前商品在最新线上列表中已不存在或已归档，请切换其他商品');
   if(pendingMode){
    busyKind='';
    await selectPendingItem(activePendingKey,{force:true});
    status('已刷新最新线上配置，请核对后再保存','已刷新');
    return;
   }
   reset(nextItem);snap=snapshotView();
   if(prevCapture){
    try{
     accept(prevCapture,'刷新配置',true,false,publishing,null,wasLive);
     if(prevStart>0&&prevStart<=prevCapture.detail.length){
      start=prevStart;
      render();
     }
    }catch(err){
     issue(err);
    }
   }else if(nextItem.record){
    accept(nextItem.record,storageLabel()+'回读',false,true);
   }
   status('已刷新最新线上配置，请核对编号后再保存','已刷新');
  }catch(err){
   if(isCurrent(snap))issue(err);
  }finally{
   if(isCurrent(snap)){busyKind='';if(p)stage();}
  }
 }
 const issue=e=>{
  const parsed=parseDetailLabError(e);
  const message=formatReadableError(e);
  txt('dd-alerts',message);
  const pill=e?.other?'已拦截':parsed?.code==='VERSION_CONFLICT'?'版本冲突':e?.code==='CONFIG_BASIS_CHANGED'?'配置已变更':'已拦截';
  status(e?.other?'同店 ID 冲突，请核对已绑商品':message,pill);
  if(e?.code==='CONFIG_BASIS_CHANGED'&&p){
   const btn=node('button','刷新最新配置','dd-conflict-refresh-btn');
   btn.id='dd-config-refresh';btn.type='button';
   btn.onclick=guarded(()=>refreshLatestProductConfig());
   $('dd-alerts').append(btn);
  }
  if(parsed?.code==='VERSION_CONFLICT'&&p){
   const btn=node('button','刷新读取最新定位','dd-conflict-refresh-btn');
   btn.id='dd-conflict-refresh';btn.type='button';
   btn.onclick=guarded(()=>refreshLatestRecordAfterConflict());
   $('dd-alerts').append(btn);
  }
  const conflictOther=e?.other||(parsed?.code==='EXTERNAL_ID_CONFLICT'&&parsed.internalId?rows.find(r=>r.workbenchProductId===parsed.internalId):null);
  if(conflictOther){
   const go=node('button','切到对应商品');
   go.onclick=guarded(()=>select(conflictOther));$('dd-alerts').append(go);
  }
 };
 const guarded=fn=>async()=>{
  const snap=snapshotView();
  if(!isCurrent(snap))return;
  try{await fn();}catch(e){if(isCurrent(snap))issue(e);}
 };
 const on=(id,fn)=>$(id).onclick=guarded(()=>{
  if($('dd-more').contains($(id)))$('dd-more').open=false;
  return fn();
 });
 function binding(){
  if(!p)return;
  const box=$('dd-binding');
  box.classList.toggle('first',!saved);
  box.replaceChildren(node('b',saved?'已绑定 · ':'首次绑定 · 确认保存后生效  '));
  if(!saved)box.firstChild.style.display='block';
  const left='工作台 '+p.workbenchProductId+' · 工作台 SPU '+(p.spu||'为空')+' · '+p.skuIds.length+' SKU';
  const detectedSpuText=typeof m?.detected?.spu==='string'?m.detected.spu.trim():'';
  const right='链接 SPU / ID '+(m?.productId||saved?.productId||p.doudianProductId||'待核对')+' · '+(m?m.shop+(m.linkedOriginalSpu?' · 关联原 SPU '+m.linkedOriginalSpu:' · 上市时间（参考）'+(detectedSpuText||'空'))+' · '+m.skus.length+' SKU':'待采集');
  const id=m?.productId||$('dd-product-id').value;
  txt('dd-mini','链接 SPU '+(id?id.slice(0,4)+'…'+id.slice(-4):'待填写')+'  /  工作台 SPU '+(p.spu||'空')+(m?.linkedOriginalSpu?'  /  关联原 SPU '+m.linkedOriginalSpu:''));
  if(publishing&&capture)txt('dd-mini',capture.shop+' · 链接 ID '+capture.productId);
  if(m?.simulated)txt('dd-mini','【模拟】'+$('dd-mini').textContent);
  $('dd-mini').title=left+' ↔ '+right;
  box.append(node('span',left),node('br',''),node('span',right));
 }
 const call=(action,item=p,extra={})=>invoke({action,shopId:item.shopId,workbenchProductId:item.workbenchProductId,...extra});
 // 撤销先使旧回包失效。新读取等取消回执，再短暂等待同店旧进程释放目录。
 function trackRelease(release){
  if(readerRelease)release=Promise.all([readerRelease,release]);
  readerRelease=release;
  void release.then(()=>{if(readerRelease===release)readerRelease=null;});
  return release;
 }
 async function stopReader(action,batchId){
  try{await invoke({action,...(batchId?{batchId}:{})});}catch{}
 }
 function cancelHidden(){
  probeToken=null;
  lastCancel=Date.now();
  return trackRelease(stopReader('cancel-reader'));
 }
 function releaseBatch(current=batch){
  if(!current||batch!==current)return readerRelease;
  batch=null;
  lastCancel=Date.now();
  // 先摘除租用的批次，再等任何尚在路上的打开回执，避免关窗留下隐藏进程。
  const close=()=>current.id?stopReader('close-reader-batch',current.id):Promise.resolve();
  return trackRelease(current.opening?current.opening.then(close,close):close());
 }
 function yieldProbe(){
  if(probeToken?.sent)cancelHidden();
  else probeToken=null;
 }
 async function probeLogin(item=p){
  if(!item||probeToken||busyKind||queueRun||!dialog.open)return;
  const token=probeToken={},shopId=lockedShop.id;
  const current=()=>dialog.open&&probeToken===token&&lockedShop?.id===shopId&&shop().id===shopId&&allowed();
  let spawned=false;
  if(p&&!opening)stage();
  try{
   if(readerRelease)await readerRelease;
   if(!current())return;
   let value;
   const retryUntil=Math.max(lastCancel,lastBackgroundEnd)+12000;
   while(current()){
    token.sent=true;
    spawned=true;
    value=await call('probe-login',item);
    if(value?.hasProfile===false||value?.busy)spawned=false;
    if(!current()||value?.cancelled)return;
    if(!value?.busy)break;
    if(replaceTasks?.isRunning?.()){
     status(replaceBusyMessage,'换图占用中');
     return;
    }
    if(Date.now()>=retryUntil)return;
    await pause(250);
   }
   if(!current()||!value||value.busy||value.cancelled)return;
   const wasProbeIssue=probeIssue;
   if(value?.errorCode==='NOT_LOGGED_IN'||value?.wrongShop||(value?.shop&&value.shop!==lockedShop.name)){
    logged=false;probeUnconfirmed=false;needsLogin=probeIssue=true;
    loginReason=value.errorCode==='NOT_LOGGED_IN'?value.reason||'signed-out':'wrong-shop';
    loginError=loginReason==='wrong-shop'?'当前抖店为 '+(value.shop||'其他店铺')+'，请切换到 '+lockedShop.name:value.error;
   }else{
    logged=value?.hasProfile!==false&&value?.logged===true&&value.shop===lockedShop.name;
    if(wasProbeIssue||logged)clearLoginIssue();
    probeUnconfirmed=!logged&&value?.hasProfile===true;
    if(logged&&$('dd-foot-pill').textContent==='待重新核验')
     status(overview?'本店已保存商品 · 已同步登录状态':'已同步登录状态，可继续采集或核对',overview?'全店总览':'已登录');
   }
  }catch{
   if(current())logged=false;
  }finally{
   // 隐藏探测首行回传后原生层仍在后台收尾释放同店目录锁，须计入重试窗口。
   if(spawned)lastBackgroundEnd=Math.max(lastBackgroundEnd,Date.now());
   if(probeToken===token)probeToken=null;
   if(dialog.open&&p&&!opening)stage();
  }
 }
 function idle(navigating=false){
  if(opening||(!navigating&&queueRun)||(busyKind&&!(navigating&&['background','restore'].includes(busyKind))))
   throw Error('请等当前操作结束，或先暂停队列');
  if(!allowed()||shop().id!==lockedShop.id)throw Error('店铺或权限已变化，请重新打开');
 }
 async function leave(navigating=false){
  if(busyKind==='manual'){protect(false);return false;}
  idle(navigating);
  return !dirty||await protect(true);
 }
 // 只读任务可直接离开。队列保留处理结果，继续时从中断项开始。
 function stopReading(keepBatch=false){
  if(queueRun){
   const run=queueRun;
   run.controller.abort();queueRun=null;paused=true;
   for(const job of queue)job.active=false;
   if(busyKind==='background')lastBackgroundEnd=lastCancel=Date.now();
   epoch++;busyKind='';
  }
  else if(busyKind==='background'){
   epoch++;busyKind='';lastBackgroundEnd=Date.now();
  }
  if(singleRead){singleRead=null;cancelHidden();}
  if(!keepBatch)releaseBatch();
  return readerRelease;
 }
 function leaveView(keepBatch=false){
  idle(true);
  const release=stopReading(keepBatch);
  if(busyKind==='restore')busyKind='';
  return release;
 }
 function protect(discard){
  const guard=$('dd-guard');
  if(guard.open)return Promise.resolve(false);
  txt('dd-guard-text',discard?'定位草稿尚未保存。留在当前商品可以继续核对，只有明确放弃后才切换或关闭。':'当前操作未结束。请在原抖店窗口核对是否有未保存内容，手动关闭后继续。');
  $('dd-discard').hidden=!discard;
  guard.returnValue='';guard.showModal();
  return new Promise(resolve=>guard.onclose=()=>resolve(guard.returnValue==='discard'));
 }
 on('dd-keep',()=>$('dd-guard').close());
 on('dd-discard',()=>$('dd-guard').close('discard'));
 function clearPreview(){
  preview=null;$('dd-confirm-label').hidden=true;$('dd-confirm-ok').checked=false;
  $('dd-spu-backfill').checked=false;
  $('dd-backfill-notes').hidden=$('dd-spu-backfill-label').hidden=true;
  $('dd-confirm-ok').disabled=$('btn-save-db').disabled=true;
  $('dd-preview-empty').hidden=false;$('dd-preview-content').hidden=true;
  txt('dd-preview-badge','待选首图');
 }
 function rail(){
  const compact=$('dd-compact-prod-select');
  compact.replaceChildren(...rows.filter(item=>!publishing||item===p||!item.record).map(item=>new Option(item.name,item.workbenchProductId,false,item===p)));
 }
 async function index(snap,{forceFresh=false,fallbackCache=false}={}){
  // 打开弹窗优先拉取最新线上索引（forceFresh: true）避免旧缓存引发保存死循环；非权限类瞬断可回退本店缓存。
  let head;
  if(forceFresh){
   try{
    head=await readIndex(lockedShop.id,{forceFresh:true});
   }catch(err){
    if(!isCurrent(snap))return;
    const code=err?.code||parseDetailLabError(err)?.code||'';
    const msg=String(code||err?.message||'');
    const isAuthErr=/PERMISSION|SESSION|AUTH|IDENTITY|VERIFIER|FORBIDDEN|UNAUTHORIZED|401|403/i.test(msg);
    if(!fallbackCache||isAuthErr)throw err;
    head=await readIndex(lockedShop.id);
   }
  }else{
   head=await readIndex(lockedShop.id);
  }
  if(!isCurrent(snap))return;
  if(shop().id!==lockedShop.id||!allowed())throw Error('店铺或权限已变化');
  const first=head.summaries.find(row=>row.shopId===lockedShop.id&&!row.deletedAt&&!row.productDraft&&!row.emptyLinkDraft)?.productId;
  const key=[product(),p?.workbenchProductId,first].find(id=>id&&!templateLinks.get(lockedShop.id)?.has(id));
  const relations=key?await call('relations',{shopId:lockedShop.id,workbenchProductId:key}):[];
  if(!isCurrent(snap))return;
  return products(head.summaries,lockedShop,relations);
 }
 /**
  * 批量读取本店全部商品的已存详情图定位：优先 1 次 `read-many` 避免并发风暴，
  * 仅在宿主不支持 `read-many`（旧宿主/旧测试桩）时降级为严格串行 `read`，真实鉴权/网络错误直接上抛。
  */
 async function readRecordsBatch(shopId,list,snapOrCheck=null){
  if(!Array.isArray(list)||!list.length)return {};
  const check=()=>{
   if(typeof snapOrCheck==='function')return snapOrCheck();
   if(snapOrCheck&&typeof snapOrCheck==='object')return isCurrent(snapOrCheck);
   return true;
  };
  const ids=list.map(item=>item.workbenchProductId);
  let fallbackSerial=false;
  try{
   const res=await invoke({action:'read-many',shopId,workbenchProductIds:ids});
   if(!check())return null;
   if(res&&typeof res==='object'&&res.records&&typeof res.records==='object'&&!Array.isArray(res.records)){
    for(const rowItem of list){
     rowItem.record=restoreSlotOwners(res.records[rowItem.workbenchProductId])||null;
    }
    return res.records;
   }
   fallbackSerial=true;
  }catch(err){
   if(!check())return null;
   const msg=String(err?.message||err||'');
   if(!UNSUPPORTED_READ_MANY_RE.test(msg))throw err;
   fallbackSerial=true;
  }
  if(!fallbackSerial)return {};
  const out={};
  for(const rowItem of list){
   if(!check())return null;
   const record=await invoke({action:'read',shopId:rowItem.shopId||shopId,workbenchProductId:rowItem.workbenchProductId});
   if(!check())return null;
   rowItem.record=restoreSlotOwners(record)||null;
   out[rowItem.workbenchProductId]=rowItem.record;
  }
  return out;
 }
 async function fresh(snap){
  const list=await index(snap,{forceFresh:true});
  if(!isCurrent(snap))return;
  const actual=list.find(x=>x.workbenchProductId===snap.productId);
  if(!actual||!equal(actual.basis,p.basis)){
   throw Object.assign(Error('线上商品配置列表或 SKU/链接已变更，请刷新最新配置后再核对保存'),{code:'CONFIG_BASIS_CHANGED'});
  }
 }
 // 冲突仅作为人工复核入口的线索，实际归属必须在本店锁内重新核验。
 let reviewOwner=null;
 function archivedOwner(error){
  const parsed=parseDetailLabError(error);
  return parsed?.code==='EXTERNAL_ID_CONFLICT'&&parsed.details?.pending_review===true&&parsed.internalId||'';
 }
 function reviewTarget(){
  return reviewOwner&&p&&!saved&&!overview&&!pendingUnbound&&preview&&!preview.simulated&&
   reviewOwner.actor===currentAccount()&&reviewOwner.external===preview.productId&&reviewOwner.old!==p.workbenchProductId
   ?reviewOwner.old:'';
 }
 function reset(item,settings){
  liveCapture=versionReview=false;
  reviewOwner=null;
  epoch++;
  p=item;saved=p.record;$('dd-inspect').open=false;m=null;start=0;dirty=false;lastClick=null;
  clearPreview();
  manualBindings=[];manualBindMode=false;gapMarkMode=false;
  if(!probeIssue&&!probeUnconfirmed)clearLoginIssue();
  $('inline-id').value='';
  $('dd-publish-id').value='';
  $('dd-product-id').value=publishing?'':targetId(p);
  $('dd-product-id').readOnly=!!$('dd-product-id').value;
  $('dd-shop-input').value=$('dd-spu-input').value=$('manual-spu').value='';
  txt('spu-error','');$('manual-spu').removeAttribute('aria-invalid');
  $('dd-shop-input').readOnly=$('dd-spu-input').readOnly=true;
  presetRead=presetSave=null;presetError=presetSaveError='';presetRemembered=spuEditing=false;
  applyConfigSettings(settings||saved||p.preset);
  buildSkipList();
  txt('dd-wb-prod-name',p.name);$('dd-wb-prod-name').title=p.name+' · '+p.workbenchProductId;
  txt('dd-detected-pid-tag',p.doudianProductId?'工作台链接':saved?'已绑定':'首次绑定，请核对双方身份');
  txt('dd-shop-detect-note','待核验');txt('dd-alerts','');
  drawSavedSummary();
  status('工作台 SPU '+(p.spu||'为空')+' · '+p.skuIds.length+' 个 SKU，请核对商品 ID');
  rail();render();
 }
 function drawSavedSummary(){
  $('dd-saved-card').hidden=!saved;
  if(saved){
   const savedMeta=formatUpdatedMeta(saved);
   const savedVer=extractNasVersion(saved);
   const savedBands=layoutBandsOf(saved);
   const savedCountExpr=savedBands.length>1?savedBands.map(b=>b.count).join('+'):String(bandsTotal(savedBands)||saved.counts?.[0]||0);
   txt('dd-saved-summary',[
    (saved.simulated?'模拟 · ':'')+saved.productId,
    saved.start>0?'首图 #'+saved.start+' · '+savedCountExpr+' 张':'手工绑定 '+(saved.detail?.filter(x=>x.configId).length||0)+' 张',
    savedMeta?'最后更新：'+savedMeta:'',
    savedVer?'v'+savedVer:''
   ].filter(Boolean).join(' · '));
  }
 }
 // 采回的上新快照独立于工作台选项。切换目标时重新校验，绝不沿用上个链接的映射。
 function showItem(item){
  reset(item);
  try{
   if(publishing){
    if(capture)accept(capture,'上新',true);
   }else if(saved)accept(saved,'已存定位',false,true);
   else if(collected.has(p.workbenchProductId))accept(collected.get(p.workbenchProductId).data,'本次已采集',true);
  }catch(e){issue(e);}
  const preset=startPresetRead();
  if(!publishing&&!saved&&!collected.has(p.workbenchProductId)&&targetId(p)&&!p.simulatedOnly&&!p.urlConflict&&!queue.some(job=>paused&&!simulation&&
   job.item===p&&!job.skip&&!queueState(job).done))return Promise.all([preset,manual('background')]);
  return preset;
 }
 async function select(item){
  const snap=snapshotView();
  if(!item||!await leave(true)||!sameDraft(snap))return;
  const release=leaveView(true);
  if(overview||pendingMode){overview=false;publishing=false;pendingMode=false;activePendingKey=null;pendingUnbound=false;}
  await showItem(item);await release;
 }
 async function mode(next,targetPendingKey=null){
  const snap=snapshotView();
  if(next==='pending'){
   if(!await syncFromBridgePending(snap)||!sameDraft(snap))return;
   if(pendingMode&&!targetPendingKey){
    // 重试只更新列表，不能重新加载活跃草稿。
    if(activePendingKey){renderPendingRail();stage();status('已读取本店待核对列表，当前编辑内容已保留','脚本待核对');}
    else await selectPendingItem(null,{force:true});
    return;
   }
  }
  const currentTab=pendingMode?'pending':overview?'overview':publishing;
  if(currentTab===next&&!(next==='pending'&&targetPendingKey&&targetPendingKey!==activePendingKey))return;
  if(!await leave(true)||!sameDraft(snap))return;
  const release=leaveView(true);epoch++;
  overview=next==='overview';
  pendingMode=next==='pending';
  publishing=next===true;
  capture=null;dirty=false;pendingUnbound=false;
  $('jobs').hidden=true;
  if(pendingMode){
   hidePendingNotice();
   txt('dd-alerts','');
   const list=lockedShop?pendingStore.list(currentAccount(),lockedShop.id):[];
   const pickKey=targetPendingKey&&list.some(it=>it.key===targetPendingKey)?targetPendingKey:
    (activePendingKey&&list.some(it=>it.key===activePendingKey)?activePendingKey:list[0]?.key||null);
   await selectPendingItem(pickKey,{force:true});
  }else if(overview){
   activePendingKey=null;
   txt('dd-alerts','');status('本店已保存商品','全店总览');drawOverview();stage();
  }else{
   activePendingKey=null;
   const target=p||rows[0];
   if(target)await showItem(target);
   else stage();
  }
  await release;
 }
 on('tab-overview',()=>mode('overview'));
 on('tab-single',()=>mode(false));on('tab-publish',()=>mode(true));on('tab-pending',()=>mode('pending'));
 on('dd-pending-empty-overview',()=>mode('overview'));
 on('dd-pending-notice-go',()=>{
  const targetKey=$('dd-pending-notice').dataset.targetKey||null;
  hidePendingNotice();
  return mode('pending',targetKey);
 });
 on('dd-pending-notice-close',hidePendingNotice);
 on('switch',()=>mode(true));
 on('back',()=>$('extra').close());
 on('dd-details',()=>{
  $('dd-inspect').open=true;$('extra').showModal();
 });
 async function openView(fullShop,{retry=false}={}){
  if(!retry&&dialog.open)return;
  if(!allowed()||!fullShop&&!product()){
   const msg='请选择可编辑的已保存商品';
   if(retry&&dialog.open)showOpenError(msg);
   toast(msg);
   return;
  }
  if(!retry&&lockedShop)closeView();
  const selected=product();
  $('dd-pending-error').hidden=true;
  openedBy=currentAccount();
  lastOpenFullShop=Boolean(fullShop);
  epoch++;opening=true;lockedShop=shop();publishing=logged=false;overview=fullShop;pendingMode=false;activePendingKey=null;pendingUnbound=false;capture=null;
  filter='all';checkedProducts.clear();$('dd-overview-search').value='';
  hidePendingNotice();
  hideOpenError();
  txt('dd-alerts','');
  const snap=snapshotView();
  host.dataset.workbenchTheme=document.documentElement.dataset.workbenchTheme||(document.documentElement.classList.contains('dark')?'dark':'light');
  for(const part of loadingParts)part.inert=true;
  status('正在读取本店已保存商品…');
  if(!dialog.open)dialog.showModal();
  let item;
  try{
   const list=await index(snap,{forceFresh:true,fallbackCache:true});
   if(!isCurrent(snap))return;
   const loadedRecords=await readRecordsBatch(lockedShop.id,list,snap);
   if(!loadedRecords||!isCurrent(snap))return;
   item=list.find(x=>x.workbenchProductId===selected)||(fullShop?list[0]:null);
   if((!fullShop&&(!item||selected!==product()))||shop().id!==lockedShop.id||!allowed())throw Error('请先保存商品并重新选择');
   rows=list;
   const previous=sessions.get(lockedShop.id);
   const currentItem=prior=>rows.find(row=>row.workbenchProductId===prior.workbenchProductId&&equal(row.basis,prior.basis));
   if(previous){
    const {jobs,reads}=previous;
    queue=jobs.flatMap(job=>{
     const actual=currentItem(job.item);
     return actual?[{...job,item:actual}]:[];
    });
    collected=new Map([...reads].filter(([,read])=>currentItem(read.item)));
    paused=previous.paused;simulation=previous.simulation;
   }
   $('jobs').hidden=true;
  }catch(e){
   if(isCurrent(snap)){
    // 打开失败时保留弹窗并展示清晰中文原因及「重试读取」按钮，避免瞬间关闭造成闪退感。
    opening=false;
    const readable=formatReadableError(e);
    showOpenError(readable);
    toast(readable);
   }
   return;
  }
  opening=false;
  hideOpenError();
  for(const part of loadingParts)part.inert=false;
  updatePendingTabBadge();
  const pendingItems=pendingStore.list(currentAccount(),lockedShop.id);
  if(fullShop&&pendingItems.length>0){
   overview=false;pendingMode=true;p=item||rows[0]||null;
   await selectPendingItem(pendingItems[0].key,{force:true});
   if(p)void probeLogin();
   return;
  }
  if(fullShop){
   p=item;status('本店已保存商品','全店总览');drawOverview();stage();
   if(p)void probeLogin();
   return;
  }
  const reading=showItem(item);
  // 打开即采图时由真实采集核验登录，避免探测先占用同店会话。
  if(!busyKind)void probeLogin();
  return reading;
 }
 entry.onclick=()=>openView(false);
 sidebar.onclick=()=>openView(true);
 $('dd-open-retry').onclick=()=>openView(lastOpenFullShop,{retry:true});
 $('dd-open-close').onclick=()=>closeView();
 function closeView(){
  overviewRun?.controller?.abort();
  overviewRun=null;
  updateProgress.remove();
  stopReading();yieldProbe();hidePendingNotice();hideOpenError();
  opening=false;
  for(const part of loadingParts)part.inert=false;
  if(lockedShop&&rows.length)sessions.set(lockedShop.id,{jobs:queue,reads:collected,paused,simulation});
  epoch++;
  for(const id of ['extra','dd-guard'])if($(id)?.open)$(id).close();
  dialog.close();
  queue=[];rows=[];collected=new Map();m=preview=p=saved=capture=lockedShop=null;
  overview=pendingMode=pendingUnbound=false;activePendingKey=null;
  skippedConfigIds=[];manualBindings=[];manualBindMode=false;gapMarkMode=false;presetRead=presetSave=null;presetError=presetSaveError='';presetRemembered=spuEditing=false;
  totalCount=0;gapOffsets=[];
  $('dd-product-id').value='';$('dd-total-count').value='';$('dd-skip-list').replaceChildren();
  $('dd-more').open=$('dd-batch-settings').open=false;
  logged=false;clearLoginIssue();
  txt('btn-open-login',sessionCopy['signed-out'].pill);
  $('btn-open-login').classList.remove('online','offline');
  opening=dirty=paused=simulation=false;busyKind='';
  $('jobs').hidden=$('dd-companion').hidden=true;
  $('bridge-box').close();txt('dd-alerts','');
  clearPreview();$('dd-grid').replaceChildren();
  return readerRelease;
 }
 async function close(){
  const snap=snapshotView();
  if(opening)return closeView();
  if(!await leave(true)||!sameDraft(snap))return;
  return closeView();
 }
 dialog.onclose=()=>{if(!dialog.open&&lockedShop)closeView();};
 dialog.oncancel=e=>{e.preventDefault();return guarded(close)();};
 on('dd-close-foot',close);on('dd-close-x',close);
 $('dd-compact-prod-select').onchange=async e=>{
  const snap=snapshotView(),key=e.target.value;
  await guarded(()=>select(rows.find(x=>x.workbenchProductId===key)))();
  if(isCurrent(snap))rail();
 };
 // 最极简定位模型：仅维护「参与配置总张数 totalCount」与「相对首图的间隔图偏移列表 gapOffsets」，实时推导纯几何 layoutBands。
 function sanitizeGapOffsetsForStart(targetStart,count,offsets,detailLen=0){
  if(!Array.isArray(offsets)||!offsets.length||!Number.isSafeInteger(count)||count<=0)return [];
  const sorted=[...new Set(offsets.filter(o=>Number.isSafeInteger(o)&&o>0))].sort((a,b)=>a-b);
  const kept=[];
  for(const off of sorted){
   const candidate=[...kept,off];
   const bands=layoutBandsFromGapOffsets(count,candidate);
   const span=bandsSpan(bands);
   if(off<span&&(!detailLen||!targetStart||targetStart+span-1<=detailLen)){
    kept.push(off);
   }
  }
  return kept;
 }
 function buildCurrentLayoutBands(){
  if(!Number.isSafeInteger(totalCount)||totalCount<=0)throw Error('配置图张数必须为正整数');
  return layoutBandsFromGapOffsets(totalCount,gapOffsets);
 }
 function configSettings(){
  const layoutBands=buildCurrentLayoutBands();
  return {counts:[bandsTotal(layoutBands),0],layoutBands,skippedConfigIds};
 }
 function defaultConfigSettings(){
  const ids=autoSkippedConfigIds(p);
  const layoutBands=defaultLayoutBands(p,ids);
  return {counts:[bandsTotal(layoutBands),0],layoutBands,skippedConfigIds:ids};
 }
 function syncParamControls(locked=false){
  const inp=$('dd-total-count');
  if(!inp||!p)return;
  if(root.activeElement!==inp&&Number.isSafeInteger(totalCount)&&totalCount>0)inp.value=String(totalCount);
  inp.disabled=locked;
  const gapCount=gapOffsets.length;
  $('dd-gap-hint').hidden=gapCount===0;
  txt('dd-gap-hint',gapCount>0?`含 ${gapCount} 张间隔图`:'');
  $('dd-clear-gaps').hidden=gapCount===0;
  $('dd-clear-gaps').disabled=locked;
 }
 $('dd-total-count').oninput=()=>{
  if(!p)return;
  const nextVal=$('dd-total-count').valueAsNumber;
  totalCount=Number.isSafeInteger(nextVal)?nextVal:0;
  if(totalCount>0){
   gapOffsets=sanitizeGapOffsetsForStart(start,totalCount,gapOffsets,m?.detail?.length||0);
  }
  syncParamControls(false);
  change();
  rememberPreset();
 };
 function applyConfigSettings(value){
  const settings=value??defaultConfigSettings();
  skippedConfigIds=(settings.skippedConfigIds??[]).filter(id=>p.configs.some(c=>c.id===id));
  if(skippedConfigIds.length===p.configs.length)skippedConfigIds=[];
  const bands=value?layoutBandsOf(value):defaultLayoutBands(p,skippedConfigIds);
  if(bands.length){
   totalCount=bandsTotal(bands);
   gapOffsets=gapOffsetsFromLayoutBands(bands);
  }else{
   totalCount=activeConfigs(p,skippedConfigIds).length;
   gapOffsets=[];
  }
  syncParamControls(false);
 }
 function setStartPosition(nextStart){
  const detailLen=m?.detail?.length||0;
  if(gapOffsets.length&&totalCount>0){
   const candidateOffsets=start>0
    ? gapOffsets.map(o=>start+o).filter(pos=>pos>nextStart).map(pos=>pos-nextStart)
    : gapOffsets;
   gapOffsets=sanitizeGapOffsetsForStart(nextStart,totalCount,candidateOffsets,detailLen);
  }
  start=nextStart;
  change();
 }
 function toggleGapAtPosition(pos){
  if(!m||m.pending||busyKind||queueRun||!start||pos<=start)return;
  if(!Number.isSafeInteger(totalCount)||totalCount<=0)return;
  const offset=pos-start;
  if(gapOffsets.includes(offset)){
   gapOffsets=gapOffsets.filter(o=>o!==offset);
   syncParamControls(false);
   change();
   rememberPreset();
   status(`已取消第 #${pos} 张间隔图，后续配置已自动顺移回位`,'未保存');
   return;
  }
  const candidate=[...gapOffsets,offset].sort((a,b)=>a-b);
  const nextBands=layoutBandsFromGapOffsets(totalCount,candidate);
  const nextSpan=bandsSpan(nextBands);
  if(offset>=nextSpan){
   status('只能将配置图范围内的中间图片设为间隔原图','提示');
   return;
  }
  if(start+nextSpan-1>m.detail.length){
   issue(Error('标记此间隔图后配置图将超出详情图总数，请先确认首图位置或跳过配置'));
   return;
  }
  gapOffsets=candidate;
  syncParamControls(false);
  change();
  rememberPreset();
  status(`已将第 #${pos} 张设为间隔原图，后续配置自动顺移`,'未保存');
 }
 function toggleSkipList(open){
  $('dd-skip-list').hidden=!open;
  $('dd-skip-toggle').setAttribute('aria-expanded',String(open));
  if(open)$('dd-skip-list').scrollTop=0;
 }
 function buildSkipList(){
  toggleSkipList(false);
  const allRuns=activeVersionRuns(p,[]);
  const interleaved=hasInterleavedVersionRuns(allRuns);
  const renderOption=(c,includeVersion=false)=>{
   const labelText=configDisplayLabel(c,includeVersion);
   const row=node('label','','dd-skip-option'+(c.suggestedSkip?' suggested':''));
   row.title=labelText+(c.suggestedSkip?'（建议跳过）':'');
   const input=node('input',''),caption=node('span',labelText);
   input.type='checkbox';input.value=c.id;
   if(c.suggestedSkip)caption.append(node('small','建议跳过'));
   input.onchange=()=>{
    const chosen=new Set(skippedConfigIds);
    if(input.checked)chosen.add(c.id);else chosen.delete(c.id);
    editSkips(chosen);
   };
   row.append(input,caption);
   return row;
  };
  // 单版本或存在非连续穿插版本（如「标准版主播推荐」穿插在中间）时，严格保持工作台原顺序（绝不把穿插配置抽到底部）。
  if(p.versions.length<=1||interleaved){
   const ordered=p.configs.toSorted((a,b)=>Number(b.suggestedSkip)-Number(a.suggestedSkip));
   const wrap=node('div','','dd-skip-group-items');
   wrap.append(...ordered.map(c=>renderOption(c,p.versions.length>1)));
   $('dd-skip-list').replaceChildren(wrap);
   return;
  }
  const versionGroups=p.versions.map((ver,vIdx)=>({
   version:ver,
   index:vIdx,
   configs:p.configs
    .filter(c=>(c.version.trim()||'未分版')===ver)
    .toSorted((a,b)=>Number(b.suggestedSkip)-Number(a.suggestedSkip))
  })).filter(g=>g.configs.length);
  $('dd-skip-list').replaceChildren(...versionGroups.map(group=>{
   const box=node('div','','dd-skip-group');
   box.dataset.versionIndex=String(group.index);
   const head=node('div','','dd-skip-group-head');
   const title=node('span',`${versionGroupTitle(group.version,group.index,versionGroups.length)}（${group.configs.length} 套）`,'dd-skip-group-title');
   title.dataset.versionIndex=String(group.index);
   const btn=node('button','跳过整版','dd-skip-group-btn');
   btn.type='button';
   btn.dataset.skipVersion=String(group.index);
   btn.onclick=()=>{
    idle();
    const ids=group.configs.map(c=>c.id);
    const allSkipped=ids.every(id=>skippedConfigIds.includes(id));
    const chosen=new Set(skippedConfigIds);
    if(allSkipped)ids.forEach(id=>chosen.delete(id));
    else ids.forEach(id=>chosen.add(id));
    editSkips(chosen);
   };
   head.append(title,btn);
   const items=node('div','','dd-skip-group-items');
   items.append(...group.configs.map(c=>renderOption(c,false)));
   box.append(head,items);
   return box;
  }));
 }
 function editSkips(chosen){
  const ids=p.configs.filter(c=>chosen.has(c.id)).map(c=>c.id);
  if(ids.length===p.configs.length){
   issue(Error('至少保留一套参与配置'));stage();return;
  }
  if(equal(ids,skippedConfigIds))return;
  skippedConfigIds=ids;
  if(manualBindings.length){
   const skippedSet=new Set(ids);
   manualBindings=manualBindings.filter(b=>b.mode!=='config'||!skippedSet.has(b.configId));
  }
  totalCount=activeConfigs(p,ids).length;
  gapOffsets=sanitizeGapOffsetsForStart(start,totalCount,gapOffsets,m?.detail?.length||0);
  syncParamControls(false);
  change();
  refreshUnplannedDifferences();
  rememberPreset();
 }
 on('dd-gap-mark-toggle',()=>{
  if(!m||m.pending||busyKind||queueRun)return;
  if(!start){
   status('请先点击选择第 1 张配置图，再标记中间间隔图','提示');
   return;
  }
  gapMarkMode=!gapMarkMode;
  if(gapMarkMode)manualBindMode=false;
  render();
 });
 on('dd-gap-mark-done',()=>{
  if(!gapMarkMode)return;
  gapMarkMode=false;
  render();
 });
 on('dd-manual-bind-toggle',()=>{
  if(!m||m.pending||busyKind||queueRun)return;
  manualBindMode=!manualBindMode;
  if(manualBindMode)gapMarkMode=false;
  render();
 });
 on('dd-manual-bind-reset',()=>{
  if(!m||m.pending||busyKind||queueRun)return;
  if(!manualBindings.length){manualBindMode=false;render();return;}
  const wasPureManual=!start;
  manualBindings=[];
  // 从 start === 0 纯手工绑定态恢复自动顺位时，还原为当前有效参与配置总张数且无间隔。
  if(wasPureManual&&p){
   totalCount=activeConfigs(p,skippedConfigIds).length;
   gapOffsets=[];
   syncParamControls(false);
  }
  change();
  status('已清除全部手工绑定，恢复自动顺位','未保存');
 });
 const skipSuggestions=()=>p.configs.filter(c=>c.suggestedSkip&&!c.skuId&&!skippedConfigIds.includes(c.id));
 on('dd-skip-toggle',()=>toggleSkipList($('dd-skip-list').hidden));
 on('dd-skip-suggested',()=>{
  idle();editSkips(new Set([...skippedConfigIds,...skipSuggestions().map(c=>c.id)]));
 });
 on('dd-clear-gaps',()=>{
  idle();
  if(!gapOffsets.length)return;
  gapOffsets=[];
  syncParamControls(false);
  change();
  rememberPreset();
  status('已清除全部间隔图，恢复连续顺位','未保存');
 });
 function showConfigSettings(locked){
  const remaining=p.configs.length-skippedConfigIds.length;
  const skipped=p.configs.filter(c=>skippedConfigIds.includes(c.id)),suggested=skipSuggestions();
  const summarizeSkipped=()=>{
   if(p.versions.length>1&&skipped.length>1){
    const parts=[];
    const consumed=new Set();
    for(const ver of p.versions){
     const group=p.configs.filter(c=>(c.version.trim()||'未分版')===ver);
     if(group.length>1&&group.every(c=>skippedConfigIds.includes(c.id))){
      parts.push(`整版「${ver}」（${group.length} 套）`);
      group.forEach(c=>consumed.add(c.id));
     }
    }
    for(const c of skipped)if(!consumed.has(c.id))parts.push(configDisplayLabel(c));
    return parts.join('、');
   }
   return skipped.map(configDisplayLabel).join('、');
  };
  const summary=skipped.length?'已跳过：'+summarizeSkipped()+' · 按剩余 '+remaining+' 套定位':
   suggested.length?'检测到 '+suggested.map(configName).join('、')+'（无 SKU）':'';
  txt('dd-skip-summary',summary);
  $('dd-skip-summary').title=summary;
  $('dd-skip-summary').hidden=!summary;
  $('dd-skip-bar').hidden=!summary;
  txt('dd-skip-toggle',summary?'调整':'跳过配置');
  // 三种编辑模式共用张数和勾选入口，按当前模式放入对应控件槽位。
  const controls=$(pendingMode?'dd-pending-config':publishing?'dd-publish-config':'dd-maint-config');
  if($('dd-params').parentElement!==controls)controls.prepend($('dd-params'));
  const toggleParent=summary?$('dd-skip-bar'):controls;
  if($('dd-skip-toggle').parentElement!==toggleParent){
   const focused=root.activeElement===$('dd-skip-toggle');
   toggleParent.append($('dd-skip-toggle'));
   if(focused)$('dd-skip-toggle').focus();
  }
  $('dd-skip-suggested').hidden=!!skipped.length||!suggested.length;
  $('dd-skip-suggested').disabled=locked||remaining===suggested.length;
  $('dd-skip-suggested').title=remaining===suggested.length?'请逐条勾选并保留至少一套参与配置':'';
  for(const input of $('dd-skip-list').querySelectorAll('input')){
   input.checked=skippedConfigIds.includes(input.value);
   input.disabled=locked||remaining===1&&!input.checked;
  }
  for(const groupEl of $('dd-skip-list').querySelectorAll('.dd-skip-group')){
   const vIdx=Number(groupEl.dataset.versionIndex);
   const ver=p.versions[vIdx]||'未分版';
   const groupConfigs=p.configs.filter(c=>(c.version.trim()||'未分版')===ver);
   const skippedInGroup=groupConfigs.filter(c=>skippedConfigIds.includes(c.id)).length;
   const activeInGroup=groupConfigs.length-skippedInGroup;
   const allSkipped=groupConfigs.length>0&&skippedInGroup===groupConfigs.length;
   const titleEl=groupEl.querySelector('.dd-skip-group-title');
   if(titleEl){
    const baseTitle=versionGroupTitle(ver,vIdx,p.versions.length);
    titleEl.textContent=skippedInGroup>0
     ? `${baseTitle}（已跳过 ${skippedInGroup}/${groupConfigs.length}）`
     : `${baseTitle}（${groupConfigs.length} 套）`;
   }
   const btn=groupEl.querySelector('.dd-skip-group-btn');
   if(btn){
    const wouldEmptyAll=!allSkipped&&remaining<=activeInGroup;
    btn.textContent=allSkipped?'恢复整版':'跳过整版';
    btn.setAttribute('aria-pressed',String(allSkipped));
    btn.disabled=locked||wouldEmptyAll;
    btn.title=wouldEmptyAll?'至少保留一套参与配置，不可跳过全部版本':(allSkipped?`恢复「${ver}」全部 ${groupConfigs.length} 套`:`一键跳过「${ver}」全部 ${groupConfigs.length} 套`);
   }
  }
  $('dd-config-guidance').hidden=true;
  txt('dd-config-note','');
  let curPresetApplied=false;
  try{curPresetApplied=!!p.preset&&equal(layoutBandsOf(p.preset),buildCurrentLayoutBands())&&equal(p.preset.skippedConfigIds??[],skippedConfigIds);}catch{}
  $('dd-preset').hidden=!publishing;
  txt('dd-active-count','参与 '+remaining+' 套');
  $('dd-save-preset').hidden=!!saved||!presetSaveError;
  $('dd-save-preset').disabled=locked||!!presetSave||curPresetApplied;
  txt('dd-preset-state',saved?'沿用已存定位':presetSave?'正在记住…':presetSaveError||
   (presetRead?'正在读取…':presetError||(curPresetApplied?(presetRemembered?'已自动记住':'预设已应用'):'')));
 }
 function startPresetRead(){
  const snap=snapshotView(),item=p,request=presetRead={};
  // 读取期间仍可切换商品或编辑。旧回包不得覆盖新模式、链接或配置草稿。
  request.promise=(async()=>{
   try{
    // 重新进入同一商品时，等该商品的自动保存写完再读。
    const pending=presetWrites.get(presetKey(item));
    if(pending)await pending.promise;
    if(!sameDraft(snap))return;
    const value=await call('read-preset',item,{includeNasMeta:true});
    if(!sameDraft(snap))return;
    item.presetNasVersion=value===null?null:extractNasVersion(value);
    item.preset=value===null?null:validatePreset(item,stripNasMeta(value));
    if(!saved){
     const previous=skippedConfigIds;
     applyConfigSettings(item.preset);render();
     if(!equal(previous,skippedConfigIds))refreshUnplannedDifferences();
    }
   }catch(e){
    if(!sameDraft(snap))return;
    const hadPreset=!!item.preset;
    item.preset=null;item.presetNasVersion=null;
    presetError='预设读取失败，请重新核对张数与跳过配置 · '+formatReadableError(e);
    if(!saved&&hadPreset){applyConfigSettings();render();refreshUnplannedDifferences();}
   }finally{
    if(presetRead===request){presetRead=null;if(p&&dialog.open)stage();}
   }
  })();
  stage();
  return request.promise;
 }
 function rememberPreset(){
  if(!publishing||saved||busyKind||queueRun)return;
  const item=p,key=presetKey(item),snap=snapshotView();
  let value;
  // 改分段张数时允许暂时不平账，只有通过预设校验的值才写入。
  try{value=validatePreset(item,configSettings());}catch{return;}
  const samePreset=(a,b)=>!!a&&!!b&&equal(layoutBandsOf(a),layoutBandsOf(b))&&equal(a.skippedConfigIds??[],b.skippedConfigIds??[]);
  const pending=presetWrites.get(key);
  if(pending?presetSave===pending&&samePreset(value,pending.value):samePreset(value,item.preset)){
   if(!pending&&presetSaveError){presetSaveError='';showConfigSettings(false);}
   return;
  }
  const request=presetSave={value};
  presetSaveError='';
  presetWrites.set(key,request);
  // 每条链接按编辑顺序写入，使用发起时的店铺和商品。旧回执只更新原视图。
  request.promise=Promise.resolve(pending?.promise).then(async()=>{
   try{
    if(!allowed()||shop().id!==item.shopId)throw Error('店铺或权限已变化');
    const expectedVersion=item.presetNasVersion??null;
    const stored=await call('save-preset',item,{preset:value,expectedVersion,sourceKind:'manual_ui'});
    const cleanStored=stripNasMeta(stored);
    if(!equal(validatePreset(item,cleanStored),value))throw Error('预设回读不一致');
    item.presetNasVersion=extractNasVersion(stored);
    if(!isCurrent(snap))return;
    item.preset=value;presetError='';presetRemembered=true;
    if(!m&&sameDraft(snap))dirty=false;
   }catch(e){
    if(isCurrent(snap)&&presetSave===request)presetSaveError='自动记住失败，可继续定位或重试 · '+formatReadableError(e);
   }finally{
    if(presetWrites.get(key)===request)presetWrites.delete(key);
    if(isCurrent(snap)&&presetSave===request){presetSave=null;stage();}
   }
  });
  showConfigSettings(false);
  return request.promise;
 }
 on('dd-save-preset',()=>{idle();return rememberPreset();});
 const overviewFilters={
  all:['全部',()=>true],
  missing:['未定位',item=>!item.record],
  mapped:['已定位',item=>!!item.record],
  upgrade:['含升级包',item=>item.configs.some(c=>/颜值|升级包/.test(c.name+' '+c.shortName))]
 };
 const mergeFullConfigs=(summaries,item)=>{
  const localById=new Map((readFullConfigs?readFullConfigs():[]).map(c=>[c.id,c]));
  const source=Array.isArray(summaries)
   ? summaries.filter(c=>c&&c.shopId===item.shopId&&c.productId===item.workbenchProductId)
   : item.configs.map(c=>({...c,shopId:item.shopId,productId:item.workbenchProductId,spu:item.spu}));
  return source.map(c=>{
   const local=localById.get(c.id);
   return {...local,...c,skuExportMode:local?.skuExportMode??c.skuExportMode,hiddenModules:local?.hiddenModules??c.hiddenModules};
  });
 };
 // NAS 显式顺序才是换图顺序；旧索引没有完整顺序字段时保留原顺序。
 const replaceSummaries=head=>{
  if(!Array.isArray(head?.summaries))throw Error('工作台配置索引读取不完整');
  const rows=head.summaries;
  return rows.every(c=>Number.isFinite(c?.workspaceOrder))
   ? [...rows].sort((a,b)=>a.workspaceOrder-b.workspaceOrder||(a.id<b.id?-1:a.id>b.id?1:0))
   : rows;
 };
 // 预关联和执行前冻结校验共用同一份本店索引、整链详情与已存定位。
 const readBatchLink=async(shopId,pid)=>{
  const current=shop();
  if(current?.id!==shopId||!allowed())throw Error('店铺或权限已变化');
  const summaries=replaceSummaries(await readIndex(shopId,{forceFresh:true}));
  const identity={shopId,workbenchProductId:pid};
  const relations=await call('relations',identity);
  const product=products(summaries,current,relations).find(p=>p.workbenchProductId===pid);
  if(!product||shop()?.id!==shopId)throw Error('链接已变化或已归档');
  await ensureLinkLoaded?.(product.configs.map(c=>c.id));
  const record=await call('read',identity);
  return {product,record,full:mergeFullConfigs(summaries,product),addonSnapshot:readAddonSnapshot?.(shopId,pid)??null};
 };
 // 预验只核对下一次原位回写的条件，既不写定位也不变更任务。正式回写时用最新原文再验一次。
 const validateWriteback=(item,saved,next,owners)=>{
  const issues=bindingDiff(item,saved).issues;
  if(issues.length)throw Error(issues.join('；')+'，请在详情图定位中人工重绑');
  if(isNasStorage()&&!extractNasVersion(saved))throw Error('缺少原定位版本，请刷新核对');
  const normalized=validate(item,{...stripNasMeta(next),reviewedDifferences:true},saved);
  normalized.reviewedDifferences=true;
  if(owners&&![saved,normalized].every(r=>equal(r.detail.map(s=>s.configId||null),owners)))
   throw Error('图位归属已变化，已取消自动回写，请核对定位');
  return normalized;
 };
 // 旧队列可能已停留很久。重定位预览每次按当前店强制读索引与主备关联，全批共用一次，
 // 不回落到打开任务时的缓存。保存时仍另读一次，防止预览后又有其他人增删配置。
 const readRelocationIndex=async(link,active)=>{
  const current=shop(),actor=currentAccount();
  const check=()=>{
   if(!active()||!current||current.id!==link.shopId||shop()?.id!==current.id||currentAccount()!==actor||!allowed())
    throw Error('账号、店铺或权限已变化');
  };
  check();
   const summaries=replaceSummaries(await readIndex(current.id,{forceFresh:true}));
  check();
  const relations=await call('relations',{shopId:current.id,workbenchProductId:link.workbenchProductId});
  check();
   if(!Array.isArray(relations))throw Error('商品主备关联读取不完整');
   return new Map(products(summaries,current,relations).map(item=>[item.workbenchProductId,item]));
 };
 // 新建与原任务重连都用同批回读的配置和定位匹配清单，再用这批数据冻结计划。
 const readExternalFolderSource=async(shopId,targets,active,manifests=[])=>{
  const current=shop();
  if(current?.id!==shopId||!active())return null;
  const summaries=replaceSummaries(await readIndex(shopId,{forceFresh:true}));
  if(!active())return null;
  const pid=targets?.[0]?.workbenchProductId||summaries.find(c=>c.shopId===shopId)?.productId;
  const relations=pid?await call('relations',{shopId,workbenchProductId:pid}):[];
  if(!active())return null;
  if(!Array.isArray(relations))throw Error('商品主备关联读取不完整');
  const byPid=targets&&new Map(targets.map(link=>[link.workbenchProductId,link]));
  const rows=products(summaries,current,relations).filter(item=>!byPid||byPid.has(item.workbenchProductId));
  if(!await readRecordsBatch(shopId,rows,active)||!active())return null;
  for(const row of rows){
   const link=byPid?.get(row.workbenchProductId);
   if(link)row.record=restoreSlotOwners(row.record,link);
  }
  const located=rows.filter(row=>row.record);
  const configIds=located.flatMap(row=>row.configs.map(c=>c.id));
  if(configIds.length)await ensureLinkLoaded?.(configIds);
  if(!active())return null;
  // 读取关联、定位及详情期间可能发生另一次保存。单链接 NAS 清单逐项复核两次索引，不用编辑器旧缓存填补缺版。
  const entries=manifests.flatMap(m=>Array.isArray(m?.data?.entries)?m.data.entries:[]);
  const owner=new Map(summaries.map(row=>[row.id,row.productId]));
  const productIds=new Set(entries.map(row=>row?.productId||owner.get(row?.id)).filter(Boolean));
  let checkedVersions=null;
  if(isNasStorage()&&productIds.size===1){
   const latest=replaceSummaries(await readIndex(shopId,{forceFresh:true}));
   if(!active())return null;
   const [pid]=productIds;
   checkedVersions={pid,versions:confirmedFolderVersions(shopId,pid,summaries,latest)};
  }
  return {products:located,fullConfigs:located.flatMap(item=>mergeFullConfigs(summaries,item)),checkedVersions};
 };
 // 只保留同店、同商品、原版本明确且未漂移的配置。
 function confirmedFolderVersions(shopId,pid,first,last){
  const own=c=>c.shopId===shopId&&c.productId===pid&&!c.deletedAt;
  const latest=new Map(last.filter(own).map(c=>[c.id,c.nasVersion]));
  return new Map(first.filter(c=>own(c)&&nasVersionNumber(c.nasVersion)&&latest.get(c.id)===c.nasVersion).map(c=>[c.id,c.nasVersion]));
 }
 const readLiveSnapshot=async (link,{singleFolder=false}={})=>{
  try{
   const curShop=shop();
   if(!curShop||curShop.id!==link.shopId)return null;
    const summaries=replaceSummaries(await readIndex(link.shopId,{forceFresh:true}));
   const relations=await call('relations',{shopId:link.shopId,workbenchProductId:link.workbenchProductId});
   const latestItem=products(summaries,curShop,relations)
    .find(r=>r.workbenchProductId===link.workbenchProductId&&r.shopId===link.shopId);
   if(!latestItem)return null;
   if(ensureLinkLoaded){
    const linkIds=summaries.filter(c=>c&&c.shopId===latestItem.shopId&&c.productId===latestItem.workbenchProductId&&!c.deletedAt).map(c=>c.id);
    if(linkIds.length)await ensureLinkLoaded(linkIds);
   }
   const latestRecord=restoreSlotOwners(await call('read',latestItem),link);
   const requireNasVersion=singleFolder&&isNasStorage();
   if(requireNasVersion){
    const latest=replaceSummaries(await readIndex(link.shopId,{forceFresh:true}));
    const versions=confirmedFolderVersions(link.shopId,link.workbenchProductId,summaries,latest);
    if(!link.targets?.length||link.targets.some(t=>!versions.has(t.configId)))
     return {writebackError:'所选配置版本缺失或已变化，请重新核对导出图片',frozenBasis:{}};
   }
   const full=mergeFullConfigs(summaries,latestItem);
   const dirtyIds=readDirtyDraftIds?readDirtyDraftIds():[];
   const hasDirty=dirtyIds.some(id=>full.some(c=>c.id===id));
   const addonSnapshot=readAddonSnapshot?readAddonSnapshot(latestItem.shopId,latestItem.workbenchProductId):null;
   const rebuilt=buildFrozenLinkPlan({
    product:latestItem,
    fullConfigs:full,
    savedRecord:latestRecord,
    candidate:{shopId:latestItem.shopId,workbenchProductId:latestItem.workbenchProductId,allConfigs:true,configIds:[]},
    wantDetail:link.wantDetail,
    wantSku:link.wantSku,
    addonSnapshot,
    dirtyDraftIds:dirtyIds
   });
   const snapshot={frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:hasDirty,fullConfigs:full,requireNasVersion};
   if(link.wantDetail&&latestRecord){
    try{validateWriteback(latestItem,latestRecord,latestRecord,rebuilt.frozenBasis.bindingOwners);}
    catch(err){snapshot.writebackError='定位回写预验未通过：'+err.message;}
   }
   return snapshot;
  }catch{return null;}
 };
 const readSavedRecord=async link=>{
  // 仅在内存中恢复图位。继续任务不预写定位，成功核验后的正常回写才持久化。
  return restoreSlotOwners(await call('read',{shopId:link.shopId,workbenchProductId:link.workbenchProductId}),link);
 };
 const saveDetailMapRecord=async(link,nextRecord,{expectedRecordVersion='',expectedVersion=undefined,sourceKind='replace_commit',manualReview=null,automatic=null}={})=>{
  const curShop=shop();
  if(!curShop||curShop.id!==link.shopId||!allowed())throw Error('店铺或权限已变化，取消回写定位');
  const assertAutomatic=()=>{
   if(automatic&&(!automatic.valid()||currentAccount()!==automatic.actor||!allowed()||shop()?.id!==link.shopId))
    throw Error('任务、账号或权限已变化，已停止更新');
  };
  assertAutomatic();
  const item={shopId:link.shopId,workbenchProductId:link.workbenchProductId};
  const head=await readIndex(item.shopId,{forceFresh:true});
  const relations=await call('relations',item);
  const latestItem=products(automatic?replaceSummaries(head):head?.summaries||[],curShop,relations)
   .find(r=>r.workbenchProductId===link.workbenchProductId&&r.shopId===link.shopId);
  let latestSaved=restoreSlotOwners(await call('read',item),link);
  if(!latestItem||!latestSaved)throw Error('未找到最新商品或原定位记录');
  const expectedVer=typeof expectedRecordVersion==='string'?expectedRecordVersion.trim():'';
  // 自动位移只允许按采集前的原版本保存，禁止套用人工冲突合并或静默重写。
  if(automatic&&(!Array.isArray(relations)||!isNasStorage()||!expectedVer||!expectedVersion||sourceKind!=='auto_realign'||manualReview||
     !equal(latestItem.basis,automatic.product.basis)||!equal(latestItem.relation,automatic.product.relation)||
     latestSaved.productId!==link.doudianProductId))
   throw Error('配置、草稿或定位已变化，请人工核对');
  const canMerge=manualReview?.base&&computeRecordVersion(manualReview.base)===expectedVer;
  let nasExpectedVersion,normalized,saveResp;
  for(let attempt=0;attempt<2;attempt++){
   const currentVer=computeRecordVersion(latestSaved);
   const currentNasVersion=extractNasVersion(latestSaved);
   if(manualReview&&(!expectedVer||!equal(latestItem.basis,manualReview.basis)||
      link.doudianProductId!==latestSaved.productId||isNasStorage()&&!currentNasVersion))
    throw Error('商品、配置或定位版本已变化，请重新核对');
   const changed=(expectedVer&&currentVer!==expectedVer)||
    (expectedVersion!==undefined&&expectedVersion!==currentNasVersion);
   if(changed&&!canMerge){
    const meta=formatUpdatedMeta(latestSaved);
    throw Error(meta?`该商品定位刚被 ${meta} 更新，为防覆盖已取消本次回写，请刷新核对`:'本地定位记录已变化，已取消覆盖，请重新核对定位');
   }
   const draft=changed?mergeRelocationChanges(manualReview.base,nextRecord,latestSaved):nextRecord;
   normalized=validateWriteback(latestItem,latestSaved,draft,manualReview||automatic?null:link.frozenBasis?.bindingOwners);
   if(automatic){
    normalized.reviewedDifferences=false;
    if(!inspectDetailShift(latestItem,latestSaved,automatic.capture,normalized.skippedConfigIds,normalized).pure)
     throw Error('保存前位移复核未通过');
    await automatic.beforeWrite?.();
    assertAutomatic();
    const dirtyIds=readDirtyDraftIds?.();
    if(!Array.isArray(dirtyIds)||latestItem.configs.some(c=>dirtyIds.includes(c.id)))throw Error('未能排除配置草稿，请核对');
   }
   nasExpectedVersion=currentNasVersion;
   if(!allowed()||shop()?.id!==link.shopId||manualReview&&currentAccount()!==manualReview.actor)
    throw Error('账号、店铺或权限已变化，请重新核对');
   try{
    saveResp=await call('save',item,{
     map:stripNasMeta(normalized),
     expectedVersion:nasExpectedVersion,
     sourceKind:sourceKind||'replace_commit',
     ...(expectedVer?{expectedRecordVersion:currentVer}:{})
    });
    break;
   }catch(err){
    // 仅在服务器明确拒绝本次写入时重新读一次。断线或未知结果不重写。
    if(!canMerge||attempt||parseDetailLabError(err)?.code!=='VERSION_CONFLICT')throw Error(formatReadableError(err));
    latestSaved=restoreSlotOwners(await call('read',item),link);
    if(!latestSaved)throw Error('原定位已被删除，请重新核对');
   }
  }
  const savedStored=saveResp?.stored??saveResp;
  const freshRead=await call('read',item);
  const fresh=mergeNasRecordMeta(freshRead,savedStored);
  if(isNasStorage())verifyMapReadback(normalized,savedStored,freshRead,nasExpectedVersion);
  assertAutomatic();

  collected.delete(link.workbenchProductId);
  if(!fresh||!Array.isArray(fresh.detail)||fresh.detail.length!==normalized.detail.length||
     !normalized.detail.every((slot,i)=>{
      const a=replaceImageKey(fresh.detail[i]?.url);
      const b=replaceImageKey(slot?.url);
      return Boolean(a&&b&&a===b);
     })){
   throw Error('保存本地定位后逐张核验不一致，已中止');
  }
  const row=rows.find(r=>r.shopId===link.shopId&&r.workbenchProductId===link.workbenchProductId);
  if(row&&fresh)row.record=fresh;
  if(p&&!dirty&&p.shopId===link.shopId&&p.workbenchProductId===link.workbenchProductId)saved=p.record=fresh;
  if(overview)drawOverview();
  return fresh;
 };
 replaceTasks=createReplaceTaskController({
  overviewBusy:()=>!!overviewRun,shop,mountRoot:root,readFullConfigs,readDirtyDraftIds,readLiveSnapshot,readRelocationIndex,readExternalFolderSource,
  ensureLinkLoaded,readAddonSnapshot,renderReplaceAssets,exportHistoryImages,exportManualImages:exportManualReplaceImages,
  readSavedRecord,saveDetailMapRecord,invoke,toast,allowed,account:currentAccount
 });
 window.detailReplaceTasks=replaceTasks;
 replaceTasks.maintainHistory();
 async function openReplaceTasksDirectly(presetIds=[],options=null){
  if(overviewRun){toast?.('请先停止总览更新定位');return;}
  if(!allowed()){toast?.('当前账号或模式不可使用自动换图任务');return;}
  const curShop=shop();
  if(!curShop)return;
  host.dataset.workbenchTheme=document.documentElement.dataset.workbenchTheme||(document.documentElement.classList.contains('dark')?'dark':'light');
  // 若已有进行中的后台换图任务，或未传新范围且有刚完成的后台结果，直接原样唤回不重拉重置。
  if(replaceTasks?.isRunning?.()&&replaceTasks.lockedShopId()===curShop.id){
   replaceTasks.reopenDialog();
   return {job:replaceTasks.getCurrentJob(),restored:true};
  }
  const chosenIds=Array.isArray(presetIds)?presetIds.filter(Boolean):[];
  if(!chosenIds.length&&!options&&replaceTasks?.hasBackgroundResult?.()&&replaceTasks.getCurrentJob()?.shopId===curShop.id){
   replaceTasks.reopenDialog();
   return {job:replaceTasks.getCurrentJob(),restored:true};
  }
  if(openingReplace)return;
  const stillValid=()=>allowed()&&shop()?.id===curShop.id;
  openingReplace=true;
  try{
   const head=await readIndex(curShop.id);
   if(!stillValid())return;
   const summaries=head?.summaries||[];
   const first=summaries.find(row=>row.shopId===curShop.id&&!row.deletedAt&&!row.productDraft&&!row.emptyLinkDraft)?.productId;
   const key=[product(),p?.workbenchProductId,first].find(id=>id&&!templateLinks.get(curShop.id)?.has(id));
   const relations=key?await invoke({action:'relations',shopId:curShop.id,workbenchProductId:key}):[];
   if(!stillValid())return;
   const list=products(summaries,curShop,relations);
   const loadedRecords=await readRecordsBatch(curShop.id,list,stillValid);
   if(!loadedRecords||!stillValid())return;
   const loadTargetIds=chosenIds.length
    ? chosenIds
    : list.filter(item=>item.record).map(item=>item.workbenchProductId);
   if(ensureLinkLoaded&&summaries.length&&loadTargetIds.length){
    const configIds=summaries
     .filter(c=>c&&c.shopId===curShop.id&&loadTargetIds.includes(c.productId)&&!c.deletedAt)
     .map(c=>c.id);
    if(configIds.length)await ensureLinkLoaded(configIds).catch(()=>{});
   }
   if(!stillValid())return;
   const full=summaries.length?list.flatMap(item=>mergeFullConfigs(summaries,item)):null;
   return replaceTasks.openDialog({
    productsList:list,
    selectedProductIds:chosenIds,
    fullConfigs:full,
    batchOptions:options
   });
  }catch(e){
   toast?.('打开抖店自动换图任务失败：'+formatReadableError(e));
  }finally{
   openingReplace=false;
  }
 }
 replaceSidebar.onclick=()=>openReplaceTasksDirectly([],null);
 window.detailReplaceAutoLinkBatchTasks=()=>AUTO_LINK_BATCH_EDIT_TASKS;
 if(AUTO_LINK_BATCH_EDIT_TASKS){
  const createReader=ownerCurrent=>{
   // 整轮共享一次本店索引和主备关系。每链仍重读已存定位及版本，不沿用上轮缓存。
   let index;
   const prepare=async(shopId,pid)=>{
    const identity={shopId,workbenchProductId:pid};
    index??=(async()=>{
     const head=await readIndex(shopId,{forceFresh:true}),summaries=replaceSummaries(head);
     const relations=await call('relations',identity);
     if(!head.revision||!Array.isArray(relations))throw Error('店铺版本或主备关系待核对');
     return {summaries,revision:head.revision,byId:new Map(products(summaries,shop(),relations).map(p=>[p.workbenchProductId,p]))};
    })();
    const {summaries,revision,byId}=await index;
    if(!ownerCurrent())throw Error('店铺或账号已变化');
    const product=byId.get(pid),record=await call('read',identity);
    if(!product)throw Error('原链接不在最新索引中');
    const full=[];
    const load=async()=>{
     await ensureLinkLoaded?.(product.configs.map(c=>c.id));
     full.push(...mergeFullConfigs(summaries,product));
    };
    const verify=async()=>{
     const latest=await readWorkspaceIndex(shopId,{forceFresh:true,revisionOnly:true});
     if(latest.revision!==revision||!ownerCurrent())throw Error('本轮生成期间工作区已更新，请重新核对');
     const current=await call('read',identity);
     if(!current||computeRecordVersion(current)!==computeRecordVersion(record))throw Error('生成期间定位已变化');
    };
    return {product,full,record,load,verify,addonSnapshot:readAddonSnapshot?.(shopId,pid)??null};
   };
   return prepare;
  };
  // 补建只读原配置、定位和任务，不能借用普通候选或执行入口。
  replaceTasks.stockReader=active=>({
   read:createReader(active),dirty:readDirtyDraftIds,allowed,shop,store:replaceTasks.batchStore(shop().id)
  });
  replaceTasks.captureBatchBasis=captureBatchBasis;
  replaceTasks.linkSavedBatch=async (plan,ownerCurrent=()=>true,onProgress,incremental)=>{
   const prepare=createReader(ownerCurrent);
   const linked=await linkSavedBatch(plan,{shop,store:replaceTasks.batchStore(plan.replaceBasis.shopId),
    readLink:incremental?prepare:readBatchLink,render:renderReplaceAssets,dirty:readDirtyDraftIds,canUse:()=>allowed()&&ownerCurrent(),settingsVersion,onProgress,incremental});
   replaceTasks.rememberBatchResult(linked);
   return linked;
  };
  window.openDoudianReplaceTasks=(presetIds,options=null)=>{
   if(options&&(!options.linkedJobId||options.shopId!==shop()?.id))return toast?.('缺少本店已确认的换图关联');
   return openReplaceTasksDirectly(presetIds,options);
  };
 }
 // 勾选优先，跨筛选保留隐藏项。开始时冻结商品与原版本，后续搜索不改变执行范围。
 function updateScope(){
  const query=$('dd-overview-search').value.trim().toLocaleLowerCase();
  const match=overviewFilters[filter][1];
  const visible=rows.filter(item=>match(item)&&(!query||[item.name,item.spu].some(value=>value?.toLocaleLowerCase().includes(query))));
  const selected=checkedProducts.size>0;
  const items=(selected?rows.filter(r=>checkedProducts.has(r.workbenchProductId)):visible)
   .filter(r=>r.shopId===lockedShop?.id&&r.record&&!r.simulatedOnly&&!r.record.simulated&&!r.record.pending);
  const shown=new Set(visible);
  const hidden=selected?items.filter(r=>!shown.has(r)).length:0;
  const label=selected?'已选':query||filter!=='all'?'筛选内':'全店';
  return {visible,items,label:label+items.length+' 个'+(hidden?'，含隐藏 '+hidden+' 个':'')};
 }
 function showUpdate(run,state){
  if(run!==overviewRun)return;
  if(!updateProgress.isConnected)$('dd-overview-list').before(updateProgress);
  txt('dd-update-status',run.label+' · '+state+' '+run.index+'/'+run.items.length+
   ' · 已更新 '+run.updated+' · 未变 '+run.same+' · 待核对 '+run.errors.length);
  $('dd-update-review').hidden=!run.errors.length;
  $('dd-update-errors').replaceChildren(...run.errors.map(message=>node('li',message)));
  $('dd-update-stop').hidden=$('dd-update-pause').hidden=run.done;
  $('dd-update-pause').disabled=!!run.controller?.signal.aborted;
  txt('dd-update-pause',run.controller?'暂停':'继续');
 }
 async function advanceUpdates(run){
  const controller=run.controller=new AbortController();
  const current=()=>overviewRun===run&&dialog.open&&allowed()&&currentAccount()===run.actor&&shop()?.id===run.shopId;
  const valid=()=>current()&&!controller.signal.aborted;
  showUpdate(run,'准备读取');
  try{
   yieldProbe();
   await releaseBatch();
   if(!valid())return;
   const issue=await withRelocateReader({invoke,shopId:run.shopId,signal:controller.signal,valid,
    onWaiting:()=>showUpdate(run,'等待读取器')},async read=>{
    while(valid()&&run.index<run.items.length){
     const item=run.items[run.index],base=item.record;
     const link={shopId:run.shopId,workbenchProductId:item.workbenchProductId,doudianProductId:base.productId};
     showUpdate(run,'读取 '+item.name);
     let writing=false;
     try{
      const product=(await readRelocationIndex(link,valid)).get(item.workbenchProductId);
      if(!product||!equal(product.basis,item.basis)||!equal(product.relation,item.relation))
       throw Error('商品配置或关联已变化');
      const original=await readSavedRecord(link);
      if(!valid())return;
      if(!original||!extractNasVersion(base)||extractNasVersion(base)!==extractNasVersion(original)||
         computeRecordVersion(base)!==computeRecordVersion(original))throw Error('原定位版本已变化');
      const capture=await read({action:'background',...link,name:item.name});
      if(!valid())return;
      if(capture?.busy||capture?.cancelled||capture?.batchClosed||shiftSessionIssue(capture,product))
       throw Object.assign(Error('请检查抖店登录、店铺或读取器后继续'),{pause:true});
      const result=automaticShiftDraft(product,original,capture);
      if(!result)run.same++;
      else{
       // 已提交的保存等回读完成再暂停，未提交的条目继续时重新采集。
       await saveDetailMapRecord(link,result.draft,{sourceKind:'auto_realign',expectedVersion:extractNasVersion(original),
        expectedRecordVersion:computeRecordVersion(original),automatic:{product,actor:run.actor,capture,
         valid:()=>writing?current():valid(),beforeWrite:()=>{if(!valid())throw Error('已暂停');writing=true;}}});
       run.updated++;
      }
     }catch(error){
      if(!writing&&!valid())return;
      if(error.pause)throw error;
      run.errors.push(item.name+'（'+base.productId+'） '+formatReadableError(error));
     }
     run.index++;
    }
   });
   if(issue)throw Error(issue);
  }catch(error){run.issue=error.message;}
  finally{
   if(overviewRun===run){
    run.controller=null;
    run.done=run.stop||!current()||run.index===run.items.length;
    showUpdate(run,(run.stop||!current()?'已停止':run.done?'已完成':'已暂停')+(run.issue?' · '+run.issue:''));
    if(run.done){overviewRun=null;busyKind='';stage();}
   }
  }
 }
 function launchUpdates(run){
  run.issue='';
  const pending=advanceUpdates(run);
  trackRelease(pending.catch(()=>{}));
 }
 on('dd-overview-update',()=>{
  idle();
  const {items,label}=updateScope();
  if(!overview||!isNasStorage()||!items.length||dirty||openingReplace||replaceTasks.isPending()||currentAccount()!==openedBy)return;
  const frozen=structuredClone(items.map(({workbenchProductId,name,record,basis,relation})=>({workbenchProductId,name,record,basis,relation})));
  busyKind='update';
  overviewRun={items:frozen,label,actor:openedBy,shopId:lockedShop.id,index:0,errors:[],same:0,updated:0};
  stage();
  launchUpdates(overviewRun);
 });
 on('dd-update-pause',()=>{
  const run=overviewRun;
  if(!run)return;
  if(!run.controller)return launchUpdates(run);
  run.controller.abort();showUpdate(run,'暂停中');
 });
 on('dd-update-stop',()=>{
  const run=overviewRun;
  if(!run)return;
  run.stop=true;
  if(run.controller){run.controller.abort();showUpdate(run,'停止中');return;}
  run.done=true;showUpdate(run,'已停止');overviewRun=null;busyKind='';stage();
 });
 // 未运行时不在总览中挂载队列控件，避免空白进度条挤占列表空间。
 const updateProgress=$('dd-update-progress');
 updateProgress.remove();
 const overviewSelection=()=>{
  const scope=updateScope();
  txt('dd-overview-update','一键更新定位（'+scope.label+'）');
  $('dd-overview-update').disabled=!!(busyKind||queueRun||openingReplace||dirty)||!isNasStorage()||!scope.items.length||replaceTasks.isPending();
  const btn=$('dd-overview-replace');
  btn.textContent='自动换图任务（已选 '+checkedProducts.size+' 个）';
  btn.disabled=!!overviewRun||checkedProducts.size===0;
 };
 on('dd-overview-replace',async()=>{
  if(overviewRun)return;
  const head=await readIndex().catch(()=>null);
  const chosenIds=[...checkedProducts];
  if(ensureLinkLoaded&&head?.summaries&&chosenIds.length){
   const configIds=head.summaries
    .filter(c=>c&&chosenIds.includes(c.productId)&&!c.deletedAt)
    .map(c=>c.id);
   if(configIds.length)await ensureLinkLoaded(configIds).catch(()=>{});
  }
  const full=head?.summaries
   ? rows.flatMap(item=>mergeFullConfigs(head.summaries,item))
   : null;
  return replaceTasks.openDialog({
   productsList:rows,
   selectedProductIds:chosenIds,
   fullConfigs:full
  });
 });
 for(const key of Object.keys(overviewFilters))on('dd-filter-'+key,()=>{filter=key;drawOverview();});
 $('dd-overview-search').oninput=drawOverview;
 function drawOverview(){
  const {visible}=updateScope();
  for(const [key,[label,match]] of Object.entries(overviewFilters)){
   const button=$('dd-filter-'+key);
   button.textContent=label+' ('+rows.filter(match).length+')';
   button.setAttribute('aria-pressed',String(key===filter));
  }
  txt('dd-overview-batch','一键分批采集未定位 ('+rows.filter(overviewFilters.missing[1]).length+')');
  overviewSelection();
  $('dd-overview-list').replaceChildren(...visible.map(item=>{
   const {record}=item,key=item.workbenchProductId;
   const row=node('li','','dd-overview-row');
   const check=node('span','','dd-overview-check');
   if(record){
    const box=node('input','');box.type='checkbox';box.checked=checkedProducts.has(key);
    box.setAttribute('aria-label','预选换图 '+item.name);
    box.onchange=()=>{if(box.checked)checkedProducts.add(key);else checkedProducts.delete(key);overviewSelection();};
    check.append(box);
   }
   const identity=node('div','','dd-overview-identity');
   const updatedMeta=record?formatUpdatedMeta(record):'';
   identity.append(
    node('strong',item.name),
    node('small','抖店 ID '+(record?.productId||targetId(item)||'—')+' · SPU '+(item.spu||'—')+(updatedMeta?' · 更新：'+updatedMeta:''))
   );
   const recBands=record?layoutBandsOf(record):[];
   const range=record?[record.start>0?imageRange(record.start,recBands.length?recBands:record.counts):'手工绑定 '+(record.detail?.filter(x=>x.configId).length||0)+' 张',
    record.manualBindings?.length?'含手工绑定':(bandsTotal(recBands)||record.counts.reduce((sum,n)=>sum+n,0))+' 套参与',
    record.skippedConfigIds?.length?'已跳过 '+record.skippedConfigIds.length+' 项':''].filter(Boolean).join(' · '):'—';
   const review=record&&bindingDiff(item,record).issues.length>0;
   const state=node('span',review?'已存 · 待核对':record?'已定位 · 可换图':'未定位','dd-tag-soft '+(record&&!review?'ok':'warn'));
   const actionsBox=node('div','','dd-overview-row-actions');
   const go=node('button',record?'查看调整':'去定位');
   go.type='button';go.onclick=guarded(()=>select(item));
   actionsBox.append(go);
   const doudianEditId=record?(record.productId||targetId(item)):'';
   if(record&&buildDoudianEditUrl(doudianEditId)){
    const redetect=node('button','去抖店重定','plain-btn dd-overview-redetect-btn');
    redetect.type='button';
    redetect.dataset.action='open-doudian-edit';
    redetect.dataset.productId=doudianEditId;
    redetect.onclick=guarded(()=>openDoudianEditPage(doudianEditId));
    actionsBox.append(redetect);
   }
   row.append(check,state,identity,node('span',range,'dd-overview-range'),actionsBox);
   return row;
  }));
  if(!visible.length)$('dd-overview-list').append(node('li',rows.length?'没有符合条件的商品':'本店暂无已保存商品','dd-overview-empty'));
 }
 function updatePendingActionLabels(){
  if(reviewTarget()){txt('btn-save-db','复核定位');return;}
  if(!pendingMode||!lockedShop){
   txt('btn-save-db',preview&&directShift()?'确认位移并保存':'保存定位');
   return;
  }
  const list=pendingStore.list(currentAccount(),lockedShop.id);
  const idx=list.findIndex(it=>it.key===activePendingKey);
  if(list.length>1&&idx>=0){
   txt('btn-save-db',idx+1<list.length?`确认并保存（下一条 ${idx+2}/${list.length}）`:`确认并保存（剩余 ${list.length-1} 条）`);
  }else{
   txt('btn-save-db','确认并保存');
  }
 }
 function populatePendingBindSelect(entry){
  const query=$('dd-pending-bind-search').value.trim().toLocaleLowerCase();
  const selectEl=$('dd-pending-bind-select');
  const currentVal=entry.boundWorkbenchProductId||
   (entry.status!=='unmatched'&&rows.some(r=>r.workbenchProductId===entry.workbenchProductId)?entry.workbenchProductId:'');
  const filtered=rows.filter(r=>!query||[r.name,r.spu,r.doudianProductId].some(v=>String(v||'').toLocaleLowerCase().includes(query)));
  const options=[new Option(rows.length?'请选择本店已保存商品…':'本店暂无已保存商品','')];
  for(const r of filtered){
   const label=`${r.name}${r.spu?' · SPU '+r.spu:''}${r.record?'（已定位）':'（未定位）'}`;
   options.push(new Option(label,r.workbenchProductId,false,r.workbenchProductId===currentVal));
  }
  // 即使筛选词暂不命中已选商品，也保留当前已选值方便查看。
  if(currentVal&&!filtered.some(r=>r.workbenchProductId===currentVal)){
   const selectedRow=rows.find(r=>r.workbenchProductId===currentVal);
   if(selectedRow)options.push(new Option(`${selectedRow.name}${selectedRow.spu?' · SPU '+selectedRow.spu:''}`,selectedRow.workbenchProductId,false,true));
  }
  selectEl.replaceChildren(...options);
  selectEl.value=currentVal;
 }
 function renderPendingBanner(entry){
  const isUnmatched=entry.status==='unmatched';
  $('dd-pending-banner').classList.toggle('is-unmatched',isUnmatched);
  $('dd-pending-banner').classList.toggle('is-conflict',!isUnmatched);
  txt('dd-pending-banner-reason','需确认原因：'+entry.reason);
  const conflictBox=$('dd-pending-banner-conflict');
  if(archivedOwner(entry.conflict)){
   conflictBox.hidden=true;
   txt('dd-pending-banner-reason','该商品曾在其他链接中定位，请核对当前商品和配置图。');
  }else if(entry.conflict){
   conflictBox.hidden=false;
   conflictBox.textContent='冲突详情：'+formatDetailLabError(entry.conflict);
  }else{
   conflictBox.hidden=true;
   conflictBox.textContent='';
  }
  const ver=entry.workbenchVersion||runtimeInfo.appVersion;
  const sourceParts=[
   '来源：抖店详情图定位'+(entry.scriptVersion?' v'+entry.scriptVersion:''),
   '已核验当前账号与工作台'+(ver?' v'+ver:'版本'),
   archivedOwner(entry.conflict)?'请核对右侧配置编号和图序':'核对无误点右侧「确认并保存」将自动跳下一条'
  ];
  txt('dd-pending-banner-source',sourceParts.join(' · '));
  const needsBind=isUnmatched||!rows.some(r=>r.workbenchProductId===entry.workbenchProductId)||/匹配到多个/.test(entry.reason);
  $('dd-pending-bind-box').hidden=!needsBind;
  if(needsBind)populatePendingBindSelect(entry);
 }
 function renderPendingRail(){
  if(!lockedShop)return;
  const list=pendingStore.list(currentAccount(),lockedShop.id);
  txt('dd-pending-rail-title','待核对队列 ('+list.length+' 条)');
  const latest=list.find(it=>it.key===activePendingKey)||list[0];
  txt('dd-pending-rail-time',latest?.receivedTimeText?latest.receivedTimeText+' 收到':'');
  const autoSaved=pendingStore.autoSavedCount(currentAccount(),lockedShop.id);
  txt('dd-pending-rail-foot','仅当前账号、本店、本次工作台进程有效，退出后清空。'+(autoSaved>0
   ? `提示：无冲突的 ${autoSaved} 条已自动保存，这里只列需要你确认的少数项。`
   : '请核对后再保存。'));
  $('dd-pending-list').replaceChildren(...list.map(entry=>{
   const isSelected=entry.key===activePendingKey;
   const isUnmatched=entry.status==='unmatched';
   const boundProd=entry.boundWorkbenchProductId?rows.find(r=>r.workbenchProductId===entry.boundWorkbenchProductId):null;
   const matchedProd=!isUnmatched?rows.find(r=>r.workbenchProductId===entry.workbenchProductId):boundProd;
   const card=node('button','','dd-pending-card'+(isSelected?' is-active':'')+(isUnmatched?' is-unmatched':''));
   card.type='button';
   card.setAttribute('role','option');
   card.setAttribute('aria-selected',String(isSelected));
   card.dataset.pendingKey=entry.key;
   const top=node('div','','dd-pending-card-top');
   const pills=node('span','','dd-pending-card-pills');
   if(isSelected)pills.append(node('span','正在核对','dd-pending-pill is-current'));
   if(isUnmatched)pills.append(node('span','未匹配','dd-pending-pill is-unmatched'));
   else if(!isSelected)pills.append(node('span','待核对','dd-pending-pill is-wait'));
   const countSummary=`${entry.imageCount} 张${entry.setCount?' · '+entry.setCount+' 套':''}`;
   const meta=node('span',`${countSummary} · ${entry.receivedTimeText}`,'dd-pending-card-meta');
   top.append(pills,meta);
   const titleText=matchedProd?matchedProd.name:(!isUnmatched&&entry.matchedProductName?entry.matchedProductName:'抖店 ID '+(entry.productId||'未知'));
   const titleEl=node('div',titleText,'dd-pending-card-title');
   const subText=matchedProd?(matchedProd.spu||entry.spu||('抖店 ID '+entry.productId)):(entry.spu?'SPU '+entry.spu:'');
   const reasonSummary=archivedOwner(entry.conflict)?'需复核定位归属':entry.conflict?'冲突：'+formatDetailLabError(entry.conflict):'原因：'+entry.reason;
   const reasonEl=node('div',reasonSummary,'dd-pending-card-reason'+(isUnmatched?' is-unmatched':''));
   card.append(top,titleEl);
   if(subText)card.append(node('div',subText,'dd-pending-card-sub mono'));
   card.append(reasonEl);
   card.onclick=guarded(()=>selectPendingItem(entry.key));
   return card;
  }));
  updatePendingActionLabels();
 }
 function renderPendingRawThumbs(entry){
  const grid=$('dd-grid');
  const detail=Array.isArray(entry.payload?.detail)?entry.payload.detail:[];
  grid.replaceChildren();
  txt('dd-grid-origin',detail.length?'脚本已回传 '+detail.length+' 张详情图':'暂无详情图');
  $('dd-grid-origin').classList.remove('incomplete');
  $('dd-grid-hint').hidden=true;
  $('dd-gap-mark-toggle').hidden=true;
  $('dd-gap-mark-bar').hidden=true;
  $('dd-manual-bind-toggle').hidden=true;
  $('dd-manual-bind-bar').hidden=true;
  $('dd-range-badge').hidden=true;
  $('dd-legend-manual').hidden=$('dd-legend-protect').hidden=true;
  if(!detail.length){
   grid.append(node('p','脚本未附带详情图列表，可直接忽略此条或重新采集。','dd-empty-grid'));
   return;
  }
  detail.forEach((r,i)=>{
   const n=i+1;
   const btn=node('button','','dd-thumb role-orig');
   btn.type='button';
   btn.disabled=true;
   if(r.pending||!r.url){
    btn.classList.add('is-pending');btn.textContent='#'+n+' · 待加载';grid.append(btn);return;
   }
   btn.title=r.url;
   const pic=node('div','','dd-thumb-pic');
   try{
    const u=new URL(r.url);
    if(u.hostname==='fixture.invalid')pic.append(node('strong','模拟图 '+n));
    else if(/(^|\.)(ecombdimg|byteimg|douyinpic|bytedance)\.com$/i.test(u.hostname)){
     const img=new Image();
     img.referrerPolicy='no-referrer';img.loading='lazy';img.alt='图片不可用';
     img.src=typeof window.detailLabThumbUrl==='function'?window.detailLabThumbUrl(r.url):r.url;
     pic.append(img);
    }else pic.append(node('span','仅链接'));
   }catch{pic.append(node('span','仅链接'));}
   pic.append(node('span','#'+n,'dd-pos-chip'));
   if(entry.payload?.start===n)pic.append(node('span','首图','dd-start-chip'));
   btn.append(pic,node('span','原图预览','dd-thumb-cap'));
   grid.append(btn);
  });
 }
 function renderPendingUnbound(entry){
  pendingUnbound=true;
  epoch++;m=null;start=0;preview=null;dirty=false;saved=null;manualBindings=[];manualBindMode=false;
  stage();
  clearPreview();
  renderPendingRawThumbs(entry);
  txt('dd-pending-preview-title','详情图预览（共 '+entry.imageCount+' 张 · 请先指定本店对应商品）');
  txt('dd-preview-badge','待指定商品');
  txt('dd-preview-empty','请先在中间上方「手动指定本店对应商品」选择对应商品，选定后即可核对编号并保存。');
  $('dd-confirm-label').hidden=false;
  $('dd-confirm-ok').disabled=true;
  $('dd-confirm-ok').checked=false;
  txt('risk','请先手动指定本店对应商品后再确认保存');
  $('btn-save-db').disabled=true;
  $('btn-pending-ignore').disabled=!!busyKind||!!queueRun;
  updatePendingActionLabels();
  status('未匹配本店商品，请手动指定对应商品或点「忽略此条」','未匹配');
 }
 function renderPendingRawFallback(entry,err){
  pendingUnbound=false;
  m=null;start=0;preview=null;dirty=false;
  stage();
  clearPreview();
  renderPendingRawThumbs(entry);
  txt('dd-pending-preview-title','详情图预览（当前项存在核对冲突，请核对上方原因）');
  txt('dd-preview-badge','核对拦截');
  txt('dd-preview-empty','当前回传项未能直接匹配预览，请检查上方原因或手动切换对应商品，也可点击「忽略此条」。');
  $('dd-confirm-label').hidden=false;
  $('dd-confirm-ok').disabled=true;
  $('dd-confirm-ok').checked=false;
  txt('risk','当前存在冲突拦截，核对解决前无法保存');
  $('btn-save-db').disabled=true;
  $('btn-pending-ignore').disabled=!!busyKind||!!queueRun;
  updatePendingActionLabels();
  txt('dd-alerts',err?.message||String(err||'待核对项校验未通过'));
  status(err?.message||'当前待核对项存在冲突，请先处理或忽略','待核对');
 }
 async function selectPendingItem(key,{force=false}={}){
  if(!lockedShop)return;
  const list=pendingStore.list(currentAccount(),lockedShop.id);
  updatePendingTabBadge();
  if(!list.length){
   activePendingKey=null;pendingUnbound=false;m=null;preview=null;start=0;dirty=false;
   clearPreview();$('dd-grid').replaceChildren();txt('dd-alerts','');
   status('当前没有需要人工核对的脚本回传项','脚本待核对');
   stage();
   return;
  }
  const entry=list.find(it=>it.key===key)||list[0];
  const changedKey=entry.key!==activePendingKey;
  if(!force&&!changedKey&&pendingMode&&!pendingUnbound&&m)return;
  activePendingKey=entry.key;
  if(changedKey)$('dd-pending-bind-search').value='';
  renderPendingRail();
  renderPendingBanner(entry);
  const targetWbId=entry.boundWorkbenchProductId||entry.workbenchProductId;
  const targetItem=targetWbId?rows.find(r=>r.workbenchProductId===targetWbId):null;
  if(!targetItem){
   renderPendingUnbound(entry);
   return;
  }
  pendingUnbound=false;
  // 若该待核对项带有 409 冲突或已有记录，先向服务端刷新最新 nasVersion，确保人工核对确认时按最新版本提交。
  if(entry.conflict||targetItem.record){
   const refreshSnap=snapshotView();
   try{
    const latest=restoreSlotOwners(await call('read',targetItem));
    if(!isCurrent(refreshSnap))return;
    if(latest!==undefined)targetItem.record=latest||null;
   }catch{}
  }
  reset(targetItem);
  const old=archivedOwner(entry.conflict);
  if(old&&entry.status==='pending_review'&&entry.workbenchProductId===targetWbId&&!saved)
   reviewOwner={old,external:entry.productId,actor:entry.accountUid};
  try{
   accept(entry.payload,'脚本待核对',true,false,false);
   // 若脚本回传带有有效的跳过配置列表，载入待核对视图时同步回显，保证缩略图编号与脚本一致。
   const knownConfigIds=new Set(p.configs.map(c=>c.id));
   const payloadSkips=entry.payload?.skippedConfigIds;
   if(Array.isArray(payloadSkips)&&payloadSkips.length<p.configs.length&&
      payloadSkips.every(id=>typeof id==='string'&&knownConfigIds.has(id))&&
      new Set(payloadSkips).size===payloadSkips.length){
    skippedConfigIds=p.configs.filter(c=>payloadSkips.includes(c.id)).map(c=>c.id);
   }
   // 若脚本回传带有有效分段布局或套数，载入即自动还原段间隔与预览。
   const activeLen=activeConfigs(p,skippedConfigIds).length;
   const payloadBands=layoutBandsOf(entry.payload);
   if(payloadBands.length&&bandsTotal(payloadBands)===activeLen){
    applyConfigSettings({layoutBands:payloadBands,counts:[activeLen,0],skippedConfigIds});
   }else{
    applyConfigSettings({skippedConfigIds,layoutBands:defaultLayoutBands(p,skippedConfigIds),counts:[activeLen,0]});
   }
   if(m&&!m.pending&&Number.isSafeInteger(entry.payload?.start)&&entry.payload.start>0&&entry.payload.start<=m.detail.length){
    start=entry.payload.start;
   }
   dirty=false;
   txt('dd-alerts','');
   render();
   if(preview?.associationConflict)txt('dd-alerts',[...bindingDiff(p,saved,preview).issues,...preview.differences].join(' · '));
   txt('dd-pending-preview-title',start>0?`详情图预览（已按脚本自动定位第 ${start} 张起）`:'详情图预览（请点击下方第 1 张配置图）');
   status(reviewTarget()?'请核对商品和图序，点击右侧「复核定位」':`正在核对「${p.name}」· 核对无误后勾选右侧确认并保存`,'待确认保存');
  }catch(e){
   dirty=false;
   renderPendingRawFallback(entry,e);
  }
  updatePendingActionLabels();
 }
 $('dd-pending-bind-search').oninput=()=>{
  if(!pendingMode||!lockedShop||!activePendingKey)return;
  const entry=pendingStore.get(currentAccount(),lockedShop.id,activePendingKey);
  if(entry)populatePendingBindSelect(entry);
 };
 $('dd-pending-bind-select').onchange=guarded(async()=>{
  if(!pendingMode||!lockedShop||!activePendingKey)return;
  const val=$('dd-pending-bind-select').value;
  pendingStore.setBoundProduct(currentAccount(),lockedShop.id,activePendingKey,val);
  await selectPendingItem(activePendingKey,{force:true});
 });
 on('btn-pending-ignore',async()=>{
  idle(true);
  if(!pendingMode||!lockedShop||!activePendingKey)return;
  const res=pendingStore.dismiss(currentAccount(),lockedShop.id,activePendingKey);
  syncPendingBadge();
  updatePendingTabBadge();
  dirty=false;
  await selectPendingItem(res.nextKey,{force:true});
  status(res.remaining>0?`已忽略该条待核对项（未改动已存定位），剩余 ${res.remaining} 条`:'已忽略该条待核对项（未改动已存定位），待核对队列已清空','已忽略');
 });
 // 空态始终使用主弹窗内联控件，不依赖冒泡关闭的菜单。
 function updateLoginPill(session){
  const shopName=p?.shop||lockedShop?.name||'';
  if(!shopName)return;
  txt('btn-open-login',session?session.pill:logged?'● '+shopName+' · 已登录':probeToken?'正在核验登录…':probeUnconfirmed?'未能确认店铺':'去登录抖店');
  $('btn-open-login').classList.toggle('online',logged&&!needsLogin);
  $('btn-open-login').classList.toggle('offline',needsLogin);
  $('btn-open-login').title=loginError||(probeToken?'正在后台核验登录状态，如需立即扫码可点击':probeUnconfirmed?'未能确认当前店铺名称，点此打开抖店核对登录状态':'');
  $('dd-login-note').hidden=!probeIssue;
  txt('dd-login-note',probeIssue?loginError:'');
 }
 function stage(){
  const pendingList=lockedShop?pendingStore.list(currentAccount(),lockedShop.id):[];
  const hasPendingItems=pendingMode&&pendingList.length>0;
  const showPendingEmpty=pendingMode&&pendingList.length===0;
  $('tab-overview').setAttribute('aria-selected',String(overview));
  $('tab-single').setAttribute('aria-selected',String(!overview&&!publishing&&!pendingMode));
  $('tab-publish').setAttribute('aria-selected',String(!overview&&publishing&&!pendingMode));
  $('tab-pending').setAttribute('aria-selected',String(pendingMode));
  $('tab-single').disabled=$('tab-publish').disabled=!p&&!rows.length;
  $('btn-open-login').hidden=!p&&!lockedShop;
  $('dd-more').hidden=false;
  const itemMoreHidden=overview||!p;
  for(const id of ['dd-browser-capsule','dd-details'])$(id).hidden=itemMoreHidden;
  $('dd-item-tools').hidden=overview||pendingMode;
  $('dd-body').classList.toggle('overview-mode',overview);
  $('dd-body').classList.toggle('pending-mode',hasPendingItems);
  $('dd-body').classList.toggle('pending-empty-mode',showPendingEmpty);
  $('dd-overview').hidden=!overview;
  $('dd-pending-empty').hidden=!showPendingEmpty||!$('dd-pending-error').hidden;
  $('dd-pending-rail').hidden=!hasPendingItems;
  $('dd-pending-banner').hidden=!hasPendingItems;
  $('dd-pending-controls').hidden=!hasPendingItems;
  $('btn-pending-ignore').hidden=!hasPendingItems;
  $('dd-action-row').classList.toggle('is-pending',hasPendingItems);
  // 待核对模式下将跳过配置区移入中栏，保持三栏顶对齐；离开后还原到工具栏。
  const settingsHost=hasPendingItems&&!pendingUnbound?$('dd-pending-settings-slot'):$('dd-item-tools');
  if($('dd-config-settings').parentElement!==settingsHost)settingsHost.append($('dd-config-settings'));
  updatePendingTabBadge();
  updatePendingActionLabels();
  const session=needsLogin&&(sessionCopy[loginReason]||sessionCopy['signed-out']);
  if(overview){
   $('guide').hidden=true;
   $('partial').hidden=true;
   $('dd-background').hidden=busyKind!=='background'||!!queueRun;
   // 队列进度不重绘总览列表，保留滚动位置与复选框焦点。
   const processed=handled(false),remaining=missing(rows).some(item=>!processed.has(item.workbenchProductId));
   overviewSelection();
   $('dd-overview-batch').disabled=!!(busyKind||queueRun)||!remaining&&!queue.length;
   drawQueue();
   updateLoginPill(session);
   return;
  }
  if(showPendingEmpty){
   $('guide').hidden=true;
   $('partial').hidden=true;
   $('dd-background').hidden=busyKind!=='background'||!!queueRun;
   updateLoginPill(session);
   return;
  }
  if(hasPendingItems&&pendingUnbound){
   $('guide').hidden=true;
   $('partial').hidden=true;
   $('dd-background').hidden=busyKind!=='background'||!!queueRun;
   $('dd-pending-config').hidden=true;
   $('spu-check').hidden=true;
   $('btn-pending-ignore').disabled=!!busyKind||!!queueRun;
   updateLoginPill(session);
   return;
  }
  $('dd-pending-config').hidden=false;
  const id=externalId($('dd-product-id').value);
  const empty=!publishing&&!pendingMode&&!targetId(p)&&!m&&!needsLogin;
  const guide=!pendingMode&&(!m||(needsLogin&&!probeIssue));
  const locked=!!busyKind||!!queueRun;
  syncParamControls(locked||(guide&&!!saved));
  showConfigSettings(locked);
  $('dd-gap-mark-toggle').disabled=locked||!start;
  $('dd-manual-bind-toggle').disabled=locked;
  $('dd-manual-bind-reset').disabled=locked||!manualBindings.length;
  for(const ctrlEl of $('dd-grid').querySelectorAll('.dd-gap-chip,.dd-bind-select'))ctrlEl.disabled=locked;
  $('dd-product-id').disabled=$('dd-shop-input').disabled=locked;
  $('manual-spu').disabled=$('dd-edit-spu').disabled=locked;
  // 核对以链接商品 ID 与工作台 SPU 为准；上市时间不同仅作温和参考提示，不再强行展开手填框或标红阻断。
  const linkSpuMatches=Boolean(m?.productId&&p.spu&&m.productId===p.spu&&m.spu===p.spu);
  const detectedSpuRaw=typeof m?.detected?.spu==='string'?m.detected.spu.trim():'';
  const spuNoteDiff=Boolean(linkSpuMatches&&!m?.linkedOriginalSpu&&detectedSpuRaw&&detectedSpuRaw!==p.spu);
  $('spu-check').hidden=!m;
  $('dd-spu-match').hidden=!linkSpuMatches||spuEditing;
  $('dd-spu-editor').hidden=!m||linkSpuMatches&&!spuEditing;
  if(linkSpuMatches){
   txt('dd-spu-match-text','✓ 链接 SPU 已一致 · '+compactSpu(m.productId)+(spuNoteDiff?'（上市时间仅参考）':''));
  }
  $('btn-pending-ignore').disabled=locked;
  unlock();
  $('guide').hidden=overview||pendingMode||!guide;
  $('bind-title').hidden=!publishing;
  $('batch-options').hidden=publishing||pendingMode;
  $('refresh').hidden=publishing||pendingMode||(!saved&&!(id&&(m||closedWindow)));
  $('inline').hidden=empty?locked:true;
  $('loading').hidden=!locked||busyKind==='background';
  $('guide-go').hidden=empty||locked;
  $('guide-go').classList.toggle('primary',!publishing||!!session);
  $('dd-publish-form').hidden=!publishing||locked;
  $('dd-publish-manual').hidden=!publishing||locked||!session;
  $('partial').hidden=overview||!m?.pending||(needsLogin&&!probeIssue);
  $('dd-background').hidden=busyKind!=='background'||overview&&!!queueRun;
  txt('partial-text',m?.pending?'加载进度 '+m.loaded+'/'+m.detail.length+' · 已核验 '+m.loaded+' 张':'');
  const identity=p.shop+' · '+p.name+(id?' · '+id:'');
  const guidance=loginReason==='security-verification'?'请本人在抖店页面完成安全验证，程序不会代点或接管验证。':'';
  txt('guide-title',busyKind==='background'?'正在后台读取详情图…':locked?'等待当前操作结束…':session?session.title:publishing?'② 抓图定位':empty?'请补充 SPU 或抖店商品链接':p.simulatedOnly?'隔离模拟商品':'按 SPU 采集详情图');
  txt('guide-text',session?[identity,loginError,guidance].filter(Boolean).join(' · '):publishing?'':identity);
  $('guide-text').hidden=!$('guide-text').textContent;
  txt('guide-go',session?session.action:publishing?publishAction:p.simulatedOnly?'隔离模拟':'重新采集');
  updateLoginPill(session);
  drawQueue();
 }
 function render(){
  stage();
  clearPreview();binding();
  const grid=$('dd-grid'),detail=m?.detail||[],before=grid.parentElement.scrollTop;
  grid.replaceChildren();
  const loaded=detail.filter(x=>!x.pending).length;
  txt('dd-grid-origin',detail.length?(liveCapture?'本次采集 · ':saved?'已存定位 · ':'')+'加载 '+loaded+'/'+detail.length+' · 已核验 '+loaded+' 张':'等待采集');
  $('dd-grid-origin').classList.toggle('incomplete',!!m?.pending);
  if(m?.pending)txt('dd-alerts','尚有占位图，已禁用保存。请滚动加载后重新采集。');
  if(!detail.length)grid.append(node('p','打开抖店查看并采集，或通过浏览器脚本回传。点击首张配置图后预览编号。','dd-empty-grid'));
  txt('stat-specs',m?.specs.length||0);txt('stat-skus',m?.skus.length||0);txt('stat-shared',m?.shared.filter(x=>x?.skuIds?.length>1).length||0);
  txt('dd-catalog-source',m?.source||'待采集');
  txt('dd-catalog-detail',m?JSON.stringify({skus:m.skus,shared:m.shared},null,2):'');
  let numbered=[];
  const hasDetail=detail.length>0&&!m?.pending;
  // 严格保持工作台原顺序，绝不按版本名重排（避免穿插版本如「标准版主播推荐」错位）。
  const allOrdered=p?[...p.configs]:[];
  const origNumberById=new Map(allOrdered.map((c,idx)=>[c.id,idx+1]));
  const activeOrdered=p?orderedActiveConfigs(p,skippedConfigIds):[];
  const activeById=new Map(activeOrdered.map(c=>[c.id,c]));
  const interleavedVersions=p?hasInterleavedVersionRuns(activeVersionRuns(p,[])):false;
  const manualConfigCount=manualBindings.filter(b=>b.mode==='config').length;
  const manualProtectCount=manualBindings.filter(b=>b.mode==='protect').length;
  const manualUnassignedCount=manualBindings.filter(b=>b.mode==='unassigned').length;
  const showManualControls=hasDetail&&(manualBindMode||manualBindings.length>0);
  if(showManualControls&&gapMarkMode)gapMarkMode=false;
  $('dd-gap-mark-toggle').hidden=!hasDetail||showManualControls;
  $('dd-gap-mark-toggle').disabled=!!(busyKind||queueRun)||!start;
  $('dd-gap-mark-toggle').setAttribute('aria-pressed',String(gapMarkMode));
  txt('dd-gap-mark-toggle',gapMarkMode?'退出标间隔':gapOffsets.length?`标间隔图 (${gapOffsets.length})`:'标间隔图');
  $('dd-gap-mark-bar').hidden=!hasDetail||!gapMarkMode||!start;
  $('dd-manual-bind-toggle').hidden=!hasDetail;
  $('dd-manual-bind-toggle').disabled=!!(busyKind||queueRun);
  $('dd-manual-bind-toggle').setAttribute('aria-pressed',String(manualBindMode));
  txt('dd-manual-bind-toggle',manualBindMode?'完成手工绑定':manualBindings.length?`手工绑定 (${manualBindings.length})`:'手工绑定');
  $('dd-manual-bind-bar').hidden=!showManualControls;
  if(showManualControls){
   const parts=[`已手工绑定 ${manualConfigCount} 张`,`保护不换 ${manualProtectCount} 张`];
   if(manualUnassignedCount)parts.push(`非配置图 ${manualUnassignedCount} 张`);
   txt('dd-manual-bind-summary',parts.join(' · '));
   $('dd-manual-bind-reset').disabled=!!(busyKind||queueRun)||!manualBindings.length;
  }
  $('dd-grid-hint').hidden=!!start||manualBindings.length>0||!detail.length;
  $('dd-legend-manual').hidden=!showManualControls;
  $('dd-legend-protect').hidden=!showManualControls;
  $('dd-range-badge').hidden=true;txt('dd-range-badge','');
  if((start||manualBindings.length)&&!m?.pending)try{
   const curBands=start?buildCurrentLayoutBands():null;
   if(manualBindings.length){
    const applied=applyManualBindings(p,detail,start||0,curBands||[1,0],skippedConfigIds,manualBindings);
    numbered=applied.detail;
    const boundCount=numbered.filter(x=>x.configId).length;
    txt('dd-range-badge',(start&&curBands?imageRange(start,curBands)+' · ':'')+'有效绑定 '+boundCount+' 张'+(manualProtectCount?' · 保护 '+manualProtectCount+' 张':''));
    $('dd-range-badge').hidden=false;
   }else{
    numbered=plan(detail,start,curBands);
    txt('dd-range-badge',imageRange(start,curBands)+' · 共 '+bandsTotal(curBands)+' 张'+(gapOffsets.length?`（含 ${gapOffsets.length} 张间隔）`:''));
    $('dd-range-badge').hidden=false;
   }
  }catch(e){issue(e);}
  if(numbered.length)try{updatePlan();}catch(e){issue(e);}
  if(pendingMode&&!pendingUnbound){
   txt('dd-pending-preview-title',start>0?`详情图预览（当前定位第 ${start} 张起）`:'详情图预览（请点击下方第 1 张配置图）');
  }
  const frequency=new Map();
  for(const r of detail){if(r.pending)continue;const k=imageKey(r.url);frequency.set(k,(frequency.get(k)||0)+1);}
  // 同顺位的历史手绑只简化图卡标题，列表、选择器及保存记录保留显式归属。
  const natural=preview&&directShift()&&manualBindings.length?plan(detail,start,buildCurrentLayoutBands()):[];
  const mbByPos=new Map(manualBindings.map(b=>[b.position,b]));
  const cfgLabelById=new Map(activeOrdered.map((c,idx)=>{
   const origNumber=origNumberById.get(c.id)??(idx+1);
   const nameText=(c.name||'').trim(),shortText=(c.shortName||'').trim();
   const explicitNumberName=[nameText,shortText].find(s=>/^配置\s*\d+$/.test(s));
   const shortTag=explicitNumberName?explicitNumberName.replace(/\s+/g,''):`配置${origNumber}`;
   const ver=(c.version||'').trim()||'未分版';
   const optionLabel=configDisplayLabel(c,false);
   const fullLabel=configDisplayLabel(c,p.versions.length>1);
   const sameAsTag=!optionLabel||optionLabel.replace(/\s+/g,'')===shortTag;
   return [c.id,{
    number:idx+1,
    origNumber,
    shortTag,
    version:ver,
    optionLabel,
    fullLabel,
    sameAsTag,
    label:optionLabel
   }];
  }));
  detail.forEach((r,i)=>{
   const n=i+1,row=numbered[i],role=row?.role||'original',mb=mbByPos.get(n);
   const slotCfg=row?.configId?activeById.get(row.configId):(row?.number?activeOrdered[row.number-1]:null);
   const slotInfo=slotCfg?cfgLabelById.get(slotCfg.id):null;
   const mbInfo=mb?.mode==='config'?cfgLabelById.get(mb.configId):null;
   const isMappedCfg=role==='v1'||role==='v2';
   const roleClass=mb?.mode==='config'
    ? 'is-manual-config'
    : mb?.mode==='protect'
     ? 'is-manual-protect'
     : mb?.mode==='unassigned'
      ? 'is-manual-unassigned'
      : isMappedCfg
       ? 'seg-0'
       : 'role-'+(role==='original'?'orig':role);
   const canQuickGap=!r.pending&&start>0&&n>start&&!showManualControls&&(isMappedCfg||role==='gap');
   const btn=node('div','','dd-thumb '+roleClass+(gapMarkMode&&canQuickGap?' is-gap-mark-target':''));
   btn.setAttribute('role','option');
   btn.setAttribute('aria-selected',String(start===n));
   btn.dataset.position=String(n);
   if(r.pending){
    btn.classList.add('is-pending');btn.setAttribute('aria-disabled','true');btn.textContent='#'+n+' · 待加载';grid.append(btn);return;
   }
   btn.tabIndex=0;
   const capText=mb?.mode==='config'
    ? (natural[i]?.number===row?.number?'':'手工绑定 · ')+(mbInfo?.shortTag??slotInfo?.shortTag??('配置'+(row?.number??'')))
    : mb?.mode==='protect'
     ? '固定保护 · 不自动换'
     : mb?.mode==='unassigned'
      ? '非配置图'
      : row?.number
       ? (p.versions.length>1&&slotInfo?.version?`${slotInfo.shortTag} · ${slotInfo.version}`:(slotInfo?.shortTag??('配置'+row.number)))
       : role==='gap'?'间隔原图':'原图';
   const activeInfo=mbInfo||slotInfo;
   btn.title=activeInfo&&!activeInfo.sameAsTag?`${capText} · ${activeInfo.fullLabel} · ${r.url}`:activeInfo?`${capText} · ${r.url}`:r.url;
   const pic=node('div','','dd-thumb-pic'),img=new Image(),u=new URL(r.url);
   // 外部 JSON 不得驱动对任意本机或外站的请求，仅显示已知抖店图片域。
   if(u.hostname==='fixture.invalid')pic.append(node('strong','模拟图 '+n));
   else if(/(^|\.)(ecombdimg|byteimg|douyinpic|bytedance)\.com$/i.test(u.hostname)){
    img.referrerPolicy='no-referrer';img.loading='lazy';img.alt='图片不可用';
    img.src=typeof window.detailLabThumbUrl==='function'?window.detailLabThumbUrl(r.url):r.url;
    pic.append(img);
   }else pic.append(node('span','仅链接'));
   pic.append(node('span','#'+n,'dd-pos-chip'));
   if(frequency.get(imageKey(r.url))>1)pic.append(node('span','重复','dd-dup-chip'));
   if(start===n)pic.append(node('span','首图','dd-start-chip'));
   if(canQuickGap){
    const gapChip=node('button',role==='gap'?'取消':'设间隔','dd-gap-chip'+(role==='gap'?' is-gap':''));
    gapChip.type='button';
    gapChip.disabled=!!(busyKind||queueRun);
    gapChip.dataset.gapPos=String(n);
    gapChip.setAttribute('aria-label',role==='gap'?`取消第 #${n} 张间隔图`:`将第 #${n} 张设为间隔原图`);
    gapChip.onclick=e=>{
     e.stopPropagation();
     toggleGapAtPosition(n);
    };
    gapChip.onmousedown=e=>e.stopPropagation();
    gapChip.ondblclick=e=>e.stopPropagation();
    pic.append(gapChip);
   }
   btn.append(pic,node('span',capText,'dd-thumb-cap'));
   if(showManualControls){
    const sel=document.createElement('select');
    sel.className='dd-bind-select';
    sel.setAttribute('aria-label',`第 ${n} 张详情图绑定`);
    sel.disabled=!!(busyKind||queueRun);
    sel.append(new Option('自动顺位',''));
    if(p&&p.versions.length>1&&!interleavedVersions){
     p.versions.forEach((ver,vIdx)=>{
      const members=activeOrdered.filter(c=>(c.version.trim()||'未分版')===ver);
      if(!members.length)return;
      const og=document.createElement('optgroup');
      og.label=versionGroupTitle(ver,vIdx,p.versions.length);
      for(const c of members){
       const info=cfgLabelById.get(c.id);
       if(info)og.append(new Option(info.optionLabel,'config:'+c.id));
      }
      sel.append(og);
     });
    }else{
     for(const [cid,info] of cfgLabelById.entries()){
      sel.append(new Option(p.versions.length>1?info.fullLabel:info.optionLabel,'config:'+cid));
     }
    }
    sel.append(new Option('固定/共用（不自动换）','protect'));
    sel.append(new Option('非配置图（不换图）','unassigned'));
    sel.value=mb?(mb.mode==='config'?'config:'+mb.configId:mb.mode):'';
    sel.onclick=e=>e.stopPropagation();
    sel.onmousedown=e=>e.stopPropagation();
    sel.onchange=e=>{
     e.stopPropagation();
     if(busyKind||queueRun||m.pending)return;
     const val=sel.value;
     const next=manualBindings.filter(b=>b.position!==n);
     if(val.startsWith('config:')){
      const cid=val.slice('config:'.length);
      const info=cfgLabelById.get(cid);
      if(info){
       // 改绑同一配置到新位置时自动清除该配置在旧位置的手工绑定，避免重复绑定
       const deduped=next.filter(b=>!(b.mode==='config'&&b.configId===cid));
       deduped.push({position:n,mode:'config',configId:cid,number:info.number});
       manualBindings=deduped.sort((a,b)=>a.position-b.position);
      }
     }else if(val==='protect'||val==='unassigned'){
      next.push({position:n,mode:val});
      manualBindings=next.sort((a,b)=>a.position-b.position);
     }else{
      manualBindings=next;
     }
     change();
    };
    btn.append(sel);
   }
   btn.onclick=()=>{
    if(busyKind||queueRun||m.pending)return;
    if(gapMarkMode&&start>0&&n>start){
     toggleGapAtPosition(n);
     return;
    }
    if(lastClick?.n===n&&Date.now()-lastClick.at<380){
     lastClick=null;
     if(!m.simulated)guarded(()=>manual('manual-maintain',r.url))();
     return;
    }
    lastClick={n,at:Date.now()};
    setStartPosition(n);
   };
   btn.onkeydown=e=>{
    if(e.target!==btn)return;
    if(e.key==='Enter'||e.key===' '){
     e.preventDefault();
     btn.onclick();
    }
   };
   grid.append(btn);
  });
  grid.parentElement.scrollTop=before;
 }
 function change(){
  markEdited();txt('dd-alerts','');status('请核对配置编号','未保存');render();
 }
 for(const id of ['dd-product-id','dd-shop-input'])$(id).oninput=change;
 on('dd-edit-spu',()=>{spuEditing=true;stage();$('manual-spu').focus();});
 // 输入保持字符串与光标位置，原始上市时间留在 detected 中用于前后端复核。
 function syncSpuInput(){
  const detectedSpu=typeof m.detected?.spu==='string'?m.detected.spu.trim():'';
  $('manual-spu').value=m.spu;
  if($('spu-link-id'))txt('spu-link-id',m.productId||'空');
  txt('spu-detected',detectedSpu||'空');txt('spu-workbench',p.spu||'空');
  const diffTag=$('dd-spu-diff-tag');
  if(diffTag)diffTag.hidden=!(detectedSpu&&detectedSpu!==(p.spu||m.productId));
  txt('spu-error',m.spu?'':'请填入纯数字 SPU');
  $('manual-spu').removeAttribute('aria-invalid');
 }
 $('manual-spu').oninput=()=>{
  if(!m||busyKind||queueRun)return;
  spuEditing=true;markEdited();clearPreview();txt('dd-alerts','');
  const value=$('manual-spu').value;
  const digits=/^\d{1,40}$/.test(value);
  $('manual-spu').setAttribute('aria-invalid',String(!digits));
  txt('spu-error',digits?'':'请填入纯数字 SPU（最多 40 位）');
  status('请核对 SPU 并保存定位','未保存');
  if(value&&!digits)return;
  m={...m,spu:value};$('dd-spu-input').value=value;
  if(start&&value)try{updatePlan();}catch(e){issue(e);}
 };
 function validateCapture(value){
  // 原始图集使用当前商品的勾选，跨商品或重新打开时不沿用采集缓存中的勾选。
  return validate(p,{...value,skippedConfigIds},saved,true,true);
 }
 function refreshUnplannedDifferences(){
  if(m&&!m.pending&&!start)txt('dd-alerts',validateCapture(m).differences.join(' · '));
 }
 let shiftCapture=null;
 function accept(value,channel,raw=false,restored=false,remember=false,bridgeMeta=null,fromCapture=raw){
  // 先显示可操作的冲突归属，避免被泛化为单纯 ID 不符。
  clearPreview();
  const other=value?.shop===p.shop&&ownerOf(rows,p,value.productId);
  if(other)throw Object.assign(Error('同店唯一 · 抖店 '+value.productId+' 已归属 '+other.name+'（'+other.workbenchProductId+'）'),{other});
  // 未能还原的旧记录只展示原图，不用当前配置做顺位预填。版本、并发和回执校验沿用原值。
  if(restored)value=saved=restoreSlotOwners(value);
  const missingOwners=saved?.detail?.some(r=>['v1','v2'].includes(r.role)&&!r.configId);
  const issues=restored||raw&&missingOwners?bindingDiff(p,saved).issues:[];
  // 极早格式只留版数、间隔和图片。沿用原预览与 SKU 缺项提示，绝不把预览当成已核准归属。
  // 已有身份快照却缺槽或争位时，仅展示旧图和冲突，换图始终由完整图位证据决定。
  const hasIdentityList=saved?.bindingConfigs?.length||saved?.mappedConfigs?.length;
  const reviewOnly=issues.length>0&&Boolean(hasIdentityList);
  const next=reviewOnly||raw?validateCapture(value):validate(p,value,saved,false,true);
  // 实际 SPU 只是导航默认值，不能把它当作已绑定 ID 阻断外部脚本首次采回。
  const requested=externalId($('dd-product-id').value);
  if(!requested&&$('dd-product-id').value.trim())throw Error('手填商品 ID 或编辑链接无效');
  if(requested&&requested!==next.productId&&(raw||requested!==p.spu||!!saved))throw Error('手填或已绑定的抖店 ID 与采集结果不符');
  const changed=detailChanged(saved,next);
  // 只处理维护页真实采集，脚本回传、接管和待核对流程保持原有规则。
  shiftCapture=raw&&fromCapture&&saved&&!publishing&&!restored&&!pendingMode&&!bridgeMeta&&!reviewOnly&&!reviewTarget()&&changed?next:null;
  const shift=shiftCapture&&inspectDetailShift(p,saved,next,skippedConfigIds);
  liveCapture=fromCapture&&!restored;
  if(remember)capture=value;
  if(!probeIssue||logged)clearLoginIssue();
  m=next;start=reviewOnly||changed||m.pending?0:raw?(saved?.start||0):m.start;
  $('dd-product-id').value=m.productId;$('dd-product-id').readOnly=true;
  if(!m.shop){$('dd-inspect').open=true;$('extra').showModal();}
  $('dd-shop-input').readOnly=!!m.shop;$('dd-shop-input').value=m.shop;$('dd-spu-input').value=m.detected?.spu||'';
  syncSpuInput();
  txt('dd-shop-detect-note',m.detected.shop?'店名一致':'手动核对');
  // validate 可能为预览重算 mappedConfigs，历史对比只能使用原始回执。
  if(restored){
   saved=p.record=value;
   applyConfigSettings(saved);
   manualBindings=reviewOnly?[]:retainedCaptureBindings(p,saved,m.detail,skippedConfigIds).bindings;
  }
  else if(!raw&&Object.hasOwn(m,'skippedConfigIds')){applyConfigSettings(m);manualBindings=Array.isArray(m.manualBindings)?structuredClone(m.manualBindings):[];}
  else if(!raw){manualBindings=Array.isArray(m.manualBindings)?structuredClone(m.manualBindings):[];}
  else if(saved&&!m.pending&&!reviewOnly){
   if(shift?.pure){
    applyConfigSettings({...saved,layoutBands:shift.bands});
    start=shift.start;
    manualBindings=shift.bindings;
   }else{
    manualBindings=retainedCaptureBindings(p,saved,m.detail,skippedConfigIds).bindings;
   }
  }else{
   manualBindings=[];
  }
  const retainedAlert=raw&&manualBindings.length?`已智能保留 ${manualBindings.length} 处原有图位绑定`:'';
  const verifiedBridgeAlert=bridgeMeta
   ? `脚本回传已核验：来源 ${bridgeMeta.scriptName||bridgeMeta.scriptId||'浏览器脚本'} v${bridgeMeta.scriptVersion||''} · 登录账号 ${bridgeMeta.account?.displayName||bridgeMeta.account?.uid||''} · 工作台 v${bridgeMeta.workbenchVersion||runtimeInfo.appVersion||''}`
   : '';
  txt('dd-alerts',[verifiedBridgeAlert,changed?'图序、数量或采集来源已变化（原 '+saved.detail.length+' 张，现 '+next.detail.length+' 张），请重新点选首图':'',retainedAlert].filter(Boolean).join(' · '));
  if(m.differences.length)txt('dd-alerts',[$('dd-alerts').textContent,...m.differences].filter(Boolean).join(' · '));
  status((verifiedBridgeAlert?verifiedBridgeAlert+' · ':'')+(m.linkedOriginalSpu?'备用 · 实际 SPU '+p.spu+' · 关联原 SPU '+m.linkedOriginalSpu:'链接 SPU '+m.productId)+' · 采集 '+m.skus.length+' 个 SKU · '+m.detail.length+' 张图',restored?storageLabel()+'回读':'待确认');
  if(!restored)editEpoch++;
  const baseline=saved||p.preset||defaultConfigSettings();
  let bandsChanged=false;
  try{bandsChanged=!equal(buildCurrentLayoutBands(),layoutBandsOf(baseline));}catch{bandsChanged=true;}
  dirty=!restored&&(!raw||!!start||!!(saved&&liveCapture&&!m.pending&&!m.associationConflict)||manualBindings.length>0||!!m.manual||bandsChanged||
   !equal(skippedConfigIds,baseline.skippedConfigIds??[]));
  render();
  if(shift&&!preview&&!m.pending)txt('dd-alerts',[shift.summary,...bindingDiff(p,saved).issues,...m.differences].join(' · '));
  if(reviewOnly){
   txt('dd-alerts',issues.join('；')+'。请对照原图核准归属后再保存');
   status(restored?'已展示旧图，未自动重排':'已保留本次采集，请核对归属','待核对');
  }
 }
 function snapshot(){
  if(!m||m.pending)throw Error('请先采集或补全全部图片');
  if(!/^\d{1,40}$/.test($('manual-spu').value))throw Error('请填入纯数字 SPU（最多 40 位）');
  const hasManual=manualBindings.length>0;
  const active=activeConfigs(p,skippedConfigIds);
  const activeCount=active.length;
  // 严格保持工作台原顺序，绝不按版本名重排。
  const ordered=active;
  const bands=(start>0||!hasManual)?buildCurrentLayoutBands():null;
  if(!hasManual&&bandsTotal(bands)!==activeCount)throw Error('配置图合计必须与参与配置数一致');
  if(hasManual&&start>0&&bandsTotal(bands)>activeCount)throw Error('配置图合计不能超过参与配置数');
  const fullName=$('dd-shop-input').value.trim();
  if(fullName!==p.shop)throw Error('请输入锁定店铺全名 '+p.shop);
  // 保存不区分版本：counts 恒为合法 2 元组 [totalMapped, 0]，所有配置槽位统一 role: 'v1' 并明确写入 configId。
  const source={...m};
  delete source.skippedConfigIds;
  delete source.manualBindings;
  delete source.layoutBands;
  let plannedDetail;
  let plannedManualBindings=[];
  let saveCounts;
  if(hasManual){
   const applied=applyManualBindings(p,m.detail,start||0,bands||[1,0],skippedConfigIds,manualBindings);
   plannedDetail=applied.detail;
   plannedManualBindings=applied.manualBindings;
   const mappedCount=plannedDetail.filter(x=>x.configId).length;
   if(mappedCount<=0)throw Error('至少绑定一张配置图后再保存');
   saveCounts=[mappedCount,0];
  }else{
   const baseSlots=plan(m.detail,start,bands);
   plannedDetail=baseSlots.map(slot=>({
    ...slot,
    configId:slot.number!==null?(ordered[slot.number-1]?.id??null):null
   }));
   saveCounts=[activeCount,0];
  }
  const data=validate(p,{...source,shop:fullName,start:start||0,counts:saveCounts,detail:plannedDetail,
   ...(bands&&start>0?{layoutBands:bands}:{}),
   warnings:source.warnings.filter(w=>w!=='已人工调整版本划分，请核对'),
   ...(skippedConfigIds.length?{skippedConfigIds}:{}),
   ...(plannedManualBindings.length?{manualBindings:plannedManualBindings}:{})},saved,false,true);
  if(rebindRequired(p,saved,data).length)data.associationConflict=true;
  if(rows.some(x=>x!==p&&x.spu===data.productId)){data.associationConflict=true;data.differences.unshift('商品 ID 对应本店其他实际 SPU，请切换后核对');}
  return data;
 }
 // 同一次渲染共用本次预览的核验结果。保存仍要比对实时快照并重新读取配置版本。
 let previewShift=null;
 const shiftReview=()=>previewShift?.preview===preview&&previewShift.saved===saved&&previewShift.capture===m&&previewShift.result;
 const directShift=()=>!versionReview&&!preview.manual&&!preview.differences.length&&shiftReview()?.pure;
 const needsConfirmation=()=>!directShift()&&(pendingMode||versionReview||requiresReview(p,preview,saved));
 function updatePlan(){
  preview=snapshot();
  previewShift=shiftCapture===m&&!pendingMode&&!reviewTarget()
   ?{preview,saved,capture:m,result:inspectDetailShift(p,saved,m,skippedConfigIds,preview)}:null;
  const review=needsConfirmation(),canBackfill=!preview.simulated&&!preview.associationConflict;
  const localOnlyStorage=!isAcceptanceMode()&&runtimeInfo.storage==='local';
  const nasStorage=isNasStorage();
  $('dd-confirm-label').hidden=!review;
  $('dd-backfill-notes').hidden=(localOnlyStorage||nasStorage)?false:(!canBackfill||p.hasProductUrl);
  $('dd-spu-backfill-label').hidden=localOnlyStorage||nasStorage||!canBackfill||!!p.spu||!review;
  txt('dd-url-backfill',$('dd-backfill-notes').hidden?'':(nasStorage?sharedLabel()+'（不改写商品链接或 SPU）':localOnlyStorage?'本机测试版存储：仅保存在本机独立目录，不直接改写服务端商品链接或 SPU':'保存时自动补全空白商品链接'));
  // 确认提示按实际原因显示，待核对页签始终要求明确勾选差异确认护栏。
  const hasManual=Boolean(preview.manualBindings?.length);
  const diff=bindingDiff(p,saved,preview),changes=diff.issues;
  const missing=rebindRequired(p,saved,preview);
  const risk=missing.length?'请手工绑定或跳过：'+missing.join('、'):pendingMode?'已核对以上图序与张数差异，确认保存本次定位':
   detailChanged(saved,preview)?'图序、数量或采集来源已变化，请确认新图序':
   changes.length?'已逐项核对配置、SKU 和图位变化，确认更新定位':
   preview.manual?'图片链接已手工校正，请确认图序和编号':
   preview.differences.length?'请确认编号及核对栏差异':
   hasManual&&!equal(saved?.manualBindings??[],preview.manualBindings??[])?'手工指定绑定已调整，请确认每张配置图归属':
   saved&&!equal(saved.skippedConfigIds??[],skippedConfigIds)?'跳过的配置已调整，请确认配置编号':'确认以上编号无误';
  txt('risk',risk);
  const range=preview.start>0?imageRange(preview.start,preview.layoutBands||preview.counts):`手工绑定 ${preview.detail.filter(x=>x.configId).length} 张`;
  txt('dd-preview-badge',pendingMode?'待确认保存':(preview.simulated?'模拟 · ':'')+(preview.start>0?'已框选 ':'')+range);
  const detectedSpu=typeof preview.detected?.spu==='string'?preview.detected.spu.trim():'';
  const linkedOriginalSpu=m.linkedOriginalSpu;
  const expectedRefSpu=p.spu||preview.productId;
  const listingHintValue=!detectedSpu
   ? '空（仅参考）'
   : (detectedSpu!==expectedRefSpu?`${detectedSpu}（仅参考）`:detectedSpu);
  const meta=[
   ...(pendingMode?[['商品',p.name]]:[]),
   ...(nasStorage?[['存储库',sharedLabel()]]:[]),
   ['链接 SPU / 商品 ID',preview.productId],['图序范围',range],
   linkedOriginalSpu?['关联原 SPU',linkedOriginalSpu]:['上市时间（参考）',listingHintValue]
  ];
  const savedUpdatedMeta=saved?formatUpdatedMeta(saved):'';
  const savedNasVer=saved?extractNasVersion(saved):null;
  if(savedUpdatedMeta||savedNasVer){
   meta.push([liveCapture?'已存定位':'最后更新',[savedUpdatedMeta,savedNasVer?'v'+savedNasVer:''].filter(Boolean).join(' · ')]);
  }
  const hasManualSpuChange=linkedOriginalSpu
   ? preview.spu!==linkedOriginalSpu
   : preview.spu!==expectedRefSpu;
  if(hasManualSpuChange)meta.push(['拟补 SPU',preview.spu]);
  if(skippedConfigIds.length)meta.push(['已跳过',p.configs.filter(c=>skippedConfigIds.includes(c.id)).map(configName).join('、')]);
  const active=activeConfigs(p,skippedConfigIds);
  const ordered=active;
  const cfgById=new Map(ordered.map(c=>[c.id,c]));
  if(hasManual){
   const boundIds=new Set(preview.detail.map(x=>x.configId).filter(Boolean));
   const unbound=ordered.filter(c=>!boundIds.has(c.id));
   const protCount=preview.detail.filter(x=>x.protected).length;
   meta.push(['手工绑定',`绑定 ${preview.manualBindings.filter(b=>b.mode==='config').length} 张 · 保护不换 ${protCount} 张`]);
   if(unbound.length)meta.push(['未绑定',unbound.map(configName).join('、')+'（自动换图时跳过详情图）']);
  }
  $('dd-preview-meta').replaceChildren(...meta.map(([label,value])=>{
   const row=node('div','');
   row.append(node('dt',label),node('dd',value));
   return row;
  }));
  // 旧记录没有派生映射。仍按原版本与版内顺序取配置，忽略抖店 SKU 返回顺序。
  const mapped=preview.mappedConfigs??ordered;
  const previewRows=preview.detail.filter(x=>x.role!=='original'||x.manualBinding==='unassigned');
  $('dd-preview-list').replaceChildren(...previewRows.map(x=>{
   const row=node('li','');
   if(x.protected||x.role==='protected'){
    row.append(node('span','#'+x.position+' · 保护','dd-map-position'),node('span','固定/共用保护（不自动换）'));
   }else if(x.manualBinding==='unassigned'){
    row.append(node('span','#'+x.position+' · 非配置','dd-map-position'),node('span','已取消绑定（不自动换）'));
   }else if(x.number){
    const mappedCfg=mapped[x.number-1];
    const cfg=x.configId?cfgById.get(x.configId):(mappedCfg?.id?cfgById.get(mappedCfg.id)||mappedCfg:mappedCfg);
    const cfgText=cfg?configDisplayLabel(cfg):('配置 '+x.number);
    row.title=cfg?configDisplayLabel(cfg,p.versions.length>1):cfgText;
    row.append(node('span','#'+x.position+' · 配置 '+x.number,'dd-map-position'),
     node('span',cfgText+(x.manualBinding==='config'?'（手工绑定）':'')));
   }else{
    row.append(node('span','#'+x.position,'dd-map-position'),node('span','间隔原图（跳过不换）'));
   }
   return row;
  }));
  $('dd-warn-list').replaceChildren(...[...preview.differences,...preview.warnings].map(w=>node('li',w)));
  $('dd-preview-empty').hidden=true;$('dd-preview-content').hidden=false;
  const shift=shiftReview(),alerts=$('dd-alerts');
  if(shift){
   const box=node('details','');
   box.append(node('summary',[shift.summary,...bindingDiff(p,saved).issues,...preview.differences].join(' · ')));
   for(const line of shift.details)box.append(node('div',line));
   alerts.replaceChildren(box);
   if(directShift()){
    box.className='dd-verified-shift';
   }
   updatePendingActionLabels();
  }else if(changes.length||preview.differences.length)txt('dd-alerts',[...preview.differences,...changes].join(' · '));
  if(preview.associationConflict){status(missing.length?'请手工绑定或跳过：'+missing.join('、'):'SKU 关联冲突，保留预览，禁止绑定','已拦截');unlock();return;}
  unlock();
 }
 function unlock(){
  if(preview)$('dd-confirm-label').hidden=!!reviewTarget()||!needsConfirmation();
  $('dd-confirm-ok').disabled=!!busyKind||!!queueRun||!preview||preview.associationConflict;
  $('dd-spu-backfill').disabled=$('dd-confirm-ok').disabled||!$('dd-confirm-ok').checked||
   !/^\d{1,40}$/.test($('manual-spu').value)||$('dd-spu-backfill-label').hidden;
  if($('dd-spu-backfill').disabled&&!busyKind&&!queueRun)$('dd-spu-backfill').checked=false;
  $('btn-save-db').disabled=$('dd-confirm-ok').disabled||
   (!reviewTarget()&&needsConfirmation()&&!$('dd-confirm-ok').checked);
 }
 $('dd-confirm-ok').onchange=()=>{markEdited();unlock();};
 $('dd-spu-backfill').onchange=markEdited;
 function verifyMapReadback(expected,stored,read,previous){
  // 回执与再读使用同一新版本，旧版本原样返回不能冒充成功。
  const version=extractNasVersion(read);
  if(!equal(stripNasMeta(expected),stripNasMeta(stored))||!equal(stripNasMeta(expected),stripNasMeta(read))||
     (isNasStorage()&&(!version||version!==extractNasVersion(stored)||!/^\d+$/.test(version)||
      !/^\d+$/.test(previous)||BigInt(version)<=BigInt(previous))))
   throw Error('旧定位保存后版本或对应记录回读不一致，请核对最新定位');
 }
 async function confirmMap(){
  const actor=currentAccount();
  let transfer=reviewTarget();
  const pendingKey=pendingMode?activePendingKey:preview?.productId;
  const pendingItem=pendingStore.get(actor,lockedShop.id,pendingKey);
  idle();if(!preview||preview.associationConflict||(!transfer&&needsConfirmation()&&!$('dd-confirm-ok').checked)||!equal(snapshot(),preview))throw Error('请重新确认预览');
  let snap=snapshotView();
  busyKind='save';stage();
  try{
   await fresh(snap);
   if(!sameDraft(snap))return;
   if(!preview||preview.associationConflict||(!transfer&&needsConfirmation()&&!$('dd-confirm-ok').checked)||!equal(snapshot(),preview))throw Error('定位发生变化');
   // 确认字段加入后重建配置映射，保证与保存端的规范化回执逐项一致。
   const data=validate(p,{...stripNasMeta(preview),reviewedDifferences:!!directShift()||$('dd-confirm-ok').checked,confirmedAt:new Date().toISOString()},saved);
   const wantsSpu=!preview.simulated&&!p.spu&&data.reviewedDifferences&&$('dd-spu-backfill').checked;
   const expectedVersion=saved?extractNasVersion(saved):null;
   if(actor!==openedBy)throw Error('账号已变化，请重新打开核对');
   if(saved&&isNasStorage()&&!/^[1-9]\d*$/.test(expectedVersion))throw Error('旧定位缺少有效版本，请刷新读取最新定位');
   const sourceKind=pendingMode?'script_bridge':'manual_ui';
   // 同一预览只确认一次。新回传、切号、切店或失权时不再提交或移除待核。
   const current=()=>sameDraft(snap)&&currentAccount()===actor&&shop().id===lockedShop.id&&allowed()&&
    (!pendingMode||!!pendingItem)&&pendingStore.get(actor,lockedShop.id,pendingKey)===pendingItem;
   if(!current())throw Error('账号、店铺或待核内容已变化，请重新核对');
   let result;
   if(!transfer){
    try{
     result=await call('save',p,{map:stripNasMeta(data),expectedVersion,sourceKind,includeBackfill:true,...(wantsSpu?{backfillSpu:true}:{})});
    }catch(error){
     // 人工定位首次保存时才发现历史归属，也直接复用本次预览，不再要求重按保存。
     const old=archivedOwner(error);
     if(!current()||!old||old===p.workbenchProductId||saved||wantsSpu||preview.simulated)throw error;
     reviewOwner={old,external:data.productId,actor};
     transfer=reviewTarget();
     if(!transfer)throw error;
    }
   }
   if(transfer){
    if(saved||wantsSpu||transfer!==reviewTarget())throw Error('商品归属已变化，请重新核对');
    result=await transferMap(p,data,call,invoke,current,transfer,root);
    if(!result){if(current())status('已取消，保留当前预览','待核对');return;}
   }
   if(!current())return;
   const read=await call('read');
   if(!current())return;
   const stored=result?.stored??result,backfill=result?.backfill;
   if(saved&&isNasStorage())verifyMapReadback(data,stored,read,expectedVersion);
   const storedVer=extractNasVersion(stored),readVer=extractNasVersion(read);
   if(!equal(stripNasMeta(stored),stripNasMeta(read))||(storedVer&&readVer&&storedVer!==readVer))throw Error(storageLabel()+'回读与预览不一致');
   const finalRecord=mergeNasRecordMeta(read,stored);
   const urlConcurrent=!p.hasProductUrl&&backfill?.urlSkipped==='already-set';
   const spuConcurrent=!p.spu&&backfill?.spuSkipped==='already-set';
   let actual,refreshError='';
   if(backfill?.urlUpdated||backfill?.spuUpdated||urlConcurrent||spuConcurrent){
    // 只更新弹窗内选中项。直接读取已保存索引，不刷新主表或覆盖它的草稿。
    try{
     actual=(await index(snap,{forceFresh:true}))?.find(row=>row.workbenchProductId===snap.productId);
     if(!actual)throw Error('未找到商品');
    }catch{refreshError='工作台商品索引暂未刷新，请重新打开定位';}
    if(!sameDraft(snap))return;
   }
   // 并发填入 SPU 时，保存端按锁定的库内 SPU 重算身份差异，其余字段仍逐项回读核对。
   const expected=spuConcurrent&&actual&&!equal(stripNasMeta(data),stripNasMeta(stored))?validate(actual,stripNasMeta(data),saved):data;
   if(!equal(stripNasMeta(expected),stripNasMeta(stored)))throw Error(storageLabel()+'回读与预览不一致');
   if(actual)Object.assign(p,actual);
   // 仅回读一致才消费采回快照，避免下一条链接沿用旧商品身份。
   capture=null;
   collected.delete(p.workbenchProductId);
   lastKey='';updateDot();p.record=finalRecord;
   const job=queue.find(x=>x.item===p);if(job){job.data=finalRecord;job.error='';job.skip=false;delete job.sessionReason;}
   // 同一内部链接可能另有待核回传，只清除这次已回读的商品。
   const resolved=pendingStore.resolveSaved(currentAccount(),lockedShop.id,transfer?{key:pendingKey}:{
    key:pendingMode?activePendingKey:'',
    productId:data.productId,
    workbenchProductId:p.workbenchProductId
   });
   syncPendingBadge();
   if(pendingMode){
    const savedName=p.name;
    busyKind='';
    await selectPendingItem(resolved.nextKey,{force:true});
    status(resolved.remaining>0
     ? `已保存「${savedName}」并回读一致，已自动切换下一条（剩余 ${resolved.remaining} 条）`
     : `已保存「${savedName}」并回读一致，脚本待核对已全部清空`,'已保存');
    return;
   }
   reset(p);snap=snapshotView();accept(finalRecord,storageLabel()+'回读',false,true);
   const receipt=[
    backfill?.urlUpdated&&'已自动补全商品链接',
    backfill?.spuUpdated&&'已补全工作台 SPU',
    backfill?.urlSkipped==='local-only'&&(isNasStorage()?sharedLabel():'已保存至本机独立目录（未改动服务端数据）'),
    urlConcurrent&&'商品链接库中已有新值，已保留原值未覆盖',
    spuConcurrent&&'SPU 库中已有新值，已保留原值未覆盖',
    backfill?.spuSkipped==='conflict'&&'SPU 与本店其他链接冲突，定位已保存但未改写工作台 SPU',
    refreshError
   ].filter(Boolean);
   status(['保存成功，完整序列和编号回读一致',...receipt].join(' · '),'已保存');
  }catch(e){if(sameDraft(snap))issue(e);}
  finally{if(isCurrent(snap)){busyKind='';if(p)stage();}}
 }
 on('btn-save-db',()=>confirmMap());
 // 三种输入都只进入预览，用户确认前不会写入测试库。
 function manualContext(item){
  const skipped=new Set(item===p&&!overview?skippedConfigIds:
   (item.record||item.preset)?.skippedConfigIds??autoSkippedConfigIds(item));
  const taken=new Map();
  for(const other of rows){
   if(other===item||other.shopId!==item.shopId)continue;
   for(const key of [other.record?.productId,other.relation?.productId,other.doudianProductId,other.spu]){
    if(item.record?.productId===key&&other.record?.productId!==key)continue;
    if(/^\d{1,40}$/.test(key??'')&&!taken.has(key))taken.set(key,other.name);
   }
  }
  return {workbenchName:item.name,expectedSkuIds:item.skuIds.map(key=>key??''),
   skippedBlankCount:item.configs.filter(c=>!c.skuId&&skipped.has(c.id)).length,
   takenProducts:[...taken].map(([id,name])=>({id,name}))};
 }
 async function collect(snap,action,item,id,locate,run){
  if(!['mock','login','manual-publish'].includes(action)&&(item.urlConflict||[item.doudianProductId,item.relation?.productId,item.record?.productId].some(key=>key&&key!==id)))throw Error('后台 ID 冲突，禁止打开');
  if(action==='background'&&(item.simulatedOnly||item.record?.simulated&&!item.doudianProductId&&!item.relation))throw Error('模拟商品仅可使用模拟队列');
  const manualPage=action==='manual-maintain'||action==='manual-publish';
  if(manualPage||action==='login'||action==='mock')releaseBatch();
  if(readerRelease)await readerRelease;
  let retryUntil=Math.max(lastCancel,lastBackgroundEnd)+12000;
  const payload={doudianProductId:id||'',name:item.name,locate,...(manualPage?manualContext(item):{}),
   ...(action==='mock'?{skuIds:item.skuIds,spu:item.spu,shop:item.shop,ready:34}:{})};
  const active=()=>sameDraft(snap)&&!run?.controller.signal.aborted;
  let value,reopened=false;
  while(active()){
   let current,batchId,request;
   try{
    if(action==='background'){
     current=await openReaderBatch(item,active);
     if(!active()||batch!==current)return;
     // 切换商品只作废旧界面回包。同店下一条等旧采集行结束后继续使用原进程。
     if(current.inflight)await current.inflight.catch(()=>{});
     if(!active())return;
     if(batch!==current)continue;
     batchId=current.id;
     if(!batchId){
      if(run&&Date.now()-lastBackgroundEnd<cooldownMs){
       status('等待冷却后读取下一条','补全未定位');
       await coolDown(run.controller.signal);
       if(!active())return;
      }
      singleRead=snap;
     }
    }
    request=call(action,item,{...payload,...(batchId?{batchId}:{})});
    if(batchId)current.inflight=request;
    value=await request;
    if(value?.errorCode==='NOT_LOGGED_IN'||value?.wrongShop||(value?.shop&&value.shop!==item.shop&&action==='background')){
     if(current)releaseBatch(current);
     break;
    }
    if(batchId&&value?.batchClosed){
     const release=releaseBatch(current);
     if(reopened)break;
     reopened=true;await release;retryUntil=Date.now()+12000;continue;
    }
    if(!value?.busy)break;
   }catch(e){
    const message=e?.message||e;
    if(manualPage&&message==='已关闭手动窗口，未采集'){value=null;break;}
    if(batchId&&message===batchEnded){
     const release=releaseBatch(current);
     if(reopened)throw e;
     reopened=true;await release;retryUntil=Date.now()+12000;continue;
    }
    if(message!==readerBusy)throw e;
    if(replaceTasks?.isRunning?.()){
     toast?.(replaceBusyMessage);
     throw Error(replaceBusyMessage);
    }
   }finally{
    if(request&&current?.inflight===request)current.inflight=null;
    if(singleRead===snap)singleRead=null;
   }
   // 同店隐藏窗口正在退出时只重试占用回执，避免误报登录失效或重发已执行的采集。
   if(!sameDraft(snap))return;
   if(value?.busy&&replaceTasks?.isRunning?.()){
    toast?.(replaceBusyMessage);
    throw Error(replaceBusyMessage);
   }
   if(Date.now()>=retryUntil)throw Error(replaceTasks?.isRunning?.()?replaceBusyMessage:'抖店会话正在使用，请稍后重试');
   await pause(80);
  }
  if(!sameDraft(snap)||value?.cancelled)return;
  if(!allowed()||shop().id!==snap.shopId)throw Error('店铺或权限已变化，请重新打开');
  if(value?.errorCode==='NOT_LOGGED_IN'||value?.wrongShop){
   logged=false;
   throw Object.assign(Error(value.error||'请登录当前店铺'),{code:'NOT_LOGGED_IN',reason:value.reason||(value.wrongShop?'wrong-shop':'signed-out')});
  }
  if(action==='login'||(manualPage&&value===null))return null;
  // 上新续滚必须返回原商品和已锁定店铺，未知店名也不能接续原快照。
  if(action==='manual-publish'&&id&&(value.productId!==id||value.shop!==item.shop))
   throw Error('上新续滚返回的商品 ID 或店铺与原采集不符，请回到原商品');
  if(action!=='mock'){
   logged=value.shop===item.shop;
   if(logged)clearLoginIssue();
   if(!logged&&value.shop)throw Error('错店已阻断 · '+value.shop+' 与 '+item.shop+' 不符');
  }

  return {...value,simulated:action==='mock'};
 }
 async function manual(action,locate,resume=false,{recovery=false,returned=false,publishId}={}){
  let snap=snapshotView();
  if(busyKind==='manual')return protect(false);
  if((recovery||action.startsWith('manual-'))&&(busyKind==='background'||queueRun)){
   if(!await leave(true)||!sameDraft(snap))return;
   const release=leaveView();
   if(dirty){
    reset(p);
    if(saved)accept(saved,'已存定位',false,true);
   }
   snap=snapshotView();
   await release;
   if(!sameDraft(snap))return;
  }
  idle();
  const login=action==='login',publish=action==='manual-publish',auto=action==='background';
  if(!locate&&!login&&!recovery&&dirty&&m&&(!await leave()||!sameDraft(snap)))return;
  idle();
  // 普通上新从列表开始，只有续滚才带回上次采集的商品 ID。
  const id=publishId??(publish&&resume?m?.productId:publish||login?'':externalId($('dd-product-id').value));
  if(resume&&!id)throw Error('请重新采集商品身份');
  if((p.simulatedOnly||p.record?.simulated&&!p.doudianProductId&&!p.relation)&&action==='manual-maintain')throw Error('模拟商品仅可使用隔离模拟');
  if(!id&&!login&&!publish&&action!=='mock')throw Error('请先输入抖店商品 ID 或编辑链接');
  yieldProbe();
  busyKind=auto?'background':action==='mock'?'mock':'manual';txt('dd-alerts','');
  if(login){logged=false;probeUnconfirmed=false;}
  $('dd-companion').hidden=auto||action==='mock';
  if(auto)status('正在后台读取详情图 · '+id,'采集中');
  stage();
  try{
   const value=await collect(snap,action,p,id||(action==='mock'?'9900000000000000901':''),locate);
   if(!sameDraft(snap))return;
   if(value===undefined){status('已取消读取','待采集');return;}
   if(value===null){
    logged=false;clearLoginIssue();closedWindow=true;
    lastBackgroundEnd=Math.max(lastBackgroundEnd,Date.now());
    status(sessionReturned+'，可重新采集或继续队列','待重新核验');
   }
   else if(locate){clearLoginIssue();render();status('已结束图片核对，原定位保持不变');return;}
   else{
    // 验证本身不要求舍弃草稿，只有采回新图并即将替换时才请用户确认。
    if(recovery&&dirty&&m&&(!await protect(true)||!sameDraft(snap)))return;
    if(!allowed()||shop().id!==snap.shopId)throw Error('店铺或权限已变化，请重新打开');
    if(publishId&&value.productId!==publishId)throw Error('采集结果与输入的抖店商品 ID 不符');
    if(publishing&&action==='manual-maintain'&&(value.productId!==id||value.shop!==p.shop))
     throw Error('上新续滚返回的商品 ID 或店铺与原采集不符，请回到原商品');
    if(publish&&!resume){
     // 首次采回可选绑定目标，续滚只更新原商品的图集。
     const candidate=rows.find(x=>!x.record&&x.spu&&x.spu===value.productId);
     const item=candidate||(!p.record?p:rows.find(x=>!x.record))||p;
     if(item!==p){
      reset(item);snap=snapshotView();
      void startPresetRead();
     }
    }
    // 图集和预设可并行读取。进入预览前用最终绑定的工作台链接预设。
    await presetRead?.promise;
    if(!sameDraft(snap))return;
    if(publish&&!resume&&m){reset(p,configSettings());snap=snapshotView();}
    accept(value,auto?'自动读取':'内嵌脚本',true,false,publishing);
    const job=queue.find(x=>x.item===p&&!x.skip);
    if(job&&!m.pending&&!m.associationConflict&&m.shop){job.data=m;job.error='';delete job.sessionReason;}
    if(!publishing&&!m.simulated&&!m.pending&&!m.associationConflict&&m.shop)collected.set(p.workbenchProductId,{item:p,data:m});
    txt('dd-foot-msg',$('dd-foot-msg').textContent+timing(value));
    if(returned)status(sessionReturned+' · '+$('dd-foot-msg').textContent,$('dd-foot-pill').textContent);
    return;
   }
  }catch(e){
   if(sameDraft(snap)){
    if(e.code==='NOT_LOGGED_IN'){needsLogin=true;probeIssue=probeUnconfirmed=false;loginReason=e.reason;loginError=e.message;closedWindow=false;}
    issue(e);
    if(returned)status(sessionReturned+' · '+$('dd-foot-msg').textContent,$('dd-foot-pill').textContent);
   }
   return;
  }
  finally{if(isCurrent(snap)){
   if(auto||action==='mock')lastBackgroundEnd=Math.max(lastBackgroundEnd,Date.now());
   busyKind='';$('dd-companion').hidden=true;if(p)stage();
  }}
  if(!isCurrent(snap))return;
  if(closedWindow&&!locate&&!overview&&!publishing&&!dirty&&!saved&&externalId($('dd-product-id').value)&&!p.simulatedOnly)
   return manual('background',undefined,false,{returned:true});
  if(closedWindow)void probeLogin();
 }
 const openSession=()=>manual(sessionAction(loginReason,overview?'':externalId($('dd-product-id').value)),undefined,false,{recovery:true});
 on('guide-go',()=>needsLogin?openSession():manual(publishing?'manual-publish':p.simulatedOnly?'mock':'background'));
 on('dd-publish-manual',()=>manual('manual-publish'));
 $('dd-publish-form').onsubmit=e=>{
  e.preventDefault();
  return guarded(()=>{
   idle();
   if(!publishing||p.record)throw Error('请选择未绑定的工作台商品');
   const id=externalId($('dd-publish-id').value);
   if(!id)throw Error('请输入纯数字商品 ID 或有效抖店后台编辑链接');
   const other=ownerOf(rows,p,id);
   if(other)throw Object.assign(Error('同店唯一 · 抖店 '+id+' 已归属 '+other.name+'（'+other.workbenchProductId+'）'),{other});
   return manual('background',undefined,false,{publishId:id});
  })();
 };
 on('identify',()=>{
  idle();const id=externalId($('inline-id').value);
  if(!id)throw Error('请输入纯数字 SPU 或有效抖店编辑链接');
  $('dd-product-id').value=id;markEdited();return manual('background');
 });
 on('refresh',()=>manual('background'));
 on('scroll',()=>manual(publishing?'manual-publish':'manual-maintain',undefined,true));
 on('dd-browser-capsule',()=>manual(publishing?'manual-publish':'manual-maintain'));
 on('btn-open-login',openSession);
 // 主窗口接收事件与弹窗生命周期分离。页面只给匹配建议，不提前显示成功。
 window.detailLabBridgeEvents?.(async request=>{
  let decision=request.lookup?{status:'ambiguous'}:{status:'pending_review',reason:'目标店铺索引刷新失败，待核对'};
  try{
   const head=await readIndex(request.shopId,{forceFresh:true},true);
   decision=(request.lookup?bridgeLookup:bridgeDecision)(request,head.summaries);
  }catch{if(!request.lookup)toast('未能读取目标店铺商品索引');}finally{
   await invoke({action:'bridge-reply',requestId:request.requestId,decision}).catch(()=>{});
  }
 },result=>{
  const local=result?.local||{};
  const acct=local.accountUid||currentAccount();
  if(acct!==currentAccount())return;
  // 仅信任工作台决策经原生桥回传的专用原因，不读取网页 payload 自报的模板标记。
  // 此处必须早于入队，否则模板会挤掉真正未匹配的商品并触发绑定提示。
  if(result.status==='unmatched'&&result.reason===TEMPLATE_ONLY_REASON)return;
  const res=pendingStore.recordResult(acct,result);
  syncPendingBadge();
  if(result.status==='saved'){
   toast('定位已保存 · '+result.matchedProductName);
   if(shop().id===local.shopId){
    lastKey='';void updateDot();
    const item=rows.find(x=>x.workbenchProductId===local.id);
    if(item&&(item!==p||!dirty&&!busyKind))item.record=local.map;
    if(dialog.open&&lockedShop?.id===local.shopId){
     updatePendingTabBadge();
     if(res.removed&&$('dd-pending-notice').dataset.targetKey===local.map?.productId)hidePendingNotice();
     if(overview)drawOverview();
     else if(local.map&&item&&item===p&&!pendingMode&&!dirty&&!busyKind&&!publishing){
      // 主动脚本保存已回读，清掉旧选区及提示。正在编辑的内容仍交给版本冲突保护。
      reset(item);
      if(bindingDiff(item,local.map).issues.length)void refreshLatestProductConfig();
      else try{accept(local.map,'脚本回读',false,true);}catch(e){issue(e);}
     }else if(pendingMode){
      if(res.removed&&!pendingStore.get(acct,lockedShop.id,activePendingKey)){
       void selectPendingItem(res.nextKey,{force:true});
      }else renderPendingRail();
     }
    }
   }
   return;
  }
  if(result.status==='pending_review'||result.status==='unmatched'){
   const item=res.item;
   if(item&&!visiblePending(item))return;
   const isUnmatched=item?.status==='unmatched';
   const label=isUnmatched
    ? '抖店 ID '+(item.productId||'未知')
    : (item?.matchedProductName||result.matchedProductName||('抖店 ID '+(item?.productId||'')));
   const prefix=isUnmatched?'脚本未匹配':'脚本待核对';
   const reasonText=item?.reason||result.reason||'请人工核对';
   toast(`${prefix} · ${label}（${reasonText}）· 可点「详情图定位 → 脚本待核对」一键查看`);
   if(dialog.open&&lockedShop?.id===local.shopId){
    updatePendingTabBadge();
    if(pendingMode){
     if(!activePendingKey||!pendingStore.get(acct,lockedShop.id,activePendingKey)){
      void selectPendingItem(item?.key||null,{force:true});
     }else{
      renderPendingRail();
      if(item?.key===activePendingKey)void selectPendingItem(item.key,{force:true});
      else showPendingNotice(`新收到${prefix}：${label}（${reasonText}）`,item?.key);
     }
    }else{
     showPendingNotice(`${prefix} · ${label}（${reasonText}），点击直达核对`,item?.key);
    }
   }
   return;
  }
  toast(result.reason||'脚本回传未处理');
 });
 let pairRequest=0;
 async function showPair(reset=false){
  const box=$('bridge-box');
  const current=++pairRequest;
  if(!box.open)box.showModal();
  $('bridge-code').value='';txt('bridge-state','正在核验工作台账号…');
  try{
   const info=await invoke({action:reset?'bridge-reset':'bridge-info'});
   if(!box.open||current!==pairRequest)return;
   $('bridge-code').value=info.code;
   txt('bridge-state','本机监听中 · '+info.displayName+' · 工作台 v'+info.version);
  }catch(e){if(current===pairRequest)txt('bridge-state','未能核验 · '+String(e));}
 }
 on('btn-pair',()=>showPair());
 on('bridge-copy',async()=>{
  if(!$('bridge-code').value)return;
  $('bridge-code').select();
  try{await navigator.clipboard.writeText($('bridge-code').value);}
  catch{if(!document.execCommand('copy'))throw Error('请按 Ctrl+C 复制');}
  toast('已复制配对码');
 });
 on('bridge-reset',()=>{if(confirm('重置后旧码立即失效，所有脚本需要重新绑定。'))return showPair(true);});
 on('bridge-close',()=>$('bridge-box').close());
 $('bridge-box').onclose=()=>{pairRequest++;$('bridge-code').value='';};
 // 离开编辑页之前拉取快照，失败保留原草稿，不能把读取失败当作空列表。
 let pendingRequest=0;
 async function syncFromBridgePending(snap){
  idle(true);
  const request=++pendingRequest,accountUid=currentAccount(),shopId=lockedShop.id;
  const current=()=>request===pendingRequest&&sameDraft(snap)&&accountUid===openedBy&&
   accountUid===currentAccount()&&shopId===shop().id&&allowed();
  if(!accountUid||accountUid!==openedBy)throw Error('登录账号已变化，请重新打开');
  try{
   const list=await invoke({action:'bridge-pending',shopId,accountUid,all:true});
   if(!current())return false;
   if(!Array.isArray(list)||list.some(v=>v?.uid!==accountUid||v.shop!==shopId||!v.payload?.productId))
    throw Error('待核对回执无效');
   // 仅补入缺项，不能用旧快照覆盖正在核对的内容。
   for(const item of list)pendingStore.upsertLegacyPending(accountUid,shopId,item);
   $('dd-pending-error').hidden=true;
   syncPendingBadge();
   return true;
  }catch{
   if(current()){
    $('dd-pending-error').hidden=false;
    $('dd-pending-empty').hidden=true;
    status('待核对读取失败，请重试','读取失败');
   }
   return false;
  }
 }
 on('bridge-load',()=>mode('pending'));
 on('dd-pending-retry',()=>mode('pending'));
 // 仅采集未定位原链接。异常保留现场，手动跳过后才释放快照。
 function pausedStatus(note=''){
  const reason=queue.find(job=>job.sessionReason)?.error;
  status(['队列已暂停',reason,note].filter(Boolean).join(' · '),'补全未定位');
 }
 async function recoverJob(job){
  idle();
  const snap=snapshotView(),id=targetId(job.item),action=sessionAction(job.sessionReason,id);
  yieldProbe();
  busyKind='manual';$('dd-companion').hidden=false;stage();
  let returned=false;
  try{
   const value=await collect(snap,action,job.item,action==='login'?'':id);
   if(!sameDraft(snap))return;
   // 队列继续时重跑原暂停项，单独打开验证窗不会改写队列快照或当前草稿。
   if(value===null){logged=false;clearLoginIssue();returned=true;lastBackgroundEnd=Math.max(lastBackgroundEnd,Date.now());}
   pausedStatus(sessionReturned+'，可点击「继续」重试原项');
  }catch(e){
   if(!sameDraft(snap))return;
   if(e.code==='NOT_LOGGED_IN'){job.sessionReason=e.reason;job.error=e.message;}
   pausedStatus(e.code==='NOT_LOGGED_IN'?'':e.message||String(e));
  }finally{
   if(isCurrent(snap)){
    busyKind='';$('dd-companion').hidden=true;stage();
    if(returned)void probeLogin(job.item);
   }
  }
 }
 function handled(mock){
  const keys=mock?new Set():new Set(collected.keys());
  if(simulation===mock)for(const job of queue)keys.add(job.item.workbenchProductId);
  return keys;
 }
 function drawQueue(){
  const excluded=handled(false);
  const n=missing(rows).filter(item=>!excluded.has(item.workbenchProductId)).length;
  const done=queue.filter(x=>queueState(x).done).length,size=clampBatchSize(batchSize());
  txt('batch',n>size?'分批补全未定位 ('+size+'/'+n+')':n?'一键补全未定位 ('+n+')':
   queue.length&&!simulation?'查看补全队列':missing(rows).length?'本次未定位商品已采好':'本店已全部定位');
  $('batch').disabled=!n&&(!queue.length||simulation);
  $('batch-size').disabled=!!queueRun;
  txt('progress',(simulation?'模拟 · ':'')+done+' / '+queue.length);
  $('meter').max=queue.length||1;$('meter').value=done;
  txt('q-pause',queueRun?'暂停':'继续');
  $('q-pause').disabled=queueRun?false:!!busyKind||!paused;
  const next=!simulation&&!paused&&!queueRun&&queue.length>0&&n>0;
  $('q-next').hidden=$('batch-done').hidden=!next;
  $('q-next').disabled=!!busyKind;
  $('job-list').replaceChildren(...queue.map(job=>{
   const row=node('div','','job'),state=queueState(job);
   const label=job.skip?'已跳过 · 不计入完成':job.item.record?'已保存':job.error?'已暂停 · '+job.error:state.done?'已采好 '+job.data.detail.length+' 张':job.active?'按 SPU 加载中…':'待处理';
   row.append(node('span',job.item.name+' · '+label));
   const button=(text,fn)=>{
    const b=node('button',text);b.disabled=!!queueRun||!!busyKind;
    b.onclick=guarded(fn);row.append(b);
   };
   if(job.sessionReason&&!job.item.record&&!job.skip)button(job.sessionReason==='security-verification'?'去完成验证':'去登录抖店',()=>recoverJob(job));
   else if(!job.item.record&&!job.skip&&(job.error||state.done))button(state.done?'点我选首图':!targetId(job.item)?'补充链接':job.simulated?'模拟重采':'打开抖店滚屏',async()=>{
    const snap=snapshotView();
    if(!await leave()||!isCurrent(snap))return;
    idle();overview=false;reset(job.item);
    return guarded(async()=>{
     if(state.done){accept(job.data,'队列',true);await startPresetRead();}
     else{
      const preset=startPresetRead();
      if(targetId(p))await manual(job.simulated?'mock':'manual-maintain');
      await preset;
     }
    })();
   });
   if(job.error)button('跳过',()=>{idle();skipJob(job);drawQueue();return run();});
   return row;
  }));
 }
 async function begin(mock){
  const snap=snapshotView();
  if(busyKind==='manual')return protect(false);
  if(!publishing&&queue.length&&simulation===mock&&(paused||queueRun||$('jobs').hidden)){
   $('jobs').hidden=false;
   if(paused&&!queueRun)pausedStatus();
   return;
  }
  if(!await leave()||!isCurrent(snap))return;
  idle();
  if(publishing)throw Error('请先切回维护补全');
  if(dirty){
   const current=m;reset(p);
   if(saved)accept(saved,'已存定位',false,true);
   else if(current&&!current.manual)accept(current,'已采集',true);
  }
  const jobs=selectBatch(rows,batchSize(),handled(mock),mock);
  if(mock!==simulation)queue=[];
  simulation=mock;queue.push(...jobs.map(item=>({item})));$('jobs').hidden=false;
  if(jobs.length)return run();
  stage();
 }
 function coolDown(signal){
  return new Promise(resolve=>{
   const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
   const timer=setTimeout(finish,Math.max(0,cooldownMs-(Date.now()-lastBackgroundEnd)));
   signal.addEventListener('abort',finish,{once:true});
  });
 }
 async function openReaderBatch(item,active){
  if(readerRelease)await readerRelease;
  if(!active())return;
  const current=batch??(batch={});
  if(!current.opening&&!current.id&&!current.unsupported){
   current.opening=(async()=>{
    // 旧版测试桥不支持批次时，保留单条读取路径。
    try{current.id=(await call('open-reader-batch',item))?.batchId;}
    catch(error){
     if((error?.message||error)===readerBusy){
      if(replaceTasks?.isRunning?.()){
       toast?.(replaceBusyMessage);
       throw Error(replaceBusyMessage);
      }
      throw error;
     }
    }
    if(!current.id)current.unsupported=true;
   })();
  }
  try{await current.opening;}
  finally{current.opening=null;}
  return current;
 }
 async function run(){
  const snap=snapshotView();
  idle();yieldProbe();paused=false;
  const run=queueRun={controller:new AbortController(),simulated:simulation};
  const active=()=>queueRun===run&&isCurrent(snap);
  let lastTiming='';
  status('队列正在采集','补全未定位');
  stage();
  try{
   if(readerRelease)await readerRelease;
   if(!active())return;
   for(let index=0;!paused&&lockedShop.id===shop().id;index++){
    // 全店入口分批加入剩余商品。暂停、跳过和恢复仍使用原来的队列。
    if(index===queue.length&&overview&&!simulation)
     queue.push(...selectBatch(rows,batchSize(),handled(false)).map(item=>({item})));
    const job=queue[index];
    if(!job)break;
    if(job.skip||job.item.record||queueState(job).done)continue;
    job.data=null;job.simulated=simulation;job.active=true;job.error='';delete job.sessionReason;
    try{
     const id=targetId(job.item);
     if(!id)throw Error('缺少 SPU 或编辑链接');
     busyKind=simulation?'mock':'background';
     status('正在后台按 SPU 加载详情图 · '+id+lastTiming,'采集中');
     stage();
     const value=await collect(snap,simulation?'mock':'background',job.item,id,undefined,run);
     if(!active())return;
     if(!value){paused=true;break;}
     job.data=validate(job.item,value,job.item.record,true,true);
     if(job.data.pending)throw Error(job.data.loaded+'/'+job.data.detail.length+' 占位需滚屏');
     if(job.data.associationConflict||!job.data.shop||ownerOf(rows,job.item,id))throw Error('请核对店名、SKU 与绑定');
     if(!simulation)collected.set(job.item.workbenchProductId,{item:job.item,data:job.data});
     lastTiming=timing(value);
    }catch(e){
     if(!active())return;
     job.error=e.message||String(e);
     if(e.code==='NOT_LOGGED_IN')job.sessionReason=e.reason||'signed-out';
     paused=true;
    }
    finally{if(active()){
     if(busyKind==='background')lastBackgroundEnd=Date.now();
     busyKind='';job.active=false;stage();
    }}
   }
  }finally{
   if(active()){
    if(readerRelease)await readerRelease;
    if(active()){
     queueRun=null;stage();
     if(paused)pausedStatus();
     else status(($('q-next').hidden?'采集结束，请选择首图':'本批已完成，可先选首图保存或点继续下一批')+lastTiming,'补全未定位');
    }
   }
  }
 }
 on('batch',()=>begin(false));on('q-next',()=>begin(false));
 on('dd-overview-batch',()=>begin(false));
 $('batch-size').onchange=drawQueue;
 on('fold',()=>$('jobs').hidden=true);
 function pauseReading(){
  const queued=!!queueRun;
  if(!queued&&busyKind!=='background')return;
  const release=stopReading();stage();
  if(queued)pausedStatus();
  else status('已取消读取','待采集');
  return release;
 }
 on('dd-cancel-reader',pauseReading);
 on('q-pause',()=>queueRun?pauseReading():run());
}
