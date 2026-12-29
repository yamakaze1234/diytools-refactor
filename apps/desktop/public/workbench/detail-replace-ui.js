import {intentKey,resolvedLink} from './detail-replace-store.js';
import {verifyBatchAssets} from './detail-replace-batch-link.js';
import {
 analyzeRelocateDrift,AUTO_LINK_BATCH_EDIT_TASKS,buildFrozenLinkPlan,buildRelocatedRecordDraft,classifyDetailBaselineDrift,classifyRelocateItems,
 collectManualExportTargets,collectReplaceCandidates,computeRecordVersion,createReplaceJob,evaluateExternalAutoPublishPolicy,
 formatTaskTime,isLiveBatchAllowed,LINK_STATES,matchExternalExportFolder,MAX_HISTORY_TASKS,MAX_RECENT_TASKS,mergeLinkCandidates,normalizeStoredTask,
 planCasDetailMapUpdate,projectTaskLists,sortReplaceTasks,reconcileUnknownOutcome,recordCommitIntent,replaceImageKey,stableDigest,
 summarizeHistoryTask,summarizeLinkExceptions,summarizeTaskCard,TASK_SOURCES,transitionLinkState,validateRenderedAsset,verifyFrozenLinkPlan
} from './detail-replace-model.js';
import {createMemoryReplaceStore,createReplaceStore} from './detail-replace-store.js';
import {activeConfigs,activeCounts,activeVersionCounts,activeVersionRuns,bandsTotal,buildDoudianEditUrl,defaultLayoutBands,extractNasVersion,formatDetailLabError,hasInterleavedVersionRuns,layoutBandsOf,normalizeLayoutBands,plan as planDetailSlots,validate as validateDetailMapRecord} from './detail-map-model.js';
import {computeExportConfigDigest} from './image-export-manifest.js';

const STATE_LABELS={
 [LINK_STATES.queued]:['待换图',''],
 [LINK_STATES.preflight]:['检查中','info'],
 [LINK_STATES.replacing]:['换图中','info'],
 [LINK_STATES.readyForTakeover]:['待发布','warn'],
 [LINK_STATES.submittedPendingVerify]:['核验中','info'],
 [LINK_STATES.committed]:['已发布','ok'],
 [LINK_STATES.partialKinds]:['部分完成','warn'],
 [LINK_STATES.underReview]:['审核中','warn'],
 [LINK_STATES.rejected]:['审核驳回','danger'],
 [LINK_STATES.unknownOutcome]:['待确认发布','danger'],
 [LINK_STATES.blocked]:['已跳过','warn'],
 [LINK_STATES.failed]:['换图失败','danger'],
 [LINK_STATES.reconcileOnly]:['已发布（待更新定位）','warn'],
 [LINK_STATES.manualDone]:['已人工完成','ok']
};

const buildBackgroundCapturePayload=link=>({
 action:'background',
 shopId:link.shopId,
 workbenchProductId:link.workbenchProductId,
 doudianProductId:link.doudianProductId,
 name:link.productName||link.workbenchProductId
});

const el=(tag,cls='',text='')=>{
 const node=document.createElement(tag);
 if(cls)node.className=cls;
 if(text)node.textContent=text;
 return node;
};

/** 两个自动化开关默认勾选开启（含完整防错位/弹窗停手安全闸门），用户可随时手动取消勾选。 */
export const DEFAULT_AUTO_PUBLISH=true;
export const DEFAULT_AUTO_REFRESH_DRIFT=true;

