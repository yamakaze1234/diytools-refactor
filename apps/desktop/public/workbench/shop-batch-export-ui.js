/** 全店按唯一 SPU 每批 30 链接真实分批导出弹窗：核对范围 → 真实分批落盘与仅重试失败项 → 按批次衔接现有换图草稿队列。 */
import {
 BATCH_LINK_LIMIT,
 buildShopBatchExportPlan,
 createReplaceDraftsFromBatchExport,
 createShopBatchExportRunner
} from './shop-batch-export.js';
import {normalizeShopPosterTemplate,resolveShopPosterDisplayName} from './shop-poster-template.js';
import {createReplaceStore} from './detail-replace-store.js';
import {MAX_HISTORY_TASKS,projectTaskLists} from './detail-replace-model.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/** 打开全店按唯一 SPU 每批 30 链接真实分批导出二级弹窗。 */
export function openShopBatchExportModal({
 shopId,
 shopName,
 shopShortName='',
 shopSettings={},
 serviceText='',
 configs=[],
 loadConfigDetails=null,
 projectConfig=null,
 renderImage,
 openFolder,
 saveFolder,
 download,
 replaceStore=null,
 readSavedRecord=null,
 readFullConfigs=null,
 readAddonSnapshot=null,
 onDraftsCreated=null,
 onOpenReplaceTasks=null,
 onToast=()=>{}
}){
 const existing=document.getElementById('shop-batch-export-dialog');
 if(existing){
  if(existing.open)existing.close();
  existing.remove();
 }

 const tpl=normalizeShopPosterTemplate(shopId,shopSettings?.posterTemplate);
 const displayName=resolveShopPosterDisplayName(shopId,shopSettings);
 const plan=buildShopBatchExportPlan(configs,{shopId,batchLimit:BATCH_LINK_LIMIT,skuMode:tpl.skuMode});
 const store=replaceStore||createReplaceStore(shopId);

 const dialog=document.createElement('dialog');
 dialog.id='shop-batch-export-dialog';
 dialog.className='shop-batch-export-dialog';
 dialog.setAttribute('aria-label','全店配置按链接分批导出');
 document.body.appendChild(dialog);

 let step=1;
 let runner=null;
 let snapshot=null;
 let activeBatchFilter='all';
 const selectedGroupKeys=new Set();
 const handedOffGroupKeys=new Set();
 let persistedJobs=[];

 async function refreshPersistedJobs(){
  try{
   const all=await store.listJobs(shopId);
   persistedJobs=projectTaskLists(all).history;
  }catch{
   persistedJobs=[];
  }
 }

 function ensureRunner(){
  if(runner)return runner;
  runner=createShopBatchExportRunner(plan,{
   shopId,
   shopName,
   shopShortName,
   shopSettings,
   serviceText,
   loadConfigDetails,
   projectConfig,
   ...(renderImage?{renderImage}:{}),
   ...(openFolder!==undefined?{openFolder}:{}),
   ...(saveFolder!==undefined?{saveFolder}:{}),
   ...(download!==undefined?{download}:{}),
   onProgress:next=>{
    snapshot=next;
    if(step===2&&dialog.isConnected)render();
   }
  });
  snapshot=runner.getSnapshot();
  return runner;
 }

 function copyText(text,label){
  if(navigator.clipboard?.writeText){
   navigator.clipboard.writeText(text).then(()=>onToast(`已复制 ${label}`)).catch(()=>onToast(`复制失败，请手动复制：${text}`));
  }else{
   onToast(`SPU：${text}`);
  }
 }

 function renderStepHeader(){
  const cls=n=>n===step?'active':n<step?'done':'';
  return `<div class="sbe-steps" role="list" aria-label="分批导出步骤">
   <div class="sbe-step ${cls(1)}" role="listitem"><span class="sbe-step-num">1</span><span>核对范围与按链接分批方案</span></div>
   <div class="sbe-step ${cls(2)}" role="listitem"><span class="sbe-step-num">2</span><span>分批导出进度与失败重试</span></div>
   <div class="sbe-step ${cls(3)}" role="listitem"><span class="sbe-step-num">3</span><span>按批次衔接批量换图草稿</span></div>
  </div>`;
 }

 function renderStep1(){
  const skuLabel=tpl.skuMode==='dedicated'?'SKU 专用':'SKU 补白';
  const themeLabel=tpl.theme==='dark'?'深色主题':'浅色主题';
  const missingBanner=plan.missingSpuLinks>0
   ? `<div class="ss-banner ss-banner-amber"><div><strong>提示：</strong>检测到 ${plan.missingSpuLinks} 个链接暂未填 SPU，已按唯一链接独立归批；此类链接支持本地导出图片，但暂不可直接衔接批量换图草稿。</div></div>`
   : '';
  const emptyBanner=plan.totalConfigs===0
   ? `<div class="ss-banner ss-banner-amber"><div>当前店铺暂无可导出的在用配置（已自动跳过回收站、主机模板与未发布草稿链接）。</div></div>`
   : '';

  const rowsHtml=plan.batches.map(batch=>{
   const pill=batch.isFullBatch
    ? `<span class="sbe-tag ok">满批 ${BATCH_LINK_LIMIT} 链接</span>`
    : `<span class="sbe-tag warn">尾批不足${BATCH_LINK_LIMIT}按实际</span>`;
   const linksInner=batch.links.map(link=>{
    const spuPart=link.missingSpu
     ? `<span class="sbe-tag warn">未填 SPU</span>`
     : `<span class="sbe-mono">${esc(link.spu)}</span>`;
    return `<div>${spuPart} · ${esc(link.productName)}（${link.configCount} 套 / ${link.imageCount} 张）${link.missingSpu?' · 仅本地导出':''}</div>`;
   }).join('');
   const detailHtml=batch.linkCount>6
    ? `<details><summary style="cursor:pointer;font-weight:600;">展开查看${esc(batch.batchLabel)}全部 ${batch.linkCount} 个链接明细（${esc(batch.spuRangeLabel)}）</summary><div class="sbe-link-grid">${linksInner}</div></details>`
    : `<div class="sbe-link-grid" style="margin-top:0;">${linksInner}</div>`;
   return `<tr>
    <td><strong>${esc(batch.batchLabel)}</strong></td>
    <td><div>${batch.linkCount} 个链接</div><div style="margin-top:4px;">${pill}</div></td>
    <td>${detailHtml}</td>
    <td>${batch.configCount} 套</td>
    <td>${batch.imageCount} 张</td>
   </tr>`;
  }).join('');

  return `<div class="sbe-body">
   <div class="ss-banner">
    <div><strong>本次导出样式（${esc(shopName)}）：</strong>图片显示店名「${esc(displayName)}」、${themeLabel}、每套输出「清单图 + ${skuLabel}」2 张图；固定按唯一 SPU 每批 <strong>${BATCH_LINK_LIMIT}</strong> 个链接归批，同链接内配置与图片不拆分，尾批不足 ${BATCH_LINK_LIMIT} 按实际数量导出。</div>
   </div>
   ${missingBanner}
   ${emptyBanner}
   <div class="sbe-summary-strip">
    <div class="sbe-stat"><div class="k">覆盖唯一链接</div><div class="v">${plan.totalLinks} 个</div><div class="s">${plan.missingSpuLinks?`含 ${plan.missingSpuLinks} 个未填 SPU`:'均已绑定唯一 SPU'}</div></div>
    <div class="sbe-stat"><div class="k">计划导出配置套数</div><div class="v">${plan.totalConfigs} 套</div><div class="s">同链接内配置绝不拆分</div></div>
    <div class="sbe-stat"><div class="k">预计生成图片总数</div><div class="v">${plan.totalImages} 张</div><div class="s">清单图 ${plan.totalConfigs} + ${skuLabel} ${plan.totalConfigs}</div></div>
    <div class="sbe-stat"><div class="k">分批总数（每批 ${BATCH_LINK_LIMIT} 链接）</div><div class="v">${plan.totalBatches} 批</div><div class="s">${plan.batches.map(b=>b.linkCount).join(' + ')||'0'} 链接</div></div>
   </div>

   ${plan.batches.length?`<div class="ss-panel-box" style="margin-bottom:0;">
    <div class="ss-section-head">
     <h3>按唯一 SPU 分批方案预览（合计 ${plan.totalLinks} 链接 / ${plan.totalConfigs} 套 / ${plan.totalImages} 张）</h3>
     <span class="sbe-rule-pill">固定规则：每批 ${BATCH_LINK_LIMIT} 个唯一 SPU · 同链接不拆 · 尾批按实际</span>
    </div>
    <table class="sbe-plan-table">
     <thead><tr><th style="width:76px;">批次</th><th style="width:136px;">链接数与归批</th><th>包含唯一 SPU 链接（同链接配置与图片不拆）</th><th style="width:82px;">配置套数</th><th style="width:82px;">生成图片数</th></tr></thead>
     <tbody>${rowsHtml}</tbody>
    </table>
   </div>`:''}
  </div>
  <footer class="sbe-footer">
   <span class="ss-hint" style="margin:0;">唯一 SPU 核验：${plan.batches.map(b=>`${b.batchLabel} ${b.linkCount} 链接(${b.configCount}套)`).join(' + ')||'无待导出配置'}</span>
   <div class="sbe-footer-actions">
    <button type="button" id="sbe-back-settings">返回店铺设置</button>
    <button type="button" id="sbe-start-export" class="ss-btn-primary"${plan.totalConfigs===0?' disabled':''}>开始真实分批导出（${plan.totalBatches} 批 · ${plan.totalLinks} 链接 / ${plan.totalConfigs} 套）</button>
   </div>
  </footer>`;
 }

 function renderStep2(){
  const snap=snapshot||ensureRunner().getSnapshot();
  const totalFailed=snap.failedCount??(snap.failedConfigs+(snap.failedManifestCount||0));
  const statusPill=snap.running
   ? `<span class="sbe-tag warn">正在导出…</span>`
   : snap.paused
    ? `<span class="sbe-tag warn">已暂停 · 可继续</span>`
    : totalFailed>0
     ? `<span class="sbe-tag danger">部分失败 · ${totalFailed} 项可重试</span>`
     : snap.completed
      ? `<span class="sbe-tag ok">全部完成</span>`
      : snap.cancelled
       ? `<span class="sbe-tag warn">已取消目录选择</span>`
       : `<span class="sbe-tag">待开始</span>`;

  const fillClass=snap.completed?'done':totalFailed>0?'warn':'';
  const lastErrorAlert=snap.lastError
   ? `<div class="ss-banner ss-banner-red" id="sbe-last-error" role="alert"><div><strong>操作已阻断：</strong>${esc(snap.lastError)}</div></div>`
   : '';
  const failedLines=[
   ...(snap.failedItems||[]).map(it=>`${esc(it.productName)} · ${esc(it.configName)}${it.version?' · '+esc(it.version):''} — ${esc(it.error)}`),
   ...(snap.failedManifests||[]).map(m=>`${esc(m.batchLabel)} 导出清单（${esc(m.path||'导出清单.json')}）写入失败 — ${esc(m.error)}`)
  ];
  const failedAlert=failedLines.length
   ? `<div class="ss-banner ss-banner-red" id="sbe-failed-alert"><div><strong>以下 ${failedLines.length} 项导出未完成（其余已完成批次与配置均已保留，重试将直接写回原目录且不重复覆盖已成功条目）：</strong><div style="margin-top:4px;">${failedLines.join('<br>')}</div></div></div>`
   : '';

  const readyLinkCount=snap.batches.reduce((sum,b)=>sum+b.links.filter(l=>l.readyForHandoff).length,0);

  const batchCards=snap.batches.map(batch=>{
   const bFailTotal=batch.failedConfigs+(batch.manifestFailed?1:0);
   const bTag=batch.status==='done'
    ? `<span class="sbe-tag ok">本批完成</span>`
    : batch.status==='partial'
     ? `<span class="sbe-tag danger">${batch.manifestFailed&&batch.failedConfigs===0?'清单写入失败':`部分失败 (${bFailTotal})`}</span>`
     : batch.status==='running'
      ? `<span class="sbe-tag warn">导出中</span>`
      : `<span class="sbe-tag">等待中</span>`;
   const rangePill=batch.isFullBatch
    ? `<span class="sbe-tag ok">满批 ${BATCH_LINK_LIMIT} 链接</span>`
    : `<span class="sbe-tag warn">尾批不足${BATCH_LINK_LIMIT}按实际</span>`;

   const manifestFailRow=batch.manifestFailed
    ? `<div class="sbe-fail-row" data-manifest-error="${batch.batchIndex}">
     <div><strong>${esc(batch.batchLabel)} 导出清单</strong> · <span class="sbe-mono">${esc(batch.manifestPath||'导出清单.json')}</span></div>
     <span class="sbe-tag danger">清单写入失败：${esc(batch.manifestError)}</span>
    </div>`
    : '';
   const failedRows=batch.failedItems.map(it=>`<div class="sbe-fail-row">
    <div><span class="sbe-mono">${esc(it.spu||'未填 SPU')}</span> · <strong>${esc(it.configName)}</strong>${it.version?' · '+esc(it.version):''}</div>
    <span class="sbe-tag danger">${esc(it.error)}</span>
   </div>`).join('');

   const allRows=batch.links.flatMap(l=>l.items.map(it=>`<div class="sbe-fail-row">
    <div><span class="sbe-mono">${esc(l.spu||'未填 SPU')}</span> · ${esc(l.productName)} · ${esc(it.configName)}</div>
    <span class="sbe-tag ${it.status==='done'?'ok':it.status==='failed'?'danger':'warn'}">${it.status==='done'?'已落盘 (2 张)':it.status==='failed'?`失败：${esc(it.error)}`:it.status==='running'?'渲染中…':'待处理'}</span>
   </div>`)).join('');

   return `<div class="sbe-batch-card" data-batch-index="${batch.batchIndex}">
    <div class="sbe-batch-card-head">
     <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <strong>${esc(batch.batchLabel)}</strong>${bTag}${rangePill}
      <span class="ss-hint" style="margin:0;">${batch.linkCount} 个链接 · 成功 ${batch.doneConfigs}/${batch.configCount} 套（${batch.doneImages}/${batch.imageCount} 张）</span>
     </div>
     <span class="sbe-mono ss-hint" style="margin:0;">${esc(batch.spuRangeLabel)}</span>
    </div>
    ${manifestFailRow}${failedRows}
    <details style="border-top:1px solid var(--ss-border);">
     <summary style="padding:7px 12px;cursor:pointer;font-size:12px;font-weight:600;background:var(--ss-subtle);">展开查看${esc(batch.batchLabel)}全部 ${batch.linkCount} 个链接 / ${batch.configCount} 套配置明细</summary>
     <div>${allRows}</div>
    </details>
   </div>`;
  }).join('');

  return `<div class="sbe-body">
   <div class="ss-panel-box" style="margin-bottom:0;">
    <div class="ss-section-head">
     <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <strong>总体进度：${snap.doneConfigs} / ${snap.totalConfigs} 套（${snap.doneImages} / ${snap.totalImages} 张图 · ${snap.percent}%）</strong>
      <span class="sbe-tag">${snap.totalBatches} 批 · 共 ${snap.totalLinks} 个唯一链接（固定每批 ${BATCH_LINK_LIMIT}）</span>
      ${statusPill}
     </div>
     <div class="ss-head-actions">
      ${snap.running?`<button type="button" id="sbe-pause">暂停导出</button>`:''}
      ${snap.canResume?`<button type="button" id="sbe-resume" class="ss-btn-primary">继续导出</button>`:''}
      ${snap.canRetryFailed?`<button type="button" id="sbe-retry-failed" class="ss-btn-primary">仅重试失败项 (${totalFailed})</button>`:''}
      ${!snap.running?`<button type="button" id="sbe-back-plan">返回核对范围</button>`:''}
     </div>
    </div>
    <div class="sbe-progress-track"><div class="sbe-progress-fill ${fillClass}" style="width:${snap.percent}%;"></div></div>
    ${snap.directory?`<p class="ss-hint" style="margin:8px 0 0;">导出位置：<span class="sbe-mono" id="sbe-export-dir">${esc(snap.directory)}</span></p>`:''}
   </div>

   ${lastErrorAlert}
   ${failedAlert}
   ${batchCards}
  </div>
  <footer class="sbe-footer">
   <span class="ss-hint" style="margin:0;">按每批 ${BATCH_LINK_LIMIT} 个唯一 SPU 导出就绪且清单落盘后，可按 SPU 或按批次衔接现有批量换图草稿。</span>
   <div class="sbe-footer-actions">
    <button type="button" id="sbe-close">关闭窗口</button>
    <button type="button" id="sbe-go-handoff" class="ss-btn-primary"${snap.running||readyLinkCount===0?' disabled':''}>按 SPU 衔接批量换图草稿 →</button>
   </div>
  </footer>`;
 }

 function renderStep3(){
  const snap=snapshot||ensureRunner().getSnapshot();
  const allLinks=snap.batches.flatMap(b=>b.links);
  const visibleLinks=activeBatchFilter==='all'
   ? allLinks
   : allLinks.filter(l=>String(l.batchIndex)===String(activeBatchFilter));
  const readyVisible=visibleLinks.filter(l=>l.readyForHandoff);
  const selectedReadyCount=allLinks.filter(l=>l.readyForHandoff&&selectedGroupKeys.has(l.groupKey)).length;

  const filterButtons=`<button type="button" data-sbe-filter="all" class="${activeBatchFilter==='all'?'active':''}">全部 (${allLinks.length} 链接)</button>`
   +snap.batches.map(b=>`<button type="button" data-sbe-filter="${b.batchIndex}" class="${String(activeBatchFilter)===String(b.batchIndex)?'active':''}">${esc(b.batchLabel)} (${b.linkCount}${b.isTailBatch?'·尾批':''})</button>`).join('');

  const rowsHtml=visibleLinks.map(link=>{
   const checked=selectedGroupKeys.has(link.groupKey);
   const disabled=!link.readyForHandoff;
   const handed=handedOffGroupKeys.has(link.groupKey);
   const stateTag=link.missingSpu
    ? `<span class="sbe-tag warn">未填 SPU · 仅本地导出</span>`
    : link.doneConfigs===0
     ? `<span class="sbe-tag danger">未导出成功</span>`
     : handed
      ? `<span class="sbe-tag ok">已建换图草稿</span>`
      : `<span class="sbe-tag">待衔接</span>`;
   return `<div class="sbe-handoff-row" data-handoff-group="${esc(link.groupKey)}">
    <div><input type="checkbox" data-handoff-check="${esc(link.groupKey)}"${checked?' checked':''}${disabled?' disabled':''} aria-label="勾选 ${esc(link.spu||link.productName)}"></div>
    <div>
     <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
      ${link.missingSpu?'<span class="sbe-tag warn">未填 SPU</span>':`<strong class="sbe-mono">SPU ${esc(link.spu)}</strong><button type="button" data-copy-spu="${esc(link.spu)}" style="min-height:22px;padding:1px 6px;font-size:11px;">复制</button>`}
      <span class="sbe-tag">${esc(link.batchLabel)}</span>
     </div>
     <div class="ss-hint" style="margin:2px 0 0;">${esc(link.productName)}</div>
    </div>
    <div><strong>${link.doneConfigs}/${link.configCount} 套</strong>（${link.doneImages} 张图）</div>
    <div>${stateTag}</div>
    <div><button type="button" data-handoff-single="${esc(link.groupKey)}"${disabled?' disabled':''}>${handed?'再次建单':'建换图草稿'}</button></div>
   </div>`;
  }).join('');

  const jobsHtml=persistedJobs.length
   ? `<table class="sbe-plan-table">
      <thead><tr><th>任务标题</th><th>链接 / 批次</th><th>配置与图片</th><th>状态</th></tr></thead>
      <tbody>${persistedJobs.map(job=>{
       const spus=(job.batchExportMeta?.spus||job.links?.map(l=>l.expectedSpu).filter(Boolean)||[]);
       const spuPreview=spus.length>3?`${spus.slice(0,3).join('、')} 等共 ${spus.length} 个唯一 SPU`:spus.join('、')||'—';
       const cfgCount=job.batchExportMeta?.configCount??job.links?.reduce((s,l)=>s+(l.requestedConfigIds?.length||l.targets?.length||0),0)??0;
       const imgCount=job.batchExportMeta?.imageCount??cfgCount*2;
       return `<tr>
        <td><strong>${esc(job.title||job.jobId)}</strong></td>
        <td class="sbe-mono" style="font-size:11.5px;">${esc(spuPreview)}</td>
        <td>${cfgCount} 套 / ${imgCount} 张</td>
        <td><span class="sbe-tag ok">待审核草稿（不自动发布）</span></td>
       </tr>`;
      }).join('')}</tbody>
     </table>`
   : `<p class="ss-hint" style="margin:6px 0 0;">尚未生成换图草稿；勾选下方已就绪 SPU 链接后点击生成，草稿将写入本店「换图任务」待审核队列。</p>`;

  return `<div class="sbe-body">
   <div class="ss-banner ss-banner-green">
    <div><strong>按 SPU 衔接现有批量换图草稿：</strong>将已成功落盘的清单图与 SKU 图按唯一 SPU 归组写入本店「换图任务」持久化草稿队列（保留最近 ${MAX_HISTORY_TASKS} 条展示规则），<strong>绝不自动发起真实抖店上传或发布</strong>。</div>
   </div>

   <div class="sbe-batch-card">
    <div class="sbe-filter-bar">
     <div class="sbe-filter-tabs" role="group" aria-label="按批次筛选">${filterButtons}</div>
     <button type="button" id="sbe-select-visible-ready"${readyVisible.length===0?' disabled':''}>勾选当前列表全部就绪 SPU (${readyVisible.length})</button>
    </div>
    <div class="sbe-handoff-row head">
     <div></div><div>商品链接（完整唯一 SPU 可复制）</div><div>已导配置套数 / 图片数</div><div>衔接状态</div><div>操作</div>
    </div>
    <div class="sbe-handoff-scroll">${rowsHtml||'<div class="ss-preview-empty">当前筛选下无链接</div>'}</div>
   </div>

   <div class="ss-panel-box" style="margin-bottom:0;">
    <div class="ss-section-head">
     <h3>本店已持久化换图任务草稿（最近 ${persistedJobs.length} / ${MAX_HISTORY_TASKS} 条）</h3>
     ${typeof onOpenReplaceTasks==='function'?`<button type="button" id="sbe-open-replace-tasks">打开换图任务队列</button>`:''}
    </div>
    ${jobsHtml}
   </div>
  </div>
  <footer class="sbe-footer">
   <span class="ss-hint" style="margin:0;">共 ${snap.totalLinks} 个唯一链接（${snap.totalBatches} 批 · 每批上限 ${BATCH_LINK_LIMIT}），当前已勾选 ${selectedReadyCount} 个就绪 SPU</span>
   <div class="sbe-footer-actions">
    <button type="button" id="sbe-back-progress">← 返回导出进度</button>
    <button type="button" id="sbe-create-drafts" class="ss-btn-primary"${selectedReadyCount===0?' disabled':''}>为已选 ${selectedReadyCount} 个 SPU 生成换图草稿</button>
   </div>
  </footer>`;
 }

 async function handleCreateDrafts(keys){
  try{
   const result=await createReplaceDraftsFromBatchExport({
    shopId,
    shopName,
    snapshot,
    selectedGroupKeys:keys,
    store,
    readSavedRecord,
    readFullConfigs,
    readAddonSnapshot
   });
   for(const k of keys)handedOffGroupKeys.add(k);
   await refreshPersistedJobs();
   if(typeof onDraftsCreated==='function')onDraftsCreated(result);
   onToast(`已生成换图草稿（${result.spuCount} 个 SPU / ${result.configCount} 套 / ${result.imageCount} 张图），未自动发布`);
   render();
  }catch(error){
   onToast(error?.message||String(error));
  }
 }

 function bindCurrentStep(){
  dialog.querySelector('#sbe-header-close').onclick=()=>dialog.close();

  if(step===1){
   dialog.querySelector('#sbe-back-settings').onclick=()=>dialog.close();
   dialog.querySelector('#sbe-start-export').onclick=async()=>{
    step=2;
    const r=ensureRunner();
    render();
    await r.start();
    snapshot=r.getSnapshot();
    render();
   };
   return;
  }

  if(step===2){
   const pauseBtn=dialog.querySelector('#sbe-pause');
   if(pauseBtn)pauseBtn.onclick=()=>{runner?.pause();onToast('正在完成当前套后暂停导出…');};
   const resumeBtn=dialog.querySelector('#sbe-resume');
   if(resumeBtn)resumeBtn.onclick=async()=>{
    try{await runner?.resume();}
    catch(error){onToast(error?.message||String(error));}
    snapshot=runner?.getSnapshot();
    render();
   };
   const retryBtn=dialog.querySelector('#sbe-retry-failed');
   if(retryBtn)retryBtn.onclick=async()=>{
    try{await runner?.retryFailed();}
    catch(error){onToast(error?.message||String(error));}
    snapshot=runner?.getSnapshot();
    render();
   };
   const backBtn=dialog.querySelector('#sbe-back-plan');
   if(backBtn)backBtn.onclick=()=>{step=1;render();};
   dialog.querySelector('#sbe-close').onclick=()=>dialog.close();
   dialog.querySelector('#sbe-go-handoff').onclick=async()=>{
    step=3;
    await refreshPersistedJobs();
    render();
   };
   return;
  }

  if(step===3){
   dialog.querySelectorAll('[data-sbe-filter]').forEach(btn=>{
    btn.onclick=()=>{
     activeBatchFilter=btn.dataset.sbeFilter;
     render();
    };
   });
   dialog.querySelectorAll('[data-handoff-check]').forEach(cb=>{
    cb.onchange=()=>{
     if(cb.checked)selectedGroupKeys.add(cb.dataset.handoffCheck);
     else selectedGroupKeys.delete(cb.dataset.handoffCheck);
     render();
    };
   });
   dialog.querySelectorAll('[data-copy-spu]').forEach(btn=>{
    btn.onclick=()=>copyText(btn.dataset.copySpu,`SPU ${btn.dataset.copySpu}`);
   });
   dialog.querySelectorAll('[data-handoff-single]').forEach(btn=>{
    btn.onclick=()=>void handleCreateDrafts([btn.dataset.handoffSingle]);
   });
   const selectAllBtn=dialog.querySelector('#sbe-select-visible-ready');
   if(selectAllBtn)selectAllBtn.onclick=()=>{
    const allLinks=snapshot.batches.flatMap(b=>b.links);
    const vis=activeBatchFilter==='all'?allLinks:allLinks.filter(l=>String(l.batchIndex)===String(activeBatchFilter));
    for(const l of vis)if(l.readyForHandoff)selectedGroupKeys.add(l.groupKey);
    render();
   };
   const openTasksBtn=dialog.querySelector('#sbe-open-replace-tasks');
   if(openTasksBtn)openTasksBtn.onclick=()=>{
    dialog.close();
    onOpenReplaceTasks?.();
   };
   dialog.querySelector('#sbe-back-progress').onclick=()=>{step=2;render();};
   dialog.querySelector('#sbe-create-drafts').onclick=()=>{
    const keys=[...selectedGroupKeys];
    if(keys.length)void handleCreateDrafts(keys);
   };
  }
 }

 function render(){
  dialog.innerHTML=`<div class="sbe-header">
   <div class="sbe-header-left">
    <h2>全店配置按链接分批导出</h2>
    <span class="ss-scope-chip"><span class="ss-shop-dot" data-shop="${esc(shopId)}"></span>${esc(shopName)} · 固定每批 ${BATCH_LINK_LIMIT} 个唯一 SPU</span>
   </div>
   <button type="button" id="sbe-header-close" class="close" aria-label="关闭分批导出弹窗">×</button>
  </div>
  ${renderStepHeader()}
  ${step===1?renderStep1():step===2?renderStep2():renderStep3()}`;
  bindCurrentStep();
 }

 dialog.addEventListener('close',()=>{void runner?.dispose?.().catch(()=>{});dialog.remove();},{once:true});
 render();
 dialog.showModal();
 return {
  dialog,
  plan,
  getSnapshot:()=>snapshot,
  getRunner:()=>runner
 };
}
