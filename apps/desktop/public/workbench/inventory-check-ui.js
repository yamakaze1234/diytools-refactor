import {imageChoice,imageReport} from './image-choice.js';
import {stockProgress} from './inventory-plan.js';
import {stockMatchLinks,stockMatchPicker} from './stock-match-picker.js';
import {workbenchPreferences} from './workbench-preferences.js';
import {isProductDraft} from './product-drafts.js';
// 库存全屏页按同一报告筛选和分组，替换业务继续使用统一预览与保存校验。
import {replacementDiff} from './global-batch.js';
import {checkInventory,stockReplacementTasksPlan,validateStockReplacement,inventoryThreshold,savedInventoryThreshold,inventoryCategories,stockMoney} from './inventory-check-data.js';
import {inventoryShell,drawInventoryResults,stockTime} from './inventory-check-view.js';
import {stockTaskEditor} from './inventory-check-tasks.js';
import {openImageFolderSession,canOpenImageFolder} from './folder-export.js';
import {
 STOCK_HISTORY_RETENTION_DAYS,
 stockHistory,
 stockHistoryStore,
 stockHistoryRecord,
 buildStockReplacementSnapshots,
 deliveredImageFile,
} from './inventory-check-history.js';
import {createStockImageExporter,buildStockExportEntries} from './inventory-stock-export.js';

const savePhaseMeta={
 committing:{label:'保存中 / 待确认',cls:'badge-transit'},
 partial:{label:'部分确认（请核对原计划）',cls:'badge-low'},
 confirmed:{label:'已确认保存',cls:'badge-ok'},
 failed:{label:'保存失败（未落盘）',cls:'badge-out'},
};
const imagePhaseLabels={
 idle:'原保存时未导出图片',
 queued:'原保存时排队等待导图',
 running:'原保存时正在导出图片',
 partial:'原保存时部分导出成功',
 failed:'原保存时导出失败',
 cancelled:'原保存时已取消导图',
 completed:'原保存时已导出全部图片',
};

// 模块级轻量本机重导状态表：严格按 `${ownerKey}::${shop.id}::${record.id}` 隔离，
// 仅保留轻量进度与终态元数据（不存 Canvas/二进制字节），带 runId 防止旧回调覆盖新重导。
const MAX_REEXPORT_STATES=100;
const reexportStates=new Map();
const reexportListeners=new Set();
const activeRootInstance=new WeakMap();
let nextReexportRunId=0;
let nextViewInstanceId=0;

const ownerScopeKey=owner=>(owner==null||owner==='')?'__local__':String(owner);
const reexportStateKey=(owner,shopId,recordId)=>`${ownerScopeKey(owner)}::${String(shopId??'')}::${String(recordId??'')}`;
const reexportScopePrefix=(owner,shopId)=>`${ownerScopeKey(owner)}::${String(shopId??'')}::`;

function pruneReexportStates(){
 if(reexportStates.size<=MAX_REEXPORT_STATES)return;
 for(const [key,entry] of reexportStates){
  if(reexportStates.size<=MAX_REEXPORT_STATES)break;
  if(!entry?.active)reexportStates.delete(key);
 }
}

function updateReexportState(stateKey,runId,patch){
 const current=reexportStates.get(stateKey);
 if(current&&current.runId>runId)return null;
 const base=current?.runId===runId?current:{};
 const next={...base,...patch,runId,updatedAt:Date.now()};
 reexportStates.set(stateKey,next);
 pruneReexportStates();
 for(const listener of reexportListeners){
  try{listener(stateKey,next);}catch{}
 }
 return next;
}

const isReexportActivePhase=phase=>phase==='preparing'||phase==='rendering'||phase==='writing';

function reexportToneClass(state){
 const phase=state?.phase;
 if(phase==='skipped')return state?.skippedCount>0?'is-partial':'is-empty';
 if(phase==='completed')return state?.zeroOutput||state?.subphase==='no_missing'?'is-empty':'is-completed';
 if(phase==='partial'||phase==='cancelled')return 'is-partial';
 if(phase==='failed')return 'is-failed';
 return 'is-running';
}

function reexportBadgeClass(state){
 const phase=state?.phase;
 if(phase==='skipped')return state?.skippedCount>0?'badge-low':'badge-unk';
 if(phase==='completed')return state?.zeroOutput||state?.subphase==='no_missing'?'badge-unk':'badge-ok';
 if(phase==='partial'||phase==='cancelled')return 'badge-low';
 if(phase==='failed')return 'badge-out';
 return 'badge-transit';
}

function reexportCounterText(state){
 if(!state)return '';
 if(state.total===null||state.total===undefined){
  if(state.fetchProgress?.total>0){
   const skipped=state.fetchProgress.skippedCount?` · 跳过 ${state.fetchProgress.skippedCount}`:'';
   return `拉取 ${state.fetchProgress.loaded}/${state.fetchProgress.total} 套${skipped}`;
  }
  if(state.phase==='failed')return '未开始导出';
  return '计算导出清单…';
 }
 // 零输出场景（无需补缺 / 全跳过 / 空集）绝不展示 100% 或混淆为已完成导出。
 if(state.total===0){
  if(state.subphase==='no_missing')return '本次无需补缺（0 张）';
  const parts=['无可导出（0 张）'];
  if(state.skippedCount>0)parts.push(`跳过 ${state.skippedCount}`);
  return parts.join(' · ');
 }
 const prefix=state.deliveryMode==='zip'
  ?(state.zipDownloaded?'已打包':'已装包')
  :'已写盘';
 const parts=[`${prefix} ${state.completed}/${state.total} 张`];
 const imageFails=Number.isFinite(state.imageFailedCount)?state.imageFailedCount:(state.failedCount||0);
 const manifestFails=Number.isFinite(state.manifestFailedCount)?state.manifestFailedCount:0;
 if(imageFails>0)parts.push(`图片失败 ${imageFails}`);
 if(manifestFails>0)parts.push(`清单失败 ${manifestFails}`);
 if(imageFails===0&&manifestFails===0&&state.failedCount>0)parts.push(`失败 ${state.failedCount}`);
 if(state.skippedCount>0)parts.push(`跳过 ${state.skippedCount}`);
 return parts.join(' · ');
}

function reexportMetaText(state){
 const sourceLabel=state.source==='latest'?'最新已保存配置':'历史快照';
 const modeLabel=state.mode==='missing'?'仅补缺 / 重导失败项':'全量重导';
 return `${sourceLabel} · ${modeLabel} · 仅本机导出，不影响原保存记录`;
}

function reexportCurrentText(state){
 if(!state?.active||!state.currentItem)return '';
 const {configName,layoutLabel,fileName}=state.currentItem;
 const name=configName||fileName||'';
 if(!name)return '';
 return layoutLabel?`当前处理：${name}（${layoutLabel}）`:`当前处理：${name}`;
}

function reexportProgressMetrics(state){
 if(!state)return {indeterminate:false,percent:0,max:null,now:null};
 if(state.total===null||state.total===undefined){
  if(state.active&&state.fetchProgress?.total>0){
   const pct=Math.max(0,Math.min(100,Math.round((state.fetchProgress.loaded/state.fetchProgress.total)*100)));
   return {indeterminate:false,percent:pct,max:state.fetchProgress.total,now:state.fetchProgress.loaded};
  }
  return {indeterminate:Boolean(state.active),percent:0,max:null,now:null};
 }
 // 零输出（total === 0，如全跳过、无需补缺、空集、取消）严格保持 0%，绝不显示 100%。
 if(state.total===0){
  return {indeterminate:false,percent:0,max:0,now:0};
 }
 const pct=Math.max(0,Math.min(100,Math.round((state.completed/state.total)*100)));
 return {indeterminate:false,percent:pct,max:state.total,now:state.completed};
}

function reexportOutputHtml(state,esc){
 if(!state||state.active||state.zeroOutput)return '';
 if(state.zipDownloaded){
  const zipName=state.zipFileName?`（${esc(state.zipFileName)}）`:'';
  return `已发起 ZIP 下载${zipName}，请查看浏览器下载列表（未直接写入本地目录）`;
 }
 if(state.directory&&state.completed>0){
  return `<span>本次输出目录：</span><code title="${esc(state.directory)}">${esc(state.directory)}</code>`;
 }
 return '';
}

function reexportFailuresSummaryText(state){
 const count=state?.failures?.length??0;
 if(!count)return '查看失败明细（0）';
 const imageFails=Number.isFinite(state?.imageFailedCount)?state.imageFailedCount:count;
 const manifestFails=Number.isFinite(state?.manifestFailedCount)?state.manifestFailedCount:0;
 if(imageFails===0&&manifestFails>0)return `查看导出清单失败明细（${manifestFails}）`;
 if(imageFails>0&&manifestFails>0)return `查看失败明细（图片 ${imageFails} · 清单 ${manifestFails}）`;
 return `查看失败明细（${count}）`;
}

function reexportFailuresListHtml(failures,esc){
 return (failures??[]).map(item=>{
  const isManifest=item.kind==='manifest'||item.layout==='manifest';
  const title=item.configName||item.name||'未知项';
  if(isManifest){
   return `<li>[导出清单] ${esc(title)} · 写入失败：${esc(item.error||'未知原因')}</li>`;
  }
  const kind=item.layoutLabel?`（${esc(item.layoutLabel)}）`:'';
  return `<li>${esc(title)}${kind} · 失败：${esc(item.error||'未知原因')}</li>`;
 }).join('');
}