/** 隔离测试版批量自动换图任务管理器（支持离线演练与 Phase 3 同店多链接串行真机批量换图 · 手动或受控自动发布）。 */
export function createReplaceTaskController({
 shop,
 mountRoot=null,
 floatingContainer=null,
 readFullConfigs=null,
 readDirtyDraftIds=null,
 readLiveSnapshot=null,
 ensureLinkLoaded=null,
 readAddonSnapshot=null,
 renderReplaceAssets=null,exportHistoryImages=null,
 exportManualImages=null,
 readSavedRecord=null,
 saveDetailMapRecord=null,
 invoke=null,
 toast,
 storeFactory=createReplaceStore,
 runner=null
}){
 const stores=new Map(),settledIntents=new Set();
 // 最近一次未建任务的逐项原因仅保留在本店窗口，已关联批次随原任务回读。
 const batchResults=new Map();
 // 默认展示本店最近一次关联结果。用户主动查看历史后，报告随所选任务切换。
 let viewingHistory=false;
 let dialog=null,demoModal=null,relocateModal=null,batchRelocateModal=null,currentJob=null,running=false,exportingManual=false,paused=false,runEpoch=0,lockedShopId=null;
 let backgrounded=false;
 let floatingHost=null,floatingRoot=null,floatingBar=null,floatingThemeObserver=null;
 let floatingDismissedSig='';
 let floatingNoticeSentSig='';
 const floatHub=()=>globalThis.window?.workbenchBackgroundTasksHub??null;
 let unregisterFloat=null;
 let runMode='offline-mock';
 let autoRefreshInPlaceDrift=DEFAULT_AUTO_REFRESH_DRIFT;
 let autoPublishEnabled=DEFAULT_AUTO_PUBLISH;
 let activeExceptionFilter='all';
 let activeStatusTab='all';
 let leftCollapsed=false;
 let leftSearchQuery='';
 let activeBatchContext=null;
 let externalFolder=null;
 let externalScopeConfirmed=false;
 let externalPickGeneration=0;
 let activeRunExternalSnapshot=null;
 let latestProductsById=new Map();
 let sandboxState=null;
 let recentTasks=[],recoveryTasks=[];
 const refreshTaskLists=jobs=>{
  const {history,recovery}=projectTaskLists(sortReplaceTasks(jobs));
  recentTasks=history;
  recoveryTasks=recovery;
 };
 let activeTaskId=null;
 let isDraftNewTask=true;
 let activeMainView='current';
 let historyStatusFilter='all';
 let historySearchQuery='';
 const expandedHistoryIds=new Set();
 let pendingExternalRetryContext=null;
 let pickExternalFolderFn=null;
 const liveProgressByKey=new Map();
 const elapsedSecByKey=new Map();
 const expandedRows=new Set();
 const selectedRelocateKeys=new Set();
 let renderLinkPickerFn=null;
 let selectRecentTaskFn=null;
 let enterNewTaskDraftFn=null;
 let progressUnlisten=null;
 let elapsedTimer=null;
 let activeTakeoverKey=null;
 let activeTakeoverJobId=null;
 const demoStore=createMemoryReplaceStore();
 const hasLiveCapability=()=>Boolean(invoke&&renderReplaceAssets);
 const isDemoMode=()=>runMode==='sandbox-demo';
 const isLiveMode=()=>runMode==='phase2-grayscale';
 const progressKey=(shopId,pid)=>`${shopId||''}::${pid||''}`;
 // 外部导出文件夹仅绑定当前新建草稿或本次已启动的同任务，切到过往历史文件夹任务时绝不盲用旧缓存。
 const activeExternalFolderFor=(shopId,jobId=null)=>{
  if(isDemoMode()||!externalFolder||externalFolder.shopId!==shopId)return null;
  if(isDraftNewTask)return externalFolder;
  const targetId=jobId||currentJob?.jobId||activeTaskId||'';
  if(targetId&&externalFolder.boundJobId===targetId)return externalFolder;
  return null;
 };
 const invalidateExternalFolder=()=>{
  externalPickGeneration++;
  externalFolder=null;
  externalScopeConfirmed=false;
 };
 const getExternalAutoPublishPolicy=(curExt,job)=>evaluateExternalAutoPublishPolicy(curExt,job,{scopeConfirmed:externalScopeConfirmed});
 const syncRecentTasksInMemory=job=>{
  if(isDemoMode()||!job||job.mode==='sandbox-demo')return;
  const sid=job.shopId||shop()?.id||'';
  if(!sid||sid!==shop()?.id)return;
  const norm=normalizeStoredTask(job,sid);
  if(!norm)return;
  if(norm.source===TASK_SOURCES.externalFolder&&externalFolder&&externalFolder.shopId===sid){
   externalFolder.boundJobId=norm.jobId;
  }
  const merged=[norm,...[...recentTasks,...recoveryTasks].filter(t=>t.jobId!==norm.jobId)];
  refreshTaskLists(merged);
  activeTaskId=norm.jobId;
  isDraftNewTask=false;
 };
 const setLiveProgress=(shopId,pid,patch)=>{
  const k=progressKey(shopId,pid);
  const prev=liveProgressByKey.get(k);
  const next={
   startedAt:prev?.startedAt||Date.now(),
   phase:'prepare',
   detailDone:0,
   detailTotal:0,
   skuDone:0,
   skuTotal:0,
   prepareDone:0,
   prepareTotal:0,
   message:'',
   ...prev,
   ...patch
  };
  liveProgressByKey.set(k,next);
  renderProgressOnly(pid,next);
 };
 const clearLiveProgress=(shopId,pid)=>{
  const k=progressKey(shopId,pid);
  const prev=liveProgressByKey.get(k);
  if(prev?.startedAt){
   const sec=Math.max(1,Math.round((Date.now()-prev.startedAt)/1000));
   elapsedSecByKey.set(k,sec);
  }
  liveProgressByKey.delete(k);
 };
 const isRunningStatus=status=>[
  LINK_STATES.preflight,
  LINK_STATES.replacing,
  LINK_STATES.readyForTakeover,
  LINK_STATES.submittedPendingVerify
 ].includes(status);
 const statusDotTone=status=>{
  if(isRunningStatus(status))return 'is-run';
  if(status===LINK_STATES.committed)return 'is-ok';
  if([LINK_STATES.failed,LINK_STATES.rejected,LINK_STATES.unknownOutcome].includes(status))return 'is-err';
  if([LINK_STATES.blocked,LINK_STATES.partialKinds,LINK_STATES.underReview,LINK_STATES.reconcileOnly].includes(status))return 'is-warn';
  return 'is-wait';
 };
 const computeProgressPercent=p=>{
  if(!p)return 0;
  const phase=p.phase||'prepare';
  if(phase==='ready')return 96;
  if(phase==='publish')return 94;
  if(phase==='verify')return 90;
  if(phase==='reconcile')return 97;
  if(phase==='prepare'){
   const frac=p.prepareTotal>0?(p.prepareDone/p.prepareTotal):0;
   return Math.max(4,Math.min(12,Math.round(4+frac*8)));
  }
  if(phase==='opening')return 16;
  if(phase==='preflight')return 22;
  const totalImgs=(p.detailTotal||0)+(p.skuTotal||0);
  if(totalImgs>0){
   const doneImgs=(p.detailDone||0)+(p.skuDone||0);
   return Math.max(24,Math.min(90,Math.round(24+(doneImgs/totalImgs)*66)));
  }
  return 50;
 };
 const formatElapsedSec=startedAt=>{
  const sec=Math.max(0,Math.floor((Date.now()-(startedAt||Date.now()))/1000));
  return sec<60?`${sec} 秒`:`${Math.floor(sec/60)} 分 ${sec%60} 秒`;
 };
 const renderProgressOnly=(pid,p)=>{
  renderFloatingBar();
  if(!dialog?.open||!pid)return;
  const row=[...dialog.querySelectorAll('#ddr-list > li.dd-replace-row')].find(li=>li.dataset.pid===pid);
  if(!row){renderJob();return;}
  const box=row.querySelector('.dd-replace-progress');
  if(!box){renderJob();return;}
  const pct=computeProgressPercent(p);
  const fill=box.querySelector('.dd-replace-progress-fill');
  const text=box.querySelector('.dd-replace-progress-text');
  const elapsed=box.querySelector('.dd-replace-progress-time');
  if(fill)fill.style.width=pct+'%';
  if(text)text.textContent=p.message||'处理中…';
  if(elapsed)elapsed.textContent=`${pct}% · 已用 ${formatElapsedSec(p.startedAt)}`;
  const kindsEl=row.querySelector('.dd-replace-kinds');
  if(kindsEl&&p){
   const parts=[];
   if(p.detailTotal>0){
    const dStatus=p.detailDone>=p.detailTotal?`已替换 ${p.detailTotal}/${p.detailTotal}`:p.phase==='detail'?`替换中 ${p.detailDone}/${p.detailTotal}`:`待替换（${p.detailTotal} 张）`;
    parts.push('配置图：'+dStatus);
   }
   if(p.skuTotal>0){
    const sStatus=p.skuDone>=p.skuTotal?`已替换 ${p.skuTotal}/${p.skuTotal}`:p.phase==='sku'?`并行替换中 ${p.skuDone}/${p.skuTotal}`:`待替换（${p.skuTotal} 张）`;
    parts.push('SKU 图：'+sStatus);
   }
   if(parts.length)kindsEl.textContent=parts.join(' ｜ ');
  }
 };
 const stopProgressBridge=()=>{
  activeTakeoverKey=null;
  activeTakeoverJobId=null;
  if(elapsedTimer){clearInterval(elapsedTimer);elapsedTimer=null;}
  if(typeof progressUnlisten==='function'){
   try{progressUnlisten();}catch{}
   progressUnlisten=null;
  }
 };
 const startProgressBridge=async()=>{
  if(!elapsedTimer){
   elapsedTimer=setInterval(()=>{
    if(!liveProgressByKey.size)return;
    if(dialog?.open){
     for(const [k,p] of liveProgressByKey.entries()){
      const pid=k.split('::')[1]||'';
      if(pid)renderProgressOnly(pid,p);
     }
    }else if(backgrounded){
     renderFloatingBar();
    }
   },1000);
  }
  if(progressUnlisten)return;
  // 真实 Tauri 隔离测试 iframe 无全局 __TAURI__，优先走 local-bridge 暴露的窄事件桥。
  const bridgeListen=globalThis?.window?.detailLabListenProgress;
  const tauriListen=globalThis?.window?.__TAURI__?.event?.listen;
  if(typeof bridgeListen!=='function'&&typeof tauriListen!=='function')return;
  const handleProgress=d=>{
   if(!d||typeof d!=='object')return;
   if(activeTakeoverJobId&&d.jobId!==activeTakeoverJobId)return;
   const sid=String(d.shopId||'');
   const pid=String(d.workbenchProductId||'');
   if(!sid||!pid)return;
   if(activeTakeoverKey&&progressKey(sid,pid)!==activeTakeoverKey)return;
   setLiveProgress(sid,pid,{
    phase:d.phase||'detail',
    detailDone:Number(d.detailDone||0),
    detailTotal:Number(d.detailTotal||0),
    skuDone:Number(d.skuDone||0),
    skuTotal:Number(d.skuTotal||0),
    message:String(d.message||'')
   });
  };
  try{
   progressUnlisten=typeof bridgeListen==='function'
    ? await bridgeListen(handleProgress)
    : await tauriListen('detail-replace-progress',event=>handleProgress(event?.payload));
  }catch{}
 };
 const summarizeSameImageStats=(res,detailTotal=0,skuTotal=0,isUpToDate=false)=>{
  const dArr=Array.isArray(res?.detailReplaced)?res.detailReplaced:[];
  const sArr=Array.isArray(res?.skuReplaced)?res.skuReplaced:[];
  const dFlagSame=dArr.filter(x=>x?.alreadySame===true).length;
  const sFlagSame=sArr.filter(x=>x?.alreadySame===true).length;
  const sameDetail=Number.isFinite(Number(res?.alreadySameDetailCount))
   ? Math.max(0,Number(res.alreadySameDetailCount))
   : (isUpToDate?detailTotal:dFlagSame);
  const sameSku=Number.isFinite(Number(res?.alreadySameSkuCount))
   ? Math.max(0,Number(res.alreadySameSkuCount))
   : (isUpToDate?skuTotal:sFlagSame);
  const replacedDetail=isUpToDate?0:(dFlagSame>0?Math.max(0,dArr.length-dFlagSame):dArr.length);
  const replacedSku=isUpToDate?0:(sFlagSame>0?Math.max(0,sArr.length-sFlagSame):sArr.length);
  return {
   sameDetail,
   sameSku,
   replacedDetail,
   replacedSku,
   coveredDetail:replacedDetail+sameDetail,
   coveredSku:replacedSku+sameSku
  };
 };
 const formatCommittedSummary=link=>{
  const rec=link?.receipt||{};
  const sameD=Math.max(0,Number(rec.alreadySameDetailCount||0));
  const sameS=Math.max(0,Number(rec.alreadySameSkuCount||0));
  const repD=Number.isFinite(Number(rec.replacedDetailCount))?Math.max(0,Number(rec.replacedDetailCount)):Math.max(0,(link?.targets?.filter(t=>t.wantDetail!==false).length||link?.targets?.length||0)-sameD);
  const repS=Number.isFinite(Number(rec.replacedSkuCount))?Math.max(0,Number(rec.replacedSkuCount)):Math.max(0,(link?.targets?.filter(t=>t.wantSku!==false).length||link?.targets?.length||0)-sameS);
  if(rec.alreadyUpToDate){
   const parts=[];
   if(link.wantDetail)parts.push(`配置图 ${sameD||link.targets.length} 张`);
   if(link.wantSku)parts.push(`SKU 图 ${sameS||link.targets.length} 张`);
   return parts.length
    ? `线上已是最新图片，已跳过重复上传（${parts.join('、')}均一致）`
    : '线上已是最新图片，已跳过重复上传';
  }
  if(sameD>0||sameS>0){
   const parts=[];
   if(link.wantDetail){
    if(sameD>0&&repD>0)parts.push(`配置图新换 ${repD} 张（同图跳过 ${sameD} 张）`);
    else if(sameD>0)parts.push(`配置图同图跳过 ${sameD} 张`);
    else parts.push(`配置图 ${repD}/${link.targets.length}`);
   }
   if(link.wantSku){
    if(sameS>0&&repS>0)parts.push(`SKU 图新换 ${repS} 张（同图跳过 ${sameS} 张）`);
    else if(sameS>0)parts.push(`SKU 图同图跳过 ${sameS} 张`);
    else parts.push(`SKU ${repS}/${link.targets.length}`);
   }
   return parts.length?`已发布 · ${parts.join(' · ')}`:'已发布生效';
  }
  const doneSummary=[];
  if(link.wantDetail)doneSummary.push(`配置图 ${link.targets.length}/${link.targets.length}`);
  if(link.wantSku)doneSummary.push(`SKU ${link.targets.length}/${link.targets.length}`);
  return doneSummary.join(' · ')||'已发布生效';
 };
 const formatChangedSlots=list=>{
  const items=(list||[]).slice(0,6).map(s=>`第 ${s.position} 张·配置 ${s.number}`);
  return items.join('、')+(list?.length>6?` 等 ${list.length} 张`:'');
 };
 const activeStore=shopId=>isDemoMode()?demoStore:getStore(shopId);
 const activeReadSavedRecord=()=>isDemoMode()?(async link=>sandboxState?.records.get(link.workbenchProductId)||null):readSavedRecord;
 const activeSaveDetailMapRecord=()=>isDemoMode()?(async(link,nextRecord,{expectedRecordVersion=''}={})=>{
  if(!sandboxState)return null;
  const cur=sandboxState.records.get(link.workbenchProductId)||null;
  if(expectedRecordVersion&&computeRecordVersion(cur)!==expectedRecordVersion){
   throw Error('本地定位记录已变化，已取消覆盖，请重新核对定位');
  }
  const copy=structuredClone(nextRecord);
  sandboxState.records.set(link.workbenchProductId,copy);
  const prod=sandboxState.products.find(p=>p.workbenchProductId===link.workbenchProductId);
  if(prod)prod.record=copy;
  return copy;
 }):saveDetailMapRecord;
 const detailMatchesVerified=(savedRec,verifiedDetail)=>Boolean(
  savedRec&&Array.isArray(savedRec.detail)&&Array.isArray(verifiedDetail)&&
  savedRec.detail.length===verifiedDetail.length&&
  verifiedDetail.every((v,i)=>{
   const a=replaceImageKey(savedRec.detail[i]?.url);
   const b=replaceImageKey(v?.url);
   return Boolean(a&&b&&a===b);
  })
 );
 const syncAutoTogglePills=()=>{
  const refreshLabel=dialog?.querySelector('#ddr-auto-refresh-label');
  const refreshState=dialog?.querySelector('#ddr-auto-refresh-state');
  const publishLabel=dialog?.querySelector('#ddr-auto-publish-label');
  const publishState=dialog?.querySelector('#ddr-auto-publish-state');
  if(refreshLabel)refreshLabel.classList.toggle('is-on',Boolean(autoRefreshInPlaceDrift));
  if(refreshState)refreshState.textContent=autoRefreshInPlaceDrift?'已开':'已关';
  if(publishLabel)publishLabel.classList.toggle('is-on',Boolean(autoPublishEnabled));
  if(publishState)publishState.textContent=autoPublishEnabled?'已开':'已关';
 };
 const resetAutoRefreshToggle=()=>{
  autoRefreshInPlaceDrift=DEFAULT_AUTO_REFRESH_DRIFT;
  const cb=dialog?.querySelector('#ddr-auto-refresh-drift');
  if(cb)cb.checked=DEFAULT_AUTO_REFRESH_DRIFT;
  syncAutoTogglePills();
 };
 const resetAutoPublishToggle=()=>{
  autoPublishEnabled=DEFAULT_AUTO_PUBLISH;
  const cb=dialog?.querySelector('#ddr-auto-publish');
  if(cb)cb.checked=DEFAULT_AUTO_PUBLISH;
  syncAutoTogglePills();
 };
 const activeReadLiveSnapshot=()=>isDemoMode()?(async link=>{
  if(!sandboxState)return null;
  const prod=sandboxState.products.find(p=>p.workbenchProductId===link.workbenchProductId);
  const rec=sandboxState.records.get(link.workbenchProductId)||null;
  const cfgs=sandboxState.fullConfigs.filter(c=>c.productId===link.workbenchProductId);
  const rebuilt=buildFrozenLinkPlan({product:prod,fullConfigs:cfgs,savedRecord:rec,wantDetail:link.wantDetail,wantSku:link.wantSku});
  return {frozenBasis:rebuilt.frozenBasis,hasDirtyDraft:false};
 }):readLiveSnapshot;

 function createSandboxDemoState(curShop){
  const sid=curShop?.id||'intel';
  const sname=curShop?.name||'英特尔官方旗舰店';
  const makeUrl=(tag,n)=>`https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_demo_${tag}_${n}_www1000-1367`;
  const makeSkuUrl=(tag,n)=>`https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_demo_sku_${tag}_${n}_www1400-1400`;
  const buildLink=({key,pid,name,tag,start=5,counts=[6,0],headCount=4,tailCount=6,scenario='normal',targetNums=[1,2]})=>{
   const cfgCount=counts[0]+counts[1];
   const gapCount=counts[1]>0?1:0;
   const total=headCount+cfgCount+gapCount+tailCount;
   const configs=Array.from({length:cfgCount},(_,i)=>({
    id:`${key}-cfg-${i+1}`,
    shopId:sid,
    productId:key,
    product:name,
    spu:pid,
    skuId:`${pid.slice(-6)}0${i+1}`,
    name:`配置${i+1}`,
    version:i<counts[0]?'进阶版':'旗舰版',
    shortName:`配置${i+1}：测试高配${i+1}`,
    skuExportMode:'dedicated',
    price:5999+i*500,
    parts:[{slot:'CPU',name:`模拟处理器 #${i+1}`,qty:1}],
    actualParts:[{slot:'CPU',name:`模拟处理器 #${i+1}`,qty:1}],
    addons:[],
    modules:[{id:'parts',type:'parts',visible:true}],
    workspaceOrder:(i+1)*100
   }));
   const rawDetail=Array.from({length:total},(_,i)=>({position:i+1,url:makeUrl(tag,i+1),pending:false}));
   const slotted=planDetailSlots(rawDetail,start,counts).map((s,i)=>({...rawDetail[i],role:s.role,number:s.number,configId:s.number?configs[s.number-1].id:null}));
   const record={
    schema:'doudian.detail-map.v1',
    shop:sname,
    shopId:sid,
    workbenchProductId:key,
    doudianProductId:pid,
    productId:pid,
    spu:pid,
    start,
    counts:[...counts],
    version:'demo-v1',
    updatedAt:'2026-12-21T02:00:00.000Z',
    confirmedAt:'2026-12-21T02:00:00.000Z',
    reviewedDifferences:true,
    skus:configs.map(c=>({skuId:c.skuId,name:c.shortName,img:makeSkuUrl(tag,c.name.replace(/\D/g,''))})),
    bindingConfigs:configs.map(({id,skuId})=>({id,skuId})),detail:slotted
   };
   const product={
    shop:sname,
    shopId:sid,
    workbenchProductId:key,
    name,
    spu:pid,
    doudianProductId:pid,
    skuIds:configs.map(c=>c.skuId),
    versions:counts[1]>0?['进阶版','旗舰版']:['进阶版'],
    counts:[...counts],
    configs:configs.map(c=>({id:c.id,name:c.name,version:c.version,shortName:c.shortName,skuId:c.skuId})),
    record,
    demoScenario:scenario,
    demoTargetNums:targetNums
   };
   // 构造模拟线上抖店当前状态
   const onlineDetail=slotted.map((slot,i)=>({
    index:i,
    instanceId:`$instance-id$demo-${tag}-${i+1}`,
    url:slot.url,
    key:replaceImageKey(slot.url),
    sourceConflict:false
   }));
   if(scenario==='in_place_drift'){
    // 模拟后台仅人工原地换过第 6 张（配置 2），总张数与头尾锚点完全不变
    const editIdx=start; // 0-based: start=5 -> index 5 (position 6, 配置 2)
    const editedUrl=makeUrl(`${tag}_manual_edit`,editIdx+1);
    onlineDetail[editIdx]={...onlineDetail[editIdx],url:editedUrl,key:replaceImageKey(editedUrl)};
   }else if(scenario==='shifted_drift'){
    // 模拟后台多插了一张头图（总张数 16 -> 17 且第 1 张头图移位），必须硬阻断禁止一键刷新
    const insertedUrl=makeUrl(`${tag}_inserted_head`,99);
    onlineDetail.unshift({
     index:0,
     instanceId:`$instance-id$demo-${tag}-inserted`,
     url:insertedUrl,
     key:replaceImageKey(insertedUrl),
     sourceConflict:false
    });
    onlineDetail.forEach((x,i)=>{x.index=i;});
   }
   const onlineSpecValues=configs.map((c,i)=>({
    id:`val_${tag}_${i+1}`,
    name:c.shortName,
    hasImg:true,
    imgUrl:makeSkuUrl(tag,i+1),
    imgKey:replaceImageKey(makeSkuUrl(tag,i+1)),
    referencedSkuIds:[c.skuId],
    referencedSkuCount:1
   }));
   const onlineSkus=configs.map((c,i)=>({skuId:c.skuId,specDetailIds:[`val_${tag}_${i+1}`]}));
   return {
    product,
    configs,
    record,
    online:{
     shop:sname,
     routeId:pid,
     originProductId:pid,
     spu:pid,
     detail:onlineDetail,
     specValues:onlineSpecValues,
     skus:onlineSkus,
     publishSeq:0
    }
   };
  };

  const built=[
   buildLink({key:'demo-wb-1',pid:'9900000000000000001',name:'示例 1：正常换图',tag:'p1',scenario:'normal',targetNums:[1,2]}),
   buildLink({key:'demo-wb-2',pid:'9900000000000000002',name:'示例 2：配置 2 已手动修改（可同步继续）',tag:'p2',scenario:'in_place_drift',targetNums:[1,2]}),
   buildLink({key:'demo-wb-3',pid:'9900000000000000003',name:'示例 3：新增了头图（需重新定位）',tag:'p3',scenario:'shifted_drift',targetNums:[1]}),
   buildLink({key:'demo-wb-4',pid:'9900000000000000004',name:'示例 4：双版本正常换图',tag:'p4',counts:[4,2],scenario:'normal',targetNums:[1,5]})
  ];
  return {
   shopId:sid,
   shopName:sname,
   products:built.map(b=>b.product),
   fullConfigs:built.flatMap(b=>b.configs),
   records:new Map(built.map(b=>[b.product.workbenchProductId,b.record])),
   onlineByPid:new Map(built.map(b=>[b.product.workbenchProductId,b.online]))
  };
 }

 function buildSandboxFreshProbe(online){
  const detailItems=online.detail.map((d,i)=>({
   index:i,
   instanceId:d.instanceId,
   url:d.url,
   key:d.key,
   sourceConflict:false
  }));
  const keys=detailItems.map(d=>d.key);
  const specGroups=[{id:'grp_demo',name:'配置',isDefault:false,values:online.specValues.map(v=>({...v}))}];
  const skus=online.skus.map(s=>({...s,specDetailIds:[...s.specDetailIds]}));
  return {
   ready:true,
   stage:'post-submit',
   shop:online.shop,
   routeId:online.routeId,
   originProductId:online.originProductId,
   spu:online.spu,
   auditStatus:'normal',
   detailSourceConflict:false,
   liveDescReadable:true,
   liveDescEqualsOrigin:true,
   originDescKeys:keys,
   liveDescKeys:keys,
   detailItems,
   originSpecGroups:specGroups,
   formSpecGroups:specGroups,
   originSkus:skus,
   formSkus:skus,
   formCleanliness:{readable:true,error:'',modifiedFields:[],errorFields:[]}
  };
 }

 function openSandboxTakeoverModal({link,detailChanges,skuChanges,online,onPublish,pausedAutoPublishReason=''}){
  return new Promise(resolve=>{
   if(!demoModal){
    demoModal=el('dialog','dd-demo-takeover-dialog');
    demoModal.id='dd-demo-takeover-dialog';
    demoModal.style.pointerEvents='auto';
    demoModal.setAttribute('aria-label','模拟抖店编辑页');
    (mountRoot||document.body).append(demoModal);
   }
   let published=false;
   let finished=false;
   let autoFinishTimer=null;
   const esc=s=>String(s??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
   const dCount=detailChanges.length,sCount=skuChanges.length;
   const slotsHtml=detailChanges.map(ch=>`<li>
    <span class="dd-demo-slot-badge">第 ${Number(ch.position)} 张 · 配置${esc(ch.number)}</span>
    <span class="dd-demo-slot-flow">原图已替换 → <strong>新配置图已就位</strong></span>
    <small class="dd-demo-slot-key">${esc(ch.newKey.split('/').pop())}</small>
   </li>`).join('');
   const skuHtml=skuChanges.map(ch=>`<li>
    <span class="dd-demo-slot-badge sku">SKU ${esc(ch.skuId)}</span>
    <span class="dd-demo-slot-flow">${esc(ch.specValueName)} → <strong>新规格图已替换</strong></span>
   </li>`).join('');
   const barTitle=pausedAutoPublishReason
    ? '模拟抖店编辑页 · 自动发布已暂停（转人工确认）'
    : '模拟抖店编辑页（仅演示，不影响真实店铺）';
   const barDesc=pausedAutoPublishReason
    ? pausedAutoPublishReason
    : `已替换 ${dCount} 张配置图、${sCount} 张 SKU 图。确认无误后点击底部「发布商品」，发布完成自动继续下一条；如需中止，点击右上角 × 关闭即可。`;
   demoModal.innerHTML=`<div class="dd-demo-yellow-bar">
    <div class="dd-demo-yellow-text">
     <strong>${esc(barTitle)}</strong>
     <span>${esc(barDesc)}</span>
    </div>
    <button type="button" id="dd-demo-close" class="dd-demo-close-btn" aria-label="关闭窗口" title="关闭窗口">×</button>
   </div>
   <div class="dd-demo-body">
    <div class="dd-demo-meta">
     <span><strong>商品：</strong>${esc(link.productName)}</span>
     <span><strong>模拟商品 ID：</strong>${esc(link.doudianProductId)}</span>
     <span><strong>详情图总数：</strong>${online.detail.length} 张（头尾图未改动）</span>
    </div>
    ${dCount?`<section class="dd-demo-sec"><h4>已替换的详情配置图（${dCount} 张）</h4><ul class="dd-demo-change-list">${slotsHtml}</ul></section>`:''}
    ${sCount?`<section class="dd-demo-sec"><h4>已替换的 SKU 规格图（${sCount} 张）</h4><ul class="dd-demo-change-list">${skuHtml}</ul></section>`:''}
    <div class="dd-demo-status" id="dd-demo-pub-status">图片已替换完成，尚未发布（直接点 × 关闭将自动核验线上状态，不会重复上传）。</div>
   </div>
   <footer class="dd-demo-foot">
    <label class="dd-replace-opt"><input type="checkbox" id="dd-demo-pause-after"><span>本条发布后暂停队列</span></label>
    <button type="button" id="dd-demo-publish-btn" class="primary">发布商品（模拟）</button>
   </footer>`;
   const pubBtn=demoModal.querySelector('#dd-demo-publish-btn');
   const statusEl=demoModal.querySelector('#dd-demo-pub-status');
   const pauseAfterCb=demoModal.querySelector('#dd-demo-pause-after');
   const finish=outcome=>{
    if(finished)return;
    finished=true;
    if(autoFinishTimer){clearTimeout(autoFinishTimer);autoFinishTimer=null;}
    const pauseNext=Boolean(pauseAfterCb?.checked);
    demoModal.oncancel=null;
    demoModal.onclose=null;
    if(demoModal.open)demoModal.close();
    resolve({status:outcome,published,pauseNext});
   };
   pubBtn.onclick=()=>{
    if(published||finished)return;
    published=true;
    onPublish();
    pubBtn.disabled=true;
    pubBtn.textContent='已发布 ✓';
    statusEl.className='dd-demo-status is-done';
    statusEl.textContent='模拟发布成功，正在核验并继续下一条…';
    autoFinishTimer=setTimeout(()=>finish('submitted_by_user'),550);
   };
   demoModal.querySelector('#dd-demo-close').onclick=()=>finish('closed_by_user');
   demoModal.oncancel=e=>{e.preventDefault();finish('closed_by_user');};
   demoModal.onclose=()=>{
    if(autoFinishTimer){clearTimeout(autoFinishTimer);autoFinishTimer=null;}
    if(!finished){
     finished=true;
     demoModal.oncancel=null;
     demoModal.onclose=null;
     resolve({status:'unknown_outcome',published,pauseNext:false});
    }
   };
   if(!demoModal.open)demoModal.showModal();
  });
 }
 const PERSISTENT_LOCKED_STATES=new Set([
  LINK_STATES.unknownOutcome,
  LINK_STATES.reconcileOnly,
  LINK_STATES.underReview,
  LINK_STATES.readyForTakeover,
  LINK_STATES.submittedPendingVerify
 ]);
 const isLockedLink=link=>Boolean(link&&(PERSISTENT_LOCKED_STATES.has(link.status)||(link.commitIntent&&link.status!==LINK_STATES.committed&&link.status!==LINK_STATES.failed&&link.status!==LINK_STATES.blocked)));
 const selectedConfigsByLink=new Map();
 const expandedConfigPickers=new Set();
 const linkSelectKey=(shopId,pid)=>`${shopId}::${pid}`;

 const getStore=targetShopId=>{
  const id=String(targetShopId||'').trim();
  if(!id)throw Error('缺少明确店铺标识，禁止写入换图存储');
  if(!stores.has(id)){
   const raw=storeFactory(id);
   // 文件夹换图与自选商品换图统一经 normalizeStoredTask 清洗为纯可序列化快照后落盘，绝不写入 DOM 或文件句柄。
   stores.set(id,{
    ...raw,
    saveJob:async(job,opts)=>{
     const clean=normalizeStoredTask(job,id);
     if(!clean)return job;
     return raw.saveJob(clean,opts);
    }
   });
  }
  return stores.get(id);
 };

 // 首次启动补做逾期清理，常驻窗口分段计时，避免浏览器 32 位定时上限。
 let cleanupTimer;
 function maintainHistory(){
  clearTimeout(cleanupTimer);
  const sid=shop()?.id;
  if(sid)getStore(sid).sweep?.().catch(err=>console.warn('换图历史将在下次检查时重试',err));
  cleanupTimer=setTimeout(maintainHistory,24*60*60*1000);
 }

 async function recordSavedReceipt(receipt){
  try{
   const incoming=collectReplaceCandidates(receipt);
   if(!incoming.length)return [];
   const sid=receipt.shopId;
   const st=getStore(sid);
   const existing=await st.loadCandidates(sid);
   const merged=mergeLinkCandidates(existing,incoming);
   await st.saveCandidates(sid,merged);
   return merged;
  }catch{return [];}
 }

 async function loadPendingCandidates(targetShopId=shop()?.id){
  if(!targetShopId)return [];
  return getStore(targetShopId).loadCandidates(targetShopId);
 }

 const currentDocumentTheme=()=>{
  const docEl=document.documentElement;
  if(docEl?.dataset?.workbenchTheme==='dark'||docEl?.classList?.contains('dark'))return 'dark';
  return 'light';
 };
 const syncFloatingTheme=()=>{
  if(floatingHost)floatingHost.dataset.workbenchTheme=currentDocumentTheme();
  if(mountRoot?.host)mountRoot.host.dataset.workbenchTheme=currentDocumentTheme();
 };
 const positionFloatingHost=()=>{
  if(!floatingHost||floatingHost.hidden)return;
  const parent=floatingHost.parentElement;
  if(!parent)return;
  const parentDisplay=globalThis.getComputedStyle?getComputedStyle(parent).display:'contents';
  // 库存历史等独立底栏布局中，浮条自动以流式节点并排；默认主工作台使用右下角堆叠避让已有浮条。
  if(parent.id==='workbench-background-tasks'&&parentDisplay!=='contents'){
   floatingHost.style.position='static';
   floatingHost.style.right='';
   floatingHost.style.bottom='';
   floatingHost.style.zIndex='';
   floatingHost.style.maxWidth='100%';
   return;
  }
  let bottomOffset=22;
  for(const sibling of parent.children){
   if(sibling===floatingHost||sibling.hidden)continue;
   const st=globalThis.getComputedStyle?getComputedStyle(sibling):null;
   if(st&&(st.display==='none'||st.visibility==='hidden'))continue;
   const rect=sibling.getBoundingClientRect?.();
   if(rect&&rect.height>0&&rect.width>0){
    const occupiedFromBottom=Math.max(0,window.innerHeight-rect.top);
    if(occupiedFromBottom>0&&occupiedFromBottom<window.innerHeight*0.7){
     bottomOffset=Math.max(bottomOffset,Math.ceil(occupiedFromBottom)+10);
    }
   }
  }
  floatingHost.style.position='fixed';
  floatingHost.style.right='22px';
  floatingHost.style.bottom=`${bottomOffset}px`;
  floatingHost.style.zIndex='185';
  floatingHost.style.maxWidth='calc(100vw - 32px)';
 };
 const ensureFloatingBar=()=>{
  if(floatingHost&&floatingHost.isConnected&&floatingBar)return floatingBar;
  if(typeof document==='undefined')return null;
  const container=floatingContainer||document.querySelector('#workbench-background-tasks')||document.body;
  if(!container)return null;
  floatingHost=document.createElement('aside');
  floatingHost.id='dd-replace-floating-host';
  floatingHost.className='dd-replace-floating-host';
  floatingHost.hidden=true;
  floatingHost.setAttribute('aria-label','抖店自动换图后台进度');
  floatingHost.dataset.workbenchTheme=currentDocumentTheme();
  floatingRoot=floatingHost.attachShadow({mode:'open'});
  // 复用 detail-map.css 语义变量，零改动纯正式共用 CSS；测试页注入内联 style 时同步复制保持一致。
  const inlineStyle=mountRoot?.querySelector?.('style');
  if(inlineStyle){
   const styleClone=document.createElement('style');
   styleClone.textContent=inlineStyle.textContent;
   floatingRoot.append(styleClone);
  }else{
   const linkCss=document.createElement('link');
   linkCss.rel='stylesheet';
   linkCss.href='/workbench/detail-map.css';
   floatingRoot.append(linkCss);
  }
  floatingBar=el('div','dd-replace-floating');
  floatingBar.id='dd-replace-floating';
  floatingBar.setAttribute('role','status');
  floatingRoot.append(floatingBar);
  container.append(floatingHost);
  if(!floatingThemeObserver&&typeof MutationObserver==='function'&&document.documentElement){
   floatingThemeObserver=new MutationObserver(()=>{
    syncFloatingTheme();
    positionFloatingHost();
   });
   floatingThemeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['data-workbench-theme','class']});
  }
  return floatingBar;
 };
 const summarizeFloatingState=({includeOpenDialog=false}={})=>{
  const job=currentJob;
  if(!job)return null;
  const links=Array.isArray(job.links)?job.links:[];
  const total=links.length;
  const committed=links.filter(l=>l.status===LINK_STATES.committed).length;
  const manualDone=links.filter(l=>l.status===LINK_STATES.manualDone).length;
  const queued=links.filter(l=>l.status===LINK_STATES.queued).length;
  const exSummary=summarizeLinkExceptions(job);
  const needConfirm=links.filter(l=>[LINK_STATES.unknownOutcome,LINK_STATES.readyForTakeover].includes(l.status)).length;
  const activeLink=links.find(l=>isRunningStatus(l.status))||null;
  const doneOrProcessed=links.filter(l=>l.status!==LINK_STATES.queued&&!isRunningStatus(l.status)).length;
  const activeSeq=total?Math.min(total,doneOrProcessed+(activeLink?1:0)):0;

  if(running||exportingManual){
   const liveProg=activeLink?liveProgressByKey.get(progressKey(activeLink.shopId,activeLink.workbenchProductId)):null;
   const linkPct=liveProg?computeProgressPercent(liveProg):0;
   const overallPct=exportingManual
    ? 60
    : total>0
     ? Math.max(4,Math.min(99,Math.round(((doneOrProcessed+(linkPct/100))/total)*100)))
     : 10;
   const activeName=activeLink?.productName?'「'+activeLink.productName+'」':'';
   const sub=exportingManual
    ? '正在导出本任务异常替换图片…'
    : liveProg?.message
     ? `${activeName}${activeName?' · ':''}${liveProg.message}`
     : activeName
      ? `正在处理 ${activeName}…`
      : '正在按顺序处理待换商品…';
   return {
    kind:'running',
    pill:exportingManual?'导出中':'后台运行中',
    title:exportingManual?'抖店自动换图 · 正在导出异常图片':`抖店自动换图 · ${activeSeq}/${total}`,
    sub,
    pct:overallPct,
    countText:total>0?`${activeSeq}/${total}`:'',
    actionLabel:'查看任务',
    dismissible:false,
    sig:`running:${job.jobId}:${activeSeq}:${total}`
   };
  }
  const allowOpenAttention=Boolean(includeOpenDialog&&dialog?.open&&needConfirm>0);
  if((!backgrounded&&!allowOpenAttention)||total===0)return null;
  const hasAttention=Boolean(needConfirm>0||exSummary.totalExceptions>0||job.paused||queued>0);
  if(hasAttention){
   let title='';
   let sub='';
   if(needConfirm>0){
    title=`抖店自动换图需确认 · 等待人工确认发布（${needConfirm} 条）`;
    sub=`已发布 ${committed}/${total}${exSummary.totalExceptions?` · 异常 ${exSummary.totalExceptions} 条`:''}`;
   }else if(exSummary.totalExceptions>0){
    title=`抖店自动换图需处理 · 已发布 ${committed} · 异常跳过 ${exSummary.totalExceptions}`;
    sub=queued>0?`另有 ${queued} 条待继续换图，点击立即查看处理`:'异常项已自动跳过保护，点击查看原因或导出图片';
   }else{
    title=`抖店自动换图已暂停 · 已发布 ${committed} · 待换图 ${queued}`;
    sub='点击立即查看可随时继续剩余商品';
   }
   return {
    kind:'attention',
    pill:'需处理',
    title,
    sub,
    pct:100,
    countText:`${committed}/${total}`,
    actionLabel:'立即查看',
    dismissible:true,
    sig:`attention:${job.jobId}:${committed}:${exSummary.totalExceptions}:${needConfirm}:${queued}:${job.updatedAt||0}`
   };
  }
  const upToDateCount=links.filter(l=>l.status===LINK_STATES.committed&&l.receipt?.alreadyUpToDate).length;
  const totalSameSkipped=links.reduce((sum,l)=>sum+Math.max(0,Number(l.receipt?.alreadySameDetailCount||0))+Math.max(0,Number(l.receipt?.alreadySameSkuCount||0)),0);
  const doneTitle=upToDateCount===total&&total>0
   ? `抖店自动换图已完成 · 线上均已是最新图片（${committed}/${total}）`
   : manualDone>0
    ? `抖店自动换图已完成 · 已发布 ${committed} · 已人工完成 ${manualDone}`
    : `抖店自动换图已完成 · 已发布 ${committed}/${total}`;
  const doneSub=upToDateCount===total&&total>0
   ? `全部商品均已与目标图逐张一致，跳过重复上传 ${totalSameSkipped} 张`
   : manualDone>0
    ? '自动发布与人工替换项均已处理完成'
    : totalSameSkipped>0
     ? `全部商品已核验生效（其中同图跳过 ${totalSameSkipped} 张）`
     : '全部商品已核验生效并更新本地定位';
  return {
   kind:'done',
   pill:'已完成',
   title:doneTitle,
   sub:doneSub,
   pct:100,
   countText:`${committed}/${total}`,
   actionLabel:'查看结果',
   dismissible:true,
   sig:`done:${job.jobId}:${committed}:${manualDone}:${total}:${upToDateCount}:${totalSameSkipped}:${job.updatedAt||0}`
  };
 };
 const ensureFloatHubRegistered=()=>{
  if(unregisterFloat)return;
  const hub=floatHub();
  if(!hub?.registerSource)return;
  unregisterFloat=hub.registerSource('doudian-replace',{
   onOpen:()=>{reopenDialog();},
   onDismiss:()=>{
    if(running||exportingManual)return;
    const st=summarizeFloatingState({includeOpenDialog:true});
    if(st?.dismissible)floatingDismissedSig=st.sig;
    backgrounded=false;
    if(!dialog?.open)lockedShopId=null;
    renderFloatingBar();
   }
  });
 };
 const publishDesktopFloat=()=>{
  const hub=floatHub();
  if(!hub)return;
  ensureFloatHubRegistered();
  if(!currentJob){
   hub.publish('doudian-replace',null);
   return;
  }
  const state=summarizeFloatingState({includeOpenDialog:true});
  if(!state||(state.dismissible&&floatingDismissedSig===state.sig)){
   hub.publish('doudian-replace',null);
   return;
  }
  hub.publish('doudian-replace',{
   taskId:currentJob.jobId||'current',
   kind:state.kind,
   badge:state.kind==='running'?(exportingManual?'导出中':'换图中'):state.kind==='attention'?'需处理':'已完成',
   title:state.title,
   subtitle:state.sub,
   progress:state.pct,
   countText:state.countText||'',
   actionLabel:state.kind==='attention'?'立即处理':state.kind==='done'?'看结果':'查看任务',
   dismissible:state.dismissible
  });
 };
 const renderFloatingBar=()=>{
  publishDesktopFloat();
  const shouldShow=Boolean(!dialog?.open&&currentJob&&(running||exportingManual||backgrounded));
  if(!shouldShow){
   if(floatingHost)floatingHost.hidden=true;
   return;
  }
  const state=summarizeFloatingState();
  if(!state||(state.dismissible&&floatingDismissedSig===state.sig)){
   if(floatingHost)floatingHost.hidden=true;
   return;
  }
  const bar=ensureFloatingBar();
  if(!bar||!floatingHost)return;
  syncFloatingTheme();
  bar.className=`dd-replace-floating is-${state.kind}`;
  bar.dataset.state=state.kind;
  const pill=el('span','dd-replace-floating-pill',state.pill);
  const body=el('div','dd-replace-floating-body');
  const titleEl=el('div','dd-replace-floating-title',state.title);
  titleEl.title=state.title;
  const subEl=el('div','dd-replace-floating-sub',state.sub);
  subEl.title=state.sub;
  body.append(titleEl,subEl);
  if(state.kind==='running'){
   const track=el('div','dd-replace-floating-track');
   const fill=el('div','dd-replace-floating-fill');
   fill.style.width=`${state.pct}%`;
   track.append(fill);
   body.append(track);
  }
  const actions=el('div','dd-replace-floating-actions');
  const openBtn=el('button','dd-replace-floating-open',state.actionLabel);
  openBtn.type='button';
  openBtn.dataset.ddrFloatingOpen='1';
  openBtn.onclick=()=>reopenDialog();
  actions.append(openBtn);
  if(state.dismissible){
   const closeBtn=el('button','dd-replace-floating-dismiss','×');
   closeBtn.type='button';
   closeBtn.dataset.ddrFloatingDismiss='1';
   closeBtn.setAttribute('aria-label','关闭后台换图提示');
   closeBtn.onclick=()=>{
    floatingDismissedSig=state.sig;
    backgrounded=false;
    if(!running&&!exportingManual&&!dialog?.open)lockedShopId=null;
    renderFloatingBar();
   };
   actions.append(closeBtn);
  }
  bar.replaceChildren(pill,body,actions);
  floatingHost.hidden=false;
  positionFloatingHost();
 };
 const sendToBackground=()=>{
  if(!running&&!exportingManual)return false;
  backgrounded=true;
  floatingDismissedSig='';
  if(dialog?.open)dialog.close();
  renderFloatingBar();
  toast?.('已转到后台继续运行，点击右下角进度条可随时回来查看');
  return true;
 };
 const reopenDialog=()=>{
  if(!dialog||!currentJob)return false;
  syncFloatingTheme();
  backgrounded=false;
  floatingDismissedSig='';
  if(floatingHost)floatingHost.hidden=true;
  if(!dialog.open)dialog.showModal();
  renderJob();
  return true;
 };
 function isRunning(){
  return Boolean(running||exportingManual);
 }
 function hasBackgroundResult(){
  return Boolean(!running&&!exportingManual&&backgrounded&&currentJob&&!dialog?.open);
 }
 function isPending(){
  return Boolean(running||exportingManual||dialog?.open);
 }

 function closeForShopChange(){
  if(running){paused=true;runEpoch++;}
  stopProgressBridge();
  liveProgressByKey.clear();
  elapsedSecByKey.clear();
  expandedRows.clear();
  selectedRelocateKeys.clear();
  exportingManual=false;
  backgrounded=false;
  floatingDismissedSig='';
  floatingNoticeSentSig='';
  if(floatingHost)floatingHost.hidden=true;
  floatHub()?.publish?.('doudian-replace',null);
  resetAutoRefreshToggle();
  resetAutoPublishToggle();
  activeExceptionFilter='all';
  activeStatusTab='all';
  activeMainView='current';
  historyStatusFilter='all';
  historySearchQuery='';
  expandedHistoryIds.clear();
  pendingExternalRetryContext=null;
  leftCollapsed=false;
  leftSearchQuery='';
  recentTasks=[];recoveryTasks=[];
  activeTaskId=null;
  isDraftNewTask=true;
  renderLinkPickerFn=null;
  selectRecentTaskFn=null;
  enterNewTaskDraftFn=null;
  invalidateExternalFolder();
  activeRunExternalSnapshot=null;
  if(relocateModal?.open)relocateModal.close();
  if(batchRelocateModal?.open)batchRelocateModal.close();
  if(demoModal?.open)demoModal.close();
  if(dialog?.open)dialog.close();
  lockedShopId=null;
  currentJob=null;
  activeBatchContext=null;
  sandboxState=null;
 }

 function syncLeftCollapseUi(){
  if(!dialog)return;
  const split=dialog.querySelector('#ddr-split');
  const picker=dialog.querySelector('#ddr-link-picker');
  const btn=dialog.querySelector('#ddr-toggle-left');
  const hasPicker=Boolean(picker&&!picker.hidden);
  if(btn){
   btn.hidden=!hasPicker;
   btn.textContent=leftCollapsed?'▶ 展开左栏':'◀ 收起左栏';
   btn.setAttribute('aria-expanded',leftCollapsed?'false':'true');
  }
  if(picker)picker.classList.toggle('is-collapsed',leftCollapsed);
  if(split)split.classList.toggle('is-left-collapsed',leftCollapsed||!hasPicker);
 }

 function renderTaskTitleNodes(container,titleText){
  const parts=String(titleText||'自选商品换图').split('→');
  container.replaceChildren();
  parts.forEach((part,idx)=>{
   if(idx>0)container.append(el('span','dd-replace-task-arrow','→'));
   container.append(document.createTextNode(part));
  });
 }

 function renderTaskStrip(){
  if(!dialog)return;
  const strip=dialog.querySelector('#ddr-task-strip');
  if(!strip)return;
  const outcome=dialog.querySelector('#ddr-batch-report');
  const last=batchResults.get(shop()?.id);
  // 同批补跑会复用任务 ID；主动选历史卡或接续项时始终读取该任务的原报告。
  const latest=last&&!viewingHistory;
  const rows=latest?last.report:currentJob?.shopId===shop()?.id?currentJob.batchReport:null;
  outcome.hidden=isDemoMode()||!rows?.length;
  // 没有新关联可点时，直接展示逐条原因；历史报告仍从“更多”查看。
  const inline=latest&&!outcome.hidden&&!rows.some(row=>row.status==='关联');
  if(inline&&outcome.parentElement===dialog.querySelector('.dd-replace-more-pop')){
   strip.after(outcome);outcome.open=true;
  }else if(!inline&&outcome.parentElement===strip.parentElement){
   dialog.querySelector('#ddr-recovery').before(outcome);outcome.open=false;
  }
  outcome.querySelector('summary').textContent=latest||!currentJob?.batchReport?'最近一次换图关联结果':'本批换图关联结果';
  outcome.querySelector('div').textContent=outcome.hidden?'':rows.map(r=>[r.spu,r.pid,r.status,r.reason].join(' · ')).join('\n');
  if(isDemoMode()){
   dialog.querySelector('#ddr-recovery').hidden=true;
   strip.hidden=true;
   strip.replaceChildren();
   return;
  }
  strip.hidden=false;
  const busy=running||exportingManual;
  const recovery=dialog.querySelector('#ddr-recovery');
  recovery.hidden=!recoveryTasks.length;
  recovery.disabled=busy;
  recovery.replaceChildren(new Option('接续较早未完成任务（'+recoveryTasks.length+'）',''),
   ...recoveryTasks.map(t=>new Option(formatTaskTime(t.createdAt)+' · '+t.title+' · '+summarizeTaskCard(t).badge.label,t.jobId)));
  recovery.onchange=()=>{
   if(!recovery.value||running||exportingManual)return;
   activeMainView='current';
   dialog.querySelector('#ddr-more-menu').open=false;
   selectRecentTaskFn?.(recovery.value);
  };
  const shown=recentTasks.slice(0,MAX_RECENT_TASKS);
  strip.dataset.taskCount=String(shown.length);
  const nodes=[];

  if(!shown.length){
   const emptyBox=el('div','dd-replace-task-empty');
   emptyBox.append(
    el('strong','','暂无历史换图任务'),
    el('span','','可直接勾选下方已定位商品或选择导出图片文件夹开始换图；系统自动为本店保存换图记录。')
   );
   nodes.push(emptyBox);
  }else{
   shown.forEach((task,idx)=>{
    const isActive=!isDraftNewTask&&activeTaskId===task.jobId;
    const effectiveTask=isActive&&currentJob&&currentJob.jobId===task.jobId?currentJob:task;
    const meta=summarizeTaskCard(effectiveTask);
    const card=el('button','dd-replace-task-card'+(isActive?' is-active':'')+(busy?' is-disabled':''));
    card.type='button';
    card.dataset.taskId=task.jobId;
    card.setAttribute('aria-pressed',isActive?'true':'false');
    if(busy)card.setAttribute('aria-disabled','true');

    const top=el('div','dd-replace-task-top');
    const orderWrap=el('span','dd-replace-task-order');
    orderWrap.append(
     el('strong','',`第 ${idx+1} 次${idx===0?'（最新）':''}`),
     document.createTextNode(` · ${formatTaskTime(effectiveTask.createdAt)}`)
    );
    const badgeCls=meta.badge.tone==='neutral'?'dd-tag-soft dd-replace-task-badge-neutral':`dd-tag-soft ${meta.badge.tone}`;
    top.append(orderWrap,el('span',badgeCls,meta.badge.label));

    const titleEl=el('div','dd-replace-task-title');
    titleEl.title=effectiveTask.title||'自选商品换图';
    renderTaskTitleNodes(titleEl,effectiveTask.title||'自选商品换图');

    const bottom=el('div','dd-replace-task-meta');
    bottom.append(
     el('span','dd-replace-task-counts',`${meta.linkCount} 链 · ${meta.configCount} 套`),
     el('span',`dd-replace-task-prog is-${meta.badge.tone}`,meta.summaryText)
    );

    card.append(top,titleEl,bottom);
    card.onclick=()=>{
     if(running||exportingManual){
      toast?.('队列执行中，请先暂停再切换任务');
      return;
     }
     selectRecentTaskFn?.(task.jobId);
    };
    nodes.push(card);
   });
  }

  const newBtn=el('button','dd-replace-new-task-btn'+(isDraftNewTask?' is-active':'')+(busy?' is-disabled':''));
  newBtn.type='button';
  newBtn.id='ddr-new-task';
  newBtn.setAttribute('aria-pressed',isDraftNewTask?'true':'false');
  if(busy)newBtn.setAttribute('aria-disabled','true');
  newBtn.append(
   el('strong','','＋ 新建任务'),
   el('span','',isDraftNewTask?'当前编辑中':'自选商品换图')
  );
  newBtn.onclick=()=>{
   if(running||exportingManual){
    toast?.('队列执行中，请先暂停再切换任务');
    return;
   }
   enterNewTaskDraftFn?.();
  };
  nodes.push(newBtn);
  strip.replaceChildren(...nodes);
 }

 const isHistoryExceptionLink=link=>Boolean(
  link&&
  link.status!==LINK_STATES.committed&&
  link.status!==LINK_STATES.manualDone&&
  link.status!==LINK_STATES.queued&&
  !isRunningStatus(link.status)
 );

 function formatHistoryLinkResult(link){
  if(!link)return {text:'—',isError:false,casUpdated:false};
  if(link.status===LINK_STATES.committed){
   return {
    text:formatCommittedSummary(link),
    isError:false,
    casUpdated:Boolean(link.receipt?.casUpdated)
   };
  }
  if(link.status===LINK_STATES.manualDone){
   return {text:'已人工完成',isError:false,casUpdated:false};
  }
  if(link.status===LINK_STATES.queued){
   return {text:'尚未执行',isError:false,casUpdated:false};
  }
  if(isRunningStatus(link.status)){
   return {text:'执行中…',isError:false,casUpdated:false};
  }
  const reasons=[
   ...(Array.isArray(link.blockers)?link.blockers:[]),
   link.lastError||'',
   ...(Array.isArray(link.warnings)?link.warnings:[])
  ].map(x=>String(x||'').trim()).filter(Boolean);
  return {
   text:reasons.length?[...new Set(reasons)].join('；'):'存在未处理异常',
   isError:true,
   casUpdated:Boolean(link.receipt?.casUpdated)
  };
 }

 function rerunHistoryExceptions(taskId){
  if(running||exportingManual){
   toast?.('队列执行中，请先暂停');
   return;
  }
  const task=recentTasks.find(t=>t.jobId===taskId);
  if(!task)return;
  const exLinks=(task.links||[]).filter(isHistoryExceptionLink);
  const doneLinks=(task.links||[]).filter(l=>l&&(l.status===LINK_STATES.committed||l.status===LINK_STATES.manualDone));
  const exPids=exLinks.map(l=>l.workbenchProductId).filter(Boolean);
  const donePids=doneLinks.map(l=>l.workbenchProductId).filter(Boolean);

  activeMainView='current';
  if(task.source!==TASK_SOURCES.externalFolder){
   selectRecentTaskFn?.(task.jobId);
   if(exPids.length)activeStatusTab='exception';
   renderJob();
   toast?.('已载入任务异常项，可直接重试或处理（已发布链接保持不变）');
   return;
  }

  // 文件夹换图任务：若当前内存中正好仍是同一目录快照则直接定位到异常链接；否则引导重新选择目录核验后再仅勾选异常链接。
  const liveSameFolder=externalFolder&&
   externalFolder.shopId===task.shopId&&
   (externalFolder.boundJobId===task.jobId||(task.folderPath&&externalFolder.folderPath===task.folderPath));
  if(liveSameFolder){
   externalFolder.boundJobId=task.jobId;
   selectRecentTaskFn?.(task.jobId);
   if(exPids.length)activeStatusTab='exception';
   renderJob();
   toast?.('已定位到本次文件夹换图的异常链接（已发布链接保持不变）');
   return;
  }

  enterNewTaskDraftFn?.();
  pendingExternalRetryContext={
   sourceTaskId:task.jobId,
   title:task.title||'文件夹换图',
   folderName:task.folderName||'',
   folderPath:task.folderPath||'',
   exceptionProductIds:new Set(exPids),
   committedProductIds:new Set(donePids)
  };
  renderJob();
  const folderHint=task.folderName||task.folderPath||task.title||'原导出图片文件夹';
  toast?.(`请重新选择导出文件夹「${folderHint}」，校验通过后将仅载入 ${exPids.length} 条异常链接`);
 }

 function renderHistoryView(){
  if(!dialog)return;
  const listEl=dialog.querySelector('#ddr-history-list');
  if(!listEl)return;
  const searchInput=dialog.querySelector('#ddr-hist-search');
  if(searchInput&&searchInput.value!==historySearchQuery)searchInput.value=historySearchQuery;
  for(const [btnId,val] of [['ddr-hist-filter-all','all'],['ddr-hist-filter-done','done'],['ddr-hist-filter-exc','exception']]){
   const btn=dialog.querySelector('#'+btnId);
   if(!btn)continue;
   const active=historyStatusFilter===val;
   btn.classList.toggle('is-active',active);
   btn.setAttribute('aria-pressed',active?'true':'false');
  }
  const busy=running||exportingManual;
  const kw=historySearchQuery.trim().toLowerCase();
  const effectiveList=recentTasks.map(t=>(currentJob&&currentJob.jobId===t.jobId&&currentJob.mode!=='sandbox-demo')?currentJob:t);
  const filtered=effectiveList.filter(task=>{
   const sum=summarizeHistoryTask(task);
   if(historyStatusFilter==='done'&&!sum.isCompleted)return false;
   if(historyStatusFilter==='exception'&&!sum.hasExceptions)return false;
   if(kw){
    const hay=[
     task.title||'',
     task.folderName||'',
     task.folderPath||'',
     ...(task.links||[]).flatMap(l=>[l?.productName||'',l?.expectedSpu||'',l?.doudianProductId||''])
    ].join('\n').toLowerCase();
    if(!hay.includes(kw))return false;
   }
   return true;
  });

  if(!filtered.length){
   const empty=el('li','dd-hist-empty',effectiveList.length?'当前筛选下暂无匹配的换图记录':'暂无换图记录');
   listEl.replaceChildren(empty);
   return;
  }

  const rows=filtered.map(task=>{
   const sum=summarizeHistoryTask(task);
   const expanded=expandedHistoryIds.has(task.jobId);
   const item=el('li','dd-hist-item');
   item.dataset.taskId=task.jobId;

   const row=el('div','dd-hist-row');
   const main=el('div','dd-hist-main');
   const badgeCls=sum.badge.tone==='neutral'?'dd-tag-soft dd-replace-task-badge-neutral':`dd-tag-soft ${sum.badge.tone==='danger'?'err':sum.badge.tone}`;
   const titleText=task.title||(task.source===TASK_SOURCES.externalFolder&&task.folderName?`文件夹 · ${task.folderName}`:'自选商品换图');
   const titleEl=el('span','dd-hist-title',titleText);
   titleEl.title=task.folderPath?`${titleText}（${task.folderPath}）`:titleText;
   const scopeEl=el('span','dd-hist-scope',sum.scopeLabel);
   const metaParts=[
    formatTaskTime(task.createdAt),
    `共 ${sum.linkCount} 条`,
    `已发 ${sum.committed}`+(sum.manualDone?`（人工 ${sum.manualDone}）`:''),
    `同图跳过 ${sum.skippedSameTotal} 张`,
    `异常 ${sum.exceptions}`
   ];
   const metaEl=el('span','dd-hist-meta',metaParts.join(' · '));
   main.append(el('span',badgeCls,sum.badge.label),titleEl,scopeEl,metaEl);

   const actions=el('div','dd-hist-actions');
   const toggleBtn=el('button','dd-hist-toggle-btn',expanded?'收起':'明细');
   toggleBtn.type='button';
   toggleBtn.setAttribute('aria-expanded',expanded?'true':'false');
   const toggleExpand=()=>{
    if(expandedHistoryIds.has(task.jobId))expandedHistoryIds.delete(task.jobId);
    else expandedHistoryIds.add(task.jobId);
    renderHistoryView();
   };
   toggleBtn.onclick=e=>{e.stopPropagation();toggleExpand();};
   actions.append(toggleBtn);

   if(sum.exceptions>0&&!busy){
    const rerunBtn=el('button','dd-hist-rerun-btn',`补跑异常 (${sum.exceptions})`);
    rerunBtn.type='button';
    rerunBtn.onclick=e=>{
     e.stopPropagation();
     rerunHistoryExceptions(task.jobId);
    };
    actions.append(rerunBtn);
   }

   row.onclick=()=>toggleExpand();
   row.append(main,actions);
   item.append(row);

   if(expanded){
    const detailWrap=el('div','dd-hist-detail');
    const tbl=el('table','dd-hist-table');
    const thead=document.createElement('thead');
    const htr=document.createElement('tr');
    const thStatus=el('th','dd-hist-col-status','状态');
    const thLink=el('th','dd-hist-col-link','商品链接');
    const thRes=el('th','','结果 / 原因');
    htr.append(thStatus,thLink,thRes);
    thead.append(htr);
    const tbody=document.createElement('tbody');
    for(const link of task.links||[]){
     const tr=document.createElement('tr');
     const [stLabel,stTone]=STATE_LABELS[link.status]||[String(link.status||'未知'),''];
     const tdSt=document.createElement('td');
     tdSt.append(el('span',stTone?`dd-tag-soft ${stTone}`:'dd-tag-soft dd-replace-task-badge-neutral',stLabel));
     const tdLink=document.createElement('td');
     tdLink.append(el('span','dd-hist-link-name',link.productName||link.workbenchProductId||'未命名商品'));
     const spuText=link.expectedSpu||link.doudianProductId||'';
     if(spuText)tdLink.append(el('span','dd-hist-link-spu',spuText));
     const tdRes=document.createElement('td');
     const res=formatHistoryLinkResult(link);
     tdRes.append(el('span',res.isError?'dd-hist-reason-err':'dd-hist-reason-ok',res.text));
     if(res.casUpdated)tdRes.append(el('span','dd-hist-cas-tag','已更新定位'));
     tr.append(tdSt,tdLink,tdRes);
     tbody.append(tr);
    }
    tbl.append(thead,tbody);
    detailWrap.append(tbl);
    item.append(detailWrap);
   }

   return item;
  });
  listEl.replaceChildren(...rows);
 }

 function ensureDialog(){
  if(dialog)return dialog;
  dialog=el('dialog','dd-replace-dialog');
  dialog.id='dd-replace-dialog';
  dialog.style.pointerEvents='auto';
  dialog.setAttribute('aria-label','抖店自动换图任务');
  dialog.innerHTML=`<header class="dd-replace-head">
   <div class="dd-replace-head-left">
    <strong class="dd-replace-title">抖店自动换图任务</strong>
    <span class="dd-test-pill">测试版</span>
    <div class="dd-replace-view-tabs" id="ddr-view-tabs" role="tablist" aria-label="换图视图切换">
     <button type="button" id="ddr-tab-current" role="tab" aria-selected="true">当前任务</button>
     <button type="button" id="ddr-tab-history" role="tab" aria-selected="false">换图记录</button>
    </div>
    <span class="dd-tag-soft ok" id="ddr-mode-badge">自动发布</span>
    <button type="button" id="ddr-toggle-left" class="dd-replace-mini-btn dd-replace-collapse-btn" aria-expanded="true" hidden>◀ 收起左栏</button>
    <span id="ddr-shop-pill" class="dd-replace-shop-pill" hidden></span>
    <span id="ddr-summary" class="dd-replace-summary-pill">未选择商品</span>
   </div>
   <div class="dd-replace-head-actions">
    <label class="dd-replace-opt"><input type="checkbox" id="ddr-want-detail" checked><span>配置图</span></label>
    <label class="dd-replace-opt"><input type="checkbox" id="ddr-want-sku" checked><span>SKU 图</span></label>
    <button type="button" id="ddr-pick-folder" class="dd-replace-folder-btn" hidden>选择导出图片文件夹</button>
    <details class="dd-replace-more" id="ddr-more-menu">
     <summary>更多 ▾</summary>
     <div class="dd-replace-more-pop">
      <button type="button" id="ddr-mode-live" class="dd-replace-more-item">正式换图</button>
      <button type="button" id="ddr-mode-demo" class="dd-replace-more-item">模拟演示（4 条示例）</button>
      <button type="button" id="ddr-mode-check" class="dd-replace-more-item">仅检查不上传</button>
      <div class="dd-replace-more-sep" id="ddr-more-sep"></div>
      <details id="ddr-batch-report" class="dd-replace-more-item" hidden><summary>换图关联结果</summary><div></div></details>
      <select id="ddr-recovery" class="dd-replace-more-item" aria-label="接续较早未完成任务" hidden></select>
      <button type="button" id="ddr-clear-candidates" class="dd-replace-more-item">清空待换清单</button>
     </div>
    </details>
    <button type="button" id="ddr-background" class="dd-replace-bg-btn" hidden>转到后台运行</button>
    <button type="button" id="ddr-close">关闭</button>
   </div>
  </header>
  <section class="dd-replace-task-strip" id="ddr-task-strip" aria-label="最近换图任务"></section>
  <div class="dd-replace-bar">
   <div class="dd-replace-auto-group" id="ddr-auto-refresh-wrap">
    <label class="dd-replace-opt dd-replace-auto-opt dd-replace-switch-pill is-drift is-on" id="ddr-auto-refresh-label" title="总张数与头尾顺序未变时，自动同步当前图并覆盖；总张数或顺序变化仍会拦截">
     <input type="checkbox" id="ddr-auto-refresh-drift" checked>
     <span class="dd-replace-switch-text">配置图已单改时自动覆盖</span>
     <span class="dd-replace-switch-state" id="ddr-auto-refresh-state">已开</span>
    </label>
    <label class="dd-replace-opt dd-replace-auto-opt dd-replace-switch-pill is-publish is-on" id="ddr-auto-publish-label" title="全部图片核验通过且无弹窗、无报错时自动点「发布商品」；遇到任何弹窗或异常立即停手转人工核对">
     <input type="checkbox" id="ddr-auto-publish" checked>
     <span class="dd-replace-switch-text">自动发布（仅无异常商品）</span>
     <span class="dd-replace-switch-state" id="ddr-auto-publish-state">已开</span>
    </label>
   </div>
   <div class="dd-replace-actions">
    <div id="ddr-history-export" hidden><select aria-label="本任务补导图型"><option value="both">配置图和 SKU 图</option><option value="detail">配置图</option><option value="sku">SKU 图</option></select>
     <button type="button">按任务补导</button><span role="status"></span></div>
    <button type="button" id="ddr-export-manual-all" class="dd-replace-export-btn" hidden>导出本任务异常图</button>
    <button type="button" id="ddr-retry-failed" hidden>重试失败项</button>
    <button type="button" id="ddr-back-live" class="dd-replace-back-live" hidden>返回正式换图</button>
    <button type="button" id="ddr-demo-reset" hidden>重置演示</button>
    <button type="button" id="ddr-pause" hidden>暂停</button>
    <button type="button" id="ddr-run" class="primary">开始换图</button>
   </div>
  </div>
  <div class="dd-replace-ext-bar" id="ddr-external-bar" hidden></div>
  <div class="dd-replace-notice" id="ddr-notice">逐条换图并打开抖店编辑页，点底部「发布商品」后自动核验并继续下一条；异常项自动跳过。</div>
  <div class="dd-replace-split" id="ddr-split">
   <aside class="dd-replace-left" id="ddr-link-picker" hidden></aside>
   <section class="dd-replace-right" id="ddr-right-pane">
    <div class="dd-replace-status-bar" id="ddr-status-bar">
     <div class="dd-replace-status-tabs" id="ddr-status-tabs" role="tablist" aria-label="按任务状态筛选"></div>
     <span class="dd-replace-status-hint" id="ddr-status-hint">点击顶部卡片可切回前两次任务，点击行右侧可展开单套配置</span>
    </div>
    <div class="dd-replace-ex-bar" id="ddr-exception-bar" hidden></div>
    <div class="dd-replace-batch-reloc-bar" id="ddr-batch-relocate-bar" hidden></div>
    <div class="dd-replace-table-wrap">
     <div class="dd-replace-tbl-head" id="ddr-tbl-head" aria-hidden="true">
      <span>状态</span>
      <span>商品链接</span>
      <span class="is-center">套数</span>
      <span>实时进度 / 异常原因</span>
      <span class="is-right">操作</span>
     </div>
     <ul class="dd-replace-list" id="ddr-list"></ul>
    </div>
   </section>
  </div>
  <section class="dd-replace-history" id="ddr-history-view" aria-label="换图记录" hidden>
   <div class="dd-hist-toolbar" id="ddr-history-toolbar">
    <div class="dd-hist-filters" role="group" aria-label="按记录状态筛选">
     <button type="button" id="ddr-hist-filter-all" class="dd-hist-filter-btn is-active" aria-pressed="true">全部</button>
     <button type="button" id="ddr-hist-filter-done" class="dd-hist-filter-btn" aria-pressed="false">已完成</button>
     <button type="button" id="ddr-hist-filter-exc" class="dd-hist-filter-btn" aria-pressed="false">有异常</button>
    </div>
    <input type="search" id="ddr-hist-search" class="dd-hist-search" placeholder="搜索文件夹名、任务标题、商品名或 SPU" aria-label="搜索换图记录">
   </div>
   <ul class="dd-hist-list" id="ddr-history-list"></ul>
  </section>`;
  (mountRoot||document.body).append(dialog);
  dialog.querySelector('#ddr-tab-current').onclick=()=>{
   activeMainView='current';
   renderJob();
  };
  dialog.querySelector('#ddr-tab-history').onclick=()=>{
   if(isDemoMode())return;
   activeMainView='history';
   renderJob();
  };
  for(const [btnId,val] of [['ddr-hist-filter-all','all'],['ddr-hist-filter-done','done'],['ddr-hist-filter-exc','exception']]){
   dialog.querySelector('#'+btnId).onclick=()=>{
    historyStatusFilter=val;
    renderHistoryView();
   };
  }
  dialog.querySelector('#ddr-hist-search').oninput=e=>{
   historySearchQuery=String(e.target.value||'');
   renderHistoryView();
  };
  dialog.querySelector('#ddr-toggle-left').onclick=()=>{
   leftCollapsed=!leftCollapsed;
   syncLeftCollapseUi();
  };
  dialog.querySelector('#ddr-background').onclick=()=>{
   if(running||exportingManual)sendToBackground();
  };
  dialog.querySelector('#ddr-close').onclick=()=>{
   if(running||exportingManual){
    sendToBackground();
    return;
   }
   dialog.close();
  };
  dialog.addEventListener('click',e=>{
   const menu=dialog.querySelector('#ddr-more-menu');
   if(menu?.open&&!menu.contains(e.target))menu.open=false;
  });
  dialog.addEventListener('cancel',e=>{
   if(running||exportingManual){
    e.preventDefault();
    sendToBackground();
   }
  });
  dialog.addEventListener('close',()=>{
   // 后台运行收起期间必须保留进度事件桥、计时器与锁定店铺，绝不中断进行中任务。
   if(!running&&!exportingManual){
    stopProgressBridge();
    liveProgressByKey.clear();
    if(!backgrounded)lockedShopId=null;
   }
   renderFloatingBar();
  });
  return dialog;
 }

 async function exportManualTargets(job,linkIndex=null,categoryCode=null){
  if(!job||running||exportingManual)return;
  if(currentJob!==job||shop()?.id!==job.shopId)return;
  const summary=collectManualExportTargets(job,{linkIndex,categoryCode});
  if(!summary.totalLinks){
   toast?.('当前没有需要导出人工替换图片的异常项');
   return;
  }
  if(isDemoMode()){
   for(const item of summary.items){
    const targetLink=job.links[item.index];
    if(targetLink){
     targetLink.manualExported=true;
     targetLink.manualExportedCount=item.configIds.length;
     targetLink.manualExportPartial=null;
     targetLink.updatedAt=Date.now();
    }
   }
   job.updatedAt=Date.now();
   await demoStore.saveJob(job).catch(()=>{});
   renderJob();
   if(linkIndex===null){
    toast?.(categoryCode
     ? `演示完成：仅导出当前分类 ${summary.totalLinks} 条异常项（共 ${summary.totalConfigs} 套配置），其余商品未导出`
     : `演示完成：仅导出 ${summary.totalLinks} 条异常项（共 ${summary.totalConfigs} 套配置），已发布商品未导出`);
   }else{
    const only=summary.items[0];
    toast?.(`演示完成：已导出「${only.productName}」${only.configIds.length} 套配置图片`);
   }
   return;
  }
  if(!exportManualImages){
   toast?.('当前环境暂不支持直接导出图片，请回到批量维护弹窗导出');
   return;
  }
  exportingManual=true;
  renderJob();
  try{
   const statusEl=dialog?.querySelector('#ddr-summary');
   const res=await exportManualImages({
    shopId:job.shopId,
    items:summary.items,
    status:msg=>{if(statusEl&&currentJob===job&&msg)statusEl.textContent=msg;}
   });
   if(currentJob!==job||shop()?.id!==job.shopId)return;
   const completedIds=Array.isArray(res?.completedLinkIds)
    ? res.completedLinkIds
    : (Array.isArray(res?.exportedLinkIds)?res.exportedLinkIds:null);
   const partialEntries=Array.isArray(res?.partialLinkIds)?res.partialLinkIds:[];
   const completedSet=completedIds?new Set(completedIds):null;
   const partialByPid=new Map(partialEntries.map(x=>[String(x?.workbenchProductId||'').trim(),x]));
   const completedItems=completedSet
    ? summary.items.filter(it=>completedSet.has(it.workbenchProductId))
    : (res?.cancelled||partialEntries.length)
     ? []
     : summary.items;
   const partialItems=summary.items.filter(it=>partialByPid.has(it.workbenchProductId));
   if(completedItems.length||partialItems.length){
    const dirsByLink=res?.directoriesByLink&&typeof res.directoriesByLink==='object'?res.directoriesByLink:{};
    const fallbackDir=typeof res?.directory==='string'?res.directory.trim():'';
    for(const item of completedItems){
     const targetLink=job.links[item.index];
     if(targetLink){
      const savedDir=String(dirsByLink[item.workbenchProductId]||fallbackDir||'').trim();
      targetLink.manualExported=true;
      targetLink.manualExportedCount=item.configIds.length;
      if(savedDir)targetLink.manualExportDir=savedDir;
      targetLink.manualExportPartial=null;
      targetLink.updatedAt=Date.now();
     }
    }
    for(const item of partialItems){
     const targetLink=job.links[item.index];
     const pe=partialByPid.get(item.workbenchProductId);
     if(targetLink){
      targetLink.manualExported=false;
      targetLink.manualExportedCount=0;
      targetLink.manualExportPartial={
       succeededFiles:Number(pe?.succeededFiles||0),
       failedFiles:Number(pe?.failedFiles||0)
      };
      targetLink.updatedAt=Date.now();
     }
    }
    job.updatedAt=Date.now();
    await activeStore(job.shopId).saveJob(job).catch(()=>{});
    syncRecentTasksInMemory(job);
   }
   const exportedDirText=typeof res?.directory==='string'&&res.directory.trim()?`（保存路径：${res.directory.trim()}）`:'';
   if(partialItems.length){
    const totalOk=partialItems.reduce((s,it)=>s+Number(partialByPid.get(it.workbenchProductId)?.succeededFiles||0),0);
    const totalFail=partialItems.reduce((s,it)=>s+Number(partialByPid.get(it.workbenchProductId)?.failedFiles||0),0);
    toast?.(completedItems.length
     ? `已完成 ${completedItems.length} 条异常项导出，另有 ${partialItems.length} 条部分图片导出失败（成功 ${totalOk} 张，失败 ${totalFail} 张），请重新导出或检查失败项`
     : `部分图片导出失败（成功 ${totalOk} 张，失败 ${totalFail} 张），请重新导出或检查失败项`);
   }else if(res?.cancelled){
    toast?.(completedItems.length
     ? `已取消剩余导出，已完成 ${completedItems.length} 条异常项导出${exportedDirText}`
     : '已取消导出人工替换图片');
   }else{
    const linkCount=res?.exportedLinks??completedItems.length;
    const cfgCount=res?.exportedConfigs??completedItems.reduce((s,x)=>s+x.configIds.length,0);
    toast?.(`已导出 ${linkCount} 条异常项的人工替换图片（共 ${cfgCount} 套配置）${exportedDirText}`);
   }
  }catch(e){
   toast?.('导出人工替换图片失败：'+(e?.message||String(e)));
  }finally{
   exportingManual=false;
   if(currentJob===job)renderJob();
  }
 }

 async function runReconcileAndCasUpdate(job,idx){
  const curLink=job.links[idx];
  if(!curLink?.commitIntent){toast?.('缺少提交前记录，无法核验发布状态');return curLink;}
  setLiveProgress(curLink.shopId,curLink.workbenchProductId,{
   phase:'reconcile',
   detailDone:curLink.wantDetail?(curLink.targets?.length||0):0,
   detailTotal:curLink.wantDetail?(curLink.targets?.length||0):0,
   skuDone:curLink.wantSku?(curLink.targets?.length||0):0,
   skuTotal:curLink.wantSku?(curLink.targets?.length||0):0,
   message:'正在核对抖店发布结果…'
  });
  let freshProbe=null;
  try{
   if(isDemoMode()){
    const online=sandboxState?.onlineByPid.get(curLink.workbenchProductId);
    if(!online)throw Error('未找到示例商品数据，请点击「重置演示」');
    freshProbe=buildSandboxFreshProbe(online);
   }else if(runner?.reconcile){
    const r=await runner.reconcile(curLink);
    if(r?.freshProbe)freshProbe=r.freshProbe;
    else if(r?.outcome)return applyReconcileOutcome(job,idx,r);
   }else if(invoke){
    freshProbe=await invoke({
     action:'replace-reconcile',
     shopId:curLink.shopId,
     workbenchProductId:curLink.workbenchProductId,
     doudianProductId:curLink.doudianProductId
    });
   }
  }catch(err){
   clearLiveProgress(curLink.shopId,curLink.workbenchProductId);
   // P0-2：已建立 commitIntent 后只读核对报错严禁落回 failed 触发重传；保留 under_review 或收敛到 unknown_outcome 并立刻落盘。
   const msg='抖店连接异常（未重复上传），请稍后点击「核验发布状态（不重传）」：'+(err?.message||String(err));
   const next=curLink.status===LINK_STATES.underReview
    ? {...curLink,blockers:[msg],updatedAt:Date.now()}
    : transitionLinkState(curLink,{type:'submit-unknown',reason:msg});
   job.links[idx]=next;
   job.updatedAt=Date.now();
   await activeStore(job.shopId).saveJob(job);
   syncRecentTasksInMemory(job);
   if(currentJob===job)renderJob();
   return next;
  }
  if(freshProbe?.errorCode==='NOT_LOGGED_IN'){
   clearLiveProgress(curLink.shopId,curLink.workbenchProductId);
   paused=true;
   job.paused=true;
   const msg=freshProbe.error||'抖店登录已失效或店铺不符，已暂停队列；处理后请点击「核验发布状态（不重传）」';
   const next=curLink.status===LINK_STATES.underReview
    ? {...curLink,blockers:[msg],updatedAt:Date.now()}
    : {...transitionLinkState(curLink,{type:'submit-unknown',reason:msg}),blockers:[msg]};
   job.links[idx]=next;
   job.updatedAt=Date.now();
   await activeStore(job.shopId).saveJob(job);
   syncRecentTasksInMemory(job);
   if(currentJob===job)renderJob();
   return next;
  }
  const outcome=reconcileUnknownOutcome(curLink,freshProbe);
  clearLiveProgress(curLink.shopId,curLink.workbenchProductId);
  return applyReconcileOutcome(job,idx,outcome);
 }

 async function clearIntentAfterPersist(job,idx,link,clearParams){
  const settle=clearParams?.manual&&!isDemoMode()?intentKey(job.shopId,link.workbenchProductId,clearParams.jobId):null;
  const next={...job,links:job.links.with(idx,link),updatedAt:Date.now()};
  await activeStore(job.shopId).saveJob(next,{settle});
  if(settle)settledIntents.add(settle);
  Object.assign(job,next);
  syncRecentTasksInMemory(job);
  if(isDemoMode()||!invoke)return job.links[idx];
  const {shopId,jobId='',workbenchProductId='',clearOlderThan=''}=clearParams||{};
  if(!jobId&&!(workbenchProductId&&clearOlderThan))return job.links[idx];
  try{
   await invoke({
    action:'replace-clear-intent',
    shopId,
    jobId,
    workbenchProductId,
    ...(clearOlderThan?{clearOlderThan}:{})
   });
   if(job.links[idx]?.clearIntentWarning){
    job.links[idx]={...job.links[idx],clearIntentWarning:'',updatedAt:Date.now()};
    job.updatedAt=Date.now();
    await activeStore(job.shopId).saveJob(job);
   }
  }catch{
   const warn='状态已确认，但清理本地防重记录失败，不会重复上传，可稍后重试或重开核验';
   job.links[idx]={...job.links[idx],clearIntentWarning:warn,updatedAt:Date.now()};
   job.updatedAt=Date.now();
   await activeStore(job.shopId).saveJob(job).catch(()=>{});
   toast?.(warn);
  }
  return job.links[idx];
 }

 async function applyReconcileOutcome(job,idx,outcome){
  let link=job.links[idx];
  const intentJobId=link?.commitIntent?.operationId||'';
  const intentExposedAt=link?.commitIntent?.exposedAt||'';
  const clearParams={shopId:link.shopId,jobId:intentJobId,workbenchProductId:link.workbenchProductId,clearOlderThan:intentExposedAt};
  const readerFn=activeReadSavedRecord();
  const saverFn=activeSaveDetailMapRecord();
  let persistedAndCleared=false;
  if(outcome.outcome==='under_review'){
   link=transitionLinkState(link,{type:'submit-under-review',receipt:outcome});
  }else if(outcome.outcome==='rejected'){
   link=transitionLinkState(link,{type:'submit-rejected',reason:outcome.reason});
   link=await clearIntentAfterPersist(job,idx,link,clearParams);
   persistedAndCleared=true;
  }else if(outcome.outcome==='committed'){
   const sameStats={
    alreadySameDetailCount:Math.max(0,Number(link.commitIntent?.alreadySameDetailCount??link.receipt?.alreadySameDetailCount??0)),
    alreadySameSkuCount:Math.max(0,Number(link.commitIntent?.alreadySameSkuCount??link.receipt?.alreadySameSkuCount??0)),
    replacedDetailCount:Number.isFinite(Number(link.commitIntent?.replacedDetailCount))?Number(link.commitIntent.replacedDetailCount):Number(link.receipt?.replacedDetailCount??(link.commitIntent?.detailReplaced?.filter(x=>!x?.alreadySame).length??0)),
    replacedSkuCount:Number.isFinite(Number(link.commitIntent?.replacedSkuCount))?Number(link.commitIntent.replacedSkuCount):Number(link.receipt?.replacedSkuCount??(link.commitIntent?.skuReplaced?.filter(x=>!x?.alreadySame).length??0))
   };
   // 若需要更新本地定位记录，按复合版本指纹做条件回写，冲突时仅提示核对、绝不重传线上。
   if(link.wantDetail&&readerFn&&saverFn){
    const latestSaved=await readerFn(link);
    const cas=planCasDetailMapUpdate(latestSaved,outcome.verifiedDetail,link.recordVersion,{targets:link.targets});
    if(!cas.ok){
     link=transitionLinkState(link,{type:'cas-conflict',reason:cas.reason});
    }else{
     try{
      const savedResult=await saverFn(link,cas.nextRecord,{
       expectedRecordVersion:link.recordVersion,
       expectedVersion:extractNasVersion(latestSaved),
       sourceKind:'replace_commit'
      });
      const savedFresh=savedResult||(await readerFn(link));
      if(!detailMatchesVerified(savedFresh,outcome.verifiedDetail)){
       throw Error('保存本地定位后逐张核验不一致');
      }
      const cached=latestProductsById.get(link.workbenchProductId);
      if(cached)cached.record=savedFresh;
      link={
       ...transitionLinkState(link,{type:'verify-committed',receipt:{verifiedAt:Date.now(),mode:runMode,casUpdated:true,...sameStats}}),
       autoRefreshNote:''
      };
      link=await clearIntentAfterPersist(job,idx,link,clearParams);
      persistedAndCleared=true;
     }catch(e){
      link=transitionLinkState(link,{type:'cas-conflict',reason:'抖店已发布生效，但保存本地定位失败（未重复上传）：'+formatDetailLabError(e)});
     }
    }
   }else{
    link={
     ...transitionLinkState(link,{type:'verify-committed',receipt:{verifiedAt:Date.now(),mode:runMode,casUpdated:false,...sameStats}}),
     autoRefreshNote:''
    };
    link=await clearIntentAfterPersist(job,idx,link,clearParams);
    persistedAndCleared=true;
   }
  }else if(outcome.outcome==='not_applied'){
   // 审核不明或仍为旧图不自动重试、不回写定位：保持 unknown_outcome 待人工确认，可再点只读核对或手动解除锁定（以最新核对结果覆盖旧提示，不叠加历史文案）
   link={
    ...transitionLinkState(link,{type:'submit-unknown',reason:outcome.reason}),
    blockers:[outcome.reason],
    lastReconcileOutcome:'not_applied'
   };
  }else{
   const msg=outcome.reason||'未能确认发布状态，请点击「核验发布状态（不重传）」重试';
   link={
    ...transitionLinkState(link,{type:'submit-unknown',reason:msg}),
    blockers:[msg],
    lastReconcileOutcome:outcome.outcome||'unknown'
   };
  }
  if(!persistedAndCleared){
   job.links[idx]=link;
   job.updatedAt=Date.now();
   await activeStore(job.shopId).saveJob(job);
   syncRecentTasksInMemory(job);
  }
  if(currentJob===job)renderJob();
  return job.links[idx];
 }

 function renderJob(){
  if(!dialog)return;
  const list=dialog.querySelector('#ddr-list');
  const summary=dialog.querySelector('#ddr-summary');
  const pickFolderBtn=dialog.querySelector('#ddr-pick-folder');
  const extBar=dialog.querySelector('#ddr-external-bar');
  const runBtn=dialog.querySelector('#ddr-run');
  const bgBtn=dialog.querySelector('#ddr-background');
  const pauseBtn=dialog.querySelector('#ddr-pause');
  const retryBtn=dialog.querySelector('#ddr-retry-failed');
  const exportAllBtn=dialog.querySelector('#ddr-export-manual-all');
  const historyExport=dialog.querySelector('#ddr-history-export');
  historyExport.hidden=!currentJob?.jobId||!exportHistoryImages||isDemoMode()||isDraftNewTask;
  if(historyExport.dataset.job!==currentJob?.jobId){
   historyExport.dataset.job=currentJob?.jobId||'';historyExport.querySelector('span').textContent='';
  }
  historyExport.querySelector('button').disabled=running||exportingManual||historyExport.dataset.busy==='1';
  const backLiveBtn=dialog.querySelector('#ddr-back-live');
  const resetDemoBtn=dialog.querySelector('#ddr-demo-reset');
  const clearCandBtn=dialog.querySelector('#ddr-clear-candidates');
  const moreSep=dialog.querySelector('#ddr-more-sep');
  const modeLiveBtn=dialog.querySelector('#ddr-mode-live');
  const modeDemoBtn=dialog.querySelector('#ddr-mode-demo');
  const modeCheckBtn=dialog.querySelector('#ddr-mode-check');
  const wantDetailCb=dialog.querySelector('#ddr-want-detail');
  const wantSkuCb=dialog.querySelector('#ddr-want-sku');
  const autoRefreshCb=dialog.querySelector('#ddr-auto-refresh-drift');
  const autoPublishLabel=dialog.querySelector('#ddr-auto-publish-label');
  const autoPublishCb=dialog.querySelector('#ddr-auto-publish');
  const badge=dialog.querySelector('#ddr-mode-badge');
  const shopPill=dialog.querySelector('#ddr-shop-pill');
  const notice=dialog.querySelector('#ddr-notice');
  const exBar=dialog.querySelector('#ddr-exception-bar');
  const batchRelocBar=dialog.querySelector('#ddr-batch-relocate-bar');
  const statusTabs=dialog.querySelector('#ddr-status-tabs');
  const statusBar=dialog.querySelector('#ddr-status-bar');
  const tblHead=dialog.querySelector('#ddr-tbl-head');
  const job=currentJob;
  const busy=running||exportingManual;

  const isLive=isLiveMode();
  const isDemo=isDemoMode();
  const canLive=hasLiveCapability();
  const curShop=shop();
  const curShopId=job?.shopId||curShop?.id||'';
  const curExt=activeExternalFolderFor(curShopId);
  const extPolicy=curExt?getExternalAutoPublishPolicy(curExt,job):null;
  if(curExt&&extPolicy&&!extPolicy.canToggleAutoPublish&&autoPublishEnabled){
   autoPublishEnabled=false;
  }
  if(shopPill){
   if(!isDemo&&curShop?.name){
    shopPill.hidden=false;
    shopPill.textContent=`${curShop.name} · 显示最近 ${MAX_HISTORY_TASKS} 条记录`;
   }else{
    shopPill.hidden=true;
    shopPill.textContent='';
   }
  }
  const viewTabs=dialog.querySelector('#ddr-view-tabs');
  const tabCurrent=dialog.querySelector('#ddr-tab-current');
  const tabHistory=dialog.querySelector('#ddr-tab-history');
  if(isDemo&&activeMainView==='history')activeMainView='current';
  if(viewTabs){
   viewTabs.hidden=isDemo;
   if(!isDemo){
    if(tabCurrent)tabCurrent.setAttribute('aria-selected',activeMainView==='current'?'true':'false');
    if(tabHistory){
     tabHistory.setAttribute('aria-selected',activeMainView==='history'?'true':'false');
     tabHistory.textContent=recentTasks.length?`换图记录 (${recentTasks.length})`:'换图记录';
    }
   }
  }
  const inHistoryView=!isDemo&&activeMainView==='history';
  const taskStripEl=dialog.querySelector('#ddr-task-strip');
  const replaceBarEl=dialog.querySelector('.dd-replace-bar');
  const splitEl=dialog.querySelector('#ddr-split');
  const historyViewEl=dialog.querySelector('#ddr-history-view');
  if(taskStripEl)taskStripEl.hidden=isDemo||inHistoryView;
  if(replaceBarEl)replaceBarEl.hidden=inHistoryView;
  if(notice)notice.hidden=inHistoryView;
  if(splitEl)splitEl.hidden=inHistoryView;
  if(historyViewEl)historyViewEl.hidden=!inHistoryView;
  if(pickFolderBtn){
   // 仅在「+ 新建任务」手工草稿视图或待补跑外部文件夹引导态展示入口；历史内置任务卡保持隐藏。
   const canPickExt=!inHistoryView&&isLive&&Boolean(invoke)&&(isDraftNewTask||Boolean(pendingExternalRetryContext));
   pickFolderBtn.hidden=!canPickExt;
   pickFolderBtn.disabled=busy||!canPickExt;
   pickFolderBtn.textContent=curExt?'更换导出图片文件夹':pendingExternalRetryContext?'重新选择该导出文件夹':'选择导出图片文件夹';
  }
  if(extBar){
   if(inHistoryView||!isLive){
    extBar.hidden=true;
    extBar.replaceChildren();
   }else if(curExt){
    extBar.hidden=false;
    const head=el('div','dd-replace-ext-head');
    const info=el('div','dd-replace-ext-info');
    const totalActive=Number(curExt.totals.totalActiveConfigs||curExt.totals.configs||0);
    info.append(
     el('span','dd-tag-soft ok','外部导出文件夹'),
     el('strong','',curExt.folderName||'已选文件夹'),
     el('span','dd-replace-ext-stats',`匹配 ${curExt.totals.links} 条已定位商品 · 配置图 ${curExt.totals.detailImages}/${totalActive} 套 · SKU 图 ${curExt.totals.skuImages}/${totalActive} 套（其余保持原图）`)
    );
    const acts=el('div','dd-replace-ext-actions');
    const clearExtBtn=el('button','dd-replace-mini-btn','恢复内置出图');
    clearExtBtn.id='ddr-clear-external';
    clearExtBtn.type='button';
    clearExtBtn.disabled=busy;
    clearExtBtn.onclick=()=>{
     if(running||exportingManual)return;
     invalidateExternalFolder();
     dialog.dispatchEvent(new CustomEvent('ddr-external-cleared'));
    };
    acts.append(clearExtBtn);
    head.append(info,acts);
    const barNodes=[head];
    if(curExt.unmatchedFolders?.length){
     const shown=curExt.unmatchedFolders.slice(0,4).join('、')+(curExt.unmatchedFolders.length>4?` 等 ${curExt.unmatchedFolders.length} 个`:'');
     barNodes.push(el('div','dd-replace-ext-warn',`另有未匹配目录或商品（可能尚未完成详情图定位）：${shown}`));
    }
    if(curExt.warnings?.length){
     const shownW=curExt.warnings.slice(0,3).join('；')+(curExt.warnings.length>3?`（另 ${curExt.warnings.length-3} 条）`:'');
     barNodes.push(el('div','dd-replace-ext-warn',`校验提示：${shownW}`));
    }
    if(extPolicy?.blockedAllReason){
     barNodes.push(el('div','dd-replace-ext-warn',extPolicy.blockedAllReason));
    }else if(extPolicy?.noticeText){
     barNodes.push(el('div',extPolicy.conflictedCount>0?'dd-replace-ext-warn':'dd-replace-ext-info-note',extPolicy.noticeText));
    }
    if(curExt.requiresScopeConfirm){
     const confirmLabel=el('label','dd-replace-ext-confirm');
     const cb=document.createElement('input');
     cb.type='checkbox';
     cb.id='ddr-ext-confirm';
     cb.checked=externalScopeConfirmed;
     cb.disabled=busy;
     cb.onchange=()=>{
      externalScopeConfirmed=cb.checked;
      renderJob();
     };
     const confirmText=`已核对本次目录命中范围（配置图 ${curExt.totals.detailImages}/${totalActive}、SKU 图 ${curExt.totals.skuImages}/${totalActive}，其余保持原图），确认开始换图`;
     confirmLabel.append(cb,el('span','',confirmText));
     barNodes.push(confirmLabel);
    }
    extBar.replaceChildren(...barNodes);
   }else if(pendingExternalRetryContext){
    extBar.hidden=false;
    const ctx=pendingExternalRetryContext;
    const head=el('div','dd-replace-ext-head');
    const info=el('div','dd-replace-ext-info');
    const folderLabel=ctx.folderName||ctx.title||'原导出图片文件夹';
    const pathPart=ctx.folderPath?`（${ctx.folderPath}）`:'';
    info.append(
     el('span','dd-tag-soft warn','补跑异常引导'),
     el('strong','',`请重新选择原导出文件夹：${folderLabel}`),
     el('span','dd-replace-ext-stats',`待补跑 ${ctx.exceptionProductIds.size} 条异常链接${ctx.committedProductIds.size?` · 已排除已发布 ${ctx.committedProductIds.size} 条`:''}${pathPart}`)
    );
    const acts=el('div','dd-replace-ext-actions');
    const pickBtn=el('button','dd-replace-mini-btn primary','重新选择导出文件夹');
    pickBtn.id='ddr-retry-pick-folder';
    pickBtn.type='button';
    pickBtn.disabled=busy;
    pickBtn.onclick=()=>{pickExternalFolderFn?.();};
    const cancelBtn=el('button','dd-replace-mini-btn','取消');
    cancelBtn.type='button';
    cancelBtn.disabled=busy;
    cancelBtn.onclick=()=>{pendingExternalRetryContext=null;renderJob();};
    acts.append(pickBtn,cancelBtn);
    head.append(info,acts);
    extBar.replaceChildren(head);
   }else if(job?.source===TASK_SOURCES.externalFolder&&!isDraftNewTask){
    // 查看过往已存的文件夹换图记录时，禁止静默复用失效目录，提供清晰的重新选目录入口。
    extBar.hidden=false;
    const head=el('div','dd-replace-ext-head');
    const info=el('div','dd-replace-ext-info');
    const folderHint=job.folderName||job.title||'过往文件夹换图';
    const exCnt=summarizeLinkExceptions(job).totalExceptions;
    info.append(
     el('span','dd-tag-soft dd-replace-task-badge-neutral','历史文件夹记录'),
     el('strong','',folderHint),
     el('span','dd-replace-ext-stats',job.folderPath?`原目录：${job.folderPath}（为保证安全不复用旧缓存）`:'为保证安全不静默复用过往文件夹缓存')
    );
    const acts=el('div','dd-replace-ext-actions');
    if(exCnt>0&&!busy){
     const rerunBtn=el('button','dd-replace-mini-btn primary',`补跑异常 (${exCnt})`);
     rerunBtn.type='button';
     rerunBtn.onclick=()=>rerunHistoryExceptions(job.jobId);
     acts.append(rerunBtn);
    }
    head.append(info,acts);
    extBar.replaceChildren(head);
   }else{
    extBar.hidden=true;
    extBar.replaceChildren();
   }
  }
  if(bgBtn){
   bgBtn.hidden=!busy;
  }
  renderFloatingBar();
  if(wantDetailCb)wantDetailCb.disabled=busy;
  if(wantSkuCb)wantSkuCb.disabled=busy;
  if(autoRefreshCb){
   autoRefreshCb.checked=autoRefreshInPlaceDrift;
   autoRefreshCb.disabled=busy;
  }
  if(autoPublishLabel)autoPublishLabel.hidden=!isLive&&!isDemo;
  if(autoPublishCb){
   autoPublishCb.checked=autoPublishEnabled;
   autoPublishCb.disabled=busy||Boolean(curExt&&extPolicy&&!extPolicy.canToggleAutoPublish);
  }
  syncAutoTogglePills();
  if(modeLiveBtn){
   modeLiveBtn.classList.toggle('is-active',isLive);
   modeLiveBtn.setAttribute('aria-current',isLive?'true':'false');
   modeLiveBtn.disabled=busy||!canLive;
  }
  if(modeDemoBtn){
   modeDemoBtn.classList.toggle('is-active',isDemo);
   modeDemoBtn.setAttribute('aria-current',isDemo?'true':'false');
   modeDemoBtn.disabled=busy;
  }
  if(modeCheckBtn){
   const isCheck=!isLive&&!isDemo;
   modeCheckBtn.classList.toggle('is-active',isCheck);
   modeCheckBtn.setAttribute('aria-current',isCheck?'true':'false');
   modeCheckBtn.disabled=busy;
  }
  badge.textContent=isLive
   ? (autoPublishEnabled?'自动发布':'手动发布')
   : isDemo
    ? (autoPublishEnabled?'模拟演示 · 自动发布':'模拟演示')
    : '仅检查';
  badge.className='dd-tag-soft '+(isLive?(autoPublishEnabled?'ok':'warn'):'info');
  const manualFolderHint=!AUTO_LINK_BATCH_EDIT_TASKS&&isLive
   ? '（当前暂不自动关联批量改件，推荐点击「＋ 新建任务 → 选择导出图片文件夹」发起换图）'
   : '';
  notice.textContent=isLive
   ? ((autoPublishEnabled
     ? '无异常商品换图核验通过后自动点击「发布商品」并继续下一条；如遇弹窗、红字报错或异常将立即停手转人工核对。'
     : '逐条换图并打开抖店编辑页，点底部「发布商品」后自动核验并继续下一条；异常项自动跳过。')+manualFolderHint)
   : isDemo
    ? (autoPublishEnabled
      ? '演示模式（自动发布）：正常示例自动发布连跑，示例 4 模拟抖店二次确认弹窗会自动停手转人工确认。'
      : '演示模式使用 4 条示例数据，不影响真实店铺，可体验自动继续、单改覆盖、顺位拦截与暂停恢复。')
    : '仅检查模式不上传图片，仅核对当前店铺待换商品与跳过项。';
  if(backLiveBtn){
   backLiveBtn.hidden=isLive||!canLive;
   backLiveBtn.disabled=busy;
  }
  if(resetDemoBtn)resetDemoBtn.hidden=!isDemo||busy;
  if(clearCandBtn){
   clearCandBtn.hidden=isDemo;
   clearCandBtn.disabled=busy;
  }
  if(moreSep)moreSep.hidden=isDemo;

  // 同步刷新顶部最近任务切换卡、换图记录视图与左侧选品栏状态圆点
  if(!inHistoryView)renderTaskStrip();
  if(inHistoryView)renderHistoryView();
  renderLinkPickerFn?.();
  syncLeftCollapseUi();

  if(!job){
   activeExceptionFilter='all';
   activeStatusTab='all';
   if(statusBar)statusBar.hidden=true;
   if(tblHead)tblHead.hidden=true;
   if(exBar){exBar.hidden=true;exBar.replaceChildren();}
   if(batchRelocBar){batchRelocBar.hidden=true;batchRelocBar.replaceChildren();}
   summary.textContent='未选择商品';
   list.replaceChildren(el('li','dd-replace-empty','请在左侧勾选已定位商品，或点击「全选已定位」'));
   runBtn.disabled=true;pauseBtn.hidden=true;retryBtn.hidden=true;
   if(exportAllBtn){exportAllBtn.hidden=true;exportAllBtn.dataset.exportCategory='';}
   return;
  }
  const counts=job.links.reduce((acc,row)=>{acc[row.status]=(acc[row.status]||0)+1;return acc;},{});
  const total=job.links.length;
  const exSummary=summarizeLinkExceptions(job);
  const runningCount=job.links.filter(r=>isRunningStatus(r.status)).length;
  const queuedCount=counts.queued||0;
  const committedCount=counts.committed||0;
  const manualDoneCount=counts[LINK_STATES.manualDone]||0;
  const exceptionCount=exSummary.totalExceptions;

  // 异常分类或状态页签计数清零时自动回退到「全部」，绝不留空屏
  if(exceptionCount===0){
   activeExceptionFilter='all';
   if(activeStatusTab==='exceptions')activeStatusTab='all';
  }else if(activeExceptionFilter!=='all'&&activeExceptionFilter!=='exceptions'&&!exSummary.categories.some(c=>c.code===activeExceptionFilter)){
   activeExceptionFilter='all';
   if(activeStatusTab==='exceptions')activeStatusTab='all';
  }
  if(activeStatusTab==='running'&&runningCount===0)activeStatusTab='all';
  if(activeStatusTab==='queued'&&queuedCount===0)activeStatusTab='all';
  if(activeStatusTab==='committed'&&committedCount===0)activeStatusTab='all';
  if(activeStatusTab==='manual_done'&&manualDoneCount===0)activeStatusTab='all';

  const activeCat=exSummary.categories.find(c=>c.code===activeExceptionFilter)||null;
  const allManual=collectManualExportTargets(job);
  const scopedManual=activeCat?collectManualExportTargets(job,{categoryCode:activeCat.code}):null;
  const useScopedExport=Boolean(activeCat&&scopedManual&&scopedManual.totalLinks>0);
  const exportTargetSummary=useScopedExport?scopedManual:allManual;
  summary.textContent=total
   ? `共 ${total} 条 · 已发布 ${committedCount}${manualDoneCount>0?` · 已人工完成 ${manualDoneCount}`:''} · 换图中 ${runningCount} · 待换图 ${queuedCount} · 异常 ${exceptionCount}`
   : '未选择商品';
  const hasQueued=queuedCount>0;
  const hasFailed=Boolean(counts.failed);
  const isResumable=Boolean(job.paused||job.links.some(r=>r.status!==LINK_STATES.queued));
  const doneOrProcessed=job.links.filter(r=>r.status!==LINK_STATES.queued&&!isRunningStatus(r.status)).length;
  const activeRunSeq=Math.min(total,doneOrProcessed+1);
  const extBlocksRun=Boolean(curExt&&(curExt.totals.links===0||(curExt.requiresScopeConfirm&&!externalScopeConfirmed)));
  runBtn.disabled=busy||!hasQueued||extBlocksRun;
  runBtn.textContent=running
   ? (isLive?`换图中 ${activeRunSeq}/${total}`:(isDemo?`演示中 ${activeRunSeq}/${total}`:`检查中 ${activeRunSeq}/${total}`))
   : isLive
    ? (hasQueued&&isResumable?'继续换图':'开始换图')
    : isDemo
     ? (hasQueued&&isResumable?'继续演示':'开始演示')
     : '开始检查';
  pauseBtn.hidden=!running;
  pauseBtn.textContent=paused?'暂停中…':'暂停';
  pauseBtn.disabled=paused;
  retryBtn.hidden=busy||!hasFailed;
  if(exportAllBtn){
   exportAllBtn.hidden=running||allManual.totalLinks===0;
   exportAllBtn.disabled=busy||exportTargetSummary.totalLinks===0;
   exportAllBtn.dataset.exportCategory=useScopedExport?activeCat.code:'';
   exportAllBtn.textContent=exportingManual
    ? '导出中…'
    : useScopedExport
     ? `导出本类图片（${scopedManual.totalLinks} 条）`
     : `导出本任务异常图（${allManual.totalLinks} 条）`;
  }

  if(statusBar&&statusTabs){
   statusBar.hidden=total===0;
   if(total>0){
    const makeTab=(key,label,extraCls='')=>{
     const btn=el('button','dd-replace-status-tab'+(extraCls?' '+extraCls:''),label);
     btn.type='button';
     btn.role='tab';
     btn.dataset.statusTab=key;
     const isActive=activeStatusTab===key;
     btn.setAttribute('aria-selected',isActive?'true':'false');
     btn.classList.toggle('is-active',isActive);
     btn.disabled=exportingManual;
     btn.onclick=()=>{
      if(exportingManual)return;
      activeStatusTab=key;
      activeExceptionFilter=key==='exceptions'?'exceptions':'all';
      renderJob();
     };
     return btn;
    };
    statusTabs.replaceChildren(
     makeTab('all',`全部 (${total})`),
     makeTab('running',`进行中 (${runningCount})`,runningCount>0?'is-run':''),
     makeTab('queued',`待换图 (${queuedCount})`),
     makeTab('committed',`已发布 (${committedCount})`,committedCount>0?'is-ok':''),
     ...(manualDoneCount>0?[makeTab('manual_done',`已人工完成 (${manualDoneCount})`,'is-ok')]:[]),
     makeTab('exceptions',`异常跳过 (${exceptionCount})`,exceptionCount>0?'is-err':'')
    );
   }else{
    statusTabs.replaceChildren();
   }
  }

  if(exBar){
   if(exSummary.totalExceptions===0){
    exBar.hidden=true;
    exBar.replaceChildren();
   }else{
    exBar.hidden=false;
    const pillsWrap=el('div','dd-replace-ex-pills');
    pillsWrap.setAttribute('role','group');
    pillsWrap.setAttribute('aria-label','按异常分类筛选');
    const makePill=(key,text,extraCls='')=>{
     const btn=el('button','dd-replace-ex-pill'+(extraCls?' '+extraCls:''),text);
     btn.type='button';
     btn.dataset.filter=key;
     btn.setAttribute('aria-pressed',activeExceptionFilter===key?'true':'false');
     btn.disabled=exportingManual;
     btn.onclick=()=>{
      if(exportingManual)return;
      activeExceptionFilter=key;
      activeStatusTab=key==='all'?'all':'exceptions';
      renderJob();
     };
     return btn;
    };
    pillsWrap.append(
     makePill('all',`全部（${total}）`),
     makePill('exceptions',`全部异常（${exSummary.totalExceptions}）`,'is-exceptions')
    );
    for(const cat of exSummary.categories){
     pillsWrap.append(makePill(cat.code,`${cat.label}（${cat.count}）`,`is-${cat.tone}`));
    }
    const barChildren=[pillsWrap];
    if(activeCat){
     barChildren.push(el('div',`dd-replace-cat-hint is-${activeCat.tone}`,`处理建议：${activeCat.actionHint}`));
    }
    exBar.replaceChildren(...barChildren);
   }
  }

  // 独立「定位/图序已变 · 批量重新定位」操作区（严禁纳入含 commitIntent 的锁死态链接）
  const canBatchRelocateLink=(link,ex)=>Boolean(
   ex?.code==='position_changed'&&
   !isLockedLink(link)&&
   !link.commitIntent&&
   link.doudianProductId&&
   activeReadSavedRecord()&&
   activeSaveDetailMapRecord()
  );
  const relocatableEntries=job.links
   .map((link,idx)=>({link,idx,ex:exSummary.byLinkIndex.get(idx)||null,selKey:linkSelectKey(link.shopId,link.workbenchProductId)}))
   .filter(({link,ex})=>canBatchRelocateLink(link,ex));
  const relocatableKeySet=new Set(relocatableEntries.map(x=>x.selKey));
  for(const k of [...selectedRelocateKeys]){
   if(!relocatableKeySet.has(k))selectedRelocateKeys.delete(k);
  }
  if(batchRelocBar){
   if(relocatableEntries.length===0){
    batchRelocBar.hidden=true;
    batchRelocBar.replaceChildren();
   }else{
    batchRelocBar.hidden=false;
    const selectedEntries=relocatableEntries.filter(x=>selectedRelocateKeys.has(x.selKey));
    const selCount=selectedEntries.length;
    const infoBox=el('div','dd-replace-batch-reloc-info');
    infoBox.append(
     el('span','dd-replace-batch-reloc-title','定位/图序已变 · 批量重新定位'),
     el('span','dd-replace-batch-reloc-count',`可重新定位异常 ${relocatableEntries.length} 条 · 已选 ${selCount} 条`)
    );
    const actsBox=el('div','dd-replace-batch-reloc-actions');
    const selAllBtn=el('button','dd-replace-mini-btn','全选异常');
    selAllBtn.id='ddr-reloc-select-all';
    selAllBtn.type='button';
    selAllBtn.disabled=busy||selCount===relocatableEntries.length;
    selAllBtn.onclick=()=>{
     if(running||exportingManual)return;
     for(const item of relocatableEntries)selectedRelocateKeys.add(item.selKey);
     renderJob();
    };
    const clearSelBtn=el('button','dd-replace-mini-btn','取消全选');
    clearSelBtn.id='ddr-reloc-clear-all';
    clearSelBtn.type='button';
    clearSelBtn.disabled=busy||selCount===0;
    clearSelBtn.onclick=()=>{
     if(running||exportingManual)return;
     selectedRelocateKeys.clear();
     renderJob();
    };
    const batchOnlyBtn=el('button','plain-btn','仅批量核对更新定位');
    batchOnlyBtn.id='ddr-reloc-batch-update';
    batchOnlyBtn.type='button';
    batchOnlyBtn.disabled=busy||selCount===0;
    batchOnlyBtn.onclick=()=>openBatchRelocateModal(job,selectedEntries.map(x=>x.idx),{defaultAutoRetry:false});
    const batchRetryBtn=el('button','primary',`批量重新定位并重试（已选 ${selCount} 条）`);
    batchRetryBtn.id='ddr-reloc-batch-retry';
    batchRetryBtn.type='button';
    batchRetryBtn.disabled=busy||selCount===0;
    batchRetryBtn.onclick=()=>openBatchRelocateModal(job,selectedEntries.map(x=>x.idx),{defaultAutoRetry:true});
    actsBox.append(selAllBtn,clearSelBtn,batchOnlyBtn,batchRetryBtn);
    batchRelocBar.replaceChildren(infoBox,actsBox);
   }
  }

  if(tblHead)tblHead.hidden=total===0;
  if(!job.links.length){
   list.replaceChildren(el('li','dd-replace-empty','请在左侧勾选已定位商品，或点击「全选已定位」'));
   return;
  }

  const visibleEntries=job.links
   .map((link,idx)=>({link,idx,ex:exSummary.byLinkIndex.get(idx)||null}))
   .filter(({link,ex})=>{
    if(activeExceptionFilter!=='all'){
     if(activeExceptionFilter==='exceptions')return Boolean(ex);
     return ex?.code===activeExceptionFilter;
    }
    if(activeStatusTab==='running')return isRunningStatus(link.status);
    if(activeStatusTab==='queued')return link.status===LINK_STATES.queued;
    if(activeStatusTab==='committed')return link.status===LINK_STATES.committed;
    if(activeStatusTab==='manual_done')return link.status===LINK_STATES.manualDone;
    if(activeStatusTab==='exceptions')return Boolean(ex);
    return true;
   });

  if(!visibleEntries.length){
   list.replaceChildren(el('li','dd-replace-empty','当前筛选下暂无商品'));
   return;
  }

  list.replaceChildren(...visibleEntries.map(({link,idx,ex})=>{
   const selKey=linkSelectKey(link.shopId,link.workbenchProductId);
   const isExpanded=expandedRows.has(selKey);
   const isActiveRow=isRunningStatus(link.status);
   const rowCls=['dd-replace-row'];
   if(isActiveRow)rowCls.push('is-active');
   else if(ex?.tone==='danger'||[LINK_STATES.failed,LINK_STATES.rejected,LINK_STATES.unknownOutcome].includes(link.status))rowCls.push('is-danger');
   else if(ex?.tone==='warn'||[LINK_STATES.blocked,LINK_STATES.underReview,LINK_STATES.reconcileOnly,LINK_STATES.partialKinds].includes(link.status))rowCls.push('is-warn');
   if(isExpanded)rowCls.push('is-expanded');

   const li=el('li',rowCls.join(' '));
   li.dataset.pid=link.workbenchProductId||'';
   if(ex)li.dataset.exceptionCategory=ex.code;

   const [label,tone]=STATE_LABELS[link.status]||[link.status,''];
   const liveProg=liveProgressByKey.get(progressKey(link.shopId,link.workbenchProductId))||null;
   const extBucket=curExt?.matchedByProduct?.get(link.workbenchProductId)||null;
   const canInPlaceRefresh=Boolean(
    link.status===LINK_STATES.blocked&&
    !link.commitIntent&&
    link.inPlaceRefreshCandidate?.drift?.canInPlaceRefresh&&
    activeReadSavedRecord()&&
    activeSaveDetailMapRecord()
   );

   // 构造主单行 5 列：状态 | 商品链接 | 套数 | 实时进度 / 异常原因 | 操作
   const main=el('div','dd-replace-row-main');

   // 列 1：状态徽章（可批量重新定位的异常行附带独立勾选框，与左侧商品列表完全隔离）
   const statusCol=el('div','dd-replace-col-status');
   const isRelocSelectable=canBatchRelocateLink(link,ex);
   if(isRelocSelectable){
    const rcb=document.createElement('input');
    rcb.type='checkbox';
    rcb.className='dd-relocate-row-cb';
    rcb.dataset.relocPid=link.workbenchProductId||'';
    rcb.checked=selectedRelocateKeys.has(selKey);
    rcb.disabled=busy;
    rcb.setAttribute('aria-label',`勾选批量重新定位：${link.productName||link.workbenchProductId}`);
    rcb.onchange=()=>{
     if(rcb.checked)selectedRelocateKeys.add(selKey);
     else selectedRelocateKeys.delete(selKey);
     renderJob();
    };
    statusCol.append(rcb);
   }
   statusCol.append(el('span','dd-tag-soft '+(tone||''),label));

   // 列 2：商品名 + 可选异常分类标签
   const prodCol=el('div','dd-replace-col-prod');
   const prodTitle=link.productName||link.workbenchProductId;
   const prodTooltip=link.doudianProductId
    ? `${prodTitle} · 抖店 ID ${link.doudianProductId}`
    : `${prodTitle} · 未定位`;
   const nameRow=el('div','dd-replace-prod-top');
   const nameStrong=el('strong','dd-replace-prod-name',prodTitle);
   nameStrong.title=prodTooltip;
   nameRow.append(nameStrong);
   if(ex){
    const catTag=el('span',`dd-tag-soft dd-replace-cat-tag is-${ex.tone}`,ex.label);
    catTag.dataset.exceptionCategory=ex.code;
    catTag.title=ex.actionHint;
    nameRow.append(catTag);
   }
   prodCol.append(nameRow);

   // 列 3：计划套数
   const countNum=link.doudianProductId?link.targets.length:(link.requestedConfigIds?.length||0);
   const countCol=el('div','dd-replace-col-count',`${countNum} 套`);
   countCol.title=link.doudianProductId
    ? `计划替换 ${link.targets.length} 套`
    : `未定位 · 涉及 ${link.requestedConfigIds?.length||0} 套配置`;

   // 构造图种摘要文案（供行内进度与详情面板共享）
   const buildKindsText=()=>{
    const kinds=[];
    if(link.wantDetail){
     if(liveProg&&liveProg.detailTotal>0){
      kinds.push('配置图：'+(liveProg.detailDone>=liveProg.detailTotal?`已替换 ${liveProg.detailTotal}/${liveProg.detailTotal}`:liveProg.phase==='detail'?`替换中 ${liveProg.detailDone}/${liveProg.detailTotal}`:`待替换（${liveProg.detailTotal} 张）`));
     }else{
      kinds.push('配置图：'+(link.detailDone?'已替换':'待替换'));
     }
    }
    if(link.wantSku){
     if(liveProg&&liveProg.skuTotal>0){
      kinds.push('SKU 图：'+(liveProg.skuDone>=liveProg.skuTotal?`已替换 ${liveProg.skuTotal}/${liveProg.skuTotal}`:liveProg.phase==='sku'?`并行替换中 ${liveProg.skuDone}/${liveProg.skuTotal}`:`待替换（${liveProg.skuTotal} 张）`));
     }else{
      kinds.push('SKU 图：'+(link.skuDone?'已替换':'待替换'));
     }
    }
    return kinds.join(' ｜ ');
   };
   const kindsText=buildKindsText();

   // 列 4：实时进度 / 异常原因（单行紧凑直观展示）
   const progCol=el('div','dd-replace-prog-cell');
   let inlineHandledBlockers=false;
   let inlineHandledExported=false;
   let inlineHandledAutoNote=false;
   let inlineHasKinds=false;

   if(liveProg){
    const pct=computeProgressPercent(liveProg);
    const progWrap=el('div','dd-replace-progress');
    const progTop=el('div','dd-replace-progress-head');
    progTop.append(
     el('span','dd-replace-progress-text',liveProg.message||'处理中…'),
     el('span','dd-replace-progress-time',`${pct}% · 已用 ${formatElapsedSec(liveProg.startedAt)}`)
    );
    const track=el('div','dd-replace-progress-track');
    const fill=el('div','dd-replace-progress-fill');
    fill.style.width=pct+'%';
    track.append(fill);
    const kindsEl=el('div','dd-replace-kinds dd-replace-kinds-inline',kindsText);
    progWrap.append(progTop,track,kindsEl);
    progCol.append(progWrap);
    inlineHasKinds=true;
   }else if(link.status===LINK_STATES.committed){
    const doneWrap=el('div','dd-replace-done-prog');
    const doneTop=el('div','dd-replace-done-head');
    const savedSec=elapsedSecByKey.get(progressKey(link.shopId,link.workbenchProductId));
    const rightTag=link.receipt?.alreadyUpToDate
     ? (savedSec?`${savedSec}s · 已一致`:'已一致')
     : (savedSec?`${savedSec}s`:'已生效');
    doneTop.append(
     el('span','dd-replace-done-text',formatCommittedSummary(link)),
     el('span','dd-replace-done-time',rightTag)
    );
    const track=el('div','dd-replace-progress-track');
    const fill=el('div','dd-replace-done-fill');
    fill.style.width='100%';
    track.append(fill);
    doneWrap.append(doneTop,track);
    progCol.append(doneWrap);
   }else if(link.status===LINK_STATES.manualDone){
    const dirHint=link.manualExportDir?` · ${link.manualExportDir}`:'';
    const noteEl=el('div','dd-replace-manual-done-note dd-replace-inline-note',`已人工完成（未改动本地定位）${dirHint}`);
    if(link.manualExportDir)noteEl.title=`保存目录：${link.manualExportDir}`;
    progCol.append(noteEl);
    inlineHandledBlockers=true;
    inlineHandledExported=true;
   }else if(canInPlaceRefresh&&link.blockers?.length){
    progCol.append(el('div','dd-replace-refresh-hint dd-replace-inline-note',link.blockers.join('；')));
    inlineHandledBlockers=true;
   }else if(link.manualExportPartial){
    progCol.append(el(
     'div',
     'dd-replace-blockers dd-replace-inline-note',
     `部分图片导出失败（成功 ${link.manualExportPartial.succeededFiles} 张，失败 ${link.manualExportPartial.failedFiles} 张），请重新导出或检查失败项`
    ));
    inlineHandledExported=true;
   }else if(link.manualExported||link.manualExportedCount>0){
    const dirPart=link.manualExportDir?` · ${link.manualExportDir}`:'';
    const expNote=el('div','dd-replace-exported-note dd-replace-inline-note',`已导出人工替换图片（${link.manualExportedCount} 套配置）${dirPart}`);
    if(link.manualExportDir)expNote.title=`保存目录：${link.manualExportDir}`;
    progCol.append(expNote);
    inlineHandledExported=true;
   }else if(link.status===LINK_STATES.underReview){
    progCol.append(el('div','dd-replace-warn-note dd-replace-inline-note','抖店正在审核本次发布，暂不更新本地定位；审核通过后再点「核验发布状态（不重传）」'));
   }else if(link.status===LINK_STATES.unknownOutcome){
    progCol.append(el('div','dd-replace-warn-note dd-replace-inline-note','尚未确认本次是否已在抖店发布，系统不会重复上传；请点击「核验发布状态（不重传）」'));
   }else if(link.blockers?.length){
    progCol.append(el('div','dd-replace-blockers dd-replace-inline-note','原因：'+link.blockers.join('；')));
    inlineHandledBlockers=true;
   }else if(link.autoRefreshNote&&link.status!==LINK_STATES.committed){
    progCol.append(el('div','dd-replace-auto-note dd-replace-inline-note',link.autoRefreshNote));
    inlineHandledAutoNote=true;
   }else if(link.relocatedReadyNote&&link.status===LINK_STATES.queued){
    progCol.append(el('div','dd-replace-relocated-note dd-replace-inline-note',link.relocatedReadyNote));
   }else if(curExt&&isLive&&link.doudianProductId){
    if(extBucket){
     const missDetail=link.wantDetail?link.targets.filter(t=>!extBucket.detailByConfigId.has(t.configId)).length:0;
     const missSku=link.wantSku?link.targets.filter(t=>!extBucket.skuByConfigId.has(t.configId)).length:0;
     const srcText=missDetail||missSku
      ? `正式导出图缺图：配置图缺 ${missDetail}、SKU 缺 ${missSku}`
      : `正式导出图已就绪：配置图 ${extBucket.detailCount} 张 / SKU 图 ${extBucket.skuCount} 张`;
     progCol.append(el('div',missDetail||missSku?'dd-replace-warn-note dd-replace-inline-note':'dd-replace-ext-ready dd-replace-inline-note',srcText));
    }else{
     progCol.append(el('div','dd-replace-warn-note dd-replace-inline-note','所选正式图文件夹中未包含该链接的图片，继续执行将被跳过保护'));
    }
   }else{
    const skipHint=link.skippedItems?.length?`（跳过 ${link.skippedItems.length} 套）`:'';
    progCol.append(el('div','dd-replace-idle-note',`等待排队 · ${link.targets.length} 套配置${skipHint}`));
   }
   if(link.autoRefreshNote&&!inlineHandledAutoNote&&link.status!==LINK_STATES.committed){
    progCol.append(el('div','dd-replace-auto-note dd-replace-inline-note',link.autoRefreshNote));
    inlineHandledAutoNote=true;
   }

   // 列 5：操作按钮（主处理按钮直接露出 + 展开配置/明细切换）
   const rowActions=el('div','dd-replace-row-actions');
   const canQuickRelocate=Boolean(
    ex?.code==='position_changed'&&
    !busy&&
    !isLockedLink(link)&&
    !link.commitIntent&&
    link.doudianProductId&&
    activeReadSavedRecord()&&
    activeSaveDetailMapRecord()
   );
   if(canInPlaceRefresh&&!busy){
    const refreshBtn=el('button','primary dd-replace-act-btn','同步当前图并继续');
    refreshBtn.type='button';
    refreshBtn.onclick=()=>refreshBaselineAndResumeLink(job,idx);
    rowActions.append(refreshBtn);
   }
   if(canQuickRelocate){
    const relocBtn=el('button',(canInPlaceRefresh?'':'primary ')+'dd-replace-act-btn dd-replace-relocate-btn','一键重新定位');
    relocBtn.type='button';
    relocBtn.onclick=()=>openQuickRelocateModal(job,idx);
    rowActions.append(relocBtn);
   }
   if((link.status===LINK_STATES.blocked||(link.status===LINK_STATES.queued&&Boolean(link.relocatedReadyNote)))&&!busy&&link.doudianProductId&&(link.targets?.length>0||ex?.code==='position_changed')){
    const retryOne=el('button','dd-replace-act-btn','重试');
    retryOne.type='button';
    retryOne.onclick=async()=>{
     if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
     const cur=job.links[idx];
     if(!cur||cur.commitIntent||(cur.status!==LINK_STATES.blocked&&cur.status!==LINK_STATES.queued))return;
     // 重试前若检测到本地定位已更新，自动按最新定位重建该条冻结计划（兼顾外部文件夹与内置任务），杜绝沿用旧定位撞墙。
     const readerFn=activeReadSavedRecord();
     let nextLink={...cur,status:LINK_STATES.queued,blockers:[],inPlaceRefreshCandidate:null,liveDriftSnapshot:null,relocatedReadyNote:'',autoRefreshNote:'',clearIntentWarning:'',manualExportedCount:0,manualExportPartial:null};
     if(readerFn){
      const latestSaved=await readerFn(cur).catch(()=>null);
      const latestVer=latestSaved?computeRecordVersion(latestSaved):'';
      if(latestSaved&&latestVer&&latestVer!==cur.recordVersion){
       const rebuilt=rebuildLinkFromSavedRecord(job,idx,latestSaved,{relocatedReadyNote:''});
       if(rebuilt.ok)nextLink=rebuilt.link;
       else{
        toast?.(rebuilt.reason||'按最新定位重建任务失败，请重新核对');
        return;
       }
      }
     }
     job.links[idx]=nextLink;
     job.updatedAt=Date.now();
     await activeStore(job.shopId).saveJob(job);
     renderJob();
     executeQueue({onlyIndex:idx});
    };
    rowActions.append(retryOne);
   }
   const rowManual=collectManualExportTargets(job,{linkIndex:idx});
   const isManualExported=Boolean(link.manualExported||link.manualExportedCount>0);
   if(!running&&rowManual.totalLinks>0){
    const onlySkipped=rowManual.items[0].onlySkippedConfigs;
    if(isManualExported&&!isLockedLink(link)&&!link.commitIntent){
     const doneBtn=el('button','dd-replace-act-btn dd-replace-manual-done-btn','确认已完成');
     doneBtn.type='button';
     doneBtn.dataset.action='confirm-manual-done';
     doneBtn.disabled=exportingManual;
     doneBtn.onclick=async()=>{
      if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
      const cur=job.links[idx];
      if(!cur||isLockedLink(cur)||cur.commitIntent)return;
      const reasonText=(cur.blockers||[]).join('；')||cur.manualDoneReason||'';
      if(cur.status===LINK_STATES.committed){
       job.links[idx]={...cur,manualDoneForSkipped:true,manualDoneAt:Date.now(),updatedAt:Date.now()};
      }else{
       job.links[idx]={
        ...cur,
        status:LINK_STATES.manualDone,
        manualDoneAt:Date.now(),
        manualDoneReason:reasonText,
        inPlaceRefreshCandidate:null,
        liveDriftSnapshot:null,
        updatedAt:Date.now()
       };
      }
      selectedRelocateKeys.delete(linkSelectKey(cur.shopId,cur.workbenchProductId));
      job.updatedAt=Date.now();
      await activeStore(job.shopId).saveJob(job).catch(()=>{});
      syncRecentTasksInMemory(job);
      renderJob();
      toast?.(`已标记「${cur.productName||cur.workbenchProductId}」为已人工完成（未改动本地定位）`);
     };
     rowActions.append(doneBtn);
    }else{
     const expBtn=el('button','dd-replace-export-btn dd-replace-act-btn',exportingManual?'导出中…':(onlySkipped?'导出跳过配置图片':'导出人工替换图片'));
     expBtn.type='button';
     expBtn.disabled=exportingManual;
     expBtn.onclick=()=>exportManualTargets(job,idx);
     rowActions.append(expBtn);
    }
   }
   if(link.status===LINK_STATES.readyForTakeover&&runMode==='offline-mock'){
    const confirmBtn=el('button','primary dd-replace-act-btn','标记已发布（仅检查）');
    confirmBtn.type='button';
    confirmBtn.disabled=busy;
    confirmBtn.onclick=async()=>{
     if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
     const curLink=job.links[idx];
     if(!curLink||curLink.status!==LINK_STATES.readyForTakeover)return;
     if(readLiveSnapshot){
      const live=await readLiveSnapshot(curLink);
      const check=verifyFrozenLinkPlan(curLink,live,'before-submit');
      if(!check.ok){
       job.links[idx]=transitionLinkState(curLink,{type:'block',reasons:[check.reason]});
       job.updatedAt=Date.now();
       await getStore(job.shopId).saveJob(job);
       if(currentJob===job)renderJob();
       return;
      }
     }
     job.links[idx]=transitionLinkState(curLink,{type:'verify-committed',receipt:{verifiedAt:Date.now(),mode:'offline-mock'}});
     job.updatedAt=Date.now();
     await getStore(job.shopId).saveJob(job);
     if(currentJob===job)renderJob();
    };
    rowActions.append(confirmBtn);
   }
   if([LINK_STATES.unknownOutcome,LINK_STATES.underReview].includes(link.status)){
    const reconBtn=el('button','primary dd-replace-act-btn','核验发布状态（不重传）');
    reconBtn.type='button';
    reconBtn.disabled=busy;
    reconBtn.onclick=async()=>{
     if(currentJob!==job||shop()?.id!==job.shopId||running||exportingManual)return;
     running=true;renderJob();
     try{await runReconcileAndCasUpdate(job,idx);}
     catch(e){toast?.('核验失败：'+(e?.message||String(e)));}
     finally{running=false;if(currentJob===job)renderJob();}
    };
    rowActions.append(reconBtn);
   }
   if(link.status===LINK_STATES.unknownOutcome&&['not_applied','diverged','mismatch','invalid-intent'].includes(link.lastReconcileOutcome)&&!busy){
    const isNotApplied=link.lastReconcileOutcome==='not_applied';
    const unlockBtn=el('button','dd-replace-act-btn',isNotApplied?'确认未发布并解锁':'解除锁定');
    unlockBtn.type='button';
    unlockBtn.onclick=async()=>{
     if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
     const cur=job.links[idx];
     if(!cur||cur.status!==LINK_STATES.unknownOutcome||!['not_applied','diverged','mismatch','invalid-intent'].includes(cur.lastReconcileOutcome))return;
     const clearParams={
      shopId:cur.shopId,
      jobId:cur.commitIntent?.operationId||'',
      workbenchProductId:cur.workbenchProductId,
      manual:true
     };
     const nextLink={
      ...cur,
      status:isNotApplied?LINK_STATES.failed:LINK_STATES.blocked,
      commitIntent:null,
      lastReconcileOutcome:null,
      blockers:[isNotApplied
       ?'已确认未发布并解锁，可重新执行'
       :'已解除锁定（未重复上传）；如线上图片已变，请先重新定位'],
      updatedAt:Date.now()
     };
     await clearIntentAfterPersist(job,idx,nextLink,clearParams);
     renderJob();
    };
    rowActions.append(unlockBtn);
   }
   if(link.status===LINK_STATES.reconcileOnly&&!busy){
    const ackBtn=el('button','dd-replace-act-btn','确认已核对并解锁');
    ackBtn.type='button';
    ackBtn.onclick=async()=>{
     if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
     const cur=job.links[idx];
     if(!cur||cur.status!==LINK_STATES.reconcileOnly)return;
     const clearParams={
      shopId:cur.shopId,
      jobId:cur.commitIntent?.operationId||'',
      workbenchProductId:cur.workbenchProductId,
      manual:true
     };
     const nextLink={
      ...cur,
      status:LINK_STATES.blocked,
      commitIntent:null,
      lastReconcileOutcome:null,
      blockers:['已解除锁定（未重复上传）；如需继续换图请重新执行'],
      updatedAt:Date.now()
     };
     await clearIntentAfterPersist(job,idx,nextLink,clearParams);
     renderJob();
    };
    rowActions.append(ackBtn);
   }

   const hasConfigPicker=Boolean(link.allTargets?.length>1&&link.status===LINK_STATES.queued&&!busy);
   const expandBtn=el('button','dd-replace-mini-btn dd-replace-expand-btn',isExpanded?'收起':(hasConfigPicker?'配置':'明细'));
   expandBtn.type='button';
   expandBtn.setAttribute('aria-expanded',isExpanded?'true':'false');
   expandBtn.onclick=()=>{
    if(expandedRows.has(selKey)){
     expandedRows.delete(selKey);
    }else{
     expandedRows.add(selKey);
     if(hasConfigPicker)expandedConfigPickers.add(selKey);
    }
    renderJob();
   };
   rowActions.append(expandBtn);

   main.append(statusCol,prodCol,countCol,progCol,rowActions);

   // 可展开明细/单套配置勾选区（默认折叠，点击「配置 / 明细」展开）
   const detail=el('div','dd-replace-row-detail');
   const metaLine=el('div','dd-replace-detail-meta');
   metaLine.append(
    el('span','',link.doudianProductId?`抖店 ID：${link.doudianProductId}`:'尚未完成详情图定位'),
    ...(!inlineHasKinds?[el('span','dd-replace-kinds',kindsText)]:[])
   );
   detail.append(metaLine);

   if(hasConfigPicker){
    const chosenSet=selectedConfigsByLink.get(selKey)||new Set(link.targets.map(t=>t.configId));
    selectedConfigsByLink.set(selKey,chosenSet);
    const details=el('details','dd-replace-picker-details');
    details.open=expandedConfigPickers.has(selKey);
    details.ontoggle=()=>{
     if(details.open){
      expandedConfigPickers.add(selKey);
      if(!expandedRows.has(selKey)){
       expandedRows.add(selKey);
       li.classList.add('is-expanded');
       expandBtn.textContent='收起';
       expandBtn.setAttribute('aria-expanded','true');
      }
     }else{
      expandedConfigPickers.delete(selKey);
     }
    };
    const sum=el('summary','',`选择要替换的配置（已选 ${link.targets.length}/${link.allTargets.length} 套）`);
    details.append(sum);
    const picker=el('div','dd-replace-picker');
    const allBtn=el('button','dd-replace-mini-btn','全选');
    allBtn.type='button';
    allBtn.onclick=e=>{
     e.preventDefault();
     for(const x of link.allTargets)chosenSet.add(x.configId);
     link.targets=[...link.allTargets];
     renderJob();
    };
    const clearBtn=el('button','dd-replace-mini-btn','清空');
    clearBtn.type='button';
    clearBtn.onclick=e=>{
     e.preventDefault();
     chosenSet.clear();
     link.targets=[];
     renderJob();
    };
    picker.append(allBtn,clearBtn);
    for(const t of link.allTargets){
     const lab=el('label','dd-replace-chip');
     const cb=document.createElement('input');
     cb.type='checkbox';
     cb.checked=chosenSet.has(t.configId);
     cb.onchange=()=>{
      if(cb.checked)chosenSet.add(t.configId);else chosenSet.delete(t.configId);
      link.targets=link.allTargets.filter(x=>chosenSet.has(x.configId));
      renderJob();
     };
     lab.append(cb,document.createTextNode(`配置${t.number}（第${t.position}张）`));
     picker.append(lab);
    }
    details.append(picker);
    detail.append(details);
   }

   if(link.skippedItems?.length){
    detail.append(el('div','dd-replace-skip','已跳过配置：'+link.skippedItems.map(s=>s.name||s.configId).join('、')));
   }
   if(link.blockers?.length&&!inlineHandledBlockers){
    detail.append(el('div','dd-replace-blockers','原因：'+link.blockers.join('；')));
   }
   if(link.clearIntentWarning){
    detail.append(el('div','dd-replace-warn-note',link.clearIntentWarning));
   }
   if(link.salesReadyForManualSync){
    detail.append(el('div','dd-replace-sales','已发布生效并更新本地定位；如需更新销售端，请手动点击「同步至销售端」。'));
   }
   if(link.manualExportPartial&&!inlineHandledExported){
    detail.append(el(
     'div',
     'dd-replace-blockers',
     `部分图片导出失败（成功 ${link.manualExportPartial.succeededFiles} 张，失败 ${link.manualExportPartial.failedFiles} 张），请重新导出或检查失败项`
    ));
   }else if((link.manualExported||link.manualExportedCount>0)&&!inlineHandledExported){
    detail.append(el('div','dd-replace-exported-note',`已导出人工替换图片（${link.manualExportedCount} 套配置）`));
   }
   if(link.manualExportDir){
    detail.append(el('div','dd-replace-exported-dir',`导出保存路径：${link.manualExportDir}`));
   }
   if(link.status===LINK_STATES.manualDone&&link.manualDoneReason){
    detail.append(el('div','dd-replace-skip',`原异常原因：${link.manualDoneReason}`));
   }
   if(!running&&rowManual.totalLinks>0&&isManualExported&&!isLockedLink(link)&&!link.commitIntent){
    const reExpWrap=el('div','dd-replace-detail-actions');
    const reExpBtn=el('button','dd-replace-mini-btn',exportingManual?'导出中…':'重新导出图片');
    reExpBtn.type='button';
    reExpBtn.disabled=exportingManual;
    reExpBtn.onclick=()=>exportManualTargets(job,idx);
    reExpWrap.append(reExpBtn);
    detail.append(reExpWrap);
   }

   li.append(main,detail);
   return li;
  }));
 }

 async function performInPlaceRefresh(job,idx,curLink,candidate){
  const readerFn=activeReadSavedRecord();
  const saverFn=activeSaveDetailMapRecord();
  const liveSnapFn=activeReadLiveSnapshot();
  if(!readerFn||!saverFn){
   return {ok:false,reason:'当前环境缺少定位读写接口，请去「详情图定位」重新采集保存'};
  }
  if(!curLink||curLink.commitIntent||!candidate?.drift?.canInPlaceRefresh||!Array.isArray(candidate.liveDetailItems)){
   return {ok:false,reason:'当前详情图顺序不满足原地同步条件，请去「详情图定位」重新定位'};
  }
  try{
   // 1. 刷新前先通过 readLiveSnapshot 确认工作台配置本身与草稿状态未变
   if(liveSnapFn){
    const liveBefore=await liveSnapFn(curLink);
    const checkBefore=verifyFrozenLinkPlan(curLink,liveBefore,'before-in-place-refresh');
    if(!checkBefore.ok){
     return {ok:false,reason:checkBefore.reason,toast:'工作台配置或本地定位已变更，请重新生成换图任务'};
    }
   }
   // 2. 读取最新定位记录，再次校验原地换图条件并执行 CAS 更新（冲突时绝不盲写）
   const latestSaved=await readerFn(curLink);
   const recheck=classifyDetailBaselineDrift(latestSaved,candidate.liveDetailItems,(curLink.targets||[]).map(t=>t.position));
   if(!recheck.canInPlaceRefresh){
    const msg=recheck.reason||'当前详情图顺序不满足原地同步条件，请去「详情图定位」重新定位';
    return {ok:false,reason:msg};
   }
   const verifiedDetail=candidate.liveDetailItems.map((x,i)=>({position:i+1,url:x.url,pending:false}));
   const cas=planCasDetailMapUpdate(latestSaved,verifiedDetail,curLink.recordVersion,{targets:curLink.targets});
   if(!cas.ok){
    return {ok:false,reason:cas.reason};
   }
   const savedResult=await saverFn(curLink,cas.nextRecord,{
    expectedRecordVersion:curLink.recordVersion,
    expectedVersion:extractNasVersion(latestSaved),
    sourceKind:'auto_realign'
   });
   const freshSaved=savedResult||(await readerFn(curLink));
   if(!detailMatchesVerified(freshSaved,verifiedDetail)){
    throw Error('更新本地定位后逐张核验不一致，已中止');
   }
   const cachedProduct=latestProductsById.get(curLink.workbenchProductId);
   if(cachedProduct)cachedProduct.record=freshSaved;

   // 3. 重建 recordVersion、expectedDetailKeys、frozenBasis、frozenDigest 与 targets 的 expectedOldDetailKey
   const nextRecordVersion=computeRecordVersion(freshSaved);
   const nextDetailKeys=freshSaved.detail.map(r=>r?.url?replaceImageKey(r.url):'');
   const nextFrozenBasis=curLink.frozenBasis
    ? {...curLink.frozenBasis,recordVersion:nextRecordVersion,recordDetailKeys:nextDetailKeys}
    : null;
   const nextFrozenDigest=nextFrozenBasis?stableDigest(nextFrozenBasis):curLink.frozenDigest;
   const refreshTarget=t=>{
    const slot=freshSaved.detail[t.position-1];
    const nextUrl=slot?.url||'';
    return {
     ...t,
     expectedOldDetailUrl:nextUrl,
     expectedOldDetailKey:nextUrl?replaceImageKey(nextUrl):''
    };
   };
   const nextTargets=(curLink.targets||[]).map(refreshTarget);
   const nextAllTargets=Array.isArray(curLink.allTargets)?curLink.allTargets.map(refreshTarget):undefined;
   const updatedLink={
    ...curLink,
    recordVersion:nextRecordVersion,
    expectedDetailKeys:nextDetailKeys,
    frozenBasis:nextFrozenBasis,
    frozenDigest:nextFrozenDigest,
    targets:nextTargets,
    ...(nextAllTargets?{allTargets:nextAllTargets}:{}),
    inPlaceRefreshCandidate:null,
    blockers:[],
    updatedAt:Date.now()
   };

   // 4. 刷新后再次通过 readLiveSnapshot 确认工作台配置本身未变且新冻结摘要严格吻合
   if(liveSnapFn){
    const liveAfter=await liveSnapFn(updatedLink);
    const checkAfter=verifyFrozenLinkPlan(updatedLink,liveAfter,'before-render');
    if(!checkAfter.ok){
     const reason='本地定位已更新，但工作台配置同时发生变更：'+checkAfter.reason;
     return {
      ok:false,
      reason,
      toast:'工作台配置已变更，请重新生成换图任务',
      failedLink:{...updatedLink,status:LINK_STATES.blocked,blockers:[reason],inPlaceRefreshCandidate:null}
     };
    }
   }
   return {ok:true,updatedLink,recheck};
  }catch(err){
   return {ok:false,reason:'更新本地定位失败，已中止：'+formatDetailLabError(err)};
  }
 }

 async function refreshBaselineAndResumeLink(job,idx){
  if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
  const cur=job.links[idx];
  const cand=cur?.inPlaceRefreshCandidate;
  if(!cur||cur.status!==LINK_STATES.blocked||cur.commitIntent||!cand?.drift?.canInPlaceRefresh)return;
  const st=activeStore(job.shopId);
  let shouldExecute=false;
  running=true;
  renderJob();
  try{
   const res=await performInPlaceRefresh(job,idx,cur,cand);
   if(currentJob!==job||shop()?.id!==job.shopId)return;
   if(!res.ok){
    job.links[idx]=res.failedLink||{...cur,status:LINK_STATES.blocked,inPlaceRefreshCandidate:null,blockers:[res.reason],updatedAt:Date.now()};
    job.updatedAt=Date.now();
    await st.saveJob(job);
    toast?.(res.toast||res.reason);
    return;
   }
   job.links[idx]={...res.updatedLink,status:LINK_STATES.queued,liveDriftSnapshot:null,relocatedReadyNote:'',manualExportedCount:0,manualExportPartial:null,clearIntentWarning:''};
   job.updatedAt=Date.now();
   await st.saveJob(job);
   toast?.('已同步当前图并继续换图…');
   shouldExecute=true;
  }finally{
   running=false;
   if(currentJob===job)renderJob();
  }
  if(shouldExecute&&currentJob===job&&shop()?.id===job.shopId){
   executeQueue({onlyIndex:idx});
  }
 }

 /** 使用最新已存定位彻底重建单条链接的冻结计划（严格区分外部文件夹来源与内置来源，缺图绝不补内置出图）。 */
 function rebuildLinkFromSavedRecord(job,idx,freshSaved,{relocatedReadyNote='已重新定位，可点击「重试」执行换图'}={}){
  const cur=job?.links?.[idx];
  if(!cur||!freshSaved)return {ok:false,reason:'缺少链接或最新定位记录'};
  const pid=cur.workbenchProductId;
  const prod=latestProductsById.get(pid);
  if(!prod)return {ok:false,reason:'未找到当前商品缓存，请重新打开自动换图任务'};
  prod.record=freshSaved;
  const isExternalJob=job.source===TASK_SOURCES.externalFolder;
  const curExt=isExternalJob?activeExternalFolderFor(job.shopId,job.jobId):null;
  const extBucket=curExt?.matchedByProduct?.get(pid)||null;
  if(isExternalJob&&!extBucket){
   return {ok:false,reason:'外部导出文件夹快照已失效或不包含该商品，请重新选择文件夹'};
  }
  const liveConfigs=isDemoMode()
   ? (sandboxState?.fullConfigs||[])
   : (readFullConfigs?readFullConfigs():[]);
  const cfgs=liveConfigs.length
   ? liveConfigs
   : (prod.configs||[]).map(c=>({...c,shopId:prod.shopId,productId:prod.workbenchProductId,spu:prod.spu}));
  const dirtyIds=isDemoMode()?[]:(readDirtyDraftIds?readDirtyDraftIds():[]);
  const addonSnapshot=isDemoMode()?null:(readAddonSnapshot?readAddonSnapshot(prod.shopId,pid):null);
  const wantD=isExternalJob?Boolean(dialog?.querySelector('#ddr-want-detail')?.checked??job.wantDetail):Boolean(cur.wantDetail);
  const wantS=isExternalJob?Boolean(dialog?.querySelector('#ddr-want-sku')?.checked??job.wantSku):Boolean(cur.wantSku);
  const requestedIds=isExternalJob
   ? [...extBucket.matchedConfigIds]
   : (cur.requestedConfigIds?.length?[...cur.requestedConfigIds]:(cur.targets||[]).map(t=>t.configId));
  const cand={
   shopId:job.shopId,
   workbenchProductId:pid,
   allConfigs:!isExternalJob&&requestedIds.length===0,
   configIds:requestedIds,
   skuMode:cur.skuMode||'saved',
   sources:isExternalJob?['external_folder']:['relocate_rebuild'],
   operationIds:[...(cur.operationIds||[])],
   salesFreezeIds:[...(cur.salesFreezeIds||[])]
  };
  const rebuiltPlan=buildFrozenLinkPlan({
   product:prod,
   fullConfigs:cfgs,
   savedRecord:freshSaved,
   candidate:cand,
   wantDetail:wantD,
   wantSku:wantS,
   addonSnapshot,
   dirtyDraftIds:dirtyIds
  });
  let targets=rebuiltPlan.targets||[];
  let effWantD=rebuiltPlan.wantDetail;
  let effWantS=rebuiltPlan.wantSku;
  if(isExternalJob&&extBucket){
   targets=targets.map(t=>({
    ...t,
    wantDetail:Boolean(wantD&&extBucket.detailByConfigId.has(t.configId)),
    wantSku:Boolean(wantS&&extBucket.skuByConfigId.has(t.configId))
   })).filter(t=>t.wantDetail||t.wantSku);
   effWantD=targets.some(t=>t.wantDetail);
   effWantS=targets.some(t=>t.wantSku);
  }
  const eligible=Boolean(rebuiltPlan.eligible&&targets.length>0);
  const nextLink={
   ...cur,
   doudianProductId:rebuiltPlan.doudianProductId||cur.doudianProductId,
   expectedSpu:rebuiltPlan.expectedSpu,
   linkedOriginalSpu:rebuiltPlan.linkedOriginalSpu,
   wantDetail:effWantD,
   wantSku:effWantS,
   detailDone:false,
   skuDone:false,
   status:eligible?LINK_STATES.queued:LINK_STATES.blocked,
   blockers:eligible?[]:(rebuiltPlan.blockedReasons?.length?[...rebuiltPlan.blockedReasons]:['重新定位后暂无可替换配置']),
   skippedItems:[...(rebuiltPlan.skippedItems||[])],
   recordVersion:rebuiltPlan.recordVersion,
   expectedDetailKeys:rebuiltPlan.expectedDetailKeys,
   frozenBasis:rebuiltPlan.frozenBasis?structuredClone(rebuiltPlan.frozenBasis):null,
   frozenDigest:rebuiltPlan.frozenDigest,
   targets,
   allTargets:[...targets],
   commitIntent:null,
   receipt:null,
   inPlaceRefreshCandidate:null,
   liveDriftSnapshot:null,
   autoRefreshNote:'',
   clearIntentWarning:'',
   manualExportedCount:0,
   manualExportPartial:null,
   relocatedReadyNote:eligible?relocatedReadyNote:'',
   updatedAt:Date.now()
  };
  return {ok:true,link:nextLink,eligible};
 }

 /** 异常行「一键重新定位」快速审核弹窗（0 秒复现本次抓图或按需单条实时拉图 + 缩略图点选首图 + CAS 保存 + 立即重建/重换；也支持作为批量审核的单条微调子窗）。 */
 async function openQuickRelocateModal(job,idx,{batchDraft=null,onBatchConfirm=null}={}){
  if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
  const link=job.links[idx];
  if(!link||isLockedLink(link)||link.commitIntent||!link.doudianProductId)return;
  const readerFn=activeReadSavedRecord();
  const saverFn=activeSaveDetailMapRecord();
  if(!readerFn||!saverFn){
   toast?.('当前环境缺少定位读写接口，请前往「详情图定位」重新定位');
   return;
  }
  const prod=latestProductsById.get(link.workbenchProductId);
  if(!prod){
   toast?.('未找到当前商品缓存，请重新打开自动换图任务');
   return;
  }
  const latestSaved=batchDraft?.savedRecord||(await readerFn(link).catch(()=>null));
  if(!latestSaved){
   toast?.('未读取到原有定位记录，请前往「详情图定位」重新定位');
   return;
  }
  if(currentJob!==job||shop()?.id!==job.shopId||running||exportingManual)return;
  const expectedVer=batchDraft?.expectedVer||computeRecordVersion(latestSaved);

  if(!relocateModal){
   relocateModal=el('dialog','dd-relocate-dialog');
   relocateModal.id='dd-relocate-dialog';
   relocateModal.style.pointerEvents='auto';
   relocateModal.setAttribute('aria-label','快速审核并重新定位');
   (mountRoot||document.body).append(relocateModal);
  }
  if(document.documentElement?.dataset?.workbenchTheme||document.documentElement?.classList?.contains('dark')){
   syncFloatingTheme();
  }
  const doudianUrl=`https://fxg.jinritemai.com/ffa/g/create?product_id=${encodeURIComponent(link.doudianProductId)}`;
  let closed=false;
  let saving=false;
  let fetching=false;
  let fetchError='';
  let liveSnapshot=batchDraft?.liveSnapshot||(link.liveDriftSnapshot?.liveDetailItems?.length
   ? {source:'preflight',liveDetailItems:link.liveDriftSnapshot.liveDetailItems,fullCapture:null}
   : null);
  let analysis=batchDraft?.analysis||null;
  let draftStart=batchDraft?.draftStart??Math.max(1,Number(latestSaved.start||1));
  let draftSkipped=batchDraft?.draftSkipped?[...batchDraft.draftSkipped]:[...(latestSaved.skippedConfigIds||[])];
  const initialBands=batchDraft?.draftBands?.length
   ? batchDraft.draftBands.map(b=>({...b}))
   : (layoutBandsOf(latestSaved).length?layoutBandsOf(latestSaved):defaultLayoutBands(prod,draftSkipped));
  let draftBands=initialBands.length?initialBands:[{count:Math.max(1,activeConfigs(prod,draftSkipped).length),gapAfter:0}];
  let draftCounts=[bandsTotal(draftBands),0];
  let draftManualBindings=batchDraft?.draftManualBindings?batchDraft.draftManualBindings.map(b=>({...b})):[];
  let unmatchedBindings=batchDraft?.unmatchedBindings?batchDraft.unmatchedBindings.map(b=>({...b})):[];
  let mismatchAcknowledged=batchDraft?Boolean(batchDraft.mismatchAcknowledged):false;

  const initFromSnapshot=snap=>{
   liveSnapshot=snap;
   const items=snap?.fullCapture?.detail||snap?.liveDetailItems||[];
   analysis=analyzeRelocateDrift(latestSaved,items,prod);
   draftStart=analysis.suggestedStart;
   draftBands=analysis.layoutBands?.length?analysis.layoutBands.map(b=>({...b})):[{count:Math.max(1,analysis.counts?.[0]||1),gapAfter:0}];
   draftCounts=[bandsTotal(draftBands),0];
   draftManualBindings=analysis.remappedManualBindings.map(b=>({
    position:b.position,mode:b.mode,...(b.configId?{configId:b.configId}:{}),...(Number.isSafeInteger(b.number)?{number:b.number}:{})
   }));
   unmatchedBindings=[...analysis.unmatchedManualBindings];
   mismatchAcknowledged=unmatchedBindings.length===0;
  };
  if(liveSnapshot&&!batchDraft)initFromSnapshot(liveSnapshot);

  const openDoudianFallback=async()=>{
   const safeUrl=buildDoudianEditUrl(link.doudianProductId)||doudianUrl;
   const bridgeOpen=globalThis?.window?.detailLabOpenDoudianEdit;
   if(typeof bridgeOpen==='function'){
    try{
     await bridgeOpen(safeUrl);
     toast?.('已在系统浏览器打开抖店编辑页，可用脚本重新定位');
     return;
    }catch{}
   }
   let opened=false;
   try{opened=Boolean(window.open(safeUrl,'_blank','noopener,noreferrer'));}catch{}
   if(navigator.clipboard?.writeText){
    navigator.clipboard.writeText(safeUrl).catch(()=>{});
   }
   toast?.(opened?'已打开抖店编辑页，可用油猴脚本重新定位':'已复制抖店编辑页链接，可在浏览器打开并用脚本重新定位');
  };

  const fetchLatestOnline=async()=>{
   if(fetching||saving||closed)return;
   if(isDemoMode()){
    const online=sandboxState?.onlineByPid.get(link.workbenchProductId);
    if(online?.detail?.length){
     initFromSnapshot({
      source:'background',
      liveDetailItems:online.detail.map((d,i)=>({position:i+1,url:d.url,key:d.key,pending:false})),
      fullCapture:null
     });
     renderRelocate();
     return;
    }
   }
   if(!invoke){
    fetchError='当前环境不支持直接拉取线上图片，请点击右上角「去抖店页用脚本重定」';
    renderRelocate();
    return;
   }
   fetching=true;
   fetchError='';
   renderRelocate();
   try{
    const res=await invoke(buildBackgroundCapturePayload(link));
    if(closed||currentJob!==job||shop()?.id!==job.shopId)return;
    if(!res||res.cancelled){
     fetchError='抓取已取消，可重试或去抖店页用脚本重定';
    }else if(res.errorCode==='NOT_LOGGED_IN'||res.wrongShop){
     fetchError=res.error||'抖店未登录或当前登录店铺与工作台不符，请先登录后重试';
    }else if(res.error){
     fetchError=res.error;
    }else if(!Array.isArray(res.detail)||!res.detail.length){
     fetchError='未抓取到线上详情图列表，请去抖店页用脚本重定';
    }else if(res.pending||res.detail.some(x=>x?.pending)){
     fetchError='部分线上详情图尚未完全加载，请稍后点「刷新最新线上图」或去抖店页用脚本重定';
    }else{
     initFromSnapshot({
      source:'background',
      liveDetailItems:res.detail.map((d,i)=>({position:i+1,url:d.url,key:replaceImageKey(d.url),pending:false})),
      fullCapture:res
     });
    }
   }catch(e){
    if(!closed)fetchError='抓取最新线上详情图失败：'+(e?.message||String(e));
   }finally{
    fetching=false;
    if(!closed)renderRelocate();
   }
  };

  const handleSave=async(andRun=false)=>{
   if(saving||fetching||closed||!liveSnapshot)return;
   if(currentJob!==job||shop()?.id!==job.shopId||running||exportingManual){
    toast?.('当前店铺或运行状态已变化，已取消保存');
    return;
   }
   if(unmatchedBindings.length>0&&!mismatchAcknowledged){
    toast?.('旧手工绑定存在失配图片，请先勾选确认清除失效绑定后再保存');
    return;
   }
   const curLiveItems=liveSnapshot.fullCapture?.detail||liveSnapshot.liveDetailItems||[];
   const normBands=normalizeLayoutBands(draftBands);
   const checkPlan=classifyRelocateItems(latestSaved,curLiveItems,draftStart,normBands,draftManualBindings,prod,draftSkipped);
   if(!checkPlan.canPlan){
    toast?.(`首图 #${draftStart} 与配置分段（共 ${bandsTotal(normBands)} 套）超出当前详情图总张数（${curLiveItems.length} 张），请调整后再保存`);
    return;
   }
   saving=true;
   renderRelocate();
   try{
    const draftRecord=buildRelocatedRecordDraft({
     savedRecord:latestSaved,
     product:prod,
     liveSnapshot,
     start:draftStart,
     counts:[bandsTotal(normBands),0],
     layoutBands:normBands,
     skippedConfigIds:draftSkipped,
     manualBindings:draftManualBindings
    });
    const savedRes=await saverFn(link,draftRecord,{
     expectedRecordVersion:expectedVer,
     expectedVersion:extractNasVersion(latestSaved),
     sourceKind:'auto_realign'
    });
    const freshSaved=savedRes||(await readerFn(link));
    if(!freshSaved)throw Error('保存后核验定位记录失败');
    if(closed||currentJob!==job||shop()?.id!==job.shopId)return;
    const rebuilt=rebuildLinkFromSavedRecord(job,idx,freshSaved,{
     relocatedReadyNote:andRun?'':'已重新定位，可点击「重试」执行换图'
    });
    if(!rebuilt.ok)throw Error(rebuilt.reason||'重建换图计划失败');
    job.links[idx]=rebuilt.link;
    job.updatedAt=Date.now();
    await activeStore(job.shopId).saveJob(job);
    syncRecentTasksInMemory(job);
    closed=true;
    if(relocateModal.open)relocateModal.close();
    renderJob();
    if(andRun){
     if(!rebuilt.eligible){
      toast?.('定位已更新，但当前链接存在其他阻断项，请查看行内提示');
      return;
     }
     toast?.(`已更新「${link.productName}」定位，正在立即重换…`);
     executeQueue({onlyIndex:idx});
    }else{
     toast?.(`已更新「${link.productName}」定位（首图 #${draftStart}），可随时点击「重试」执行换图`);
    }
   }catch(e){
    toast?.('更新定位失败：'+formatDetailLabError(e));
   }finally{
    saving=false;
    if(!closed)renderRelocate();
   }
  };

  const renderRelocate=()=>{
   if(closed||!relocateModal)return;
   const srcLabel=liveSnapshot?.source==='background'
    ? '已实时抓取最新线上详情图'
    : liveSnapshot
     ? '已读取本次最新线上详情图'
     : (fetching?'正在抓取最新线上详情图…':'待抓取最新线上详情图');
   const srcTone=liveSnapshot?'ok':'info';

   const head=el('header','dd-relocate-head');
   const headLeft=el('div','dd-relocate-head-left');
   const titleStrong=el('strong','dd-relocate-title',`快速审核并重新定位 · ${link.productName}`);
   titleStrong.title=link.productName;
   headLeft.append(
    titleStrong,
    el('span','dd-relocate-spu',`ID ${link.doudianProductId}`),
    el('span',`dd-tag-soft ${srcTone}`,srcLabel)
   );
   const headActs=el('div','dd-relocate-head-actions');
   const refreshBtn=el('button','plain-btn',fetching?'抓取中…':'刷新最新线上图');
   refreshBtn.id='dd-relocate-refresh';
   refreshBtn.type='button';
   refreshBtn.disabled=fetching||saving;
   refreshBtn.onclick=()=>fetchLatestOnline();
   const scriptBtn=el('button','plain-btn','去抖店页用脚本重定 ↗');
   scriptBtn.id='dd-relocate-open-doudian';
   scriptBtn.type='button';
   scriptBtn.onclick=openDoudianFallback;
   const closeBtn=el('button','plain-btn','关闭');
   closeBtn.id='dd-relocate-close';
   closeBtn.type='button';
   closeBtn.disabled=saving;
   closeBtn.onclick=()=>{closed=true;if(relocateModal.open)relocateModal.close();};
   headActs.append(refreshBtn,scriptBtn,closeBtn);
   head.append(headLeft,headActs);

   const banners=el('div','dd-relocate-banners');
   if(fetchError){
    banners.append(el('div','dd-relocate-banner is-danger',fetchError));
   }else if(fetching&&!liveSnapshot){
    banners.append(el('div','dd-relocate-banner is-info','当前异常属于总张数变化或未缓存最新图，正在从抖店后台实时抓取最新完整详情图…'));
   }else if(analysis){
    banners.append(el('div','dd-relocate-banner',analysis.summaryText));
    if(unmatchedBindings.length>0){
     const mbWarn=el('div','dd-relocate-banner is-danger');
     mbWarn.append(
      el('div','',`有 ${unmatchedBindings.length} 条旧手工绑定未匹配（已自动清除失效位置，禁止盲沿用旧号）：${unmatchedBindings.map(b=>b.reason).join('；')}`)
     );
     const ackLab=el('label','dd-relocate-skip-item');
     ackLab.style.marginTop='6px';
     const ackCb=document.createElement('input');
     ackCb.type='checkbox';
     ackCb.id='dd-relocate-ack-mismatch';
     ackCb.checked=mismatchAcknowledged;
     ackCb.onchange=()=>{mismatchAcknowledged=ackCb.checked;renderRelocate();};
     ackLab.append(ackCb,el('span','','我已核对上方失配手工绑定，确认清除失效绑定并按新图序保存'));
     mbWarn.append(ackLab);
     banners.append(mbWarn);
    }
   }

   const body=el('div','dd-relocate-body');
   const curLiveItems=liveSnapshot?(liveSnapshot.fullCapture?.detail||liveSnapshot.liveDetailItems||[]):[];
   let liveClassified=null;
   if(liveSnapshot&&curLiveItems.length){
    const safeBands=draftBands.filter(b=>Number.isSafeInteger(b?.count)&&b.count>0);
    const activeBands=safeBands.length?normalizeLayoutBands(safeBands):[{count:1,gapAfter:0}];
    liveClassified=classifyRelocateItems(latestSaved,curLiveItems,draftStart,activeBands,draftManualBindings,prod,draftSkipped);
    const gridPane=el('section','dd-relocate-grid-pane');
    const gridHint=el('div','dd-relocate-grid-hint');
    const bandExpr=activeBands.length>1?activeBands.map((b,i)=>i<activeBands.length-1?`${b.count}(隔${b.gapAfter})`:String(b.count)).join('+'):String(bandsTotal(activeBands));
    gridHint.append(
     el('span','',`共 ${curLiveItems.length} 张最新线上详情图 · 点击任意缩略图即可设为「首张配置图」`),
     el('span','',`当前首图：#${draftStart} · 配置分段：${bandExpr}（共 ${bandsTotal(activeBands)} 套）`)
    );
    const grid=el('div','dd-relocate-grid');
    grid.id='dd-relocate-grid';
    for(const item of liveClassified.items){
     const cls=['dd-relocate-card'];
     if(item.role==='v1'||item.role==='v2')cls.push(`is-seg-${(item.segIndex||0)%4}`);
     else if(item.role==='gap')cls.push('is-gap');
     if(item.status==='changed')cls.push('is-changed');
     else if(item.status==='inserted')cls.push('is-inserted');
     if(item.position===draftStart)cls.push('is-start');
     const card=el('button',cls.join(' '));
     card.type='button';
     card.dataset.pos=String(item.position);
     card.disabled=saving||fetching;
     const pic=el('div','dd-relocate-pic');
     try{
      const u=new URL(item.url);
      if(u.hostname==='fixture.invalid'){
       pic.append(el('strong','',`模拟图 #${item.position}`));
      }else if(/(^|\.)(ecombdimg|byteimg|douyinpic|bytedance)\.com$/i.test(u.hostname)){
       const img=new Image();
       img.referrerPolicy='no-referrer';
       img.loading='lazy';
       img.alt=`第 ${item.position} 张`;
       img.src=typeof window.detailLabThumbUrl==='function'?window.detailLabThumbUrl(item.url):item.url;
       pic.append(img);
      }else{
       pic.append(el('span','','图片预览'));
      }
     }catch{
      pic.append(el('span','','图片预览'));
     }
     pic.append(el('span','dd-relocate-pos',`#${item.position}`));
     if(item.position===draftStart){
      pic.append(el('span','dd-relocate-flag is-start','首图'));
     }else if(item.status==='inserted'){
      pic.append(el('span','dd-relocate-flag is-inserted','新增图'));
     }else if(item.status==='changed'){
      pic.append(el('span','dd-relocate-flag is-changed','已被单改'));
     }
     const verPrefix=prod.versions?.length>1&&item.versionLabel?`${item.versionLabel}·`:'';
     const capText=item.manualBinding?.mode==='config'
      ? `手工绑定·${item.configShortTag}`
      : item.manualBinding?.mode==='protect'
       ? '固定保护'
       : (item.role==='v1'||item.role==='v2')
        ? `${verPrefix}${item.configShortTag}`
        : item.role==='gap'
         ? '固定保留'
         : '原图';
     const cap=el('span','dd-relocate-cap',capText);
     card.title=`#${item.position} ${capText}${item.configName&&item.configName!==item.configShortTag?' · '+item.configName:''}`;
     card.onclick=()=>{
      draftStart=item.position;
      renderRelocate();
     };
     card.append(pic,cap);
     grid.append(card);
    }
    gridPane.append(gridHint,grid);

    const side=el('aside','dd-relocate-side');
    // 参数设置区（支持 1/2/3/4+ 段与段间间隔切换）
    const paramSec=el('section','dd-relocate-sec');
    paramSec.append(el('h4','','定位参数（可微调）'));
    const paramGrid=el('div','dd-relocate-params');
    const mkNum=(id,labelText,val,min,max,onChange)=>{
     const lab=el('label','',labelText);
     const inp=document.createElement('input');
     inp.type='number';inp.id=id;inp.value=String(val);inp.min=String(min);inp.max=String(max);
     inp.disabled=saving||fetching;
     inp.onchange=()=>{onChange(Math.max(min,Math.min(max,Math.floor(Number(inp.value)||min))));renderRelocate();};
     lab.append(inp);
     return lab;
    };
    paramGrid.append(
     mkNum('dd-relocate-start','首图位置',draftStart,1,Math.max(1,curLiveItems.length),v=>{draftStart=v;})
    );
    paramSec.append(paramGrid);
    const segWrap=el('div','dd-relocate-segments');
    const curRuns=activeVersionRuns(prod,draftSkipped);
    draftBands.forEach((band,bIdx)=>{
     const chip=el('label','dd-relocate-seg-chip');
     const segTitle=draftBands.length===curRuns.length
      ? (curRuns[bIdx]?.name||`第${bIdx+1}段`)
      : draftBands.length===prod.versions?.length
       ? (prod.versions[bIdx]||`第${bIdx+1}段`)
       : (draftBands.length===1?(prod.versions?.[0]||'连续段'):`第${bIdx+1}段`);
     const nameSpan=el('span','',segTitle);
     nameSpan.title=segTitle;
     const inp=document.createElement('input');
     inp.type='number';
     if(bIdx===0)inp.id='dd-relocate-v1';
     if(bIdx===1)inp.id='dd-relocate-v2';
     inp.min='1';
     inp.max=String(Math.max(1,curLiveItems.length));
     inp.value=String(band.count);
     inp.disabled=saving||fetching;
     inp.onchange=()=>{
      band.count=Math.max(1,Math.min(curLiveItems.length,Math.floor(Number(inp.value)||1)));
      draftCounts=[bandsTotal(draftBands),0];
      renderRelocate();
     };
     chip.append(nameSpan,inp,document.createTextNode('张'));
     segWrap.append(chip);
     if(bIdx<draftBands.length-1){
      const gBtn=el('button','dd-gap-toggle'+(band.gapAfter===0?' is-continuous':''),band.gapAfter>0?`隔 ${band.gapAfter} 张`:'无间隔');
      gBtn.type='button';
      gBtn.disabled=saving||fetching;
      gBtn.onclick=()=>{
       band.gapAfter=band.gapAfter>0?0:1;
       renderRelocate();
      };
      segWrap.append(gBtn);
     }
    });
    if(draftBands.length>=2&&draftBands.some((b,i)=>i<draftBands.length-1&&b.gapAfter>0)){
     const contBtn=el('button','dd-continuous-btn','改为连续（无间隔）');
     contBtn.type='button';
     contBtn.disabled=saving||fetching;
     contBtn.onclick=()=>{
      draftBands=[{count:bandsTotal(draftBands),gapAfter:0}];
      draftCounts=[bandsTotal(draftBands),0];
      renderRelocate();
     };
     segWrap.append(contBtn);
    }
    paramSec.append(segWrap);

    // 跳过配置折叠区
    if(Array.isArray(prod.configs)&&prod.configs.length>1){
     const skipDetails=document.createElement('details');
     skipDetails.append(el('summary','',`跳过配置（已跳过 ${draftSkipped.length} 套）`));
     const skipBox=el('div','dd-relocate-skip-list');
     const skipSet=new Set(draftSkipped);
     for(const c of prod.configs){
      const lab=el('label','dd-relocate-skip-item');
      const cb=document.createElement('input');
      cb.type='checkbox';
      cb.checked=skipSet.has(c.id);
      cb.disabled=saving||fetching;
      cb.onchange=()=>{
       if(cb.checked)skipSet.add(c.id);else skipSet.delete(c.id);
       const nextSkips=[...skipSet];
       if(activeConfigs(prod,nextSkips).length===0){
        cb.checked=false;
        skipSet.delete(c.id);
        toast?.('至少保留 1 套参与换图的配置');
        return;
       }
       const wasContinuous=draftBands.length===1&&activeVersionRuns(prod,draftSkipped).length>=2;
       draftSkipped=nextSkips;
       const nextInterleaved=hasInterleavedVersionRuns(activeVersionRuns(prod,draftSkipped));
       draftBands=defaultLayoutBands(prod,draftSkipped,{defaultGap:(wasContinuous||nextInterleaved)?0:1});
       draftCounts=[bandsTotal(draftBands),0];
       // 同步剔除指向新跳过配置的手工绑定，避免保存时触发配置冲突
       const nextSkipSet=new Set(draftSkipped);
       draftManualBindings=draftManualBindings.filter(b=>b.mode!=='config'||!nextSkipSet.has(b.configId));
       renderRelocate();
      };
      lab.append(cb,el('span','',c.shortName||c.name||c.id));
      skipBox.append(lab);
     }
     skipDetails.append(skipBox);
     paramSec.append(skipDetails);
    }
    side.append(paramSec);

    // 手工绑定区（若有）
    if(draftManualBindings.length>0){
     const mbSec=el('section','dd-relocate-sec');
     mbSec.append(el('h4','',`已保留手工绑定（${draftManualBindings.length} 条）`));
     const mbList=el('div','dd-relocate-mb-list');
     for(const b of draftManualBindings){
      const row=el('div','dd-relocate-mb-row');
      const label=b.mode==='config'?`第 #${b.position} 张 → 配置${b.number||''}`:`第 #${b.position} 张 → 固定保护`;
      const rmBtn=el('button','dd-replace-mini-btn','移除');
      rmBtn.type='button';
      rmBtn.onclick=()=>{
       draftManualBindings=draftManualBindings.filter(x=>x!==b);
       renderRelocate();
      };
      row.append(el('span','',label),rmBtn);
      mbList.append(row);
     }
     mbSec.append(mbList);
     side.append(mbSec);
    }

    // 配置图编号对照清单
    const mapSec=el('section','dd-relocate-sec');
    mapSec.append(el('h4','',`配置图对照清单（${liveClassified.mappings.length} 套）`));
    const mapList=el('ul','dd-relocate-map-list');
    if(!liveClassified.canPlan){
     mapList.append(el('li','dd-relocate-map-row is-changed','当前首图与版数超出总张数，请点击更靠前的缩略图或调整张数'));
    }else{
     for(const m of liveClassified.mappings){
      const row=el('li','dd-relocate-map-row'+((m.status==='changed'||m.shifted)?' is-changed':''));
      const posLabel=m.shifted&&m.oldPosition?`#${m.position}（原 #${m.oldPosition}）`:`#${m.position}`;
      const tagLabel=m.status==='changed'?'原图已变':m.shifted?'已移位':'未变';
      row.append(
       el('span','dd-relocate-map-pos',posLabel),
       el('span','dd-relocate-map-name',m.configName||m.configShortTag),
       el('span','dd-relocate-map-tag',tagLabel)
      );
      mapList.append(row);
     }
    }
    mapSec.append(mapList);
    side.append(mapSec);
    body.append(gridPane,side);
   }else{
    const loadBox=el('div','dd-relocate-loading');
    loadBox.append(
     el('strong','',fetching?'正在从抖店后台抓取最新详情图…':'尚未获取到最新线上详情图'),
     el('p','',fetchError||'抓取完成后将自动展示全部最新缩略图并推算新首图，也可直接点击右上角「去抖店页用脚本重定」。')
    );
    if(!fetching){
     const retryFetch=el('button','primary','重新抓取最新线上图');
     retryFetch.type='button';
     retryFetch.onclick=()=>fetchLatestOnline();
     loadBox.append(retryFetch);
    }
    body.append(loadBox);
   }

   const foot=el('footer','dd-relocate-foot');
   const canSave=Boolean(
    liveSnapshot&&liveClassified?.canPlan&&!saving&&!fetching&&
    (unmatchedBindings.length===0||mismatchAcknowledged)
   );
   const footMsg=el('span','dd-relocate-foot-msg',
    !liveSnapshot
     ? '请先等待最新线上详情图抓取完成'
     : !liveClassified?.canPlan
      ? '首图与版数超出总张数，请调整后再保存'
      : unmatchedBindings.length>0&&!mismatchAcknowledged
       ? '请先勾选确认清除失效手工绑定后再保存'
       : '保存后将自动留存原定位快照并重建本条换图计划（外部导出文件夹来源保持隔离）'
   );
   const footActs=el('div','dd-relocate-foot-actions');
   if(onBatchConfirm){
    const confirmBackBtn=el('button','primary','确认并返回批量清单');
    confirmBackBtn.id='dd-relocate-batch-confirm';
    confirmBackBtn.type='button';
    confirmBackBtn.disabled=!canSave;
    confirmBackBtn.onclick=()=>{
     if(!canSave)return;
     try{
      const normBands=normalizeLayoutBands(draftBands);
      const testDraft=buildRelocatedRecordDraft({
       savedRecord:latestSaved,
       product:prod,
       liveSnapshot,
       start:draftStart,
       counts:[bandsTotal(normBands),0],
       layoutBands:normBands,
       skippedConfigIds:draftSkipped,
       manualBindings:draftManualBindings
      });
      validateDetailMapRecord(prod,{...testDraft,reviewedDifferences:true},latestSaved);
     }catch(err){
      toast?.('定位校验未通过：'+(err?.message||String(err)));
      return;
     }
     closed=true;
     if(relocateModal.open)relocateModal.close();
     onBatchConfirm({
      liveSnapshot,
      analysis,
      draftStart,
      draftBands:normalizeLayoutBands(draftBands),
      draftCounts:[bandsTotal(draftBands),0],
      draftSkipped:[...draftSkipped],
      draftManualBindings:draftManualBindings.map(b=>({...b})),
      unmatchedBindings:unmatchedBindings.map(b=>({...b})),
      mismatchAcknowledged:Boolean(mismatchAcknowledged)
     });
    };
    footActs.append(confirmBackBtn);
   }else{
    const saveBtn=el('button','plain-btn',saving?'保存中…':'确认更新定位');
    saveBtn.id='dd-relocate-save';
    saveBtn.type='button';
    saveBtn.disabled=!canSave;
    saveBtn.onclick=()=>handleSave(false);
    const saveRunBtn=el('button','primary',saving?'处理中…':'更新定位并立即重换');
    saveRunBtn.id='dd-relocate-save-run';
    saveRunBtn.type='button';
    saveRunBtn.disabled=!canSave;
    saveRunBtn.onclick=()=>handleSave(true);
    footActs.append(saveBtn,saveRunBtn);
   }
   foot.append(footMsg,footActs);

   relocateModal.replaceChildren(head,banners,body,foot);
  };

  relocateModal.oncancel=e=>{
   if(saving){e.preventDefault();return;}
   closed=true;
  };
  relocateModal.onclose=()=>{closed=true;};
  renderRelocate();
  if(!relocateModal.open)relocateModal.showModal();
  if(!liveSnapshot)void fetchLatestOnline();
 }

 /**
  * 独立「批量重新定位确认」一屏总览弹窗：
  * - 已有快照 0 秒就绪，缺快照项串行调用 background 补抓（带进度条，不并发打爆）；
  * - 逐条以 detail-map-model.js:validate 实检，存在手工绑定失配/校验失败/抓图失败项自动标黄且禁止静默勾选；
  * - 支持单行点「微调/看缩略图」精细调整后返回清单，一键批量保存并连续自动重试已勾商品。
  */
 async function openBatchRelocateModal(job,indices,{defaultAutoRetry=true}={}){
  if(currentJob!==job||running||exportingManual||shop()?.id!==job.shopId)return;
  const readerFn=activeReadSavedRecord();
  const saverFn=activeSaveDetailMapRecord();
  if(!readerFn||!saverFn){
   toast?.('当前环境缺少定位读写接口，请前往「详情图定位」重新定位');
   return;
  }
  const uniqueIndices=[...new Set((indices||[]).filter(i=>Number.isInteger(i)&&i>=0&&i<job.links.length))];
  if(!uniqueIndices.length){
   toast?.('请先勾选需要批量重新定位的异常商品');
   return;
  }

  const entries=[];
  for(const idx of uniqueIndices){
   const link=job.links[idx];
   if(!link||isLockedLink(link)||link.commitIntent||!link.doudianProductId)continue;
   const prod=latestProductsById.get(link.workbenchProductId);
   if(!prod)continue;
   const savedRecord=await readerFn(link).catch(()=>null);
   if(!savedRecord)continue;
   const hasCached=Boolean(link.liveDriftSnapshot?.liveDetailItems?.length);
   entries.push({
    idx,
    link,
    prod,
    savedRecord,
    expectedVer:computeRecordVersion(savedRecord),
    fetchState:hasCached?'ready':'pending',
    fetchError:'',
    liveSnapshot:hasCached?{source:'preflight',liveDetailItems:link.liveDriftSnapshot.liveDetailItems,fullCapture:null}:null,
    analysis:null,
    draftStart:Math.max(1,Number(savedRecord.start||1)),
    draftBands:layoutBandsOf(savedRecord).length?layoutBandsOf(savedRecord):defaultLayoutBands(prod,savedRecord.skippedConfigIds||[]),
    draftCounts:[bandsTotal(layoutBandsOf(savedRecord))||activeConfigs(prod,savedRecord.skippedConfigIds||[]).length,0],
    draftSkipped:[...(savedRecord.skippedConfigIds||[])],
    draftManualBindings:[],
    unmatchedBindings:[],
    mismatchAcknowledged:false,
    manualAdjusted:false,
    validateOk:false,
    validateError:'',
    autoReady:false,
    checked:false,
    saveState:'',
    saveError:''
   });
  }
  if(!entries.length||currentJob!==job||shop()?.id!==job.shopId)return;

  const evaluateEntry=entry=>{
   if(!entry.liveSnapshot){
    entry.validateOk=false;
    entry.validateError=entry.fetchError||'尚未获取到最新线上详情图';
    entry.autoReady=false;
    entry.checked=false;
    return;
   }
   const items=entry.liveSnapshot.fullCapture?.detail||entry.liveSnapshot.liveDetailItems||[];
   if(!entry.analysis){
    entry.analysis=analyzeRelocateDrift(entry.savedRecord,items,entry.prod);
    entry.draftStart=entry.analysis.suggestedStart;
    entry.draftBands=entry.analysis.layoutBands?.length?entry.analysis.layoutBands.map(b=>({...b})):[{count:Math.max(1,entry.analysis.counts?.[0]||1),gapAfter:0}];
    entry.draftCounts=[bandsTotal(entry.draftBands),0];
    entry.draftManualBindings=entry.analysis.remappedManualBindings.map(b=>({
     position:b.position,mode:b.mode,...(b.configId?{configId:b.configId}:{}),...(Number.isSafeInteger(b.number)?{number:b.number}:{})
    }));
    entry.unmatchedBindings=[...entry.analysis.unmatchedManualBindings];
    entry.mismatchAcknowledged=entry.unmatchedBindings.length===0;
   }
   const normEntryBands=normalizeLayoutBands(entry.draftBands?.length?entry.draftBands:[{count:1,gapAfter:0}]);
   const checkPlan=classifyRelocateItems(
    entry.savedRecord,items,entry.draftStart,normEntryBands,entry.draftManualBindings,entry.prod,entry.draftSkipped
   );
   if(!checkPlan.canPlan){
    entry.validateOk=false;
    entry.validateError=`首图 #${entry.draftStart} 与配置分段（共 ${bandsTotal(normEntryBands)} 套）超出当前总张数（${items.length} 张）`;
   }else{
    try{
     const draft=buildRelocatedRecordDraft({
      savedRecord:entry.savedRecord,
      product:entry.prod,
      liveSnapshot:entry.liveSnapshot,
      start:entry.draftStart,
      counts:[bandsTotal(normEntryBands),0],
      layoutBands:normEntryBands,
      skippedConfigIds:entry.draftSkipped,
      manualBindings:entry.draftManualBindings
     });
     validateDetailMapRecord(entry.prod,{...draft,reviewedDifferences:true},entry.savedRecord);
     entry.validateOk=true;
     entry.validateError='';
    }catch(err){
     entry.validateOk=false;
     entry.validateError=err?.message||String(err);
    }
   }
   const bindingSafe=entry.unmatchedBindings.length===0||(entry.manualAdjusted&&entry.mismatchAcknowledged);
   entry.autoReady=Boolean(entry.fetchState==='ready'&&entry.validateOk&&bindingSafe);
   if(!entry.autoReady)entry.checked=false;
  };

  for(const e of entries){
   if(e.fetchState==='ready'){
    evaluateEntry(e);
    e.checked=e.autoReady;
   }
  }

  if(!batchRelocateModal){
   batchRelocateModal=el('dialog','dd-batch-relocate-dialog');
   batchRelocateModal.id='dd-batch-relocate-dialog';
   batchRelocateModal.style.pointerEvents='auto';
   batchRelocateModal.setAttribute('aria-label','批量重新定位确认');
   (mountRoot||document.body).append(batchRelocateModal);
  }
  if(document.documentElement?.dataset?.workbenchTheme||document.documentElement?.classList?.contains('dark')){
   syncFloatingTheme();
  }

  let closed=false;
  let savingBatch=false;
  const needFetchEntries=entries.filter(e=>e.fetchState==='pending');
  let fetchDoneCount=0;
  let fetchActiveName='';
  let fetchingBatch=needFetchEntries.length>0;

  const renderBatchModal=()=>{
   if(closed||!batchRelocateModal)return;
   const readyEntries=entries.filter(e=>e.autoReady);
   const checkedEntries=entries.filter(e=>e.checked&&e.autoReady);
   const head=el('header','dd-batch-reloc-head');
   const headLeft=el('div','dd-batch-reloc-head-left');
   headLeft.append(
    el('strong','',`批量重新定位确认（共 ${entries.length} 条）`),
    el('span','dd-tag-soft ok',`可一键确认 ${readyEntries.length} 条`),
    ...(entries.length-readyEntries.length>0?[el('span','dd-tag-soft warn',`待补抓/需微调 ${entries.length-readyEntries.length} 条`)]:[])
   );
   const closeBtn=el('button','plain-btn','关闭');
   closeBtn.id='dd-batch-reloc-close';
   closeBtn.type='button';
   closeBtn.disabled=savingBatch;
   closeBtn.onclick=()=>{closed=true;if(batchRelocateModal.open)batchRelocateModal.close();};
   head.append(headLeft,closeBtn);

   const prog=el('div','dd-batch-reloc-prog');
   if(fetchingBatch){
    prog.hidden=false;
    const pct=needFetchEntries.length?Math.round((fetchDoneCount/needFetchEntries.length)*100):100;
    prog.append(el('span','',`正在串行补抓缺快照商品最新线上详情图（${fetchDoneCount}/${needFetchEntries.length}）${fetchActiveName?' · '+fetchActiveName:''}…`));
    const track=el('div','dd-batch-reloc-prog-track');
    const fill=el('div','dd-batch-reloc-prog-fill');
    fill.style.width=`${Math.max(8,pct)}%`;
    track.append(fill);
    prog.append(track);
   }else{
    prog.hidden=true;
   }

   const listUl=el('ul','dd-batch-reloc-list');
   for(const entry of entries){
    const liCls=['dd-batch-reloc-item'];
    if(entry.saveState==='error'||entry.fetchState==='error')liCls.push('is-error');
    else if(entry.fetchState==='ready'&&!entry.autoReady)liCls.push('is-warn');
    const li=el('li',liCls.join(' '));
    li.dataset.pid=entry.link.workbenchProductId||'';

    const cb=document.createElement('input');
    cb.type='checkbox';
    cb.className='dd-batch-reloc-cb';
    cb.checked=Boolean(entry.checked&&entry.autoReady);
    cb.disabled=savingBatch||!entry.autoReady;
    cb.setAttribute('aria-label',`确认更新 ${entry.link.productName}`);
    cb.onchange=()=>{entry.checked=cb.checked;renderBatchModal();};

    const prodBox=el('div','dd-batch-reloc-prod');
    const nameEl=el('span','dd-batch-reloc-name',entry.link.productName||entry.link.workbenchProductId);
    nameEl.title=entry.link.productName||entry.link.workbenchProductId;
    prodBox.append(nameEl,el('span','dd-batch-reloc-spu',`ID ${entry.link.doudianProductId}`));

    let sumText='';
    let badgeText='';
    let badgeTone='info';
    if(entry.saveState==='saved'){
     sumText=`已更新定位（首图 #${entry.draftStart}）并重建换图计划`;
     badgeText='已保存';badgeTone='ok';
    }else if(entry.saveState==='error'){
     sumText=`保存失败：${entry.saveError}`;
     badgeText='保存失败';badgeTone='danger';
    }else if(entry.fetchState==='pending'||entry.fetchState==='fetching'){
     sumText=entry.fetchState==='fetching'?'正在串行拉取最新线上详情图…':'等待补抓最新线上详情图…';
     badgeText='抓图中';badgeTone='info';
    }else if(entry.fetchState==='error'){
     sumText=entry.fetchError||'抓图失败，请点右侧微调或去抖店页核对';
     badgeText='需人工微调';badgeTone='danger';
    }else if(!entry.validateOk){
     sumText=`校验未通过：${entry.validateError}`;
     badgeText='需人工微调';badgeTone='warn';
    }else if(entry.unmatchedBindings.length>0&&!(entry.manualAdjusted&&entry.mismatchAcknowledged)){
     sumText=`有 ${entry.unmatchedBindings.length} 条旧手工绑定图片失配，需人工微调确认后才可保存`;
     badgeText='需人工微调';badgeTone='warn';
    }else{
     const baseSum=entry.analysis?.summaryText||`建议首图 #${entry.draftStart}`;
     sumText=entry.manualAdjusted?`已人工确认 · 首图 #${entry.draftStart} · ${baseSum}`:baseSum;
     badgeText=entry.manualAdjusted?'已人工确认':'可一键确认';
     badgeTone='ok';
    }
    const sumEl=el('div','dd-batch-reloc-summary',sumText);
    const badgeEl=el('span',`dd-tag-soft ${badgeTone}`,badgeText);

    const tuneBtn=el('button','plain-btn','微调/看缩略图');
    tuneBtn.type='button';
    tuneBtn.dataset.action='batch-tune-one';
    tuneBtn.disabled=savingBatch||entry.fetchState==='fetching'||entry.fetchState==='pending';
    tuneBtn.onclick=()=>{
     openQuickRelocateModal(job,entry.idx,{
      batchDraft:entry,
      onBatchConfirm:nextDraft=>{
       entry.liveSnapshot=nextDraft.liveSnapshot;
       entry.analysis=nextDraft.analysis;
       entry.draftStart=nextDraft.draftStart;
       entry.draftBands=nextDraft.draftBands;
       entry.draftCounts=nextDraft.draftCounts;
       entry.draftSkipped=nextDraft.draftSkipped;
       entry.draftManualBindings=nextDraft.draftManualBindings;
       entry.unmatchedBindings=nextDraft.unmatchedBindings;
       entry.mismatchAcknowledged=nextDraft.mismatchAcknowledged;
       entry.fetchState='ready';
       entry.fetchError='';
       entry.manualAdjusted=true;
       evaluateEntry(entry);
       entry.checked=entry.autoReady;
       renderBatchModal();
      }
     });
    };

    li.append(cb,prodBox,sumEl,badgeEl,tuneBtn);
    listUl.append(li);
   }

   const foot=el('footer','dd-batch-reloc-foot');
   const kCount=checkedEntries.length;
   const footMsg=el('span','dd-batch-reloc-foot-msg',
    fetchingBatch
     ? '请等待缺快照商品抓图完成后批量确认；有失配或校验提醒的条目不会静默勾选'
     : kCount===0
      ? '暂无可批量保存的已勾条目，请先对标黄条目点击「微调/看缩略图」确认'
      : `将按顺序保存已勾的 ${kCount} 条新定位并留存旧快照（外部导出文件夹来源保持隔离）`
   );
   const footActs=el('div','dd-batch-reloc-foot-actions');
   const saveOnlyBtn=el('button',defaultAutoRetry?'plain-btn':'primary',savingBatch?'保存中…':`仅批量更新已勾定位（${kCount} 条）`);
   saveOnlyBtn.id='dd-batch-reloc-save';
   saveOnlyBtn.type='button';
   saveOnlyBtn.disabled=savingBatch||fetchingBatch||kCount===0;
   saveOnlyBtn.onclick=()=>runBatchSave(false);

   const saveRetryBtn=el('button',defaultAutoRetry?'primary':'plain-btn',savingBatch?'处理中…':`确认更新已勾定位（${kCount} 条）并立即重试换图`);
   saveRetryBtn.id='dd-batch-reloc-save-run';
   saveRetryBtn.type='button';
   saveRetryBtn.disabled=savingBatch||fetchingBatch||kCount===0;
   saveRetryBtn.onclick=()=>runBatchSave(true);

   footActs.append(saveOnlyBtn,saveRetryBtn);
   foot.append(footMsg,footActs);
   batchRelocateModal.replaceChildren(head,prog,listUl,foot);
  };

  const runBatchSave=async andRun=>{
   if(savingBatch||fetchingBatch||closed)return;
   if(currentJob!==job||shop()?.id!==job.shopId||running||exportingManual){
    toast?.('当前店铺或运行状态已变化，已取消批量保存');
    return;
   }
   const targets=entries.filter(e=>e.checked&&e.autoReady);
   if(!targets.length)return;
   savingBatch=true;
   renderBatchModal();
   const succeededIndices=[];
   let failedCount=0;
   try{
    for(const entry of targets){
     if(closed||currentJob!==job||shop()?.id!==job.shopId)break;
     entry.saveState='saving';
     entry.saveError='';
     renderBatchModal();
     try{
      const normEntryBands=normalizeLayoutBands(entry.draftBands?.length?entry.draftBands:[{count:1,gapAfter:0}]);
      const draftRecord=buildRelocatedRecordDraft({
       savedRecord:entry.savedRecord,
       product:entry.prod,
       liveSnapshot:entry.liveSnapshot,
       start:entry.draftStart,
       counts:[bandsTotal(normEntryBands),0],
       layoutBands:normEntryBands,
       skippedConfigIds:entry.draftSkipped,
       manualBindings:entry.draftManualBindings
      });
      const savedRes=await saverFn(entry.link,draftRecord,{
       expectedRecordVersion:entry.expectedVer,
       expectedVersion:extractNasVersion(entry.savedRecord),
       sourceKind:'auto_realign'
      });
      const freshSaved=savedRes||(await readerFn(entry.link));
      if(!freshSaved)throw Error('保存后核验定位记录失败');
      if(closed||currentJob!==job||shop()?.id!==job.shopId)break;
      const rebuilt=rebuildLinkFromSavedRecord(job,entry.idx,freshSaved,{
       relocatedReadyNote:andRun?'':'已重新定位，可点击「重试」执行换图'
      });
      if(!rebuilt.ok)throw Error(rebuilt.reason||'重建换图计划失败');
      job.links[entry.idx]=rebuilt.link;
      selectedRelocateKeys.delete(linkSelectKey(entry.link.shopId,entry.link.workbenchProductId));
      entry.saveState='saved';
      if(rebuilt.eligible)succeededIndices.push(entry.idx);
     }catch(err){
      entry.saveState='error';
      entry.saveError=formatDetailLabError(err);
      failedCount++;
     }
     renderBatchModal();
    }
    if(succeededIndices.length>0||entries.some(e=>e.saveState==='saved')){
     job.updatedAt=Date.now();
     await activeStore(job.shopId).saveJob(job).catch(()=>{});
     syncRecentTasksInMemory(job);
    }
   }finally{
    savingBatch=false;
   }
   if(closed||currentJob!==job||shop()?.id!==job.shopId)return;
   const savedTotal=entries.filter(e=>e.saveState==='saved').length;
   if(failedCount===0){
    closed=true;
    if(batchRelocateModal.open)batchRelocateModal.close();
    renderJob();
    if(andRun&&succeededIndices.length>0){
     toast?.(`已批量更新 ${savedTotal} 条商品定位，正在连续重试换图…`);
     executeQueue({onlyIndices:succeededIndices});
    }else{
     toast?.(`已批量更新 ${savedTotal} 条商品定位，可随时点击「重试」或「开始换图」`);
    }
   }else{
    renderJob();
    renderBatchModal();
    toast?.(`已更新 ${savedTotal} 条定位，另有 ${failedCount} 条保存失败，请查看弹窗内失败原因`);
   }
  };

  batchRelocateModal.oncancel=e=>{
   if(savingBatch){e.preventDefault();return;}
   closed=true;
  };
  batchRelocateModal.onclose=()=>{closed=true;};
  renderBatchModal();
  if(!batchRelocateModal.open)batchRelocateModal.showModal();

  // 对缺少快照的条目严格串行拉取最新线上详情图（绝不并发打爆接口）
  if(fetchingBatch){
   try{
    for(const entry of needFetchEntries){
     if(closed||currentJob!==job||shop()?.id!==job.shopId)break;
     entry.fetchState='fetching';
     fetchActiveName=entry.link.productName||entry.link.workbenchProductId;
     renderBatchModal();
     try{
      if(isDemoMode()){
       const online=sandboxState?.onlineByPid.get(entry.link.workbenchProductId);
       if(online?.detail?.length){
        entry.liveSnapshot={
         source:'background',
         liveDetailItems:online.detail.map((d,i)=>({position:i+1,url:d.url,key:d.key,pending:false})),
         fullCapture:null
        };
        entry.fetchState='ready';
       }else{
        entry.fetchState='error';
        entry.fetchError='演示模式未找到该商品线上数据';
       }
      }else if(!invoke){
       entry.fetchState='error';
       entry.fetchError='当前环境不支持直接拉取线上详情图';
      }else{
       const res=await invoke(buildBackgroundCapturePayload(entry.link));
       if(closed||currentJob!==job||shop()?.id!==job.shopId)break;
       if(!res||res.cancelled){
        entry.fetchState='error';
        entry.fetchError='抓取已取消';
       }else if(res.errorCode==='NOT_LOGGED_IN'||res.wrongShop){
        entry.fetchState='error';
        entry.fetchError=res.error||'抖店未登录或店铺不符，请先登录后重试';
       }else if(res.error){
        entry.fetchState='error';
        entry.fetchError=res.error;
       }else if(!Array.isArray(res.detail)||!res.detail.length){
        entry.fetchState='error';
        entry.fetchError='未抓取到线上详情图列表';
       }else if(res.pending||res.detail.some(x=>x?.pending)){
        entry.fetchState='error';
        entry.fetchError='部分线上详情图尚未加载完整，请点微调重试';
       }else{
        entry.liveSnapshot={
         source:'background',
         liveDetailItems:res.detail.map((d,i)=>({position:i+1,url:d.url,key:replaceImageKey(d.url),pending:false})),
         fullCapture:res
        };
        entry.fetchState='ready';
       }
      }
     }catch(err){
      entry.fetchState='error';
      entry.fetchError='抓图失败：'+(err?.message||String(err));
     }
     evaluateEntry(entry);
     entry.checked=entry.autoReady;
     fetchDoneCount++;
     renderBatchModal();
    }
   }finally{
    fetchingBatch=false;
    fetchActiveName='';
    if(!closed)renderBatchModal();
   }
  }
 }

 async function executeSandboxDemoLink(job,idx,stillActive){
  let link=job.links[idx];
  const st=activeStore(job.shopId);
  const online=sandboxState?.onlineByPid.get(link.workbenchProductId);
  let savedRec=sandboxState?.records.get(link.workbenchProductId);
  if(!online||!savedRec){
   return transitionLinkState(link,{type:'block',reasons:['未找到示例商品数据，请点击「重置演示」']});
  }
  if(!link.targets?.length){
   return transitionLinkState(link,{type:'block',reasons:['未勾选任何要替换的配置']});
  }
  await new Promise(r=>setTimeout(r,160));
  if(!stillActive())return link;
  if(paused)return {...link,status:LINK_STATES.queued,updatedAt:Date.now()};

  // 1. 用真实模型函数比对本地位置记录与模拟抖店当前详情图（每条单轮最多自动同步 1 次防死循环）
  if(link.wantDetail){
   let autoRefreshAttempted=false;
   const liveItems=online.detail.map((d,i)=>({position:i+1,url:d.url,key:d.key,sourceConflict:false}));
   const drift=classifyDetailBaselineDrift(savedRec,liveItems,(link.targets||[]).map(t=>t.position));
   if(drift.kind!=='exact'){
    if(drift.canInPlaceRefresh){
     if(autoRefreshInPlaceDrift&&!autoRefreshAttempted&&activeReadSavedRecord()&&activeSaveDetailMapRecord()){
      autoRefreshAttempted=true;
      const refreshRes=await performInPlaceRefresh(job,idx,link,{liveDetailItems:liveItems,drift});
      if(!stillActive())return link;
      if(!refreshRes.ok){
       return refreshRes.failedLink||{
        ...transitionLinkState(link,{type:'block',reasons:[refreshRes.reason]}),
        blockers:[refreshRes.reason],
        inPlaceRefreshCandidate:null
       };
      }
      const autoNote=`已同步当前定位（${formatChangedSlots(refreshRes.recheck.changedConfigSlots)}），待换图核验`;
      link={...refreshRes.updatedLink,autoRefreshNote:autoNote,status:LINK_STATES.preflight};
      job.links[idx]=link;job.updatedAt=Date.now();await st.saveJob(job);
      if(stillActive())renderJob();
      if(paused)return {...link,status:LINK_STATES.queued,updatedAt:Date.now()};
      savedRec=sandboxState?.records.get(link.workbenchProductId);
      const afterDrift=classifyDetailBaselineDrift(savedRec,liveItems,(link.targets||[]).map(t=>t.position));
      if(afterDrift.kind!=='exact'){
       const reason=afterDrift.reason||afterDrift.summary||'自动同步当前图后仍不一致，已跳过保护';
       return {
        ...transitionLinkState(link,{type:'block',reasons:[reason]}),
        blockers:[reason],
        inPlaceRefreshCandidate:afterDrift.canInPlaceRefresh?{liveDetailItems:liveItems,drift:afterDrift}:null
       };
      }
     }else{
      return {
       ...transitionLinkState(link,{type:'block',reasons:[drift.summary]}),
       blockers:[drift.summary],
       inPlaceRefreshCandidate:{liveDetailItems:liveItems,drift}
      };
     }
    }else{
     const hardReasons=[drift.reason||'详情图顺序或总数已变更，请先重新定位'];
     return {
      ...transitionLinkState(link,{type:'block',reasons:hardReasons}),
      blockers:hardReasons,
      inPlaceRefreshCandidate:null,
      liveDriftSnapshot:{source:'preflight',capturedAt:Date.now(),liveDetailItems:liveItems}
     };
    }
   }
  }

  // 2. 模拟换图与终审通过
  link=transitionLinkState(link,{type:'start-replace'});
  job.links[idx]=link;await st.saveJob(job);if(stillActive())renderJob();
  await new Promise(r=>setTimeout(r,200));
  if(!stillActive())return link;
  if(paused)return {...link,status:LINK_STATES.queued,updatedAt:Date.now()};

  online.publishSeq++;
  const seq=online.publishSeq;
  const beforeDetailKeys=online.detail.map(d=>d.key);
  const nextOnlineDetail=online.detail.map(d=>({...d}));
  const detailChanges=[];
  if(link.wantDetail){
   for(const t of link.targets){
    const slotIdx=t.position-1;
    const newUrl=`https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_demo_new_${link.doudianProductId.slice(-2)}_s${t.position}_r${seq}_www1000-1367`;
    const newKey=replaceImageKey(newUrl);
    nextOnlineDetail[slotIdx]={
     ...nextOnlineDetail[slotIdx],
     instanceId:`$instance-id$demo-new-${slotIdx}-${seq}`,
     url:newUrl,
     key:newKey
    };
    detailChanges.push({position:t.position,number:t.number,oldKey:beforeDetailKeys[slotIdx],newKey,newUrl});
   }
  }
  const nextOnlineSpecValues=online.specValues.map(v=>({...v}));
  const skuChanges=[];
  if(link.wantSku){
   for(const t of link.targets){
    const specIdx=nextOnlineSpecValues.findIndex(v=>v.referencedSkuIds.includes(t.skuId));
    if(specIdx<0)continue;
    const v=nextOnlineSpecValues[specIdx];
    const newSkuUrl=`https://p3-aio.ecombdimg.com/obj/ecom-shop-material/png_m_demo_sku_new_${t.skuId}_r${seq}_www1400-1400`;
    const newImgKey=replaceImageKey(newSkuUrl);
    nextOnlineSpecValues[specIdx]={...v,imgUrl:newSkuUrl,imgKey:newImgKey};
    skuChanges.push({skuId:t.skuId,specValueId:v.id,specValueName:v.name,oldImgKey:v.imgKey,newImgKey});
   }
  }
  const afterDetailKeys=nextOnlineDetail.map(d=>d.key);

  // 3. 弹出「仿真抖店编辑页」由主人亲手点「发布商品」，发完自动检查并继续；不想发直接点右上角 × 关闭并自动核对
  link=transitionLinkState(link,{type:'ready-for-takeover',detailDone:link.wantDetail,skuDone:link.wantSku,receipt:{mode:'sandbox-demo'}});
  link=recordCommitIntent(link,{
   operationId:`demo-op-${seq}`,
   beforeDetailKeys,
   afterDetailKeys,
   detailReplaced:detailChanges,
   skuReplaced:skuChanges,
   expectedSkuIds:online.skus.map(s=>s.skuId),
   expectedSkus:online.skus
  });
  job.links[idx]=link;job.updatedAt=Date.now();await st.saveJob(job);
  if(stillActive())renderJob();

  // 演示模式勾选「自动发布」：正常条自动发布连跑；示例 4 模拟抖店二次确认弹窗，自动停手转人工确认
  if(autoPublishEnabled&&link.workbenchProductId!=='demo-wb-4'){
   setLiveProgress(link.shopId,link.workbenchProductId,{
    phase:'publish',
    detailDone:detailChanges.length,
    detailTotal:detailChanges.length,
    skuDone:skuChanges.length,
    skuTotal:skuChanges.length,
    message:'正在自动点击「发布商品」并等待抖店确认…'
   });
   await new Promise(r=>setTimeout(r,220));
   if(!stillActive())return link;
   online.detail=nextOnlineDetail;
   online.specValues=nextOnlineSpecValues;
   return await runReconcileAndCasUpdate(job,idx);
  }

  const pausedAutoPublishReason=autoPublishEnabled&&link.workbenchProductId==='demo-wb-4'
   ? '自动发布已暂停：检测到抖店二次确认弹窗，已自动停手（绝不盲点确认），请人工查看后点击底部「发布商品」。'
   : '';
  const modalRes=await openSandboxTakeoverModal({
   link,
   detailChanges,
   skuChanges,
   online,
   pausedAutoPublishReason,
   onPublish:()=>{
    online.detail=nextOnlineDetail;
    online.specValues=nextOnlineSpecValues;
   }
  });
  if(!stillActive())return link;
  if(modalRes.pauseNext){paused=true;job.paused=true;}
  if(modalRes.status==='submitted_by_user'||modalRes.status==='closed_by_user'||modalRes.status==='cancelled_by_user'){
   return await runReconcileAndCasUpdate(job,idx);
  }
  const unk=transitionLinkState(link,{type:'submit-unknown',reason:'抖店发布窗口已关闭，无法确认是否已发布，请点击「核验发布状态（不重传）」'});
  job.links[idx]=unk;job.updatedAt=Date.now();await st.saveJob(job);
  return unk;
 }

 async function executeGrayscaleLink(job,idx,stillActive){
  const st=getStore(job.shopId);
  for(let attempt=0;attempt<2;attempt++){
   const autoRefreshAttempted=attempt>0;
   let link=job.links[idx];
   if(!isLiveBatchAllowed(link.shopId,link.doudianProductId)){
    return transitionLinkState(link,{type:'block',reasons:['当前店铺或抖店商品 ID 无效，已自动跳过保护']});
   }
   if(!link.targets?.length){
    return transitionLinkState(link,{type:'block',reasons:['未勾选任何要替换的配置']});
   }
   // 节点 1：渲染/读取前实时版本冻结校验（外部来源使用独立冻结快照，缺图绝不回退内置出图）
   const isExternalJob=job.source===TASK_SOURCES.externalFolder;
   const curExt=isExternalJob?activeRunExternalSnapshot:null;
   if(isExternalJob&&(!curExt||curExt.shopId!==link.shopId||shop()?.id!==link.shopId)){
    return transitionLinkState(link,{type:'block',reasons:['外部导出文件夹快照已失效或店铺已切换，请重新选择文件夹后再执行']});
   }
   const extBucket=curExt?curExt.matchedByProduct.get(link.workbenchProductId):null;
   if(curExt){
    if(!extBucket){
     return transitionLinkState(link,{type:'block',reasons:['所选导出文件夹中未找到该链接的匹配图片，已跳过保护（不补内置图）']});
    }
    if(readSavedRecord){
     const latestRec=await readSavedRecord(link).catch(()=>null);
     const latestVer=latestRec?computeRecordVersion(latestRec):'';
     if(!latestVer||latestVer!==link.recordVersion){
      return transitionLinkState(link,{type:'block',reasons:['本地详情图定位已变更，请重新打开自动换图']});
     }
    }
    // 提交前重验工作台配置内容摘要，防止选文件夹后配置被修改导致过期提交
    const liveAll=readFullConfigs?readFullConfigs():[];
    const liveCfgById=new Map(liveAll.filter(c=>c&&!c.deletedAt&&c.shopId===link.shopId&&c.productId===link.workbenchProductId).map(c=>[c.id,c]));
    for(const target of link.targets){
     const dImg=target.wantDetail?extBucket.detailByConfigId.get(target.configId):null;
     const sImg=target.wantSku?extBucket.skuByConfigId.get(target.configId):null;
     const expectedDigest=dImg?.configDigest||sImg?.configDigest||'';
     if(expectedDigest&&liveCfgById.has(target.configId)){
      const currentDigest=computeExportConfigDigest(liveCfgById.get(target.configId));
      if(currentDigest&&currentDigest!==expectedDigest){
       return transitionLinkState(link,{type:'block',reasons:[`配置「${target.name||target.configId}」在导出后已被修改，已阻断提交，请重新导出或使用内置出图`]});
      }
     }
    }
   }
   {
    // 外部文件夹也要复查当前配置和图位，文件摘要无法代替绑定校验。
    const live1=readLiveSnapshot?await readLiveSnapshot(link):null;
    const check1=verifyFrozenLinkPlan(link,live1,'before-render');
    if(!check1.ok)return transitionLinkState(link,{type:'block',reasons:[check1.reason]});
   }

   const stageJobId=crypto.randomUUID();
   const expectedDetailTotal=link.targets.filter(t=>t.wantDetail).length;
   const expectedSkuTotal=link.targets.filter(t=>t.wantSku).length;
   const totalPrepareCount=expectedDetailTotal+expectedSkuTotal;
   await startProgressBridge();
   setLiveProgress(link.shopId,link.workbenchProductId,{
    startedAt:Date.now(),
    phase:'prepare',
    prepareDone:0,
    prepareTotal:totalPrepareCount,
    detailDone:0,
    detailTotal:expectedDetailTotal,
    skuDone:0,
    skuTotal:expectedSkuTotal,
    message:curExt?`正在读取并校验正式导出图片（共 ${totalPrepareCount} 张）…`:`正在生成配置图与 SKU 图（共 ${totalPrepareCount} 张）…`
   });
   try{
    const detailOps=[],skuOps=[];
    if(curExt&&extBucket){
     const safeToken=s=>String(s||'').slice(-6).replace(/[^a-zA-Z0-9_-]/g,'_')||'cfg';
     let prepDone=0;
     for(const target of link.targets){
      if(!stillActive())return link;
      if(paused)return {...link,status:LINK_STATES.queued,updatedAt:Date.now()};
      if(target.wantDetail){
       const extImg=extBucket.detailByConfigId.get(target.configId);
       if(!extImg){
        return transitionLinkState(link,{type:'block',reasons:[`配置「${target.name||target.configId}」在所选正式图文件夹中缺少配置图，已跳过保护`]});
       }
       const ext=extImg.mime==='image/jpeg'?'.jpg':'.png';
       const fileName=`detail_slot${target.position}_${safeToken(target.configId)}${ext}`;
       const staged=await invoke({
        action:'replace-stage-external-asset',
        shopId:link.shopId,
        workbenchProductId:link.workbenchProductId,
        jobId:stageJobId,
        selectionId:curExt.selectionId||curExt.folderToken,
        ...(extImg.assetId?{assetId:extImg.assetId}:{}),
        folderToken:curExt.folderToken,
        relPath:extImg.relPath,
        fileName,
        expectedSha256:extImg.sha256
       });
       detailOps.push({
        configId:target.configId,name:target.name,position:target.position,targetIndex:target.position-1,
        expectedOldDetailKey:target.expectedOldDetailKey,
        fileName:staged.fileName,sha256:staged.sha256
       });
       prepDone++;
       setLiveProgress(link.shopId,link.workbenchProductId,{
        phase:'prepare',prepareDone:prepDone,prepareTotal:totalPrepareCount,
        message:`正在读取正式图片 ${prepDone}/${totalPrepareCount}…`
       });
      }
      if(target.wantSku){
       const extImg=extBucket.skuByConfigId.get(target.configId);
       if(!extImg){
        return transitionLinkState(link,{type:'block',reasons:[`配置「${target.name||target.configId}」在所选正式图文件夹中缺少 SKU 图，已跳过保护`]});
       }
       const ext=extImg.mime==='image/jpeg'?'.jpg':'.png';
       const fileName=`sku_${target.skuId}_${safeToken(target.configId)}${ext}`;
       const staged=await invoke({
        action:'replace-stage-external-asset',
        shopId:link.shopId,
        workbenchProductId:link.workbenchProductId,
        jobId:stageJobId,
        selectionId:curExt.selectionId||curExt.folderToken,
        ...(extImg.assetId?{assetId:extImg.assetId}:{}),
        folderToken:curExt.folderToken,
        relPath:extImg.relPath,
        fileName,
        expectedSha256:extImg.sha256
       });
       skuOps.push({
        configId:target.configId,name:target.name,skuId:target.skuId,
        fileName:staged.fileName,sha256:staged.sha256
       });
       prepDone++;
       setLiveProgress(link.shopId,link.workbenchProductId,{
        phase:'prepare',prepareDone:prepDone,prepareTotal:totalPrepareCount,
        message:`正在读取正式图片 ${prepDone}/${totalPrepareCount}…`
       });
      }
     }
    }else{
     // 离线按已保存配置与加购方案预渲染 PNG 并做尺寸/体积/SHA-256 校验
     const rendered=await renderReplaceAssets({
      shopId:link.shopId,
      workbenchProductId:link.workbenchProductId,
      targets:link.targets,
      skuMode:link.skuMode||'saved',batchId:job.batchId
     });
     if(!stillActive())return link;
     // 批量关联执行前先整链重验两种图，不能先暂存半套再检查另一种。
     if(job.batchId)verifyBatchAssets(link,rendered,job.batchId,link.batchProof||[]);
     if(paused)return {...link,status:LINK_STATES.queued,updatedAt:Date.now()};
     let prepDone=0;
     for(const target of link.targets){
      if(target.wantDetail){
       const asset=rendered.get('detail:'+target.configId);
       const v=validateRenderedAsset(asset);
       if(!v.ok)return transitionLinkState(link,{type:'block',reasons:[`配置「${target.name||target.configId}」配置图不合格：${v.errors.join('；')}`]});
       const staged=await invoke({
        action:'replace-stage-asset',
        shopId:link.shopId,
        workbenchProductId:link.workbenchProductId,
        jobId:stageJobId,
        fileName:asset.fileName,
        sha256:asset.sha256,
        base64:asset.base64
       });
       detailOps.push({
        configId:target.configId,name:target.name,position:target.position,targetIndex:target.position-1,
        expectedOldDetailKey:target.expectedOldDetailKey,
        fileName:staged.fileName,sha256:staged.sha256
       });
       prepDone++;
       setLiveProgress(link.shopId,link.workbenchProductId,{
        phase:'prepare',prepareDone:prepDone,prepareTotal:totalPrepareCount,
        message:`正在准备图片 ${prepDone}/${totalPrepareCount}…`
       });
      }
      if(target.wantSku){
       const asset=rendered.get('sku:'+target.configId);
       const v=validateRenderedAsset(asset);
       if(!v.ok)return transitionLinkState(link,{type:'block',reasons:[`配置「${target.name||target.configId}」SKU 图不合格：${v.errors.join('；')}`]});
       const staged=await invoke({
        action:'replace-stage-asset',
        shopId:link.shopId,
        workbenchProductId:link.workbenchProductId,
        jobId:stageJobId,
        fileName:asset.fileName,
        sha256:asset.sha256,
        base64:asset.base64
       });
       skuOps.push({
        configId:target.configId,name:target.name,skuId:target.skuId,
        fileName:staged.fileName,sha256:staged.sha256
       });
       prepDone++;
       setLiveProgress(link.shopId,link.workbenchProductId,{
        phase:'prepare',prepareDone:prepDone,prepareTotal:totalPrepareCount,
        message:`正在准备图片 ${prepDone}/${totalPrepareCount}…`
       });
      }
     }
    }

    // 渲染与暂存期间若用户点了暂停或已切店，立刻止步并复原为 queued（支持后续「继续换图」），不再拉起抖店窗口
    if(!stillActive())return link;
    if(paused)return {...link,status:LINK_STATES.queued,updatedAt:Date.now()};

    // 节点 2：首次写入抖店前再次实时版本冻结校验
    if(curExt){
     if(readSavedRecord){
      const latestRec2=await readSavedRecord(link).catch(()=>null);
      const latestVer2=latestRec2?computeRecordVersion(latestRec2):'';
      if(!latestVer2||latestVer2!==link.recordVersion){
       return transitionLinkState(link,{type:'block',reasons:['本地详情图定位在准备期间已变更，已中止写入']});
      }
     }
    }
    {
     // 外部文件夹也要复查当前配置和图位，文件摘要无法代替绑定校验。
     const live2=readLiveSnapshot?await readLiveSnapshot(link):null;
     const check2=verifyFrozenLinkPlan(link,live2,'before-first-write');
     if(!check2.ok)return transitionLinkState(link,{type:'block',reasons:[check2.reason]});
    }

    link=transitionLinkState(link,{type:'start-replace'});
    job.links[idx]=link;await st.saveJob(job);if(stillActive())renderJob();

    // 调起 DoudianLab 模式 A 可见接管：自动检查+逐张换图+终审+暴露窗口前先落盘防丢凭证，再由主人人工点「发布商品」
    const expectedSkuIds=[...new Set((link.frozenBasis?.configOrder??link.allTargets??link.targets).map(t=>t.skuId).filter(Boolean))];
    activeTakeoverKey=progressKey(link.shopId,link.workbenchProductId);
    activeTakeoverJobId=stageJobId;
    setLiveProgress(link.shopId,link.workbenchProductId,{
     phase:'opening',
     detailDone:0,
     detailTotal:detailOps.length,
     skuDone:0,
     skuTotal:skuOps.length,
     message:'正在打开抖店编辑页并核对现状…'
    });
    let res=null;
    try{
     res=await invoke({
      action:'replace-takeover',
      shopId:link.shopId,
      workbenchProductId:link.workbenchProductId,
      doudianProductId:link.doudianProductId,
      expectedSpu:link.expectedSpu||'',
      linkedOriginalSpu:link.linkedOriginalSpu||'',
      recordVersion:link.recordVersion||'',
      frozenDigest:link.frozenDigest||'',
      expectedSkuIds,
      jobId:stageJobId,
      expectedDetailKeys:link.frozenBasis?.recordDetailKeys||[],
      detailOps,
      skuOps,
      submitMode:'manual-takeover',
      autoPublish:Boolean(autoPublishEnabled&&isLiveMode()&&(!curExt||activeRunExternalSnapshot?.autoPublishAllowedByProduct?.get(link.workbenchProductId)===true))
     });
    }catch(err){
     // 若读取器崩溃或通道断开，严格区分「读取防重记录失败」与「确实未落盘」；读失败立即暂停并锁定保护
     let diskIntents=null;
     let readIntentsErr=null;
     try{
      diskIntents=await invoke({action:'replace-read-intents',shopId:link.shopId});
      if(!diskIntents||!Array.isArray(diskIntents.intents))readIntentsErr=Error('防重记录格式无效');
     }catch(e){
      readIntentsErr=e;
     }
     if(readIntentsErr){
      paused=true;
      job.paused=true;
      const lockedLink=link.commitIntent?link:recordCommitIntent(link,{
       operationId:stageJobId,
       beforeDetailKeys:link.frozenBasis?.recordDetailKeys||[],
       afterDetailKeys:[],
       detailReplaced:[],
       skuReplaced:[],
       expectedSkuIds,
       expectedSkus:[]
      });
      const unk=transitionLinkState(lockedLink,{
       type:'submit-unknown',
       reason:'连接异常且读取防重记录失败，已锁定保护并暂停队列，请先点击「核验发布状态（不重传）」确认线上状态'
      });
      job.links[idx]=unk;job.updatedAt=Date.now();await st.saveJob(job);
      toast?.('连接异常且读取防重记录失败，已锁定保护并暂停队列');
      return unk;
     }
     const hit=diskIntents.intents.find(x=>x?.jobId===stageJobId);
     if(hit){
      link=transitionLinkState(link,{type:'ready-for-takeover',detailDone:!link.wantDetail||(hit.detailReplaced?.length===detailOps.length),skuDone:!link.wantSku||(hit.skuReplaced?.length===skuOps.length),receipt:hit});
      link=recordCommitIntent(link,{
       operationId:hit.jobId||stageJobId,
       exposedAt:hit.exposedAt,
       beforeDetailKeys:hit.beforeDetailKeys||[],
       afterDetailKeys:hit.afterDetailKeys||[],
       detailReplaced:hit.detailReplaced||[],
       skuReplaced:hit.skuReplaced||[],
       expectedSkuIds:hit.expectedSkuIds||expectedSkuIds,
       expectedSkus:hit.expectedSkus||[]
      });
      const unk=transitionLinkState(link,{type:'submit-unknown',reason:'抖店发布窗口已断开，请点击「核验发布状态（不重传）」确认结果：'+(err?.message||String(err))});
      job.links[idx]=unk;job.updatedAt=Date.now();await st.saveJob(job);
      return unk;
     }
     throw err;
    }

    if(res?.errorCode==='NOT_LOGGED_IN'){
     paused=true;
     job.paused=true;
     toast?.(res.error||'抖店登录已失效或店铺不符，已暂停队列');
     return transitionLinkState(link,{type:'fail',reason:res.error||'抖店未登录或需要安全验证，请登录后重试'});
    }
    if(res?.status==='blocked'){
     const rawBlockers=res.blockers?.length?res.blockers:[res.error||'页面未通过换前检查，已跳过'];
     if(rawBlockers.some(b=>/店铺不符/.test(String(b)))){
      paused=true;
      job.paused=true;
      toast?.('当前登录店铺与工作台不符，已暂停队列');
      return {...transitionLinkState(link,{type:'block',reasons:rawBlockers}),inPlaceRefreshCandidate:null};
     }
     if(res.driftCandidate?.liveDetailItems&&readSavedRecord){
      const latestSaved=await readSavedRecord(link).catch(()=>null);
      const drift=classifyDetailBaselineDrift(
       latestSaved,
       res.driftCandidate.liveDetailItems,
       (link.targets||[]).map(t=>t.position)
      );
      if(drift.canInPlaceRefresh&&saveDetailMapRecord){
       if(autoRefreshInPlaceDrift&&!autoRefreshAttempted){
        const refreshRes=await performInPlaceRefresh(job,idx,link,{liveDetailItems:res.driftCandidate.liveDetailItems,drift});
        if(!stillActive())return link;
        if(!refreshRes.ok){
         return refreshRes.failedLink||{
          ...transitionLinkState(link,{type:'block',reasons:[refreshRes.reason]}),
          blockers:[refreshRes.reason],
          inPlaceRefreshCandidate:null
         };
        }
        const autoNote=`已同步当前定位（${formatChangedSlots(refreshRes.recheck.changedConfigSlots)}），待换图核验`;
        link={...refreshRes.updatedLink,autoRefreshNote:autoNote,status:LINK_STATES.preflight};
        job.links[idx]=link;job.updatedAt=Date.now();await st.saveJob(job);
        if(stillActive())renderJob();
        if(paused)return {...link,status:LINK_STATES.queued,updatedAt:Date.now()};
        continue;
       }
       return {
        ...transitionLinkState(link,{type:'block',reasons:[drift.summary]}),
        blockers:[drift.summary],
        inPlaceRefreshCandidate:{liveDetailItems:res.driftCandidate.liveDetailItems,drift}
       };
      }
      const hardReasons=drift.reason?[drift.reason]:rawBlockers;
      return {
       ...transitionLinkState(link,{type:'block',reasons:hardReasons}),
       blockers:hardReasons,
       inPlaceRefreshCandidate:null,
       // 保留本次已抓取到的完整线上详情图，供「一键重新定位」0 秒直开审核
       liveDriftSnapshot:{source:'preflight',capturedAt:Date.now(),liveDetailItems:res.driftCandidate.liveDetailItems}
      };
     }
     return {...transitionLinkState(link,{type:'block',reasons:rawBlockers}),inPlaceRefreshCandidate:null,liveDriftSnapshot:null};
    }
    // 全量同图秒跳过：线上已是最新图，无需重复上传发布，也绝不建立未知锁定或二次对账，直接标已完成并推进下一条
    const isAlreadyUpToDate=Boolean(
     res&&(
      res.outcome==='already_up_to_date'||
      res.status==='already_up_to_date'||
      res.noChange===true||
      res.alreadySameOnly===true
     )
    );
    if(isAlreadyUpToDate){
     const sameStats=summarizeSameImageStats(res,detailOps.length,skuOps.length,true);
     link=transitionLinkState(link,{type:'replace-progress',detailDone:Boolean(link.wantDetail),skuDone:Boolean(link.wantSku)});
     link={
      ...transitionLinkState(link,{
       type:'verify-committed',
       receipt:{
        verifiedAt:Date.now(),
        mode:runMode,
        alreadyUpToDate:true,
        noChange:true,
        alreadySameDetailCount:sameStats.sameDetail,
        alreadySameSkuCount:sameStats.sameSku,
        replacedDetailCount:0,
        replacedSkuCount:0
       }
      }),
      blockers:[],
      commitIntent:null,
      autoRefreshNote:'',
      salesReadyForManualSync:false
     };
     job.links[idx]=link;job.updatedAt=Date.now();await st.saveJob(job);
     return link;
    }
    // 未暴露发布窗口（离屏预检/上传/终审/关闭）绝不进入 unknown_outcome，直接按未暴露失败收尾
    if(!res?.exposedToUser){
     return transitionLinkState(link,{type:'fail',reason:res?.error||'换图在打开发布页前已中止'});
    }

    // 一旦已暴露可见发布窗口，无论点击发布、放弃还是关闭，一律落盘 commitIntent 并先走只读对账，绝不盲判未发布
    const sameStats=summarizeSameImageStats(res,detailOps.length,skuOps.length,false);
    const detailDone=!link.wantDetail||(sameStats.coveredDetail===detailOps.length);
    const skuDone=!link.wantSku||(sameStats.coveredSku===skuOps.length);
    link=transitionLinkState(link,{
     type:'ready-for-takeover',
     detailDone,
     skuDone,
     receipt:{
      ...res,
      alreadySameDetailCount:sameStats.sameDetail,
      alreadySameSkuCount:sameStats.sameSku,
      replacedDetailCount:sameStats.replacedDetail,
      replacedSkuCount:sameStats.replacedSku
     }
    });
    if(link.status===LINK_STATES.partialKinds){
     job.links[idx]=link;job.updatedAt=Date.now();await st.saveJob(job);
     return link;
    }

    link=recordCommitIntent(link,{
     operationId:stageJobId,
     beforeDetailKeys:res.beforeDetailKeys||link.frozenBasis?.recordDetailKeys||[],
     afterDetailKeys:res.afterDetailKeys||[],
     detailReplaced:res.detailReplaced||[],
     skuReplaced:res.skuReplaced||[],
     alreadySameDetailCount:sameStats.sameDetail,
     alreadySameSkuCount:sameStats.sameSku,
     replacedDetailCount:sameStats.replacedDetail,
     replacedSkuCount:sameStats.replacedSku,
     expectedSkuIds:res.expectedSkuIds||expectedSkuIds,
     expectedSkus:res.expectedSkus||[]
    });
    job.links[idx]=link;job.updatedAt=Date.now();await st.saveJob(job);

    if(res?.status==='submitted_by_user'||res?.status==='closed_by_user'||res?.status==='cancelled_by_user'){
     return await runReconcileAndCasUpdate(job,idx);
    }
    if(res?.status==='unknown_outcome'){
     const unk=transitionLinkState(link,{type:'submit-unknown',reason:'抖店发布窗口已关闭，无法确认是否已发布，请点击「核验发布状态（不重传）」'});
     job.links[idx]=unk;job.updatedAt=Date.now();await st.saveJob(job);
     return unk;
    }
    const fallbackUnk=transitionLinkState(link,{type:'submit-unknown',reason:'未能确认发布状态，请点击「核验发布状态（不重传）」重试'});
    job.links[idx]=fallbackUnk;job.updatedAt=Date.now();await st.saveJob(job);
    return fallbackUnk;
   }finally{
    activeTakeoverKey=null;
    activeTakeoverJobId=null;
    clearLiveProgress(link.shopId,link.workbenchProductId);
    invoke?.({action:'replace-cleanup-staging',shopId:link.shopId,jobId:stageJobId}).catch(()=>{});
   }
  }
  return job.links[idx];
 }

 async function executeQueue({onlyIndex=null,onlyIndices=null}={}){
  const job=currentJob;
  if(running||exportingManual||!job)return;
  const onlyIndexSet=Array.isArray(onlyIndices)&&onlyIndices.length
   ? new Set(onlyIndices)
   : (onlyIndex!==null&&onlyIndex!==undefined?new Set([onlyIndex]):null);
  const isExternalJob=job.source===TASK_SOURCES.externalFolder;
  const curExt=isExternalJob?activeExternalFolderFor(job.shopId,job.jobId):null;
  if(isExternalJob){
   if(!curExt||curExt.totals.links===0){
    toast?.('所选导出文件夹暂无可执行商品，请重新选择文件夹');
    return;
   }
   if(curExt.requiresScopeConfirm&&!externalScopeConfirmed){
    toast?.('请先勾选确认外部图片命中范围后再开始换图');
    return;
   }
   // 绑定本次运行任务 ID 与干净的目录元信息，确保文件夹换图与自选换图一样自动落盘记录。
   curExt.boundJobId=job.jobId;
   job.folderName=curExt.folderName||job.folderName||'';
   job.folderPath=curExt.folderPath||job.folderPath||'';
   if(!job.title||job.title==='正式图文件夹换图'){
    job.title=job.folderName?`文件夹 · ${job.folderName}`:'文件夹换图';
   }
   const extRunPolicy=getExternalAutoPublishPolicy(curExt,job);
   // 启动时冻结外部来源快照与每条链接的独立自动发布许可，执行期间不受外部界面重置或切目录污染
   activeRunExternalSnapshot={
    shopId:curExt.shopId,
    selectionId:curExt.selectionId||curExt.folderToken,
    folderToken:curExt.folderToken,
    folderName:curExt.folderName,
    autoPublishAllowedByProduct:new Map(extRunPolicy.perLinkAllowed),
    matchedByProduct:new Map([...curExt.matchedByProduct.entries()].map(([k,v])=>[k,{
     ...v,
     detailByConfigId:new Map(v.detailByConfigId),
     skuByConfigId:new Map(v.skuByConfigId)
    }]))
   };
  }else{
   activeRunExternalSnapshot=null;
  }
  const moreMenu=dialog?.querySelector('#ddr-more-menu');
  if(moreMenu)moreMenu.open=false;
  const epoch=++runEpoch;
  const st=activeStore(job.shopId);
  floatingDismissedSig='';
  floatingNoticeSentSig='';
  running=true;paused=false;job.paused=false;
  // 文件夹换图与自选/内置商品换图统一自动落盘写入本店换图记录。
  if(!isDemoMode()&&job.links.length){
   job.updatedAt=Date.now();
   await st.saveJob(job);
   syncRecentTasksInMemory(job);
  }
  renderJob();
  const stillActive=()=>currentJob===job&&runEpoch===epoch&&shop()?.id===job.shopId;
  try{
   for(let i=0;i<job.links.length;i++){
    if(onlyIndexSet&&!onlyIndexSet.has(i))continue;
    if(paused||!stillActive())break;
    let link=job.links[i];
    if(link.status!==LINK_STATES.queued)continue;
    link=transitionLinkState(link,{type:'start-preflight'});
    job.links[i]=link;
    await st.saveJob(job);
    syncRecentTasksInMemory(job);
    if(stillActive())renderJob();
    if(!stillActive())break;

    if(isDemoMode()){
     try{link=await executeSandboxDemoLink(job,i,stillActive);}
     catch(e){link=transitionLinkState(job.links[i],{type:'fail',reason:e?.message||String(e)});}
    }else if(runner?.runLink){
     link=await runner.runLink(link);
    }else if(runMode==='phase2-grayscale'){
     try{link=await executeGrayscaleLink(job,i,stillActive);}
     catch(e){link=transitionLinkState(job.links[i],{type:'fail',reason:e?.message||String(e)});}
    }else{
     const liveBeforeRender=readLiveSnapshot?await readLiveSnapshot(link):null;
     const check1=verifyFrozenLinkPlan(link,liveBeforeRender,'before-render');
     if(!check1.ok){
      link=transitionLinkState(link,{type:'block',reasons:[check1.reason]});
     }else{
      link=transitionLinkState(link,{type:'start-replace'});
      job.links[i]=link;await st.saveJob(job);syncRecentTasksInMemory(job);if(stillActive())renderJob();
      if(!stillActive())break;
      const liveBeforeWrite=readLiveSnapshot?await readLiveSnapshot(link):null;
      const check2=verifyFrozenLinkPlan(link,liveBeforeWrite,'before-first-write');
      if(!check2.ok){
       link=transitionLinkState(link,{type:'block',reasons:[check2.reason]});
      }else{
       link=transitionLinkState(link,{type:'ready-for-takeover',detailDone:link.wantDetail,skuDone:link.wantSku,receipt:{mode:'offline-mock'}});
      }
     }
    }
    if(!stillActive())break;
    job.links[i]=link;
    job.updatedAt=Date.now();
    await st.saveJob(job);
    syncRecentTasksInMemory(job);
    renderJob();
   }
  }finally{
   stopProgressBridge();
   liveProgressByKey.clear();
   if(runEpoch===epoch){
    if(paused&&job){
     job.paused=true;
     await st.saveJob(job).catch(()=>{});
     syncRecentTasksInMemory(job);
    }
    activeRunExternalSnapshot=null;
    running=false;paused=false;
   }
   if(currentJob===job){
    renderJob();
    if(!dialog?.open&&backgrounded){
     const state=summarizeFloatingState();
     if(state&&state.sig!==floatingNoticeSentSig){
      floatingNoticeSentSig=state.sig;
      if(state.kind==='done')toast?.(state.title);
      else if(state.kind==='attention')toast?.(`${state.title}，请点击右下角浮条立即查看`);
     }
    }
   }
  }
 }

 async function openDialog({productsList=[],selectedProductIds=[],candidates=null,fullConfigs=null,dirtyDraftIds=null,batchOptions=null}){
  if(running||exportingManual){
   reopenDialog();
   return {job:currentJob,restored:true};
  }
  if(hasBackgroundResult()&&!selectedProductIds?.length&&!batchOptions&&shop()?.id===currentJob?.shopId){
   reopenDialog();
   return {job:currentJob,restored:true};
  }
  backgrounded=false;
  floatingDismissedSig='';
  if(floatingHost)floatingHost.hidden=true;
  const dlg=ensureDialog();
  syncFloatingTheme();
  const s=shop();
  if(!s)return;
  resetAutoRefreshToggle();
  resetAutoPublishToggle();
  activeExceptionFilter='all';
  activeStatusTab='all';
  activeMainView='current';
  historyStatusFilter='all';
  historySearchQuery='';
  expandedHistoryIds.clear();
  pendingExternalRetryContext=null;
  leftCollapsed=false;
  leftSearchQuery='';
  expandedRows.clear();
  selectedRelocateKeys.clear();
  elapsedSecByKey.clear();
  lockedShopId=s.id;
  const normalizeChangedByProduct=raw=>{
   if(!raw||typeof raw!=='object')return null;
   const out={};
   for(const [pid,list] of Object.entries(raw)){
    const key=String(pid||'').trim();
    if(!key||!Array.isArray(list))continue;
    out[key]=[...new Set(list.map(x=>String(x||'').trim()).filter(Boolean))];
   }
   return out;
  };
  const linkedId=batchOptions?.linkedJobId;
  activeBatchContext=!linkedId&&batchOptions&&typeof batchOptions==='object'?{
   exportScope:batchOptions.exportScope==='changed'?'changed':'all',
   changedConfigIds:Array.isArray(batchOptions.changedConfigIds)?[...new Set(batchOptions.changedConfigIds.filter(Boolean))]:[],
   changedConfigIdsByProduct:normalizeChangedByProduct(batchOptions.changedConfigIdsByProduct),
   imageKind:['both','long','square'].includes(batchOptions.imageKind)?batchOptions.imageKind:'both',
   skuMode:['saved','dedicated','padded'].includes(batchOptions.skuMode)?batchOptions.skuMode:'saved',
   autoGenerated:Boolean(batchOptions.autoGenerated),
   source:typeof batchOptions.source==='string'?batchOptions.source:'',
   taskTitle:typeof batchOptions.taskTitle==='string'?batchOptions.taskTitle.trim():''
  }:null;
  if(activeBatchContext){
   const wantDetailCb=dlg.querySelector('#ddr-want-detail');
   const wantSkuCb=dlg.querySelector('#ddr-want-sku');
   if(wantDetailCb)wantDetailCb.checked=activeBatchContext.imageKind!=='square';
   if(wantSkuCb)wantSkuCb.checked=activeBatchContext.imageKind!=='long';
   for(const pid of selectedProductIds)selectedConfigsByLink.delete(linkSelectKey(s.id,pid));
  }
  const savedCandidates=candidates??(await loadPendingCandidates(s.id));
  const byId=new Map(productsList.map(p=>[p.workbenchProductId,p]));
  latestProductsById=byId;
  const st=getStore(s.id);

  // 先读取本店完整记录用于锁恢复，再投影最近五条。
  let savedJobs=[];
  try{
   await st.sweep?.().catch(err=>console.warn('换图历史稍后重试清理',err));
   savedJobs=(await st.listJobs(s.id)||[]).map(j=>normalizeStoredTask(j,s.id)).filter(Boolean);
  }catch{
   throw Error('无法核对本店历史任务和发布锁，请重新打开换图任务');
  }
  if(shop()?.id!==s.id)return;
  refreshTaskLists(savedJobs);

  // 按最新更新时间优先恢复同店未收敛的锁死态链接（unknown_outcome / reconcile_only / under_review 等），已在新任务收敛的链接不被旧记录复活。
  const persistedLocked=new Map();
  const lockCandidates=[];
  for(const key of await st.settled?.()||[])settledIntents.add(key);
  const collectLocked=job=>{
   if(!job||job.mode==='sandbox-demo'||job.shopId!==s.id)return;
   for(const l of job.links||[]){
    const key=intentKey(s.id,l.workbenchProductId,l.commitIntent?.operationId);
    if(key&&l.status===LINK_STATES.committed)settledIntents.add(key);
    if(isLockedLink(l))lockCandidates.push(l);
   }
  };
  collectLocked(currentJob);
  for(const sj of [...savedJobs].sort((a,b)=>(b?.updatedAt||0)-(a?.updatedAt||0)))collectLocked(sj);
  const diskIntents=[];
  const diskOnlyLocked=new Map();
  if(invoke){
   try{
    const diskRes=await invoke({action:'replace-read-intents',shopId:s.id});
    for(const di of diskRes?.intents||[]){
     const pid=String(di?.workbenchProductId||'').trim();
     if(!pid||di.shopId&&di.shopId!==s.id)continue;
     const prod=byId.get(pid);
     const rec=prod?.record||null;
     const recovered={
      shopId:s.id,
      shop:di.shop||s.name,
      workbenchProductId:pid,
      productName:prod?.name||pid,
      doudianProductId:di.doudianProductId||rec?.productId||'',
      expectedSpu:di.expectedSpu||'',
      linkedOriginalSpu:di.linkedOriginalSpu||'',
      wantDetail:Boolean(di.wantDetail),
      wantSku:Boolean(di.wantSku),
      detailDone:Boolean(di.wantDetail),
      skuDone:Boolean(di.wantSku),
      status:LINK_STATES.unknownOutcome,
      blockers:['上次关闭前曾打开发布页，请先点击「核验发布状态（不重传）」确认发布状态'],
      warnings:[],
      skippedItems:[],
      operationIds:[di.jobId].filter(Boolean),
      salesFreezeIds:[],
      // 严禁按当前最新 prod.record 重算 recordVersion（会绕过 CAS 静默覆盖崩溃后人工重定位）；必须原样使用崩溃前冻结的 recordVersion
      recordVersion:String(di.recordVersion||''),
      frozenDigest:String(di.frozenDigest||''),
      targets:[],
      commitIntent:{
       operationId:di.jobId||'',
       exposedAt:di.exposedAt||null,
       shop:di.shop||s.name,
       doudianProductId:di.doudianProductId||'',
       beforeDetailKeys:di.beforeDetailKeys||[],
       afterDetailKeys:di.afterDetailKeys||[],
       detailReplaced:di.detailReplaced||[],
       skuReplaced:di.skuReplaced||[],
       expectedSkuIds:di.expectedSkuIds||[],
       expectedSkus:di.expectedSkus||[]
      },
      receipt:di,
      salesReadyForManualSync:false,
      updatedAt:Date.now()
     };
     diskIntents.push(recovered);
    }
   }catch{}
  }
  // 解锁后重新从全部候选选出仍有效的操作，不能让另一个编号被同链接遮蔽。
  const currentLockedMap=()=>{
   persistedLocked.clear();diskOnlyLocked.clear();
   const live=currentJob?.shopId===s.id&&currentJob.mode!=='sandbox-demo'?currentJob.links:[];
   for(const l of live||[]){
    const key=intentKey(s.id,l.workbenchProductId,l.commitIntent?.operationId);
    if(key&&l.status===LINK_STATES.committed)settledIntents.add(key);
   }
   for(const l of [...live||[],...lockCandidates,...diskIntents]){
    const pid=l.workbenchProductId;
    if(!pid||persistedLocked.has(pid)||!isLockedLink(resolvedLink(l,s.id,settledIntents)))continue;
    persistedLocked.set(pid,l);
    if(diskIntents.includes(l))diskOnlyLocked.set(pid,l);
   }
   return new Map(persistedLocked);
  };
  currentLockedMap();
  const taskLockedMap=()=>{
   currentLockedMap();
   if(isDemoMode())return new Map();
   if(!isDraftNewTask&&currentJob&&currentJob.mode!=='sandbox-demo'){
    const map=new Map(persistedLocked);
    for(const l of currentJob.links||[]){
     if(isLockedLink(l))map.set(l.workbenchProductId,l);
    }
    for(const [pid,l] of diskOnlyLocked.entries()){
     if(!map.has(pid))map.set(pid,l);
    }
    return map;
   }
   return currentLockedMap();
  };

  // 具备真机能力（invoke + renderReplaceAssets）或存在未收敛锁死项带 commitIntent 时默认直接进入正式批量换图；仅无真机能力的离线单测回退只检查模式
  const hasLockedIntent=[...persistedLocked.values()].some(l=>l.commitIntent);
  runMode=(hasLockedIntent||hasLiveCapability())?'phase2-grayscale':'offline-mock';
  const moreMenu=dlg.querySelector('#ddr-more-menu');
  if(moreMenu)moreMenu.open=false;
  const realMappedProducts=productsList.filter(p=>p&&p.record);
  const realSelectedIds=new Set([
   ...persistedLocked.keys(),
   ...(selectedProductIds.length
    ? selectedProductIds
    : savedCandidates.length
     ? savedCandidates.map(c=>c.workbenchProductId)
     : [])
  ]);
  const demoSelectedIds=new Set(['demo-wb-1','demo-wb-2','demo-wb-3','demo-wb-4']);
  const ensureSandbox=()=>{
   if(!sandboxState||sandboxState.shopId!==s.id)sandboxState=createSandboxDemoState(s);
   return sandboxState;
  };
  const activeMappedProducts=()=>isDemoMode()?ensureSandbox().products:realMappedProducts;
  const activeSelectionSet=()=>isDemoMode()?demoSelectedIds:realSelectedIds;
  const linkPicker=dlg.querySelector('#ddr-link-picker');
  const scrollToRightRow=pid=>{
   if(!pid||!dlg)return;
   let row=[...dlg.querySelectorAll('#ddr-list > li.dd-replace-row')].find(li=>li.dataset.pid===pid);
   if(!row&&(activeStatusTab!=='all'||activeExceptionFilter!=='all')){
    activeStatusTab='all';
    activeExceptionFilter='all';
    renderJob();
    row=[...dlg.querySelectorAll('#ddr-list > li.dd-replace-row')].find(li=>li.dataset.pid===pid);
   }
   if(!row)return;
   row.scrollIntoView({block:'nearest',behavior:'smooth'});
   row.classList.add('is-jump-flash');
   setTimeout(()=>row.classList.remove('is-jump-flash'),750);
  };
  const renderLinkPicker=()=>{
   if(!linkPicker)return;
   const mappedProducts=activeMappedProducts();
   const activeSelectedIds=activeSelectionSet();
   const lockedNow=isDemoMode()?new Map():taskLockedMap();
   const unmappedSelectedIds=isDemoMode()
    ? []
    : [...activeSelectedIds].filter(pid=>{
       const prod=byId.get(pid);
       return prod&&!prod.record&&!lockedNow.has(pid);
      });
   if(!mappedProducts.length&&!unmappedSelectedIds.length){
    linkPicker.hidden=true;
    linkPicker.replaceChildren();
    syncLeftCollapseUi();
    return;
   }
   linkPicker.hidden=false;

   // 保留左侧搜索框 DOM 实例，避免输入过滤时丢失焦点
   let headBox=linkPicker.querySelector('.dd-replace-left-head');
   let listBox=linkPicker.querySelector('.dd-replace-left-list');
   let searchInput=linkPicker.querySelector('#ddr-left-search');
   if(!headBox||!listBox||!searchInput){
    headBox=el('div','dd-replace-left-head');
    const topRow=el('div','dd-replace-link-picker-head');
    topRow.append(
     el('div','dd-replace-link-picker-title'),
     el('div','dd-replace-left-btns')
    );
    const searchWrap=el('div','dd-replace-left-search-wrap');
    searchInput=document.createElement('input');
    searchInput.type='search';
    searchInput.id='ddr-left-search';
    searchInput.className='dd-replace-left-search';
    searchInput.placeholder='搜索商品或抖店 ID…';
    searchInput.setAttribute('aria-label','搜索已定位商品或抖店 ID');
    searchInput.oninput=()=>{
     leftSearchQuery=searchInput.value;
     renderLeftRowsOnly();
    };
    searchWrap.append(searchInput);
    headBox.append(topRow,searchWrap);
    listBox=el('div','dd-replace-left-list');
    linkPicker.replaceChildren(headBox,listBox);
   }
   if(searchInput.value!==leftSearchQuery)searchInput.value=leftSearchQuery;

   const selectedMappedCount=mappedProducts.filter(mp=>lockedNow.has(mp.workbenchProductId)||activeSelectedIds.has(mp.workbenchProductId)).length;
   const titleEl=headBox.querySelector('.dd-replace-link-picker-title');
   const pickerLabel=isDemoMode()?'演示商品':(!isDraftNewTask&&activeTaskId?'本任务商品':'已定位商品');
   titleEl.replaceChildren(
    document.createTextNode(`${pickerLabel}（已选 ${selectedMappedCount}/${mappedProducts.length}）`),
    ...(unmappedSelectedIds.length?[el('span','dd-replace-left-subnote',`另有 ${unmappedSelectedIds.length} 条未定位商品已列入待人工处理`)]:[])
   );

   const btnsBox=headBox.querySelector('.dd-replace-left-btns');
   const selectAllBtn=el('button','dd-replace-mini-btn',isDemoMode()?'全选':'全选已定位');
   selectAllBtn.type='button';
   const allSelected=selectedMappedCount===mappedProducts.length;
   selectAllBtn.dataset.baseDisabled=allSelected?'1':'0';
   selectAllBtn.disabled=running||exportingManual||allSelected;
   selectAllBtn.onclick=()=>{
    if(running||exportingManual)return;
    for(const mp of mappedProducts)activeSelectedIds.add(mp.workbenchProductId);
    rebuild();
   };
   const clearAllBtn=el('button','dd-replace-mini-btn','取消全选');
   clearAllBtn.type='button';
   const hasRemovable=[...activeSelectedIds].some(pid=>!lockedNow.has(pid));
   clearAllBtn.dataset.baseDisabled=hasRemovable?'0':'1';
   clearAllBtn.disabled=running||exportingManual||!hasRemovable;
   clearAllBtn.onclick=()=>{
    if(running||exportingManual)return;
    const keepLocked=isDemoMode()?new Map():taskLockedMap();
    activeSelectedIds.clear();
    for(const pid of keepLocked.keys())activeSelectedIds.add(pid);
    leftSearchQuery='';
    if(searchInput)searchInput.value='';
    rebuild();
   };
   btnsBox.replaceChildren(selectAllBtn,clearAllBtn);

   function renderLeftRowsOnly(){
    const q=String(leftSearchQuery||'').trim().toLowerCase();
    const filtered=q
     ? mappedProducts.filter(mp=>{
        const hay=[
         mp.name||'',
         mp.doudianProductId||'',
         mp.spu||'',
         mp.record?.doudianProductId||'',
         mp.workbenchProductId||''
        ].join(' ').toLowerCase();
        return hay.includes(q);
       })
     : mappedProducts;
    if(!filtered.length){
     listBox.replaceChildren(el('div','dd-replace-left-empty','未找到匹配商品'));
     return;
    }
    const jobByPid=new Map((currentJob?.links||[]).map(l=>[l.workbenchProductId,l]));
    const rows=filtered.map(mp=>{
     const pid=mp.workbenchProductId;
     const isLocked=lockedNow.has(pid);
     const isChecked=isLocked||activeSelectedIds.has(pid);
     const jobLink=jobByPid.get(pid)||null;
     const isRowRunning=Boolean(jobLink&&isRunningStatus(jobLink.status));
     const row=el('div','dd-replace-left-row'+(isChecked?' is-selected':'')+(isRowRunning?' is-running':'')+(isLocked?' is-locked':''));
     row.dataset.pid=pid;

     const cb=document.createElement('input');
     cb.type='checkbox';
     cb.dataset.pid=pid;
     cb.checked=isChecked;
     cb.disabled=running||exportingManual||isLocked;
     cb.onclick=e=>e.stopPropagation();
     cb.onchange=()=>{
      if(!isDemoMode()&&taskLockedMap().has(pid)){cb.checked=true;return;}
      if(cb.checked)activeSelectedIds.add(pid);
      else activeSelectedIds.delete(pid);
      rebuild();
     };

     const dot=el('span','dd-replace-dot '+(jobLink?statusDotTone(jobLink.status):'is-wait'));
     const doudianId=mp.doudianProductId||mp.record?.doudianProductId||mp.spu||'';
     const nameEl=el('span','dd-replace-left-name',mp.name+(isLocked?'（待确认发布）':''));
     nameEl.title=doudianId?`${mp.name} · 抖店 ID ${doudianId}`:mp.name;
     const cfgCount=jobLink
      ? (jobLink.targets?.length||jobLink.allTargets?.length||0)
      : (mp.configs?.length||0);
     const countEl=el('span','dd-replace-left-count',`${cfgCount}套`);

     row.onclick=()=>{
      if(jobLink)scrollToRightRow(pid);
     };
     row.append(cb,dot,nameEl,countEl);
     return row;
    });
    listBox.replaceChildren(...rows);
   }

   renderLeftRowsOnly();
   syncLeftCollapseUi();
  };
  renderLinkPickerFn=renderLinkPicker;

  const hydrateTaskForView=task=>{
   currentLockedMap();
   const clone=normalizeStoredTask(task,s.id);
   if(!clone)return null;
   clone.links=(clone.links||[]).map(l=>{
    const copy=resolvedLink(structuredClone(l),s.id,settledIntents);
    const locked=persistedLocked.get(copy.workbenchProductId);
    if(locked&&!isLockedLink(copy)&&![LINK_STATES.committed,LINK_STATES.manualDone].includes(copy.status))return structuredClone(locked);
    // 恢复中断的任务仅开放人工核验或显式重试；已有发布意图必须沿原锁只读对账。
    if([LINK_STATES.preflight,LINK_STATES.replacing].includes(copy.status)){
     if(diskOnlyLocked.has(copy.workbenchProductId))return structuredClone(diskOnlyLocked.get(copy.workbenchProductId));
     copy.status=copy.commitIntent?LINK_STATES.unknownOutcome:LINK_STATES.blocked;
     copy.blockers=['上次执行中断，请核实后再处理'];
    }
    if(!Array.isArray(copy.allTargets))copy.allTargets=[...(copy.targets||[])];
    return copy;
   });
   return clone;
  };

  const selectRecentTask=(taskId,explicit=true)=>{
   if(running||exportingManual){
    toast?.('队列执行中，请先暂停再切换任务');
    return;
   }
   const found=[...recentTasks,...recoveryTasks].find(t=>t.jobId===taskId);
   if(!found)return;
   const hydrated=hydrateTaskForView(found);
   if(!hydrated)return;
   // 合并尚未落入该任务的崩溃磁盘锁定防重项
   if(diskOnlyLocked.size){
    const existPids=new Set(hydrated.links.map(l=>l.workbenchProductId));
    for(const [pid,lockedLink] of diskOnlyLocked.entries()){
     if(!existPids.has(pid))hydrated.links.unshift(structuredClone(lockedLink));
    }
   }
   isDraftNewTask=false;
   activeTaskId=hydrated.jobId;
   activeBatchContext=null;
   pendingExternalRetryContext=null;
   if(hydrated.source!==TASK_SOURCES.externalFolder||externalFolder?.boundJobId!==hydrated.jobId){
    invalidateExternalFolder();
   }
   resetAutoRefreshToggle();
   resetAutoPublishToggle();
   activeExceptionFilter='all';
   activeStatusTab='all';
   leftSearchQuery='';
   expandedRows.clear();
   selectedRelocateKeys.clear();
   const wantDetailCb=dlg.querySelector('#ddr-want-detail');
   const wantSkuCb=dlg.querySelector('#ddr-want-sku');
   if(wantDetailCb)wantDetailCb.checked=Boolean(hydrated.wantDetail);
   if(wantSkuCb)wantSkuCb.checked=Boolean(hydrated.wantSku);
   realSelectedIds.clear();
   for(const pid of hydrated.selectedProductIds||[])realSelectedIds.add(pid);
   for(const l of hydrated.links||[])if(l.workbenchProductId)realSelectedIds.add(l.workbenchProductId);
   viewingHistory=explicit;
   currentJob=hydrated;
   renderJob();
  };
  selectRecentTaskFn=selectRecentTask;

  const enterNewTaskDraft=()=>{
   if(running||exportingManual){
    toast?.('队列执行中，请先暂停再切换任务');
    return;
   }
   isDraftNewTask=true;
   activeTaskId=null;
   activeBatchContext=null;
   pendingExternalRetryContext=null;
   invalidateExternalFolder();
   resetAutoRefreshToggle();
   resetAutoPublishToggle();
   activeExceptionFilter='all';
   activeStatusTab='all';
   leftSearchQuery='';
   expandedRows.clear();
   selectedRelocateKeys.clear();
   realSelectedIds.clear();
   rebuild({preserveTaskMeta:false});
  };
  enterNewTaskDraftFn=enterNewTaskDraft;

  const rebuild=({forceNewTask=false,persistNow=false,preserveTaskMeta=true}={})=>{
   if(running||exportingManual)return;
   if(currentJob?.batchId&&!isDraftNewTask&&!forceNewTask&&preserveTaskMeta&&!isDemoMode()){
    // 已核对的范围不可借历史任务重建扩大。手选范围仍可从新建入口发起。
    selectRecentTask(currentJob.jobId,viewingHistory);
    toast?.('本批仅关联已核验的变动配置，如需调整范围请新建任务');
    return;
   }
   const d=dlg.querySelector('#ddr-want-detail').checked;
   const sk=dlg.querySelector('#ddr-want-sku').checked;
   if(isDemoMode()){
    const sb=ensureSandbox();
    latestProductsById=new Map(sb.products.map(p=>[p.workbenchProductId,p]));
    renderLinkPicker();
    const chosenList=[...demoSelectedIds];
    const plans=chosenList.map(pid=>{
     const p=sb.products.find(x=>x.workbenchProductId===pid);
     if(!p)return null;
     const rec=sb.records.get(pid);
     const cfgs=sb.fullConfigs.filter(c=>c.productId===pid);
     const cand={
      shopId:s.id,
      workbenchProductId:pid,
      allConfigs:false,
      configIds:(p.demoTargetNums||[1]).map(n=>`${pid}-cfg-${n}`),
      sources:['sandbox_demo'],
      operationIds:[],
      salesFreezeIds:[]
     };
     return buildFrozenLinkPlan({product:p,fullConfigs:cfgs,savedRecord:rec,candidate:cand,wantDetail:d,wantSku:sk});
    }).filter(Boolean);
    const freshJob=createReplaceJob({shopId:s.id,shop:s.name,mode:'sandbox-demo',submitMode:'manual-takeover',plans,wantDetail:d,wantSku:sk,title:'模拟演示（4 条示例）'});
    freshJob.links.forEach(l=>{l.allTargets=[...l.targets];});
    currentJob=freshJob;
    demoStore.saveJob(currentJob).catch(()=>{});
    renderJob();
    return;
   }
   latestProductsById=byId;
   const curExt=activeExternalFolderFor(s.id);
   const reuseExistingTask=!forceNewTask&&preserveTaskMeta&&!isDraftNewTask&&currentJob&&currentJob.mode!=='sandbox-demo'&&currentJob.shopId===s.id;
   const prevTask=reuseExistingTask?currentJob:null;
   const lockedNow=forceNewTask?currentLockedMap():(reuseExistingTask?taskLockedMap():new Map());
   for(const pid of lockedNow.keys())realSelectedIds.add(pid);

   // 新建草稿模式勾选到已锁死商品时，自动保护不重传
   const allLockedGlobal=currentLockedMap();
   const effectiveLocked=new Map(lockedNow);
   if(!forceNewTask&&!reuseExistingTask){
    for(const pid of realSelectedIds){
     if(allLockedGlobal.has(pid))effectiveLocked.set(pid,allLockedGlobal.get(pid));
    }
   }

   // 编辑已有历史任务时保留已完成或已终态链接，避免增删商品冲掉已发布进度
   const preservedByPid=new Map();
   if(prevTask){
    for(const l of prevTask.links||[]){
     if(!l?.workbenchProductId||!realSelectedIds.has(l.workbenchProductId)||effectiveLocked.has(l.workbenchProductId))continue;
     if(l.status===LINK_STATES.committed)preservedByPid.set(l.workbenchProductId,structuredClone(l));
    }
   }

   const liveConfigs=fullConfigs??(readFullConfigs?readFullConfigs():[]);
   const liveDirty=dirtyDraftIds??(readDirtyDraftIds?readDirtyDraftIds():[]);
   const chosenList=[...realSelectedIds];
   const nonLockedCandidates=chosenList
    .filter(pid=>!effectiveLocked.has(pid)&&!preservedByPid.has(pid))
    .map(pid=>{
     const existing=savedCandidates.find(c=>c.workbenchProductId===pid);
     const prod=byId.get(pid);
     const extBucket=curExt?.matchedByProduct?.get(pid)||null;
     if(curExt&&extBucket){
      return {
       shopId:s.id,
       workbenchProductId:pid,
       allConfigs:false,
       configIds:[...extBucket.matchedConfigIds],
       skuMode:'saved',
       sources:['external_folder'],
       operationIds:[],
       salesFreezeIds:[]
      };
     }
     if(activeBatchContext){
      const prodCfgs=liveConfigs.length
       ? liveConfigs.filter(c=>c&&!c.deletedAt&&c.shopId===s.id&&c.productId===pid)
       : (prod?.configs||[]);
      const prodCfgIdSet=new Set(prodCfgs.map(c=>c.id));
      if(activeBatchContext.exportScope==='changed'){
       const byProduct=activeBatchContext.changedConfigIdsByProduct;
       const expectedIds=byProduct&&Object.hasOwn(byProduct,pid)
        ? [...byProduct[pid]]
        : activeBatchContext.changedConfigIds.filter(id=>prodCfgIdSet.has(id));
       return {
        shopId:s.id,
        workbenchProductId:pid,
        allConfigs:false,
        configIds:expectedIds,
        skuMode:activeBatchContext.skuMode,
        sources:[...(existing?.sources||[]),'global_batch'],
        operationIds:[...(existing?.operationIds||[])],
        salesFreezeIds:[...(existing?.salesFreezeIds||[])]
       };
      }
      return {
       shopId:s.id,
       workbenchProductId:pid,
       allConfigs:true,
       configIds:[],
       skuMode:activeBatchContext.skuMode,
       sources:[...(existing?.sources||[]),'global_batch'],
       operationIds:[...(existing?.operationIds||[])],
       salesFreezeIds:[...(existing?.salesFreezeIds||[])]
      };
     }
     const savedScope=prevTask?.targetConfigsByPid?.[pid];
     if(prevTask&&Array.isArray(savedScope)&&savedScope.length){
      return {
       shopId:s.id,
       workbenchProductId:pid,
       allConfigs:false,
       configIds:[...savedScope],
       skuMode:'saved',
       sources:['task_history'],
       operationIds:[],
       salesFreezeIds:[]
      };
     }
     return existing||{shopId:s.id,workbenchProductId:pid,allConfigs:true,configIds:[],skuMode:'saved',sources:['manual_overview'],operationIds:[],salesFreezeIds:[]};
    });
   const plans=nonLockedCandidates.map(cand=>{
    const p=byId.get(cand.workbenchProductId);
    if(!p)return null;
    const cfgs=liveConfigs.length?liveConfigs:p.configs.map(c=>({...c,shopId:p.shopId,productId:p.workbenchProductId,spu:p.spu}));
    const addonSnapshot=readAddonSnapshot?readAddonSnapshot(p.shopId,p.workbenchProductId):null;
    return buildFrozenLinkPlan({product:p,fullConfigs:cfgs,savedRecord:p.record,candidate:cand,wantDetail:d,wantSku:sk,addonSnapshot,dirtyDraftIds:liveDirty});
   }).filter(Boolean);

   const resolvedSource=prevTask
    ? prevTask.source
    : curExt
     ? TASK_SOURCES.externalFolder
     : activeBatchContext?.source
      ? activeBatchContext.source
      : activeBatchContext
       ? TASK_SOURCES.batchParts
       : TASK_SOURCES.manual;
   const resolvedTitle=prevTask
    ? prevTask.title
    : curExt
     ? (curExt.folderName?`文件夹 · ${curExt.folderName}`:'文件夹换图')
     : activeBatchContext?.taskTitle
      ? activeBatchContext.taskTitle
      : activeBatchContext?.autoGenerated
       ? '批量修改换图'
       : '自选商品换图';

   const freshJob=createReplaceJob({
    shopId:s.id,
    shop:s.name,
    mode:runMode,
    submitMode:'manual-takeover',
    plans,
    source:resolvedSource,
    title:resolvedTitle,
    folderName:curExt?.folderName||prevTask?.folderName||'',
    folderPath:curExt?.folderPath||prevTask?.folderPath||'',
    wantDetail:d,
    wantSku:sk,
    selectedProductIds:[...realSelectedIds],
    targetConfigsByPid:activeBatchContext?.exportScope==='changed'?activeBatchContext.changedConfigIdsByProduct:(prevTask?.targetConfigsByPid||null),
    jobId:prevTask?.jobId||null,
    createdAt:prevTask?.createdAt||null
   });
   freshJob.links.forEach(l=>{
    const extBucket=curExt?.matchedByProduct?.get(l.workbenchProductId)||null;
    if(curExt&&extBucket){
     // 外部来源按实际提供图种精确映射每个槽位，未提供的图种和配置绝不回退内置出图
     l.allTargets=l.targets.map(t=>({
      ...t,
      wantDetail:Boolean(d&&extBucket.detailByConfigId.has(t.configId)),
      wantSku:Boolean(sk&&extBucket.skuByConfigId.has(t.configId))
     })).filter(t=>t.wantDetail||t.wantSku);
     l.targets=[...l.allTargets];
     l.wantDetail=l.targets.some(t=>t.wantDetail);
     l.wantSku=l.targets.some(t=>t.wantSku);
    }else{
     l.allTargets=[...l.targets];
    }
    const kept=selectedConfigsByLink.get(linkSelectKey(l.shopId,l.workbenchProductId));
    if(kept){
     l.targets=l.allTargets.filter(t=>kept.has(t.configId));
    }
   });
   // 保留全部未收敛锁死链接在前（原样保留 commitIntent 与状态，严禁重建重置）
   const combinedLinks=[...effectiveLocked.values(),...preservedByPid.values(),...freshJob.links];
   currentJob={
    ...freshJob,
    selectedProductIds:[...new Set([...realSelectedIds,...combinedLinks.map(l=>l.workbenchProductId).filter(Boolean)])],
    links:combinedLinks
   };

   // 仅非新建草稿（例如批量改件直接创建或更新已有历史任务）才立即落盘；临时新建草稿须待点击开始/导出时写入，取消绝不挤掉历史第 3 条
   const shouldPersist=(!isDraftNewTask||persistNow)&&currentJob.links.length>0;
   if(shouldPersist){
    isDraftNewTask=false;
    activeTaskId=currentJob.jobId;
    syncRecentTasksInMemory(currentJob);
    st.saveJob(currentJob).catch(()=>{});
   }
   renderJob();
  };

  const switchMode=nextMode=>{
   if(running||exportingManual)return;
   if(nextMode==='phase2-grayscale'&&!hasLiveCapability())return;
   const menu=dlg.querySelector('#ddr-more-menu');
   if(menu)menu.open=false;
   if(runMode===nextMode)return;
   const wasDemo=isDemoMode();
   runMode=nextMode;
   invalidateExternalFolder();
   resetAutoRefreshToggle();
   resetAutoPublishToggle();
   activeExceptionFilter='all';
   activeStatusTab='all';
   leftSearchQuery='';
   expandedRows.clear();
   selectedRelocateKeys.clear();
   if(wasDemo&&!isDemoMode()){
    // 从模拟演示返回正式/仅检查模式时，若有活跃历史任务则平滑恢复，严禁把演示锁死态渗入真店
    if(!isDraftNewTask&&activeTaskId&&recentTasks.some(t=>t.jobId===activeTaskId)){
     selectRecentTask(activeTaskId,viewingHistory);
     return;
    }
   }
   rebuild();
  };
  const pickExternalFolder=async()=>{
   if(running||exportingManual||!invoke||!isLiveMode()||(!isDraftNewTask&&!pendingExternalRetryContext))return;
   const pickGen=++externalPickGeneration;
   const pickShopId=s.id;
   try{
    const scan=await invoke({action:'replace-pick-external-folder',shopId:pickShopId});
    // 单调代次校验：切店、切换顶部任务卡、切模式或再次选目录后，迟到的旧回调一律丢弃
    if(pickGen!==externalPickGeneration||shop()?.id!==pickShopId||!isLiveMode()||(!isDraftNewTask&&!pendingExternalRetryContext)||!dlg.open)return;
    if(!scan||scan.cancelled)return;
    const liveConfigs=fullConfigs??(readFullConfigs?readFullConfigs():[]);
    const matched=matchExternalExportFolder({
     shopId:pickShopId,
     products:productsList,
     fullConfigs:liveConfigs,
     folderName:scan.folderName||'',
     manifests:scan.manifests||[],
     images:scan.images||[]
    });
    if(!matched.ok){
     toast?.(matched.error||'所选文件夹无法导入');
     return;
    }
    if(matched.totals.links===0){
     const diag=matched.diagnostics||{};
     const scanned=Number(diag.scannedImages||0);
     // 含自定义配置编号缺少有效导出清单时优先透出明确重导提示，不被通用目录/编号错误吞掉
     const customBlock=(matched.blockedItems||[]).find(b=>b?.code==='custom_name_requires_manifest');
     let msg='';
     if(scanned===0){
      msg='所选文件夹内未扫到有效 PNG/JPG 图片（共 0 张）';
     }else if(customBlock){
      msg=customBlock.reason||'所选链接包含自定义配置编号，缺少有效导出清单，请携带新版完整『导出清单.json』重新导入，或直接使用工作台内置出图';
     }else if(matched.warnings.length){
      msg=`已扫到 ${scanned} 张图，但均未通过校验：${matched.warnings[0]}`;
     }else if(matched.unmatchedFolders.length){
      msg=`已扫到 ${scanned} 张图，但目录「${matched.unmatchedFolders.slice(0,3).join('、')}」尚未完成「详情图定位」或名称/SPU 不一致`;
     }else if(diag.unrecognizedStructureCount>0){
      msg=`已扫到 ${scanned} 张图，但目录层级无法识别（支持工作台导出文件夹，含配置图/SKU图子目录或导出清单）`;
     }else if(diag.unmatchedConfigCount>0){
      msg=`已扫到 ${scanned} 张图，但文件名中的配置编号与已定位配置不匹配`;
     }else{
      msg=`已扫到 ${scanned} 张图，未匹配到任何已定位商品`;
     }
     toast?.(msg);
     return;
    }
    // 若来自「换图记录 → 补跑异常」引导，仅载入原任务异常链接并严格排除已发布链接。
    const retryCtx=pendingExternalRetryContext;
    let targetItems=matched.matchedLinks;
    if(retryCtx){
     targetItems=matched.matchedLinks.filter(item=>
      retryCtx.exceptionProductIds.has(item.workbenchProductId)&&
      !retryCtx.committedProductIds.has(item.workbenchProductId)
     );
     if(!targetItems.length){
      toast?.('所选文件夹未命中原任务的异常链接，请确认是否选对导出目录');
      return;
     }
    }
    externalFolder={
     shopId:pickShopId,
     boundJobId:null,
     selectionId:scan.selectionId||scan.folderToken||'',
     folderToken:scan.folderToken||scan.selectionId||'',
     folderName:scan.folderName||'',
     folderPath:scan.folderPath||'',
     ...matched
    };
    externalScopeConfirmed=false;
    pendingExternalRetryContext=null;
    if(matched.requiresScopeConfirm){
     // 存在范围确认提示时默认先关掉自动发布，待用户勾选命中范围确认后即可自由开启无异常商品的自动发布
     autoPublishEnabled=false;
    }
    const wantDetailCb=dlg.querySelector('#ddr-want-detail');
    const wantSkuCb=dlg.querySelector('#ddr-want-sku');
    if(matched.totals.detailImages>0&&matched.totals.skuImages===0){
     if(wantDetailCb)wantDetailCb.checked=true;
     if(wantSkuCb)wantSkuCb.checked=false;
    }else if(matched.totals.skuImages>0&&matched.totals.detailImages===0){
     if(wantDetailCb)wantDetailCb.checked=false;
     if(wantSkuCb)wantSkuCb.checked=true;
    }else{
     if(wantDetailCb)wantDetailCb.checked=true;
     if(wantSkuCb)wantSkuCb.checked=true;
    }
    isDraftNewTask=true;
    activeTaskId=null;
    activeBatchContext=null;
    realSelectedIds.clear();
    for(const item of targetItems){
     realSelectedIds.add(item.workbenchProductId);
     selectedConfigsByLink.delete(linkSelectKey(pickShopId,item.workbenchProductId));
    }
    activeExceptionFilter='all';
    activeStatusTab='all';
    rebuild({preserveTaskMeta:false});
    const totalActive=Number(matched.totals.totalActiveConfigs||matched.totals.configs||0);
    toast?.(retryCtx
     ? `已核验目录，仅载入原任务的 ${targetItems.length} 条异常链接供补跑（已排除已发布链接）`
     : `已载入导出图片文件夹：匹配 ${matched.totals.links} 条商品（配置图 ${matched.totals.detailImages}/${totalActive} 套、SKU 图 ${matched.totals.skuImages}/${totalActive} 套）`);
   }catch(err){
    if(pickGen!==externalPickGeneration)return;
    toast?.('读取图片文件夹失败：'+(err?.message||String(err)));
   }
  };
  pickExternalFolderFn=pickExternalFolder;
  dlg.querySelector('#ddr-pick-folder').onclick=pickExternalFolder;
  dlg.onExternalCleared&&dlg.removeEventListener('ddr-external-cleared',dlg.onExternalCleared);
  dlg.onExternalCleared=()=>{
   if(running||exportingManual)return;
   invalidateExternalFolder();
   for(const pid of realSelectedIds)selectedConfigsByLink.delete(linkSelectKey(s.id,pid));
   rebuild({preserveTaskMeta:false});
   toast?.('已恢复内置出图模式');
  };
  dlg.addEventListener('ddr-external-cleared',dlg.onExternalCleared);
  invalidateExternalFolder();
  dlg.querySelector('#ddr-mode-live').onclick=()=>switchMode('phase2-grayscale');
  dlg.querySelector('#ddr-mode-demo').onclick=()=>switchMode('sandbox-demo');
  dlg.querySelector('#ddr-mode-check').onclick=()=>switchMode('offline-mock');
  dlg.querySelector('#ddr-back-live').onclick=()=>switchMode('phase2-grayscale');
  dlg.querySelector('#ddr-auto-refresh-drift').onchange=e=>{
   if(running||exportingManual){e.target.checked=autoRefreshInPlaceDrift;return;}
   autoRefreshInPlaceDrift=Boolean(e.target.checked);
   syncAutoTogglePills();
   if(autoRefreshInPlaceDrift&&isLiveMode()){
    toast?.('已开启配置图单改自动覆盖（仅单张新图且顺序不变时生效，互换或改多张仍拦截）');
   }
  };
  dlg.querySelector('#ddr-auto-publish').onchange=e=>{
   if(running||exportingManual){e.target.checked=autoPublishEnabled;return;}
   autoPublishEnabled=Boolean(e.target.checked);
   renderJob();
   if(autoPublishEnabled){
    toast?.('已开启自动发布（仅无异常商品生效；遇弹窗、红字报错或验证将立即停手转人工）');
   }
  };
  dlg.querySelector('#ddr-demo-reset').onclick=()=>{
   if(running||exportingManual)return;
   sandboxState=createSandboxDemoState(s);
   demoSelectedIds.clear();
   for(const p of sandboxState.products)demoSelectedIds.add(p.workbenchProductId);
   activeExceptionFilter='all';
   activeStatusTab='all';
   leftSearchQuery='';
   expandedRows.clear();
   elapsedSecByKey.clear();
   rebuild();
   toast?.('已重置 4 条演示商品');
  };
  dlg.querySelector('#ddr-want-detail').onchange=()=>{if(!running&&!exportingManual)rebuild();};
  dlg.querySelector('#ddr-want-sku').onchange=()=>{if(!running&&!exportingManual)rebuild();};
  dlg.querySelector('#ddr-run').onclick=()=>executeQueue();
  dlg.querySelector('#ddr-pause').onclick=()=>{
   paused=true;
   if(currentJob)currentJob.paused=true;
   renderJob();
  };
  dlg.querySelector('#ddr-retry-failed').onclick=async()=>{
   const job=currentJob;
   if(!job||running||exportingManual)return;
   job.links=job.links.map(l=>l.status===LINK_STATES.failed?{...l,status:LINK_STATES.queued,blockers:[],inPlaceRefreshCandidate:null,autoRefreshNote:'',clearIntentWarning:'',manualExportedCount:0,manualExportPartial:null}:l);
   job.paused=false;
   await activeStore(job.shopId).saveJob(job);
   syncRecentTasksInMemory(job);
   renderJob();
   executeQueue();
  };
  const historyBox=dlg.querySelector('#ddr-history-export');
  historyBox.querySelector('button').onclick=async()=>{
   if(running||exportingManual||isDemoMode()||isDraftNewTask||historyBox.dataset.busy==='1')return;
   const sid=shop()?.id,id=currentJob?.jobId,kind=historyBox.querySelector('select').value;
   const active=()=>sid===shop()?.id&&id===currentJob?.jobId&&dlg.open;
   const status=text=>{if(active())historyBox.querySelector('span').textContent=text;};
   historyBox.dataset.busy='1';historyBox.querySelector('button').disabled=true;
   try{
    const job=await getStore(sid).getJob(id);
    if(!active()||!job||job.jobId!==id||job.shopId!==sid)throw Error('原任务或店铺已变化');
    const entries=[],issues=[];
    for(const link of job.links){
     const targets=link.targets||[];
     const same=link.shopId===sid&&link.workbenchProductId&&/^\d+$/.test(link.expectedSpu);
     const live=same?await readLiveSnapshot(link):null;
     // 完成换图后，定位版本和原图 URL 会正常前移。只有具备逐图摘要时才允许这种差异，
     // 仍逐项复核店、链接、配置版本、顺序、保护范围，写文件前再对 PNG 做字节校验。
     const snapshot=live?.frozenBasis&&link.batchProof?.length&&link.frozenBasis?
      {...live,frozenBasis:{...live.frozenBasis,recordVersion:link.frozenBasis.recordVersion,recordDetailKeys:link.frozenBasis.recordDetailKeys}}:live;
     const check=verifyFrozenLinkPlan(link,snapshot);
     if(!targets.length)issues.push([link.productName||link.workbenchProductId,kind==='both'?'配置图、SKU 图':kind==='sku'?'SKU 图':'配置图','缺少原目标'].join(' · '));
     for(const target of targets)for(const type of kind==='both'?['detail','sku']:[kind]){
      const proof=link.batchProof?.filter(p=>p.configId===target.configId&&p.skuId===target.skuId);
      const hash=proof?.length===1?proof[0][type]:null;
      const frozen=link.frozenBasis?.configOrder?.find(c=>c.id===target.configId&&c.skuId===target.skuId);
      // 只处理原目标。外部文件不能用当前工作台渲染结果代替。
      const reason=!(type==='detail'?target.wantDetail:target.wantSku)?'原任务未选择或已保护':
       job.source===TASK_SOURCES.externalFolder?'缺少原外部图片':
       !same?'原店或链接不一致':!link.frozenBasis?'缺少原任务冻结版本':
       !check.ok||link.frozenDigest!==stableDigest(link.frozenBasis)?check.reason||'归属待核':
       !/^\d+$/.test(frozen?.nasVersion||'')?'缺少原配置版本':
       (job.batchId||link.batchProof)&&!/^[a-f0-9]{64}$/.test(hash||'')?'原图片摘要不完整':'';
      if(reason)issues.push([target.configId,type==='detail'?'配置图':'SKU 图',reason].join(' · '));
      else entries.push({link,target,kind:type,hash});
     }
    }
    if(!active()||running||exportingManual)return;
    const task=entries.length?await exportHistoryImages(sid,entries,status):null;
    for(const item of task?.items||[])if(item.error)issues.push(item.name+' · '+item.error);
    status([task?.message,...issues].filter(Boolean).join('；')||'没有可补导的原目标');
   }catch(error){status('补导未完成，'+error.message);}
   finally{historyBox.dataset.busy='';historyBox.querySelector('button').disabled=running||exportingManual;}
  };
  dlg.querySelector('#ddr-export-manual-all').onclick=()=>{
   const catCode=dlg.querySelector('#ddr-export-manual-all')?.dataset.exportCategory||null;
   exportManualTargets(currentJob,null,catCode);
  };
  dlg.querySelector('#ddr-clear-candidates').onclick=async()=>{
   if(running||exportingManual||isDemoMode())return;
   const menu=dlg.querySelector('#ddr-more-menu');
   if(menu)menu.open=false;
   await st.clearCandidates(s.id);
   toast?.('已清空待换清单');
  };

  // 初始化打开态：有明确传入批次/勾选商品则创建新任务；否则有历史任务默认直切最新一条，无历史任务进入新建草稿态
  viewingHistory=false;
  const hasExplicitNewTask=Boolean(activeBatchContext||selectedProductIds.length>0);
  if(linkedId){
   const linked=savedJobs.find(j=>j.jobId===linkedId&&j.batchId===linkedId&&j.shopId===s.id);
   if(!linked||batchOptions.shopId!==s.id)throw Error('未找到本店已关联换图任务，请核对保存结果');
   if(![...recentTasks,...recoveryTasks].some(j=>j.jobId===linkedId))recoveryTasks.push(linked);
   // 保存后自动打开本轮关联任务时保留最新回执，旧入口不能借用另一批的结果。
   selectRecentTask(linkedId,batchResults.get(s.id)?.jobId!==linkedId);
  }else if(hasExplicitNewTask){
   isDraftNewTask=false;
   activeTaskId=null;
   rebuild({forceNewTask:true,persistNow:true});
  }else if(recentTasks.length>0&&savedCandidates.length===0){
   selectRecentTask(recentTasks[0].jobId,false);
  }else{
   isDraftNewTask=true;
   activeTaskId=null;
   rebuild({forceNewTask:false,persistNow:false,preserveTaskMeta:false});
  }
  if(!dlg.open)dlg.showModal();
  if(activeBatchContext?.autoGenerated&&currentJob?.links?.length){
   toast?.(`已自动生成 ${currentJob.links.length} 条换图任务（正常项自动换图，异常项可一键导出人工替换图片）`);
  }
  return {wantDetail:dlg.querySelector('#ddr-want-detail').checked,wantSku:dlg.querySelector('#ddr-want-sku').checked,job:currentJob};
 }

 function dispose(){
  clearTimeout(cleanupTimer);
  closeForShopChange();
  unregisterFloat?.();
  unregisterFloat=null;
  floatingThemeObserver?.disconnect();
  floatingThemeObserver=null;
  floatingHost?.remove();
  floatingHost=null;
  floatingRoot=null;
  floatingBar=null;
 }

 return {
  maintainHistory,
  batchStore:getStore,
  rememberBatchResult(result){
   batchResults.set(result.shopId,result);
   if(shop()?.id===result.shopId){viewingHistory=false;if(dialog?.open)renderTaskStrip();}
  },
  recordSavedReceipt,
  loadPendingCandidates,
  openDialog,
  reopenDialog,
  isPending,
  isRunning,
  isBackgrounded:()=>backgrounded,
  hasBackgroundResult,
  closeForShopChange,
  dispose,
  lockedShopId:()=>lockedShopId,
  getCurrentJob:()=>currentJob,
  getRecentTasks:()=>recentTasks.map(t=>structuredClone(t))
 };
}
