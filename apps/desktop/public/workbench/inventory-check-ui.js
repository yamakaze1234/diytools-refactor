import {stockMatchLinks,stockMatchPicker} from './stock-match-picker.js';
import {workbenchPreferences} from './workbench-preferences.js';
import {isProductDraft} from './product-drafts.js';
// 库存全屏页按同一报告筛选和分组，替换业务继续使用统一预览与保存校验。
import {replacementDiff} from './global-batch.js';
import {checkInventory,stockReplacementTasksPlan,validateStockReplacement,inventoryThreshold,savedInventoryThreshold,inventoryCategories,stockMoney} from './inventory-check-data.js';
import {inventoryShell,drawInventoryResults,stockTime} from './inventory-check-view.js';
import {stockTaskEditor} from './inventory-check-tasks.js';
import {inventoryLinks} from './inventory-export.js';
import {sourceImageEntries} from './source-sync-data.js';
import {renderPoster} from './poster.js';
import {makeZip} from './zip.js';
import {openImageFolderSession,canOpenImageFolder} from './folder-export.js';
import {stockHistory,stockHistoryRecord} from './inventory-check-history.js';

export function openInventoryCheck(api){
 const {root,esc,getConfigs:getAllConfigs,getCosts,shop,product,download,getCatalog}=api;
 const $=selector=>root.querySelector(selector);
 const readOnly=api.readOnly===true;
 let single=!!api.single,threshold=savedInventoryThreshold(),report,plan,retry,busy=false,visible=[],folder=null,retainedPlan=false;
 const history=readOnly?null:stockHistory(shop.id);
 const filters={status:'issues',category:'',group:'status'},expanded=new Set();
 // 保留检查前的分区信息，区分“跳过草稿”和“检查过且无异常”。
 const getConfigs=()=>single?getAllConfigs().filter(c=>c.productId===product?.id&&c.shopId===shop.id&&!c.deletedAt):getAllConfigs();
 const skippedDrafts=()=>getConfigs().some(c=>c.shopId===shop.id&&!c.deletedAt&&isProductDraft(c));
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
 const layouts=()=>[...root.querySelectorAll('[data-stock-layout]:checked')].map(el=>el.dataset.stockLayout);
 const showFolder=()=>{
  const native=canOpenImageFolder();$('#stock-folder-controls').hidden=!layouts().length;
  $('#stock-pick-folder').hidden=!native;$('#stock-clear-folder').hidden=!folder;
  const path=$('#stock-folder-path');
  path.textContent=folder?.directory||(native?'未选路径 · 保存时选择文件夹':'将下载 ZIP 文件');
  path.title=folder?.directory||'';path.classList.toggle('has-path',!!folder?.directory);
 };
 const pickExportParent=()=>openImageFolderSession('批量替换',{direct:true});
 const releaseFolder=async()=>{const unused=folder;folder=null;if(unused)await unused.finish();};
 for(const box of root.querySelectorAll('[data-stock-layout]'))box.onchange=showFolder;
 $('#stock-pick-folder').onclick=async()=>{
  lock(true);
  try{const opened=await pickExportParent();if(opened&&!opened.cancelled){const prior=folder;folder=opened;await prior?.finish();showFolder();}}
  catch(error){message(errorText(error));}finally{lock(false);}
 };
 $('#stock-clear-folder').onclick=async()=>{try{await releaseFolder();}catch(error){message(errorText(error));}finally{showFolder();}};
 showFolder();
 const lock=value=>{busy=value;root.inert=value;$('#stock-scan').disabled=value;};
 const clearRetry=()=>{
  retainedPlan=false;
  const previous=retry;retry=null;$('#stock-retry').hidden=true;
  void previous?.native?.finish().catch(()=>{});
 };
 const snapshot=()=>checkInventory(getConfigs(),getCosts(),shop.id,threshold,getCatalog());
 const tasks=stockTaskEditor({$,esc,getCatalog,getCosts,getConfigs:getAllConfigs,shop,invalidate,drawReport});
 // 当前保存结果和历史记录共享同一个编号、回执和未完成清单。
 const currentButton=$('#stock-direct');
 const validIdentity=value=>/^\d{1,24}$/.test(value)&&(typeof value!=='number'||Number.isSafeInteger(value));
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
 function drawHistory(){
  if(!history)return;
  const records=history.read();$('#stock-history-count').textContent=records.length+'/3';
  $('#stock-history-tab').setAttribute('aria-label','任务记录（'+records.length+'/3）');
  const cost=p=>esc(p.name)+' <small>#'+esc(p.goodsId)+' · ERP ¥'+stockMoney(p.erp)+' · 核算 ¥'+stockMoney(p.tax)+'</small>';
  const delta=value=>Number.isFinite(value)?(value>0?'+':'')+stockMoney(value)+' 元':'未知';
  const current=records.find(row=>row.id===currentButton.dataset.stockRematch);
  currentButton.hidden=!api.rematch||!current;
  if(current){
   currentButton.textContent=matchLabel(current)+' · 仅更新原套餐';
   currentButton.disabled=current.matching?.ids?.length===0;
  }
  const cards=records.map(row=>{
   // 同名链接按 ID 区分，旧记录缺少 ID 时仍能按链接名展示。
   const live=effective(row),links=Map.groupBy(live,c=>c.productId??c.product);
   return `<article class="history-card"><header class="history-card-head"><div><strong>${esc(stockTime(Date.parse(row.savedAt)))}</strong>
    ${row.shopName?`<span class="badge badge-cat">${esc(row.shopName)}</span>`:''}</div><small>${links.size} 个链接 · ${live.length} 套${row.configs.length>live.length?` · 跳过草稿 ${row.configs.length-live.length} 套`:''}</small></header>
    <div class="history-card-body">${row.tasks.map(task=>{
     const sample=task.comparisons[0];
     return `<div class="history-item-box"><div><b>${cost(task.before)}</b></div><div class="history-arrow">↳ 替换为：<b>${cost(task.after)}</b></div>
      <div class="history-tags"><span class="badge badge-cat">${task.qty==null?'保持数量':'统一 ×'+esc(task.qty)}</span>
       ${sample?`<span class="badge badge-transit">ERP 价差 ${delta(sample.erp)}</span><span class="badge badge-transit">核算价差 ${delta(sample.tax)}</span>${task.comparisons.length>1?'<small>首条示例</small>':''}`:''}
       ${task.adjustment?`<span class="badge badge-low">到手价 ${delta(task.adjustment)}</span>`:''}</div></div>`;
    }).join('')}
    <p class="history-export-note">${row.images?`已导出 ${esc(row.images)} 张图片 · ${esc(row.directory||'ZIP 下载')}`:'本次未导出图片'}</p>
    <details><summary class="history-links-toggle">涉及链接与配置</summary><ul class="history-links-detail">${[...links.values()].map(configs=>
     `<li>${esc(configs[0].product)} · ${esc(configs.map(c=>c.name).join('、'))}</li>`).join('')}</ul></details>
    ${api.rematch?`<div class="history-card-actions"><small>仅更新原套餐，不修复订单</small><button type="button" class="wb-btn wb-btn-primary wb-btn-sm" data-stock-rematch="${esc(row.id)}" ${row.matching?.ids?.length===0?'disabled':''}>${esc(matchLabel(row))}</button></div>`:''}
    </div></article>`;
  }).join('');
  $('#stock-history').innerHTML=`<div class="history-tip"><span>仅保留最近 <b>3 次</b>已保存任务${api.rematch?'，可直接匹配已绑定套餐':''}。</span><span class="badge badge-cat">${records.length} / 3</span></div>
   ${cards||'<p>暂无已保存的替换记录。</p>'}`;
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
 $('#stock-history').onclick=currentButton.onclick=async event=>{
  const id=event.target.closest('[data-stock-rematch]')?.dataset.stockRematch;
  const record=history?.read().find(row=>row.id===id);if(!record||!api.rematch||busy)return;
  lock(true);
  try{
   const all=record.configs.map(c=>c.id),previous=record.matching;
   if(previous&&(!Array.isArray(previous.ids)||typeof previous.unknown!=='boolean'||!previous.jobId))
    throw Error('匹配记录不完整，请先核验原任务。');
   const configIds=[...new Set(previous?.ids??all)];
   if(!configIds.length||!configIds.every(id=>all.includes(id)))throw Error('记录中的待匹配范围无效。');
   const save=matching=>{
    const existing=history.read().find(row=>row.id===id);
    if(!existing)throw Error('替换记录已移除，无法保存回执。');
    // 旧窗口的延迟轮询不能重新占用已取消或已由下一批接管的记录。
    if(existing.cancelledJobs?.includes(matching.jobId)||
       (existing.matching?.jobId!==previous?.jobId&&existing.matching?.jobId!==matching.jobId))
     throw Error('匹配记录已变化，请重新查看。');
    // 未勾选和筛查跳过项不能并入未知回执，也不能因本批完成而消失。
    const queued=previous?.unknown?previous.queued??[]:configIds.filter(key=>!sent.has(key));
    matching=matching.unknown?{...matching,queued}:{...matching,ids:[...new Set([...matching.ids,...queued])]};
    if(JSON.stringify(existing.matching)===JSON.stringify(matching))return;
    history.update(id,{matching});
    if(root.isConnected&&$('#stock-history'))drawHistory();
   };
   let sent=new Set();
   const submit=selection=>{
    // 其他窗口已提交、或上次请求丢失回执时，原清单不能再次发送。
    const latest=history.read().find(row=>row.id===id);
    if(!latest||JSON.stringify(latest.matching)!==JSON.stringify(previous))
     throw Error('任务记录已变化，请关闭清单并回读原任务。');
    return api.rematch({configIds,shopId:shop.id,sourceLabel:'来自替换记录 '+stockTime(Date.parse(record.savedAt)),
     recordId:'stock-'+id,save,previous,selection,markSent:ids=>{sent=new Set(ids);}});
   };
   if(previous?.unknown){await submit();return;}
   const rows=selectable(record);
   if(!rows.length)throw Error('没有可匹配的正式配置，请核对店铺、SPU 和 SKU。');
   await stockMatchPicker({rows,excluded:new Set(record.omitted),remember:omitted=>history.update(id,{omitted}),esc,run:submit});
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
 async function exportImages(saved){
  const configs=inventoryLinks(getConfigs(),shop.id).filter(g=>saved.productIds.includes(g.id)).flatMap(g=>g.configs);
  const entries=sourceImageEntries(configs,saved.exportScope==='changed'?saved.changedIds:null,saved.skuMode,saved.layouts,{nested:true});
  if(!entries.length)throw Error('当前没有可导出的配置图');
  if(api.memoryGuard&&!await api.memoryGuard.images(entries)){message('修改已保存，已取消导图。');return false;}
  let native=saved.native;
  if(folder||(!native&&canOpenImageFolder())){
   const selected=folder||await pickExportParent();
   if(selected.cancelled){message('配置已保存，已取消选择文件夹。可重试导出。');return false;}
   try{await selected.openSubfolder(saved.batchName);}
   catch(error){if(selected!==folder) await selected.finish().catch(()=>{});throw error;}
   // 重试继续使用已创建的目录；主动改选父目录时，新建一批并重新出图。
   void native?.finish().catch(()=>{});
   native=saved.native=selected;
   folder=null;showFolder();
   saved.exported.clear();saved.manifests=0;
  }
  const failures=[],files=[];
  for(const [i,entry] of entries.entries()){
   if(native&&saved.exported.has(entry.name))continue;
   message('修改已保存，正在生成 '+(i+1)+'/'+entries.length+'：'+entry.config.name);
   try{
    const result=await renderPoster(entry.config,1400);if(result.overflow)throw Error('内容超出画布，请调整版式');
    const blob=await new Promise(resolve=>result.canvas.toBlob(resolve,'image/png'));if(!blob)throw Error('图片生成失败');
    const file={name:entry.name,bytes:new Uint8Array(await blob.arrayBuffer())};
    if(native){const receipt=await native.append(file);if(!receipt.ok||!receipt.files?.length)throw Error(receipt.error||'未收到图片保存回执');saved.exported.set(entry.name,receipt.files.at(-1));}
    else files.push(file);
   }catch(error){failures.push({name:entry.name,error:errorText(error)});}
  }
  const success=native?[...saved.exported.values()]:files.map(file=>file.name);
  const summary={createdAt:new Date().toISOString(),expected:entries.length,success,failures};
  // 每次尝试留下自己的明细，既保留失败证据，也不覆盖上次写入的文件。
  const manifest={name:saved.manifests?'导出结果_'+(saved.manifests+1)+'.json':'导出结果.json',
   bytes:new TextEncoder().encode(JSON.stringify(summary,null,2))};
  if(native){
   const receipt=await native.append(manifest);
   if(receipt.ok&&receipt.files?.length)saved.manifests++;
   else failures.push({name:manifest.name,error:receipt.error||'未收到导出明细回执'});
  }else{
   files.push(manifest);
   download(makeZip(files.map(file=>({...file,name:saved.batchName+'/'+file.name}))),saved.batchName+'.zip');
  }
  updateHistory(saved,{directory:native?.directory||'',images:success.length});
  message('修改已保存，导出 '+success.length+'/'+entries.length+' 张图片。'+(failures.length?'可查看导出明细并重试。':''));
  if(failures.length)throw Error(failures.length+' 项导出失败：'+failures[0].error);
  return true;
 }
 // 保存回执和导出分别记录。重复读取回执或重试图片不生成新的任务记录。
 function updateHistory(saved,fields){
  try{
   if(!saved.recorded){history.save(saved.record);saved.recorded=true;}
   if(fields)history.update(saved.record.id,fields);
   currentButton.dataset.stockRematch=saved.record.id;
   drawHistory();
  }catch(error){api.toast?.('配置已保存，任务记录无法写入本机：'+errorText(error));}
 }
 async function finishSaved(saved){
  updateHistory(saved);
  await api.load(single?product?.id:null);
  showSnapshot();
  if(saved.layouts.length)return exportImages(saved);
  message('已保存 '+saved.count+' 套配置。');return true;
 }
 async function apply(){
  if(readOnly||busy||!plan)return;
  const approved=plan;
  const saved={count:plan.changes.length,productIds:plan.productIds,changedIds:plan.changes.map(c=>c.id),
   exportScope:$('#stock-export-scope').value,layouts:layouts(),skuMode:$('#stock-sku-mode').value,record:stockHistoryRecord(approved,shop),
   batchName:'批量替换_'+stockTime(Date.now()).slice(0,10),exported:new Map(),manifests:0};
  lock(true);clearRetry();
  try{
   validateStockReplacement(approved,getConfigs(),getCosts(),getCatalog());
   await api.apply(approved,{holdSales:!!$('#stock-hold-sales')?.checked});invalidate();retry=saved;
   if(await finishSaved(saved))clearRetry();else{$('#stock-retry').textContent='重试导出';$('#stock-retry').hidden=false;}
  }catch(error){
   if(error.retryStockSave){
    invalidate();retry={...saved,save:error.retryStockSave};message(api.errorText?errorText(error):'保存待确认：'+errorText(error));$('#stock-retry').textContent='重试原保存并导出';
   }else if(error.nasPlanId&&(error.nasPlanProgress?.rejected||error.code==='NAS_PLAN_CLEANUP_FAILED')){
    invalidate();retainedPlan=true;
    // 已经确认的配置按原结果记历史，后续只允许核对计划或接续导出。
    if(error.nasPlanProgress?.confirmed===saved.count){updateHistory(saved);retry=saved;}
    message(errorText(error));$('#stock-retry').textContent=retry?'重试刷新与导出':'查看原计划';
   }else if(retry){message('修改已保存，刷新或导出未完成：'+errorText(error));$('#stock-retry').textContent='重试刷新与导出';}
   else{message(api.errorText?errorText(error):'保存未完成：'+errorText(error)+'。请重新预览后重试。');invalidate();$('#stock-retry').textContent='重新预览';}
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
   // 原保存确认后移除保存回调，后续导图失败只重试出图。
   if(retry.save){await retry.save();delete retry.save;}
   if(await finishSaved(retry))clearRetry();
  }catch(error){
   message(retry.save?(api.errorText?errorText(error):'保存待确认：'+errorText(error)):'修改已保存，刷新或导出未完成：'+errorText(error));
   if(!retry.save)$('#stock-retry').textContent='重试刷新与导出';
  }finally{lock(false);}
 };
 scan();
 return {drawHistory,busy:()=>busy,dispose:()=>{void retry?.native?.finish().catch(()=>{});void releaseFolder().catch(()=>{});root.replaceChildren();}};
}