function reexportSkippedListHtml(skippedItems,esc){
 return (skippedItems??[]).map(item=>{
  const title=item.configName||item.name||'未知项';
  const kind=item.layoutLabel?`（${esc(item.layoutLabel)}）`:'';
  return `<li>${esc(title)}${kind} · 已跳过：${esc(item.reason||item.error||'配置已删除或处于草稿区，已跳过')}</li>`;
 }).join('');
}

export function openInventoryCheck(api){
 const {root,esc,getConfigs:getAllConfigs,getCosts,shop,product,download,getCatalog}=api;
 // 实例生命周期与 root 归属令牌：dispose() 或同 root 重挂新账号/店铺后，旧实例严禁再写 DOM、消息、锁或 toast。
 const instanceId=++nextViewInstanceId;
 let disposed=false;
 activeRootInstance.set(root,instanceId);
 const isAlive=()=>!disposed&&root.isConnected&&activeRootInstance.get(root)===instanceId;
 const notifyToast=text=>{if(!isAlive())return;api.toast?.(text);};
 const $=selector=>root.querySelector(selector);
 const readOnly=api.readOnly===true;
 let single=!!api.single,threshold=savedInventoryThreshold(),report,plan,retry,busy=false,visible=[],folder=null,retainedPlan=false;
 const legacyHistory=readOnly?null:stockHistory(shop.id,api.legacyStorage,api.owner);
 const historyStore=readOnly?null:stockHistoryStore(shop.id,{owner:api.owner,indexedDB:api.indexedDB,legacyStorage:api.legacyStorage,now:api.now});
 let cachedRecords=legacyHistory?legacyHistory.read():[];
 const filters={status:'issues',category:'',group:'status'},expanded=new Set();
 // 保留检查前的分区信息，区分“跳过草稿”和“检查过且无异常”。
 const getConfigs=()=>single?getAllConfigs().filter(c=>c.productId===product?.id&&c.shopId===shop.id&&!c.deletedAt):getAllConfigs();
 const skippedDraftCount=()=>getConfigs().filter(c=>c.shopId===shop.id&&!c.deletedAt&&isProductDraft(c)).length;
 const skippedDrafts=()=>skippedDraftCount()>0;
 const emptyReason=()=>skippedDrafts()?'已跳过商品草稿及空链接，当前范围没有可检查的商品。':'当前范围没有可检查的商品。';
 root.innerHTML=inventoryShell(api,threshold);
 if(readOnly){
  $('.stock-body').setAttribute('data-stock-readonly','');
  $('.stock-heading').append($('#stock-message'));
  $('.stock-side').hidden=true;
 }
 // 仅跟随本次交接。开始新预览、检查或显示错误时，不再让旧任务覆盖编辑区。
 let following=null,expiryTimer;
 const message=(text,track=null)=>{
  if(!isAlive())return;
  following=track;
  const el=$('#stock-message');
  if(el)el.textContent=text+(text&&report?.linkCount&&skippedDrafts()?' · 自动跳过商品草稿':'');
 };
 const errorText=error=>api.errorText?.(error)??error?.message??String(error);
 const invalidate=()=>{if(!isAlive())return;plan=null;const applyEl=$('#stock-apply');if(applyEl)applyEl.disabled=true;$('#stock-diff')?.replaceChildren();};
 const actionBar=$('#stock-task-actions strong');
 actionBar.insertAdjacentHTML('afterend',imageChoice('stock-images'));actionBar.hidden=true;
 const choice=$('#stock-images');
 // 挂起动作独立于可编辑预览，重新检查库存也不会丢失原计划入口。
 let frozenId=null,localExport=null;
 const pending=document.createElement('button');
 pending.type='button';pending.className='wb-btn';pending.hidden=true;
 pending.onclick=()=>api.openPlan?.();
 $('#stock-message').before(pending);
 function showPlan(saved,ended=false,phase=saved.stockFlight||''){
  if(!isAlive())return;
  if(ended){
   if(frozenId&&saved.id!==frozenId)return;
   frozenId=null;pending.hidden=true;choice.disabled=false;
   if(stockProgress(saved).confirmed>0)choice.value='save';
   showFolder();
   invalidate();
   const progress=stockProgress(saved);
   message(progress.text+(progress.complete&&saved.stockIntent?.action==='local'?' · 可从任务记录导出本地图片':''));
   if(progress.complete&&saved.stockIntent?.action==='replace'){
    message(progress.text,{id:saved.stockIntent.recordId,plan:saved.id,prefix:progress.text});
   }
   // 顶栏完成后保持原图型与范围，用户再次点击只导出，不再提交配置。
   if(progress.complete&&localExport&&localExport.record.id===saved.stockIntent?.recordId){
    retry=localExport;$('#stock-retry').textContent='按原选项导出本地图片';$('#stock-retry').hidden=false;
   }
   localExport=null;
   return;
  }
  frozenId=saved.id;invalidate();
  choice.disabled=true;
  choice.value=saved.stockIntent?.action||'';
  showFolder();
  const progress=stockProgress(saved,phase);
  message(progress.text);
  const action=progress.complete?'核对保存结果':saved.batches.some(b=>b.status==='unknown')?'查询原回执':saved.batches.some(b=>b.status==='rejected')?'查看原计划':'查看并继续未提交批次';
  pending.textContent=phase?progress.text:progress.text+' · '+(saved.stockIntent?.notice||action);
  pending.disabled=!!phase;
  pending.style.whiteSpace='normal';pending.hidden=false;
 }
 async function reloadPlan(){
  if(!api.readPlan||!isAlive())return;
  try{
   const saved=await api.readPlan();
   if(!isAlive())return;
   if(saved)showPlan(saved);
   else if(frozenId){
    frozenId=null;localExport=null;pending.hidden=true;choice.disabled=false;choice.value='save';showFolder();
    invalidate();await refreshHistory();message('原计划已结束，请在任务记录核对结果。');
   }
  }catch(error){message(error.message);}
 }
 for(const box of root.querySelectorAll('[data-stock-layout]'))box.checked=true;
 const layouts=()=>choice.value!=='local'?[]:[...root.querySelectorAll('[data-stock-layout]:checked')].map(el=>el.dataset.stockLayout);
 const showFolder=()=>{
  if(!isAlive())return;
  $('.stock-export').hidden=choice.value!=='local';
  const native=(api.canOpenFolder??canOpenImageFolder)();$('#stock-folder-controls').hidden=!layouts().length;
  $('#stock-pick-folder').hidden=!native;$('#stock-clear-folder').hidden=!folder;
  const path=$('#stock-folder-path');
  path.textContent=folder?.directory||(native?'未选路径 · 保存时选择文件夹':'将下载 ZIP 文件');
  path.title=folder?.directory||'';path.classList.toggle('has-path',!!folder?.directory);
 };
 choice.onchange=showFolder;
 const pickExportParent=()=>(api.openFolder??openImageFolderSession)('批量替换',{direct:true});
 const releaseFolder=async()=>{const unused=folder;folder=null;if(unused)await unused.finish?.();};
 for(const box of root.querySelectorAll('[data-stock-layout]'))box.onchange=showFolder;
 $('#stock-pick-folder').onclick=async()=>{
  lock(true);
  try{const opened=await pickExportParent();if(!isAlive()){if(opened&&!opened.cancelled)await opened.finish?.().catch(()=>{});return;}if(opened&&!opened.cancelled){const prior=folder;folder=opened;await prior?.finish?.();showFolder();}}
  catch(error){message(errorText(error));}finally{lock(false);}
 };
 $('#stock-clear-folder').onclick=async()=>{try{await releaseFolder();}catch(error){message(errorText(error));}finally{showFolder();}};
 showFolder();
 const lock=value=>{busy=value;if(!isAlive())return;root.inert=value;syncReexportActionLocks();};
 const scopePrefix=reexportScopePrefix(api.owner,shop.id);
 const getReexportState=recordId=>reexportStates.get(reexportStateKey(api.owner,shop.id,recordId))??null;
 const hasActiveReexport=()=>{
  for(const [key,entry] of reexportStates){
   if(key.startsWith(scopePrefix)&&entry?.active)return true;
  }
  return false;
 };
 const setRetryButton=(text,hidden=false)=>{
  if(!isAlive())return;
  const btn=$('#stock-retry');
  if(!btn)return;
  if(text!=null)btn.textContent=text;
  btn.hidden=hidden;
 };
 const clearRetry=()=>{
  retainedPlan=false;
  const previous=retry;retry=null;setRetryButton(null,true);
  void previous?.native?.finish?.().catch(()=>{});
 };
 const snapshot=()=>checkInventory(getConfigs(),getCosts(),shop.id,threshold,getCatalog());
 const tasks=stockTaskEditor({$,esc,getCatalog,getCosts,getConfigs:getAllConfigs,shop,invalidate,drawReport});
 // 当前保存结果和历史记录共享同一个编号、回执和未完成清单。
 const currentButton=$('#stock-direct');
 const validIdentity=value=>/^\d{1,24}$/.test(value)&&(typeof value!=='number'||Number.isSafeInteger(value));

 const replaceCached=record=>{
  if(!record)return;
  const index=cachedRecords.findIndex(item=>item.id===record.id);
  if(index>=0)cachedRecords[index]=record;
  else cachedRecords=[record,...cachedRecords];
  cachedRecords.sort((a,b)=>(Date.parse(b.savedAt??b.createdAt)||0)-(Date.parse(a.savedAt??a.createdAt)||0));
 };

 // 仅重导图片执行器：架构硬隔离，绝不注入任何保存、换件、草稿写、销售端发布或 ERP 匹配写方法。
 const imageInputs={
  readSnapshots:id=>historyStore.getSnapshots(id),
  readLatestConfigs:api.readLatestSavedConfigs??null,
  renderImage:api.renderImage,
  openFolder:api.openFolder,
  canOpenFolder:api.canOpenFolder,
  download,
  locks:api.locks,
  chunkSize:api.exportChunkSize,
  yieldFrame:api.yieldFrame,
  errorText,
 };
 // 本次保存的交付回执仍照常登记。历史重导（snapshot 与 latest）均不注入 updateImageReceipt，且复用模块级共享记录锁。
 const historyExporter=readOnly?null:createStockImageExporter({...imageInputs,renderImage:api.renderSnapshot??api.renderImage});
 const latestHistoryExporter=readOnly?null:createStockImageExporter(imageInputs);
 const imageExporter=readOnly?null:createStockImageExporter({...imageInputs,
  updateImageReceipt:async(id,batchId,receipt)=>{
   const updated=await historyStore.mergeImageReceipt(id,batchId,receipt);
   if(updated){
    replaceCached(updated);
    if(isAlive()&&$('#stock-history'))renderHistoryDom();
   }
  },
 });

 function syncReexportActionLocks(){
  if(!isAlive())return;
  const reexportRunning=hasActiveReexport();
  const blockActions=busy||reexportRunning;
  const scanBtn=$('#stock-scan');if(scanBtn)scanBtn.disabled=blockActions;
  const thresholdInput=$('#stock-threshold');if(thresholdInput)thresholdInput.disabled=blockActions;
  for(const btn of root.querySelectorAll('#stock-scope button'))btn.disabled=blockActions;
  const previewBtn=$('#stock-preview');
  if(previewBtn){
   const canPreview=tasks.drafts.length>0&&!tasks.drafts.some(t=>!t.sourceId||!t.productIds.length);
   previewBtn.disabled=blockActions||!canPreview;
  }
  const applyBtn=$('#stock-apply');
  if(applyBtn)applyBtn.disabled=blockActions||!plan?.changes?.length;
  const retryBtn=$('#stock-retry');if(retryBtn)retryBtn.disabled=blockActions;
  const pickBtn=$('#stock-pick-folder');if(pickBtn)pickBtn.disabled=blockActions;
  const clearBtn=$('#stock-clear-folder');if(clearBtn)clearBtn.disabled=blockActions;
  if(currentButton){
   const baseDisabled=currentButton.dataset.baseDisabled==='1';
   currentButton.disabled=blockActions||baseDisabled;
  }
  for(const btn of root.querySelectorAll('#stock-history [data-stock-rematch]')){
   btn.disabled=blockActions||btn.dataset.baseDisabled==='1';
  }
  for(const btn of root.querySelectorAll('#stock-history [data-stock-job], #stock-history [data-stock-repair]')){
   btn.disabled=blockActions;
  }
  for(const card of root.querySelectorAll('#stock-history [data-history-card]')){
   const id=card.dataset.historyCard;
   const state=getReexportState(id);
   const cardActive=Boolean(state?.active);
   const fullBtn=card.querySelector('[data-stock-reexport-full]');
   const missingBtn=card.querySelector('[data-stock-reexport-missing]');
   if(fullBtn){
    fullBtn.disabled=blockActions;
    fullBtn.textContent=cardActive&&state.mode==='full'?'导出中…':'仅重新导出图片';
    fullBtn.title=!cardActive&&reexportRunning?'当前已有其他记录正在重导图片，请等待完成':'';
   }
   if(missingBtn){
    missingBtn.disabled=blockActions;
    missingBtn.textContent=cardActive&&state.mode==='missing'?'导出中…':'仅补缺 / 重导失败项';
    missingBtn.title=!cardActive&&reexportRunning?'当前已有其他记录正在重导图片，请等待完成':'';
   }
   for(const select of card.querySelectorAll('.history-reexport-settings select')){
    select.disabled=busy||cardActive;
   }
  }
 }

 function selectable(row){
  const live=new Map((api.matchingConfigs??getAllConfigs)().filter(c=>c.shopId===shop.id&&!c.deletedAt&&!isProductDraft(c)).map(c=>[c.id,c]));
  return [...new Set(row.matching?.ids??row.configs.map(c=>c.id))].flatMap(configId=>{
   const c=live.get(configId);
   return c&&validIdentity(c.spu)&&validIdentity(c.skuId)?[{configId,shopId:api.erpShopId,spu:String(c.spu),sku:String(c.skuId),product:c.product,name:c.name}]:[];
  });
 }
 // 历史原文保留，按钮只统计当前可提交范围。未知回执始终沿用原任务。
 function effective(row){
  const skip=new Set((api.matchingConfigs??getAllConfigs)().filter(c=>c.shopId===shop.id&&!c.deletedAt&&isProductDraft(c)).map(c=>c.id));
  return row.configs.filter(c=>!skip.has(c.id));
 }
 function matchLabel(row){
  const task=row.matching;
  // 保留原任务入口，续跑必须在任务面板单独确认。
  if(task?.unknown&&task.remaining)return '查看原任务 · 未处理 '+task.remaining+' 套';
  if(task?.unknown)return '查看任务 / 回读未确认结果';
  if(task&&!Array.isArray(task.ids))return '记录异常，请核验';
  if(task?.excluded&&!task.ids.length)return '续跑已结束 · '+task.excluded+' 套未核验';
  if(task&&!task.ids.length)return '已选项已核验';
  const live=selectable(row);
  const skipped=(task?.ids??row.configs).length-live.length;
  const omitted=new Set(row.omitted);
  const chosen=live.filter(c=>!omitted.has(c.configId));
  return '勾选匹配（'+stockMatchLinks(chosen).length+' 个链接 · '+chosen.length+' 套）'+(skipped?' · 跳过 '+skipped+' 套':'');
 }

 function imageSummaryHtml(row){
  const phase=row.imagePhase??(row.images?'completed':'idle');
  const batch=row.imageBatch;
  const files=batch?.files??[];
  const delivered=files.length?files.filter(deliveredImageFile).length:(row.images||0);
  const failedItems=files.filter(item=>item.state==='failed');
  const skippedItems=files.filter(item=>item.state==='skipped');
  const noteCls=phase==='failed'?'is-error':(['partial','cancelled','queued','running'].includes(phase)?'is-warn':'');
  const total=batch?.total??delivered;
  const dir=row.directory||batch?.directory||'';
  const line=phase==='idle'?'原保存时未导出图片':
   `${imagePhaseLabels[phase]??('原保存时：'+phase)}${total?` · 已交付 ${delivered}/${total} 张`:''}${skippedItems.length?` · 跳过 ${skippedItems.length} 项`:''}${failedItems.length?` · 失败 ${failedItems.length} 项`:''}${dir?` · ${dir}`:''}`;
  const failureDetail=failedItems.length||skippedItems.length?`<details data-history-detail="orig-failures"><summary class="history-links-toggle">查看原保存失败 / 跳过明细（${failedItems.length+skippedItems.length}）</summary>
   <ul class="history-failure-list">${[...failedItems,...skippedItems].map(item=>`<li>${esc(item.name)}（${item.layout==='square'?'SKU 图':'配置图'}）· ${item.state==='skipped'?'已跳过':'失败'}：${esc(item.error||'未知原因')}</li>`).join('')}</ul></details>`:'';
  return `<div class="history-export-note ${noteCls}"><span>${esc(line)}</span>${failureDetail}</div>`;
 }

 function reexportStatusHtml(rowId,state){
  const visible=Boolean(state);
  const phase=state?.phase??'';
  const toneCls=state?reexportToneClass(state):'is-running';
  const badgeCls=state?reexportBadgeClass(state):'badge-transit';
  const metrics=reexportProgressMetrics(state);
  const currentText=reexportCurrentText(state);
  const outputHtml=reexportOutputHtml(state,esc);
  const errorTextLine=state?.phase==='failed'&&state.error?state.error:'';
  const showMessage=Boolean(state?.message&&!(errorTextLine&&state.message===errorTextLine));
  const failures=state?.failures??[];
  const skippedItems=state?.skippedItems??[];
  const ariaMax=metrics.max===null?'':` aria-valuemax="${metrics.max}"`;
  const ariaNow=metrics.now===null?'':` aria-valuenow="${metrics.now}"`;
  const barStyle=metrics.indeterminate?'':` style="width:${metrics.percent}%"`;
  return `<div class="history-reexport-status ${toneCls}" data-reexport-status="${esc(rowId)}" data-reexport-phase="${esc(phase)}" data-reexport-mounted="1" role="status" aria-live="polite" ${visible?'':'hidden'}>
   <div class="reexport-status-head">
    <div class="reexport-status-title">
     <span class="reexport-origin-tag">本机重导</span>
     <span class="badge ${badgeCls}" data-reexport-stage>${esc(state?.stageLabel||'')}</span>
    </div>
    <span class="reexport-counter num" data-reexport-counter>${esc(reexportCounterText(state))}</span>
   </div>
   <div class="reexport-meta-line" data-reexport-meta>${esc(state?reexportMetaText(state):'')}</div>
   <div class="reexport-progress-track" data-reexport-track role="progressbar" aria-label="本机重导进度" aria-valuemin="0"${ariaMax}${ariaNow}>
    <div class="reexport-progress-bar${metrics.indeterminate?' is-indeterminate':''}" data-reexport-bar${barStyle}></div>
   </div>
   <div class="reexport-current-line" data-reexport-current ${currentText?'':'hidden'}>${esc(currentText)}</div>
   <div class="reexport-message-line" data-reexport-message ${showMessage?'':'hidden'}>${esc(showMessage?state.message:'')}</div>
   <div class="reexport-output-line${state?.zipDownloaded?' is-zip':''}" data-reexport-output ${outputHtml?'':'hidden'}>${outputHtml}</div>
   <div class="reexport-error-line" data-reexport-error ${errorTextLine?'':'hidden'}>${esc(errorTextLine)}</div>
   <details class="reexport-details" data-history-detail="reexport-failures" data-reexport-failures-details ${failures.length?'':'hidden'}>
    <summary class="history-links-toggle" data-reexport-failures-summary>${esc(reexportFailuresSummaryText(state))}</summary>
    <ul class="history-failure-list" data-reexport-failures-list>${reexportFailuresListHtml(failures,esc)}</ul>
   </details>
   <details class="reexport-details" data-history-detail="reexport-skipped" data-reexport-skipped-details ${skippedItems.length?'':'hidden'}>
    <summary class="history-links-toggle" data-reexport-skipped-summary>查看跳过明细（${skippedItems.length}）</summary>
    <ul class="history-skipped-list" data-reexport-skipped-list>${reexportSkippedListHtml(skippedItems,esc)}</ul>
   </details>
  </div>`;
 }

 // 高频进度仅局部原地更新当前卡片节点与进度条，不重建 #stock-history，避免滚动跳动和折叠丢失。
 function patchReexportCardDom(recordId,state){
  if(!isAlive())return;
  const card=root.querySelector(`#stock-history [data-history-card="${CSS.escape(recordId)}"]`);
  if(!card)return;
  const box=card.querySelector('[data-reexport-status]');
  if(!box)return;
  if(!state){
   box.hidden=true;
   syncReexportActionLocks();
   return;
  }
  box.hidden=false;
  box.className=`history-reexport-status ${reexportToneClass(state)}`;
  box.dataset.reexportPhase=state.phase||'';
  const stageEl=box.querySelector('[data-reexport-stage]');
  if(stageEl){
   stageEl.className=`badge ${reexportBadgeClass(state)}`;
   stageEl.textContent=state.stageLabel||'';
  }
  const counterEl=box.querySelector('[data-reexport-counter]');
  if(counterEl)counterEl.textContent=reexportCounterText(state);
  const metaEl=box.querySelector('[data-reexport-meta]');
  if(metaEl)metaEl.textContent=reexportMetaText(state);
  const trackEl=box.querySelector('[data-reexport-track]');
  const barEl=box.querySelector('[data-reexport-bar]');
  const metrics=reexportProgressMetrics(state);
  if(trackEl){
   if(metrics.max===null)trackEl.removeAttribute('aria-valuemax');
   else trackEl.setAttribute('aria-valuemax',String(metrics.max));
   if(metrics.now===null)trackEl.removeAttribute('aria-valuenow');
   else trackEl.setAttribute('aria-valuenow',String(metrics.now));
  }
  if(barEl){
   barEl.classList.toggle('is-indeterminate',metrics.indeterminate);
   barEl.style.width=metrics.indeterminate?'':`${metrics.percent}%`;
  }
  const currentEl=box.querySelector('[data-reexport-current]');
  const currentText=reexportCurrentText(state);
  if(currentEl){
   currentEl.hidden=!currentText;
   currentEl.textContent=currentText;
  }
  const errorLine=state.phase==='failed'&&state.error?state.error:'';
  const showMessage=Boolean(state.message&&!(errorLine&&state.message===errorLine));
  const messageEl=box.querySelector('[data-reexport-message]');
  if(messageEl){
   messageEl.hidden=!showMessage;
   messageEl.textContent=showMessage?state.message:'';
  }
  const outputEl=box.querySelector('[data-reexport-output]');
  const outputHtml=reexportOutputHtml(state,esc);
  if(outputEl){
   outputEl.hidden=!outputHtml;
   outputEl.classList.toggle('is-zip',Boolean(state.zipDownloaded));
   if(outputEl.dataset.renderedOutput!==outputHtml){
    outputEl.innerHTML=outputHtml;
    outputEl.dataset.renderedOutput=outputHtml;
   }
  }
  const errorEl=box.querySelector('[data-reexport-error]');
  if(errorEl){
   errorEl.hidden=!errorLine;
   errorEl.textContent=errorLine;
  }
  const failures=state.failures??[];
  const failDetails=box.querySelector('[data-reexport-failures-details]');
  if(failDetails){
   failDetails.hidden=!failures.length;
   const summary=failDetails.querySelector('[data-reexport-failures-summary]');
   if(summary)summary.textContent=reexportFailuresSummaryText(state);
   const list=failDetails.querySelector('[data-reexport-failures-list]');
   const failHtml=reexportFailuresListHtml(failures,esc);
   if(list&&list.dataset.renderedItems!==failHtml){
    list.innerHTML=failHtml;
    list.dataset.renderedItems=failHtml;
   }
  }
  const skippedItems=state.skippedItems??[];
  const skipDetails=box.querySelector('[data-reexport-skipped-details]');
  if(skipDetails){
   skipDetails.hidden=!skippedItems.length;
   const summary=skipDetails.querySelector('[data-reexport-skipped-summary]');
   if(summary)summary.textContent=`查看跳过明细（${skippedItems.length}）`;
   const list=skipDetails.querySelector('[data-reexport-skipped-list]');
   const skipHtml=reexportSkippedListHtml(skippedItems,esc);
   if(list&&list.dataset.renderedItems!==skipHtml){
    list.innerHTML=skipHtml;
    list.dataset.renderedItems=skipHtml;
   }
  }
  syncReexportActionLocks();
 }

 // 可续建条件和提示共用一次判定，过期不清除真实的异常报告。
 function manualOnly(row){
  return row.stockPending&&row.stockTicket&&(!row.stockTicket.proofDigest||api.stockExpired?.(row.stockTicket));
 }
 function linkNotice(row,manual){
  const text=row.stockNotice||'';
  if(manual){
   const reason=text.startsWith('换图待核对 · ')&&!text.includes('快照已过期')?text+' · ':'';
   return reason+'快照缺失或过期，请人工核对';
  }
  if(text==='正在生成待执行任务'&&!api.stockRunner?.busy(row.nasPlanId))return '请核对原窗口进度，原窗口已关闭时可确认续建';
  return text;
 }
 function stockControls(row,manual){
  const runner=api.stockRunner,ticket=row.stockTicket;
  if(!runner||!ticket||!row.stockPending||row.stockOwner!==api.owner)return '';
  const active=runner.busy(row.nasPlanId);
  if(active)return `<button type="button" data-stock-job="stop" data-record="${esc(row.id)}">停止生成</button>`;
  return `<div class="history-card-actions">${manual?'':`<button type="button" data-stock-job="resume" data-record="${esc(row.id)}">确认续建缺失任务</button>`}
   <button type="button" data-stock-job="abandon" data-record="${esc(row.id)}">放弃未生成项</button></div>`;
 }
 function renderHistoryDom(){
  if(!historyStore||!isAlive())return;
  const historyEl=$('#stock-history');
  const prevScrollTop=historyEl?historyEl.scrollTop:0;
  // 保留用户已展开的折叠明细与当前下拉选择，避免刷新重绘时跳动或丢失查看上下文。
  const openDetails=new Set();
  const savedSelects=new Map();
  if(historyEl){
   for(const card of historyEl.querySelectorAll('[data-history-card]')){
    const cardId=card.dataset.historyCard;
    for(const details of card.querySelectorAll('details[data-history-detail]')){
     if(details.open)openDetails.add(`${cardId}::${details.dataset.historyDetail}`);
    }
    const sel={};
    for(const [attr,key] of [['data-reexport-source','source'],['data-reexport-kind','kind'],['data-reexport-scope','exportScope'],['data-reexport-skumode','skuMode']]){
     const el=card.querySelector(`[${attr}]`);
     if(el)sel[key]=el.value;
    }
    if(Object.keys(sel).length)savedSelects.set(cardId,sel);
   }
  }
  const records=cachedRecords;
  $('#stock-history-count').textContent=String(records.length);
  $('#stock-history-tab').setAttribute('aria-label','任务记录（'+records.length+' 条）');
  const cost=p=>esc(p.name)+' <small>#'+esc(p.goodsId)+' · ERP ¥'+stockMoney(p.erp)+' · 核算 ¥'+stockMoney(p.tax)+'</small>';
  const delta=value=>Number.isFinite(value)?(value>0?'+':'')+stockMoney(value)+' 元':'未知';
  const current=records.find(row=>row.id===currentButton.dataset.stockRematch&&row.savePhase!=='failed');
  currentButton.hidden=!api.rematch||!current;
  if(current){
   currentButton.textContent=matchLabel(current)+' · 仅更新原套餐';
   currentButton.dataset.baseDisabled=current.matching?.ids?.length===0?'1':'0';
   currentButton.disabled=busy||hasActiveReexport()||current.matching?.ids?.length===0;
  }
  // 页面一直开启时也要在快照到期时撤下旧入口。
  clearTimeout(expiryTimer);
  let nextExpiry=Infinity;
  const cards=records.map(row=>{
   const manual=manualOnly(row),notice=linkNotice(row,manual);
   if(row.stockPending&&row.stockTicket?.expires>Date.now()&&!manual)nextExpiry=Math.min(nextExpiry,row.stockTicket.expires);
   if(following&&row.id===following.id&&row.nasPlanId===following.plan&&row.stockOwner===api.owner){
    message([following.prefix,row.stockLinkProgress,notice].filter(Boolean).join(' · '),following);
   }
   const live=effective(row),links=Map.groupBy(live,c=>c.productId??c.product);
   const saveMeta=savePhaseMeta[row.savePhase]??savePhaseMeta.confirmed;
   const canExport=row.savePhase!=='failed';
   const hasMissing=Boolean(row.imageBatch?.files?.some(item=>!deliveredImageFile(item)&&item.state!=='skipped'));
   const reexportState=getReexportState(row.id);
   const preserved=reexportState?.active?reexportState.options:(savedSelects.get(row.id)??null);
   const defaultSource=preserved?.source??'snapshot';
   const defaultScope=preserved?.exportScope??row.exportOptions?.exportScope??'changed';
   const defaultSkuMode=preserved?.skuMode??row.exportOptions?.skuMode??'padded';
   const defaultLayouts=row.exportOptions?.layouts?.length?row.exportOptions.layouts:['long','square'];
   const defaultKind=preserved?.kind??(defaultLayouts.length===2?'both':defaultLayouts[0]);
   const rematchBaseDisabled=row.matching?.ids?.length===0;
   return `<article class="history-card" data-history-card="${esc(row.id)}"><header class="history-card-head"><div><strong>${esc(stockTime(Date.parse(row.savedAt??row.createdAt)))}</strong>
    ${row.shopName?`<span class="badge badge-cat">${esc(row.shopName)}</span>`:''}
    <span class="badge ${saveMeta.cls} stock-save-progress">${esc(row.stockProgress||(api.stockRepair&&!row.nasPlanId&&!row.stockOwner?'旧记录缺计划编号，进度待核对':row.nasPlanId&&!row.operationIds?.length?'原计划缺回执，进度待核对':saveMeta.label))}</span></div>
    <small>${links.size} 个链接 · ${live.length} 套${row.configs.length>live.length?` · 跳过草稿 ${row.configs.length-live.length} 套`:row.draftSkippedCount?` · 本店跳过草稿 ${row.draftSkippedCount} 套`:''}</small></header>
    <div class="history-card-body">
    ${row.stockLinkProgress||row.stockTicket?`<div class="stock-link-progress">${esc(row.stockLinkProgress||('换图已处理 0/'+row.stockTotal+' 链接 · 异常 0'))}</div>`:''}
    ${stockControls(row,manual)}
    ${api.stockRepair&&row.configs?.length?`<button type="button" class="wb-btn" data-stock-repair="${esc(row.id)}">按原选区预览补建</button>`:''}
    ${notice?`<div>${esc(notice)}</div>`:''}
    ${row.stockReport?.length?`<details data-history-detail="stock-report"><summary>换图关联明细</summary>${row.stockReport.map(r=>`<div>${esc([r.spu,r.pid,r.status,r.reason].filter(Boolean).join(' · '))}</div>`).join('')}</details>`:''}
    ${row.saveError&&!row.stockProgress?`<div class="history-save-error">保存异常：${esc(row.saveError)}</div>`:''}
    ${row.operationIds?.length?`<div class="history-op-ids">操作回执编号：${esc(row.operationIds.join('、'))}</div>`:''}
    ${row.tasks.map(task=>{
     const sample=task.comparisons[0];
     return `<div class="history-item-box"><div><b>${cost(task.before)}</b></div><div class="history-arrow">↳ 替换为：<b>${cost(task.after)}</b></div>
      <div class="history-tags"><span class="badge badge-cat">${task.qty==null?'保持数量':'统一 ×'+esc(task.qty)}</span>
       ${sample?`<span class="badge badge-transit">ERP 价差 ${delta(sample.erp)}</span><span class="badge badge-transit">核算价差 ${delta(sample.tax)}</span>${task.comparisons.length>1?'<small>首条示例</small>':''}`:''}
       ${task.adjustment?`<span class="badge badge-low">到手价 ${delta(task.adjustment)}</span>`:''}</div></div>`;
    }).join('')}
    ${imageSummaryHtml(row)}
    ${canExport?`<div class="history-reexport-box" data-reexport-box="${esc(row.id)}">
     <div class="history-reexport-row"><small>仅导出本地图片，不修改配置、不同步销售端与 ERP</small>
      <div class="history-reexport-btns"><button type="button" class="wb-btn wb-btn-sm" data-stock-reexport-full="${esc(row.id)}">仅重新导出图片</button>
       ${hasMissing?`<button type="button" class="wb-btn wb-btn-sm wb-btn-primary" data-stock-reexport-missing="${esc(row.id)}">仅补缺 / 重导失败项</button>`:''}</div></div>
     ${reexportStatusHtml(row.id,reexportState)}
     <details data-history-detail="reexport-settings"><summary class="history-links-toggle">重导来源与版式设置</summary>
      <div class="history-reexport-settings">
       <label>数据来源<select class="wb-input" data-reexport-source="${esc(row.id)}" aria-label="重导数据来源">
        <option value="snapshot" ${defaultSource==='snapshot'?'selected':''} >按当时历史快照重导（默认 · 零网络请求）</option>
        <option value="latest" ${defaultSource==='latest'?'selected':''} ${api.readLatestSavedConfigs?'':'disabled'}>按当前最新已保存配置重导（仅只读拉取，忽略未保存草稿）</option>
       </select></label>
       <label>图片类型<select class="wb-input" data-reexport-kind="${esc(row.id)}" aria-label="重导图片类型">
        <option value="both" ${defaultKind==='both'?'selected':''}>配置图和 SKU 图</option>
        <option value="long" ${defaultKind==='long'?'selected':''}>仅配置图</option>
        <option value="square" ${defaultKind==='square'?'selected':''}>仅 SKU 图</option>
       </select></label>
       <label>导出范围<select class="wb-input" data-reexport-scope="${esc(row.id)}" aria-label="重导范围">
        <option value="changed" ${defaultScope==='changed'?'selected':''}>仅本次变动配置</option>
        <option value="all" ${defaultScope==='all'?'selected':''}>所选链接全部配置</option>
       </select></label>
       <label>SKU 图样式<select class="wb-input" data-reexport-skumode="${esc(row.id)}" aria-label="重导 SKU 图样式">
        <option value="padded" ${defaultSkuMode==='padded'?'selected':''}>详情图补白至 1:1</option>
        <option value="dedicated" ${defaultSkuMode==='dedicated'?'selected':''}>缩略图（专用 SKU 排版）</option>
       </select></label>
      </div></details></div>`:''}
    <details data-history-detail="links"><summary class="history-links-toggle">涉及链接与配置</summary><ul class="history-links-detail">${[...links.values()].map(configs=>
     `<li>${esc(configs[0].product)} · ${esc(configs.map(c=>c.name).join('、'))}</li>`).join('')}</ul></details>
    ${api.rematch&&row.savePhase!=='failed'?`<div class="history-card-actions"><small>仅更新原套餐，不修复订单</small><button type="button" class="wb-btn wb-btn-primary wb-btn-sm" data-stock-rematch="${esc(row.id)}" data-base-disabled="${rematchBaseDisabled?'1':'0'}" ${rematchBaseDisabled?'disabled':''}>${esc(matchLabel(row))}</button></div>`:''}
    </div></article>`;
  }).join('');
  historyEl.innerHTML=`<div class="history-tip"><span>保留最近 <b>${STOCK_HISTORY_RETENTION_DAYS} 天</b>任务记录（自动清理过期记录，未结案回执受保护）${api.rematch?'，可仅重导图片或匹配已绑定套餐':''}。</span><span class="badge badge-cat">${records.length} 条</span></div>
   ${cards||'<p>暂无换件任务记录。</p>'}`;
  if(openDetails.size){
   for(const card of historyEl.querySelectorAll('[data-history-card]')){
    const cardId=card.dataset.historyCard;
    for(const details of card.querySelectorAll('details[data-history-detail]')){
     if(openDetails.has(`${cardId}::${details.dataset.historyDetail}`))details.open=true;
    }
   }
  }
  syncReexportActionLocks();
  if(prevScrollTop>0)historyEl.scrollTop=prevScrollTop;
  if(Number.isFinite(nextExpiry))expiryTimer=setTimeout(renderHistoryDom,Math.max(1,nextExpiry-Date.now()));
 }

 let historyLoadToken=0;
 async function refreshHistory(){
  if(!historyStore||!isAlive())return [];
  const token=++historyLoadToken;
  try{
   const records=await historyStore.list();
   if(!isAlive())return records;
   if(api.readPlan&&records.some(r=>r.stockFlight)){
    const live=await api.readPlan();
    if(!isAlive())return records;
    for(const row of records)if(row.stockFlight&&row.nasPlanId===live?.id)row.stockProgress=stockProgress(live).text;
   }
   if(token!==historyLoadToken||!isAlive())return records;
   cachedRecords=records;
   renderHistoryDom();
   return records;
  }catch(error){
   notifyToast('读取任务记录失败：'+errorText(error));
   return cachedRecords;
  }
 }

 function drawHistory(){
  if(!historyStore||!isAlive())return;
  // 先同步旧 localStorage 中可能被 erp-matching-ui 释放的匹配状态，并使更早的异步写入失效。
  ++historyLoadToken;
  if(legacyHistory){
   const legacyById=new Map(legacyHistory.read().map(row=>[row.id,row]));
   for(const row of cachedRecords){
    const mirror=legacyById.get(row.id);
    if(mirror){row.matching=mirror.matching;if(mirror.cancelledJobs)row.cancelledJobs=mirror.cancelledJobs;}
   }
  }
  renderHistoryDom();
  void refreshHistory();
 }

 const showHistory=view=>{
  if(readOnly||!isAlive())return;
  const historyMode=view==='history';$('#stock-history').hidden=!historyMode;
  for(const selector of ['#stock-task-tabs','.stock-editor','#stock-task-actions'])$(selector).hidden=historyMode;
  for(const button of root.querySelectorAll('[data-stock-view]'))button.setAttribute('aria-pressed',String(button.dataset.stockView===view));
  drawHistory();
 };
 for(const button of root.querySelectorAll('[data-stock-view]'))button.onclick=()=>showHistory(button.dataset.stockView);
 $('#stock-erp-tasks').hidden=!api.openMatching;
 $('#stock-erp-tasks').onclick=()=>api.openMatching?.();

 const reexportListener=(changedKey,nextState)=>{
  if(!isAlive()||!changedKey.startsWith(scopePrefix))return;
  const recordId=changedKey.slice(scopePrefix.length);
  patchReexportCardDom(recordId,nextState);
 };
 reexportListeners.add(reexportListener);

 const warnReexportBusy=actionLabel=>{
  if(!isAlive())return;
  const tip=`本机重导图片进行中，请等待导出完成后再${actionLabel}。`;
  message(tip);
  notifyToast(tip);
 };

 async function handleReexportClick(recordId,mode){
  if(!isAlive()||busy||!historyExporter||!latestHistoryExporter||!historyStore)return;
  const stateKey=reexportStateKey(api.owner,shop.id,recordId);
  // 同步互斥检查：在首个 await 之前拦截同卡重复点击或同视图并发重导。
  if(reexportStates.get(stateKey)?.active)return;
  if(hasActiveReexport()){warnReexportBusy('重导其他记录');return;}
  const card=root.querySelector(`#stock-history [data-history-card="${CSS.escape(recordId)}"]`);
  const cachedRecord=cachedRecords.find(r=>r.id===recordId)??null;
  const source=card?.querySelector(`[data-reexport-source="${CSS.escape(recordId)}"]`)?.value??'snapshot';
  const kind=card?.querySelector(`[data-reexport-kind="${CSS.escape(recordId)}"]`)?.value??'both';
  const exportScope=card?.querySelector(`[data-reexport-scope="${CSS.escape(recordId)}"]`)?.value??cachedRecord?.exportOptions?.exportScope??'changed';
  const skuMode=card?.querySelector(`[data-reexport-skumode="${CSS.escape(recordId)}"]`)?.value??cachedRecord?.exportOptions?.skuMode??'padded';
  const chosenLayouts=kind==='both'?['long','square']:[kind];
  const runId=++nextReexportRunId;
  const options={source,kind,exportScope,skuMode};

  // 点击瞬间同步进入 preparing 状态并原地更新卡片（不设置 root.inert，允许自由滚动与切换查看）。
  updateReexportState(stateKey,runId,{
   active:true,
   phase:'preparing',
   stageLabel:'准备中',
   subphase:source==='snapshot'?'reading_snapshot':'reading_latest',
   source,
   mode,
   deliveryMode:'unknown',
   total:null,
   completed:0,
   savedCount:0,
   failedCount:0,
   imageFailedCount:0,
   manifestFailedCount:0,
   skippedCount:0,
   zeroOutput:false,
   currentItem:null,
   fetchProgress:null,
   directory:'',
   zipDownloaded:false,
   zipFileName:'',
   failures:[],
   skippedItems:[],
   error:'',
   message:source==='snapshot'?'正在校验当时历史配置快照（零网络请求）…':'正在准备分批只读读取当前最新已保存配置…',
   options,
  });

  try{
   const record=(await historyStore.get(recordId))??cachedRecord;
   if(!record)throw Error('任务记录不存在或已清理，无法重新导出图片。');
   if(source==='snapshot'){
    const rows=await historyStore.getSnapshots(record.id);
    const missing=(record.configs||[]).filter(item=>rows?.filter(c=>c?.id===item.id&&c.shopId===record.shopId&&
     c.productId===item.productId&&!c.deletedAt&&!isProductDraft(c)&&Array.isArray(c.parts)).length!==1);
    if(missing.length){
     const reason=missing.map(item=>[item.id,chosenLayouts.map(k=>k==='long'?'配置图':'SKU 图').join('、'),'原快照缺失或归属不明'].join(' · ')).join('；');
     throw Error(reason);
    }
   }
   // snapshot 与 latest 均为纯只读导出器，不注入 updateImageReceipt，严禁覆盖原保存记录状态。
   // 即使原实例已 dispose() 并在同 root 重挂其他账号，仍仅更新自身三维键 reexportStates，绝不向新账号 DOM/消息/toast 串写。
   const exporter=source==='snapshot'?historyExporter:latestHistoryExporter;
   await exporter.run(record,{
    source,mode,exportScope,layouts:chosenLayouts,skuMode,
    onStatus:text=>{
     if(isAlive()&&reexportStates.get(stateKey)?.runId===runId)message(text);
    },
    onProgress:event=>{
     updateReexportState(stateKey,runId,{
      active:isReexportActivePhase(event.phase),
      phase:event.phase,
      stageLabel:event.stageLabel,
      subphase:event.subphase,
      source:event.source,
      mode:event.mode,
      deliveryMode:event.deliveryMode,
      total:event.total,
      completed:event.completed,
      savedCount:event.savedCount,
      failedCount:event.failedCount,
      imageFailedCount:event.imageFailedCount,
      manifestFailedCount:event.manifestFailedCount,
      skippedCount:event.skippedCount,
      zeroOutput:event.zeroOutput,
      currentItem:event.currentItem,
      fetchProgress:event.fetchProgress,
      directory:event.directory,
      zipDownloaded:event.zipDownloaded,
      zipFileName:event.zipFileName,
      failures:event.failures,
      skippedItems:event.skippedItems,
      error:event.phase==='failed'?event.message:'',
      message:event.message,
      options,
     });
    },
   });
  }catch(error){
   const text=errorText(error);
   const current=reexportStates.get(stateKey);
   updateReexportState(stateKey,runId,{
    active:false,
    phase:'failed',
    stageLabel:'重导失败',
    subphase:'error',
    currentItem:null,
    error:text,
    message:current?.phase==='failed'&&current.message?current.message:text,
    options,
   });
   if(isAlive()){
    message(text);
    notifyToast(text);
   }
  }finally{
   const cur=reexportStates.get(stateKey);
   if(cur?.runId===runId&&cur.active){
    updateReexportState(stateKey,runId,{active:false});
   }
   if(isAlive())syncReexportActionLocks();
  }
 }

 $('#stock-history').onclick=currentButton.onclick=async event=>{
  if(!isAlive())return;
  const repair=event.target.closest('[data-stock-repair]');
  if(repair&&api.stockRepair){
   if(hasActiveReexport()){warnReexportBusy('预览补建');return;}
   try{await api.stockRepair.open({root,history:historyStore,id:repair.dataset.stockRepair,api:api.stockRepair,scope:api.owner,shopId:shop.id});}
   catch(error){notifyToast(error.message);}
   return;
  }
  const job=event.target.closest('[data-stock-job]');
  if(job&&api.stockRunner){
   if(hasActiveReexport()){warnReexportBusy('操作换图任务');return;}
   const row=await historyStore.get(job.dataset.record);
   if(!isAlive()||!row?.stockPending||!row.stockTicket||row.stockOwner!==api.owner)return;
   if(job.dataset.stockJob==='stop'){api.stockRunner.stop(row.nasPlanId);return;}
   const abandon=job.dataset.stockJob==='abandon';
   if(!confirm(abandon?'放弃剩余关联并清除改前快照？已建任务保留。':'仅核对原计划并补建缺失的待执行任务，不保存配置，不执行换图。继续？'))return;
   void api.stockRunner.execute(row.stockTicket,abandon).catch(e=>notifyToast(e.message));
   return;
  }
  const reexportFull=event.target.closest('[data-stock-reexport-full]')?.dataset.stockReexportFull;
  if(reexportFull){await handleReexportClick(reexportFull,'full');return;}
  const reexportMissing=event.target.closest('[data-stock-reexport-missing]')?.dataset.stockReexportMissing;
  if(reexportMissing){await handleReexportClick(reexportMissing,'missing');return;}

  const id=event.target.closest('[data-stock-rematch]')?.dataset.stockRematch;
  if(!id||!api.rematch||busy||!historyStore)return;
  if(hasActiveReexport()){warnReexportBusy('勾选匹配');return;}
  const record=(await historyStore.get(id))??cachedRecords.find(row=>row.id===id);
  if(!isAlive()||!record||record.savePhase==='failed')return;
  lock(true);
  try{
   const all=record.configs.map(c=>c.id),previous=record.matching;
   if(previous&&(!Array.isArray(previous.ids)||typeof previous.unknown!=='boolean'||!previous.jobId))
    throw Error('匹配记录不完整，请先核验原任务。');
   const configIds=[...new Set(previous?.ids??all)];
   if(!configIds.length||!configIds.every(item=>all.includes(item)))throw Error('记录中的待匹配范围无效。');
   const save=matching=>{
    const existing=cachedRecords.find(row=>row.id===id)??legacyHistory?.read().find(row=>row.id===id);
    if(!existing)throw Error('替换记录已移除，无法保存回执。');
    // 旧窗口的延迟轮询不能重新占用已取消或已由下一批接管的记录。
    if(existing.cancelledJobs?.includes(matching.jobId)||
       (existing.matching?.jobId!==previous?.jobId&&existing.matching?.jobId!==matching.jobId))
     throw Error('匹配记录已变化，请重新查看。');
    // 未勾选和筛查跳过项不能并入未知回执，也不能因本批完成而消失。
    const queued=previous?.unknown?previous.queued??[]:configIds.filter(key=>!sent.has(key));
    matching=matching.unknown?{...matching,queued}:{...matching,ids:[...new Set([...matching.ids,...queued])]};
    if(JSON.stringify(existing.matching)===JSON.stringify(matching))return;
    const saveToken=++historyLoadToken;
    existing.matching=matching;
    try{legacyHistory?.update(id,{matching});}catch{}
    void historyStore.update(id,{matching}).then(updated=>{
     if(!isAlive()||saveToken!==historyLoadToken||!updated)return;
     replaceCached(updated);
     if($('#stock-history'))renderHistoryDom();
    });
    if(isAlive()&&$('#stock-history'))renderHistoryDom();
   };
   let sent=new Set();
   const submit=selection=>{
    // 其他窗口已提交、或上次请求丢失回执时，原清单不能再次发送。
    const latest=cachedRecords.find(row=>row.id===id)??legacyHistory?.read().find(row=>row.id===id);
    if(!latest||JSON.stringify(latest.matching)!==JSON.stringify(previous))
     throw Error('任务记录已变化，请关闭清单并回读原任务。');
    return api.rematch({configIds,shopId:shop.id,sourceLabel:'来自替换记录 '+stockTime(Date.parse(record.savedAt)),
     recordId:'stock-'+id,save,previous,selection,markSent:ids=>{sent=new Set(ids);}});
   };
   if(previous?.unknown){await submit();return;}
   const rows=selectable(record);
   if(!rows.length)throw Error('没有可匹配的正式配置，请核对店铺、SPU 和 SKU。');
   await stockMatchPicker({rows,excluded:new Set(record.omitted),remember:omitted=>{
    const target=cachedRecords.find(row=>row.id===id);if(target)target.omitted=omitted;
    try{legacyHistory?.update(id,{omitted});}catch{}
    void historyStore.update(id,{omitted});
   },esc,run:submit});
   drawHistory();
  }
  catch(error){notifyToast(errorText(error));}
  finally{lock(false);}
 };
 drawHistory();
 function drawReport(){
  if(!isAlive())return;
  const emptyText=report?.linkCount===0?emptyReason():!report?'请先检查库存。':undefined;
  visible=drawInventoryResults({$,esc,emptyText,issues:report?.issues||[],threshold,filters,categories:inventoryCategories,expanded,drafts:tasks.drafts,active:tasks.active});
  if(readOnly)for(const button of root.querySelectorAll('[data-stock-edit]'))button.hidden=true;
  syncReexportActionLocks();
 }
 function showSnapshot(){
  if(!isAlive())return;
  report=snapshot();expanded.clear();
  if(report.issues.length)expanded.add(report.issues[0].key);
  // 用库存源实际更新时间；扫描本地报告的时间不能冒充 ERP 同步时间。
  const latest=getCosts().reduce((ts,c)=>Math.max(ts,Date.parse(c.stockUpdatedAt)||0),0);
  const source=api.companyLive?'公司库存视图（真实）同步时间':api.companyStock?'公司库存视图（模拟）同步时间':'本机 ERP 库存时间';
  $('#stock-summary').textContent=`● ${source}：${stockTime(latest)||'未记录'} · 忽略 ${report.skippedSpecial} 处特殊配件 · 检查 ${report.linkCount} 个链接、${report.configCount} 套配置`;
  $('[data-scope-btn="shop"]').textContent=`全店链接 (${api.getShopLinkCount()})`;
  tasks.reset(threshold);drawReport();
 }
 async function scan(){
  if(busy||!isAlive())return;
  if(hasActiveReexport()){warnReexportBusy('重新检查库存');return;}
  for(const b of root.querySelectorAll('[data-scope-btn]'))b.setAttribute('aria-pressed',String(b.dataset.scopeBtn===(single?'link':'shop')));
  try{
   threshold=inventoryThreshold($('#stock-threshold').value);
   lock(true);await api.load(single?product?.id:null);
   if(!isAlive())return;
   showSnapshot();clearRetry();await reloadPlan();try{workbenchPreferences.setItem('diy-stock-threshold',String(threshold));}catch{}
   const failure=api.stockFailure?.();
   message(failure?failure+'，可点击「重新检查」。':!report.linkCount?emptyReason():readOnly?'库存检查完成。':'检查完成。点击中间配件的「展示和实际一起替换」即可开始。');
  }catch(error){message(errorText(error));}finally{lock(false);}
 }
 function resetReport(){
  if(hasActiveReexport()){warnReexportBusy('调整阈值并重新检查');return;}
  report=null;expanded.clear();tasks.reset(threshold);clearRetry();drawReport();
  $('#stock-summary').textContent='请重新检查库存。';message('请重新检查库存。');
 }
 $('#stock-results').onclick=e=>{
  const b=e.target.closest('button');if(!b)return;
  if(b.hasAttribute('data-stock-locate')){
   if(hasActiveReexport()){warnReexportBusy('定位离开当前页面');return;}
   return api.locate(b.dataset.stockLocate);
  }
  if(b.hasAttribute('data-stock-toggle')){
   const key=b.dataset.stockToggle;if(expanded.has(key))expanded.delete(key);else expanded.add(key);
   drawReport();
  }else if(!readOnly&&b.hasAttribute('data-stock-edit')){
   const row=report.issues.find(r=>r.key===b.dataset.stockEdit);
   tasks.open(row);syncReexportActionLocks();message('已载入替换任务，核对链接与新配件后点击「预览全部任务」。');
  }
 };
 function pickStatus(key){filters.status=key;drawReport();}
 $('#stock-statuses').onclick=e=>{const b=e.target.closest('[data-stock-status]');if(b)pickStatus(b.dataset.stockStatus);};
 $('#stock-kpis').onclick=e=>{const b=e.target.closest('[data-stock-kpi]');if(b)pickStatus(b.dataset.stockKpi);};
 $('#stock-categories').onclick=e=>{const b=e.target.closest('[data-stock-cat]');if(b){filters.category=b.dataset.stockCat;drawReport();}};
 $('#stock-reset-cat').onclick=()=>{filters.category='';drawReport();};
 for(const b of root.querySelectorAll('[data-stock-group]'))b.onclick=()=>{
  filters.group=b.dataset.stockGroup;
  for(const el of root.querySelectorAll('[data-stock-group]'))el.setAttribute('aria-pressed',String(el===b));
  drawReport();
 };
 $('#stock-result-search').oninput=drawReport;$('#stock-only-transit').onchange=drawReport;$('#stock-sort').onchange=drawReport;
 $('#stock-expand-all').onclick=()=>{for(const row of visible)expanded.add(row.key);drawReport();};
 $('#stock-collapse-all').onclick=()=>{expanded.clear();drawReport();};
 $('#stock-scan').onclick=scan;$('#stock-threshold').oninput=resetReport;
 $('#stock-scope').onclick=e=>{
  const b=e.target.closest('[data-scope-btn]');if(!b||single===(b.dataset.scopeBtn==='link'))return;
  if(hasActiveReexport()){warnReexportBusy('切换检查范围');return;}
  single=b.dataset.scopeBtn==='link';resetReport();scan();
 };
 $('#stock-back').onclick=()=>{
  if(hasActiveReexport()){warnReexportBusy('离开页面');return;}
  api.back();
 };
 $('#stock-preview').onclick=async()=>{try{
  if(hasActiveReexport()){warnReexportBusy('预览替换任务');return;}
  if(frozenId)return message('请先核对库存原计划');
  invalidate();
  plan=stockReplacementTasksPlan(getConfigs(),getCosts(),getCatalog(),report,tasks.drafts);
  if(api.capturePreview)plan.nasPreview=api.capturePreview(plan.changes.map(row=>row.before));
  if(api.memoryGuard&&!await api.memoryGuard.preview(plan)){invalidate();return;}
  $('#stock-diff').innerHTML=`<pre>${esc(replacementDiff(plan))}</pre>`;
  $('#stock-apply').disabled=!plan.changes.length||hasActiveReexport();
  message(`${plan.taskCount} 条任务，将修改 ${plan.productIds.length} 个链接、${plan.changes.length} 套配置。`+(plan.skippedPrices?' '+plan.skippedPrices+' 套售价为空，跳过调价。':''));
 }catch(error){invalidate();message(errorText(error));}};

 // 独立导图阶段：完全解耦于保存确认，使用写前已捕获的配置快照（0 网络请求）并实时回写交付清单。
 async function exportImages(saved){
  if(!imageExporter)return true;
  const currentRecord=(await historyStore.get(saved.record.id))??saved.record;
  if(api.memoryGuard){
   const snapshots=(await historyStore.getSnapshots(saved.record.id))??[];
   // 内存核对需要最终条目及版式，不能直接传入裸配置数组。
   const entries=buildStockExportEntries(snapshots,currentRecord,saved);
   if(entries.length&&!await api.memoryGuard.images(entries)){
    await historyStore.update(saved.record.id,{imagePhase:'cancelled'});
    await refreshHistory();
    message('修改已保存并记入任务记录，已取消本次导图，可在任务记录中随时重新导出。');
    return false;
   }
  }
  const preselected=folder;
  if(preselected){folder=null;showFolder();}
  const result=await imageExporter.run(currentRecord,{
   source:'snapshot',
   mode:saved.hasAttemptedExport?'missing':'full',
   exportScope:saved.exportScope,
   layouts:saved.layouts,
   skuMode:saved.skuMode,
   batchName:saved.batchName,
   preselectedFolder:preselected,
   onStatus:text=>message(text),
  });
  saved.hasAttemptedExport=true;
  if(preselected)await preselected.finish?.().catch(()=>{});
  await refreshHistory();
  if(result.phase==='cancelled')return false;
  if(result.phase==='partial'||result.phase==='failed'){
   throw Error(result.failures?.length?`${result.failures.length} 项导出失败：${result.failures[0].error}`:'图片导出未全部完成');
  }
  return true;
 }

 async function persistRecordUpdate(recordId,fields){
  try{
   const updated=await historyStore.update(recordId,fields);
   if(updated)replaceCached(updated);
   if(isAlive()){
    currentButton.dataset.stockRematch=recordId;
    renderHistoryDom();
   }
   return updated;
  }catch(error){
   notifyToast('任务记录更新失败：'+errorText(error));
   return null;
  }
 }

 async function finishSaved(saved,applyResult=null){
  if(isAlive())currentButton.dataset.stockRematch=saved.record.id;
  const operationIds=Array.isArray(applyResult?.operationIds)?applyResult.operationIds:(saved.record.operationIds??[]);
  const nasPlanId=applyResult?.planId??saved.record.nasPlanId??null;
  // NAS 历史在队列收尾统一写入，避免异步导图重试覆盖操作号或待核对状态。
  if(!applyResult?.planId||!api.readPlan)await persistRecordUpdate(saved.record.id,{
   savePhase:'confirmed',
   saveError:'',
   savedAt:new Date().toISOString(),
   operationIds,
   nasPlanId,
   pendingNasPlanId:applyResult?.stockNotice?nasPlanId:null,
  });
  // 保存确认已完成换件记账；页面刷新异常不阻断导图，也不抹除已确认的任务记录。
  try{
   await api.load(single?product?.id:null);
   showSnapshot();
  }catch(refreshError){
   notifyToast('修改已保存并记入任务记录，但刷新视图失败：'+errorText(refreshError));
  }
  if(saved.layouts.length)return exportImages(saved);
  const prefix='已保存 '+saved.count+' 套配置并记入任务记录';
  if(applyResult?.stockNotice&&nasPlanId&&api.readPlan){
   // 加载配置期间后台可能已结束，重新读取历史，不能回填交接时的旧消息。
   message(prefix,{id:saved.record.id,plan:nasPlanId,prefix});
   await refreshHistory();
  }else message(prefix+'。'+(applyResult?.stockNotice||imageReport(applyResult)));
  return true;
 }

 async function apply(){
  if(readOnly||busy||!plan||frozenId||!isAlive())return;
  if(hasActiveReexport()){warnReexportBusy('保存替换任务');return;}
  const approved=plan;
  const chosenLayouts=layouts(),imageAction=choice.value;
  if(!['local','save','replace'].includes(imageAction))return message('请确认本次保存动作');
  if(imageAction==='local'&&!chosenLayouts.length)return message('请选择导出图型。');
  const exportScope=$('#stock-export-scope').value;
  const skuMode=$('#stock-sku-mode').value;
  const snapshots=buildStockReplacementSnapshots(getConfigs(),shop.id,approved).map(c=>api.projectSnapshot?.(c)??c);
  const record=stockHistoryRecord(approved,shop,{
   savePhase:'committing',
   draftSkippedCount:skippedDraftCount(),
   hasSnapshot:snapshots.length>0,
   exportOptions:{exportScope,layouts:chosenLayouts,skuMode},
   imagePhase:chosenLayouts.length?'queued':'idle',
  });
  const saved={
   count:plan.changes.length,productIds:plan.productIds,changedIds:plan.changes.map(c=>c.id),
   exportScope,layouts:chosenLayouts,skuMode,record,
   batchName:'批量替换_'+stockTime(Date.now()).slice(0,10),hasAttemptedExport:false,
  };
  lock(true);clearRetry();
  try{
   validateStockReplacement(approved,getConfigs(),getCosts(),getCatalog());
   // 写前预落盘：调用 api.apply 前先将本次换件记录与变更后渲染快照写入 IndexedDB，绝不静默蒸发。
   try{
    const persisted=await historyStore.save(record,snapshots);
    replaceCached(persisted);
    renderHistoryDom();
   }catch(persistError){
    if(api.readPlan)throw Error('库存任务预记录失败，尚未保存：'+persistError.message);
    notifyToast('任务预记录写入失败（继续尝试保存）：'+errorText(persistError));
   }
   const applyResult=await api.apply(approved,{imageAction,stockRecordId:record.id,holdSales:!!$('#stock-hold-sales')?.checked});
   if(isAlive())choice.value='save';
   showFolder();
   invalidate();retry=saved;
   if(await finishSaved(saved,applyResult))clearRetry();
   else setRetryButton('仅重导图片',false);
  }catch(error){
   if(api.readPlan&&error.nasPlanId&&!error.nasPlanCleared){
    if(imageAction==='local')localExport=saved;
    await reloadPlan();await refreshHistory();
    if(!frozenId)message(errorText(error));return;
   }
   if(error.retryStockSave){
    invalidate();retry={...saved,save:error.retryStockSave};
    await persistRecordUpdate(record.id,{
     savePhase:error.nasPlanProgress?.confirmed>0?'partial':'committing',
     nasPlanId:error.nasPlanId??null,
     pendingNasPlanId:error.nasPlanId??null,
     saveError:errorText(error),
     imagePhase:'idle',
    });
    message(api.errorText?errorText(error):'保存待确认：'+errorText(error));
    setRetryButton(chosenLayouts.length?'重试原保存并导出':'重试原保存',false);
   }else if(error.nasPlanId&&(error.nasPlanProgress?.rejected||error.code==='NAS_PLAN_CLEANUP_FAILED')){
    invalidate();retainedPlan=true;
    const confirmed=error.nasPlanProgress?.confirmed??0;
    if(confirmed===saved.count){
     await persistRecordUpdate(record.id,{savePhase:'confirmed',nasPlanId:error.nasPlanId,pendingNasPlanId:error.nasPlanId,saveError:errorText(error)});
     retry=saved;
    }else if(confirmed>0){
     await persistRecordUpdate(record.id,{savePhase:'partial',nasPlanId:error.nasPlanId,pendingNasPlanId:error.nasPlanId,saveError:errorText(error),imagePhase:'idle'});
    }else{
     await persistRecordUpdate(record.id,{savePhase:'failed',nasPlanId:error.nasPlanId,pendingNasPlanId:null,saveError:errorText(error),imagePhase:'idle'});
    }
    message(errorText(error));setRetryButton(retry?'仅重导图片':'查看原计划',false);
   }else if(retry){
    message('修改已保存并记入任务记录，导出未全部完成：'+errorText(error));
    setRetryButton('仅补缺 / 重导图片',false);
   }else{
    await persistRecordUpdate(record.id,{savePhase:'failed',saveError:errorText(error),imagePhase:'idle'});
    message(api.errorText?errorText(error):'保存未完成：'+errorText(error)+'。请重新预览后重试。');
    invalidate();setRetryButton('重新预览',false);
   }
  }finally{lock(false);}
 }
 $('#stock-apply').onclick=apply;
 $('#stock-retry').onclick=async()=>{
  if(busy||!isAlive())return;
  if(hasActiveReexport()){warnReexportBusy('重试保存或导图');return;}
  if(retainedPlan&&!retry){await api.openPlan?.();return;}
  if(!retry){$('#stock-preview')?.click();return;}
  lock(true);
  try{
   // 原保存确认后移除保存回调，后续导图失败只执行纯只读重导，绝不重复提交换件。
   let applyResult=null;
   if(retry.save){applyResult=await retry.save();delete retry.save;}
   if(await (applyResult||!api.readPlan?finishSaved(retry,applyResult):exportImages(retry)))clearRetry();
  }catch(error){
   message(retry.save?(api.errorText?errorText(error):'保存待确认：'+errorText(error)):'修改已保存并记入任务记录，导出未全部完成：'+errorText(error));
   if(!retry.save)setRetryButton('仅补缺 / 重导图片',false);
  }finally{lock(false);}
 };
 scan();
 // 从其他窗口返回时只读取本地计划，不发业务请求。
 const onFocus=()=>{if(isAlive()&&!busy&&!hasActiveReexport())void reloadPlan();};
 if(api.readPlan)window.addEventListener('focus',onFocus);
 return {
  drawHistory,
  refreshHistory,
  showPlan,
  reloadPlan,
  showProgress:text=>{if(!isAlive())return;message(text);pending.textContent=text;pending.hidden=false;},
  busy:()=>!disposed&&(busy||hasActiveReexport()),
  dispose:()=>{
   disposed=true;
   reexportListeners.delete(reexportListener);
   clearTimeout(expiryTimer);
   window.removeEventListener('focus',onFocus);
   void retry?.native?.finish?.().catch(()=>{});
   void releaseFolder().catch(()=>{});
   if(activeRootInstance.get(root)===instanceId){
    activeRootInstance.delete(root);
    root.replaceChildren();
   }
  },
 };
}
