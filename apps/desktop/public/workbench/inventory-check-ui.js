import {imageChoice,takeChoice,imageReport} from './image-choice.js';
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
 idle:'未导出图片',
 queued:'排队等待导图',
 running:'正在导出图片',
 partial:'部分导出成功',
 failed:'导出失败',
 cancelled:'已取消导图',
 completed:'图片已全部导出',
};

export function openInventoryCheck(api){
 const {root,esc,getConfigs:getAllConfigs,getCosts,shop,product,download,getCatalog}=api;
 const $=selector=>root.querySelector(selector);
 const readOnly=api.readOnly===true;
 let single=!!api.single,threshold=savedInventoryThreshold(),report,plan,retry,busy=false,visible=[],folder=null,retainedPlan=false;
 const legacyHistory=readOnly?null:stockHistory(shop.id,api.legacyStorage);
 const historyStore=readOnly?null:stockHistoryStore(shop.id,{indexedDB:api.indexedDB,legacyStorage:api.legacyStorage,now:api.now});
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
 const message=text=>$('#stock-message').textContent=text+(text&&report?.linkCount&&skippedDrafts()?' · 自动跳过商品草稿':'');
 const errorText=error=>api.errorText?.(error)??error?.message??String(error);
 const invalidate=()=>{plan=null;$('#stock-apply').disabled=true;$('#stock-diff').replaceChildren();};
 const actionBar=$('#stock-task-actions strong');
 actionBar.insertAdjacentHTML('afterend',imageChoice('stock-images'));actionBar.hidden=true;
 const choice=$('#stock-images');
 for(const box of root.querySelectorAll('[data-stock-layout]'))box.checked=true;
 const layouts=()=>choice.value!=='local'?[]:[...root.querySelectorAll('[data-stock-layout]:checked')].map(el=>el.dataset.stockLayout);
 const showFolder=()=>{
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
  try{const opened=await pickExportParent();if(opened&&!opened.cancelled){const prior=folder;folder=opened;await prior?.finish?.();showFolder();}}
  catch(error){message(errorText(error));}finally{lock(false);}
 };
 $('#stock-clear-folder').onclick=async()=>{try{await releaseFolder();}catch(error){message(errorText(error));}finally{showFolder();}};
 showFolder();
 const lock=value=>{busy=value;root.inert=value;$('#stock-scan').disabled=value;};
 const clearRetry=()=>{
  retainedPlan=false;
  const previous=retry;retry=null;$('#stock-retry').hidden=true;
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
 // 本次保存的交付回执仍照常登记。历史补导只有读取能力，不覆盖任何旧文件状态。
 const historyExporter=readOnly?null:createStockImageExporter({...imageInputs,renderImage:api.renderSnapshot??api.renderImage});
 const imageExporter=readOnly?null:createStockImageExporter({...imageInputs,
  updateImageReceipt:async(id,batchId,receipt)=>{
   const updated=await historyStore.mergeImageReceipt(id,batchId,receipt);
   if(updated){
    replaceCached(updated);
    if(root.isConnected&&$('#stock-history'))renderHistoryDom();
   }
  },
 });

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
  const line=phase==='idle'?'本次未导出图片':
   `${imagePhaseLabels[phase]??phase}${total?` · 已交付 ${delivered}/${total} 张`:''}${skippedItems.length?` · 跳过 ${skippedItems.length} 项`:''}${failedItems.length?` · 失败 ${failedItems.length} 项`:''}${dir?` · ${dir}`:''}`;
  const failureDetail=failedItems.length||skippedItems.length?`<details><summary class="history-links-toggle">查看失败 / 跳过明细（${failedItems.length+skippedItems.length}）</summary>
   <ul class="history-failure-list">${[...failedItems,...skippedItems].map(item=>`<li>${esc(item.name)}（${item.layout==='square'?'SKU 图':'配置图'}）· ${item.state==='skipped'?'已跳过':'失败'}：${esc(item.error||'未知原因')}</li>`).join('')}</ul></details>`:'';
  return `<div class="history-export-note ${noteCls}"><span>${esc(line)}</span>${failureDetail}</div>`;
 }

 function renderHistoryDom(){
  if(!historyStore||!root.isConnected)return;
  const records=cachedRecords;
  $('#stock-history-count').textContent=String(records.length);
  $('#stock-history-tab').setAttribute('aria-label','任务记录（'+records.length+' 条）');
  const cost=p=>esc(p.name)+' <small>#'+esc(p.goodsId)+' · ERP ¥'+stockMoney(p.erp)+' · 核算 ¥'+stockMoney(p.tax)+'</small>';
  const delta=value=>Number.isFinite(value)?(value>0?'+':'')+stockMoney(value)+' 元':'未知';
  const current=records.find(row=>row.id===currentButton.dataset.stockRematch&&row.savePhase!=='failed');
  currentButton.hidden=!api.rematch||!current;
  if(current){
   currentButton.textContent=matchLabel(current)+' · 仅更新原套餐';
   currentButton.disabled=current.matching?.ids?.length===0;
  }
  const cards=records.map(row=>{
   const live=effective(row),links=Map.groupBy(live,c=>c.productId??c.product);
   const saveMeta=savePhaseMeta[row.savePhase]??savePhaseMeta.confirmed;
   const canExport=row.savePhase!=='failed';
   const hasMissing=Boolean(row.imageBatch?.files?.some(item=>!deliveredImageFile(item)&&item.state!=='skipped'));
   const defaultSource='snapshot';
   const defaultScope='changed';
   const defaultSkuMode=row.exportOptions?.skuMode??'padded';
   const defaultLayouts=row.exportOptions?.layouts?.length?row.exportOptions.layouts:['long','square'];
   const defaultKind=defaultLayouts.length===2?'both':defaultLayouts[0];
   return `<article class="history-card" data-history-card="${esc(row.id)}"><header class="history-card-head"><div><strong>${esc(stockTime(Date.parse(row.savedAt??row.createdAt)))}</strong>
    ${row.shopName?`<span class="badge badge-cat">${esc(row.shopName)}</span>`:''}
    <span class="badge ${saveMeta.cls}">${esc(saveMeta.label)}</span></div>
    <small>${links.size} 个链接 · ${live.length} 套${row.configs.length>live.length?` · 跳过草稿 ${row.configs.length-live.length} 套`:row.draftSkippedCount?` · 本店跳过草稿 ${row.draftSkippedCount} 套`:''}</small></header>
    <div class="history-card-body">
    ${row.saveError?`<div class="history-save-error">保存异常：${esc(row.saveError)}</div>`:''}
    ${row.operationIds?.length?`<div class="history-op-ids">操作回执编号：${esc(row.operationIds.join('、'))}</div>`:''}
    ${row.tasks.map(task=>{
     const sample=task.comparisons[0];
     return `<div class="history-item-box"><div><b>${cost(task.before)}</b></div><div class="history-arrow">↳ 替换为：<b>${cost(task.after)}</b></div>
      <div class="history-tags"><span class="badge badge-cat">${task.qty==null?'保持数量':'统一 ×'+esc(task.qty)}</span>
       ${sample?`<span class="badge badge-transit">ERP 价差 ${delta(sample.erp)}</span><span class="badge badge-transit">核算价差 ${delta(sample.tax)}</span>${task.comparisons.length>1?'<small>首条示例</small>':''}`:''}
       ${task.adjustment?`<span class="badge badge-low">到手价 ${delta(task.adjustment)}</span>`:''}</div></div>`;
    }).join('')}
    ${imageSummaryHtml(row)}
    ${canExport?`<div class="history-reexport-box">
     <div class="history-reexport-row"><small>仅导出本地图片，不修改配置、不同步销售端与 ERP</small>
      <div><button type="button" class="wb-btn wb-btn-sm" data-stock-reexport-full="${esc(row.id)}">仅重新导出图片</button>
       ${hasMissing?`<button type="button" class="wb-btn wb-btn-sm wb-btn-primary" data-stock-reexport-missing="${esc(row.id)}">仅补缺 / 重导失败项</button>`:''}</div></div>
     <details><summary class="history-links-toggle">重导来源与版式设置</summary>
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
    <details><summary class="history-links-toggle">涉及链接与配置</summary><ul class="history-links-detail">${[...links.values()].map(configs=>
     `<li>${esc(configs[0].product)} · ${esc(configs.map(c=>c.name).join('、'))}</li>`).join('')}</ul></details>
    ${api.rematch&&row.savePhase!=='failed'?`<div class="history-card-actions"><small>仅更新原套餐，不修复订单</small><button type="button" class="wb-btn wb-btn-primary wb-btn-sm" data-stock-rematch="${esc(row.id)}" ${row.matching?.ids?.length===0?'disabled':''}>${esc(matchLabel(row))}</button></div>`:''}
    </div></article>`;
  }).join('');
  $('#stock-history').innerHTML=`<div class="history-tip"><span>保留最近 <b>${STOCK_HISTORY_RETENTION_DAYS} 天</b>任务记录（自动清理过期记录，未结案回执受保护）${api.rematch?'，可仅重导图片或匹配已绑定套餐':''}。</span><span class="badge badge-cat">${records.length} 条</span></div>
   ${cards||'<p>暂无换件任务记录。</p>'}`;
 }

 let historyLoadToken=0;
 async function refreshHistory(){
  if(!historyStore)return [];
  const token=++historyLoadToken;
  try{
   const records=await historyStore.list();
   if(token!==historyLoadToken)return records;
   cachedRecords=records;
   renderHistoryDom();
   return records;
  }catch(error){
   api.toast?.('读取任务记录失败：'+errorText(error));
   return cachedRecords;
  }
 }

 function drawHistory(){
  if(!historyStore)return;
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
  if(readOnly)return;
  const historyMode=view==='history';$('#stock-history').hidden=!historyMode;
  for(const selector of ['#stock-task-tabs','.stock-editor','#stock-task-actions'])$(selector).hidden=historyMode;
  for(const button of root.querySelectorAll('[data-stock-view]'))button.setAttribute('aria-pressed',String(button.dataset.stockView===view));
  drawHistory();
 };
 for(const button of root.querySelectorAll('[data-stock-view]'))button.onclick=()=>showHistory(button.dataset.stockView);
 $('#stock-erp-tasks').hidden=!api.openMatching;
 $('#stock-erp-tasks').onclick=()=>api.openMatching?.();

 async function handleReexportClick(recordId,mode){
  if(busy||!imageExporter||!historyStore)return;
  const card=root.querySelector(`[data-history-card="${CSS.escape(recordId)}"]`);
  const record=(await historyStore.get(recordId))??cachedRecords.find(r=>r.id===recordId);
  if(!record)return;
  const source=card?.querySelector(`[data-reexport-source="${CSS.escape(recordId)}"]`)?.value??'snapshot';
  const kind=card?.querySelector(`[data-reexport-kind="${CSS.escape(recordId)}"]`)?.value??'both';
  const exportScope=card?.querySelector(`[data-reexport-scope="${CSS.escape(recordId)}"]`)?.value??record.exportOptions?.exportScope??'changed';
  const skuMode=card?.querySelector(`[data-reexport-skumode="${CSS.escape(recordId)}"]`)?.value??record.exportOptions?.skuMode??'padded';
  const chosenLayouts=kind==='both'?['long','square']:[kind];
  lock(true);
  try{
   if(source==='snapshot'){
    const rows=await historyStore.getSnapshots(record.id);
    const missing=(record.configs||[]).filter(item=>rows?.filter(c=>c?.id===item.id&&c.shopId===record.shopId&&
     c.productId===item.productId&&!c.deletedAt&&!isProductDraft(c)&&Array.isArray(c.parts)).length!==1);
    if(missing.length)throw Error(missing.map(item=>[item.id,chosenLayouts.map(k=>k==='long'?'配置图':'SKU 图').join('、'),'原快照缺失或归属不明'].join(' · ')).join('；'));
   }
   const exporter=source==='snapshot'?historyExporter:createStockImageExporter(imageInputs);
   await exporter.run(record,{
    source,mode,exportScope,layouts:chosenLayouts,skuMode,
    onStatus:text=>message(text),
   });
   await refreshHistory();
  }catch(error){
   const text=errorText(error);
   message(text);
   api.toast?.(text);
  }finally{lock(false);}
 }

 $('#stock-history').onclick=currentButton.onclick=async event=>{
  const reexportFull=event.target.closest('[data-stock-reexport-full]')?.dataset.stockReexportFull;
  if(reexportFull){await handleReexportClick(reexportFull,'full');return;}
  const reexportMissing=event.target.closest('[data-stock-reexport-missing]')?.dataset.stockReexportMissing;
  if(reexportMissing){await handleReexportClick(reexportMissing,'missing');return;}

  const id=event.target.closest('[data-stock-rematch]')?.dataset.stockRematch;
  if(!id||!api.rematch||busy||!historyStore)return;
  const record=(await historyStore.get(id))??cachedRecords.find(row=>row.id===id);
  if(!record||record.savePhase==='failed')return;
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
     if(saveToken!==historyLoadToken||!updated)return;
     replaceCached(updated);
     if(root.isConnected&&$('#stock-history'))renderHistoryDom();
    });
    if(root.isConnected&&$('#stock-history'))renderHistoryDom();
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
  catch(error){api.toast?.(errorText(error));}
  finally{lock(false);}
 };
 drawHistory();
 function drawReport(){
  const emptyText=report?.linkCount===0?emptyReason():!report?'请先检查库存。':undefined;
  visible=drawInventoryResults({$,esc,emptyText,issues:report?.issues||[],threshold,filters,categories:inventoryCategories,expanded,drafts:tasks.drafts,active:tasks.active});
  if(readOnly)for(const button of root.querySelectorAll('[data-stock-edit]'))button.hidden=true;
 }
 function showSnapshot(){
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
  if(busy)return;
  for(const b of root.querySelectorAll('[data-scope-btn]'))b.setAttribute('aria-pressed',String(b.dataset.scopeBtn===(single?'link':'shop')));
  try{
   threshold=inventoryThreshold($('#stock-threshold').value);
   lock(true);await api.load(single?product?.id:null);
   showSnapshot();clearRetry();try{workbenchPreferences.setItem('diy-stock-threshold',String(threshold));}catch{}
   const failure=api.stockFailure?.();
   message(failure?failure+'，可点击「重新检查」。':!report.linkCount?emptyReason():readOnly?'库存检查完成。':'检查完成。点击中间配件的「展示和实际一起替换」即可开始。');
  }catch(error){message(errorText(error));}finally{lock(false);}
 }
 function resetReport(){
  report=null;expanded.clear();tasks.reset(threshold);clearRetry();drawReport();
  $('#stock-summary').textContent='请重新检查库存。';message('请重新检查库存。');
 }
 $('#stock-results').onclick=e=>{
  const b=e.target.closest('button');if(!b)return;
  if(b.hasAttribute('data-stock-locate'))return api.locate(b.dataset.stockLocate);
  if(b.hasAttribute('data-stock-toggle')){
   const key=b.dataset.stockToggle;if(expanded.has(key))expanded.delete(key);else expanded.add(key);
   drawReport();
  }else if(!readOnly&&b.hasAttribute('data-stock-edit')){
   const row=report.issues.find(r=>r.key===b.dataset.stockEdit);
   tasks.open(row);message('已载入替换任务，核对链接与新配件后点击「预览全部任务」。');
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
  single=b.dataset.scopeBtn==='link';resetReport();scan();
 };
 $('#stock-back').onclick=()=>api.back();
 $('#stock-preview').onclick=async()=>{try{
  invalidate();
  plan=stockReplacementTasksPlan(getConfigs(),getCosts(),getCatalog(),report,tasks.drafts);
  if(api.capturePreview)plan.nasPreview=api.capturePreview(plan.changes.map(row=>row.before));
  if(api.memoryGuard&&!await api.memoryGuard.preview(plan)){invalidate();return;}
  $('#stock-diff').innerHTML=`<pre>${esc(replacementDiff(plan))}</pre>`;
  $('#stock-apply').disabled=!plan.changes.length;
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
   currentButton.dataset.stockRematch=recordId;
   renderHistoryDom();
   return updated;
  }catch(error){
   api.toast?.('任务记录更新失败：'+errorText(error));
   return null;
  }
 }

 async function finishSaved(saved,applyResult=null){
  const operationIds=Array.isArray(applyResult?.operationIds)?applyResult.operationIds:(saved.record.operationIds??[]);
  const nasPlanId=applyResult?.planId??saved.record.nasPlanId??null;
  await persistRecordUpdate(saved.record.id,{
   savePhase:'confirmed',
   saveError:'',
   savedAt:new Date().toISOString(),
   operationIds,
   nasPlanId,
   pendingNasPlanId:null,
  });
  // 保存确认已完成换件记账；页面刷新异常不阻断导图，也不抹除已确认的任务记录。
  try{
   await api.load(single?product?.id:null);
   showSnapshot();
  }catch(refreshError){
   api.toast?.('修改已保存并记入任务记录，但刷新视图失败：'+errorText(refreshError));
  }
  if(saved.layouts.length)return exportImages(saved);
  message('已保存 '+saved.count+' 套配置并记入任务记录。'+imageReport(applyResult));return true;
 }

 async function apply(){
  if(readOnly||busy||!plan)return;
  const approved=plan;
  const chosenLayouts=layouts(),imageAction=takeChoice(choice);showFolder();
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
    api.toast?.('任务预记录写入失败（继续尝试保存）：'+errorText(persistError));
   }
   const applyResult=await api.apply(approved,{imageAction,holdSales:!!$('#stock-hold-sales')?.checked});
   invalidate();retry=saved;
   if(await finishSaved(saved,applyResult))clearRetry();
   else{$('#stock-retry').textContent='仅重导图片';$('#stock-retry').hidden=false;}
  }catch(error){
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
    $('#stock-retry').textContent='重试原保存并导出';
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
    message(errorText(error));$('#stock-retry').textContent=retry?'仅重导图片':'查看原计划';
   }else if(retry){
    message('修改已保存并记入任务记录，导出未全部完成：'+errorText(error));
    $('#stock-retry').textContent='仅补缺 / 重导图片';
   }else{
    await persistRecordUpdate(record.id,{savePhase:'failed',saveError:errorText(error),imagePhase:'idle'});
    message(api.errorText?errorText(error):'保存未完成：'+errorText(error)+'。请重新预览后重试。');
    invalidate();$('#stock-retry').textContent='重新预览';
   }
   $('#stock-retry').hidden=false;
  }finally{lock(false);}
 }
 $('#stock-apply').onclick=apply;
 $('#stock-retry').onclick=async()=>{
  if(busy)return;
  if(retainedPlan&&!retry){await api.openPlan?.();return;}
  if(!retry){$('#stock-preview').click();return;}
  lock(true);
  try{
   // 原保存确认后移除保存回调，后续导图失败只执行纯只读重导，绝不重复提交换件。
   let applyResult=null;
   if(retry.save){applyResult=await retry.save();delete retry.save;}
   if(await finishSaved(retry,applyResult))clearRetry();
  }catch(error){
   message(retry.save?(api.errorText?errorText(error):'保存待确认：'+errorText(error)):'修改已保存并记入任务记录，导出未全部完成：'+errorText(error));
   if(!retry.save)$('#stock-retry').textContent='仅补缺 / 重导图片';
  }finally{lock(false);}
 };
 scan();
 return {drawHistory,refreshHistory,busy:()=>busy,dispose:()=>{void retry?.native?.finish?.().catch(()=>{});void releaseFolder().catch(()=>{});root.replaceChildren();}};
}
