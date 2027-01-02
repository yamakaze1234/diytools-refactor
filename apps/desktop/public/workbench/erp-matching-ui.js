import {createTaskCard} from './task-card.js';
import {scanStockBindings} from './stock-match-picker.js';
import {releaseStockMatch} from './inventory-check-history.js';
/** 匹配任务独立于价格表；关闭弹窗可继续后台处理同一份冻结快照。 */
import {matchingStamp} from './erp-matching-model.js';
import {matchingAdvice,actions,actionCounts,esc,renderMatchRow,renderValidationRow,updatePrompt} from './erp-matching-view.js';
import {runtimeBannerHtml,bindRuntimeBanner} from './erp-runtime-ui.js';

const phases={manual_closed:'已人工结束',previewing:'正在只读预览',preview:'请核对预览',running:'正在匹配',needs_review:'需要只读核验',recovering:'正在只读核验',done:'已完成',failed:'未完成',stopped:'已停止',partial:'部分完成'};
const pageSize=50;
// 只读阶段不复用原批累计作为分子，旧组件缺少分母时也不伪造百分比。
function progressLabel(task){
 const r=task.recoveryProgress;
 if(task.phase==='recovering')return r?'本轮只读核验 '+r.finished+' / '+r.total:'正在只读核验';
 return (phases[task.phase]??task.phase)+' '+(task.finished??0)+' / '+(task.total??task.items.length);
}
function completePreview(job,repairOnly=false){
 const counters=job?.actionCounts;
 if(job?.matchingProtocol!==2||job.supportsShopMatching!==true||job.phase!=='preview'||typeof job.previewDigest!=='string'||!job.previewDigest||
  !counters||typeof counters!=='object'||Array.isArray(counters)||!Number.isSafeInteger(job.total)||job.total<1)return false;
 const actions=Object.entries(counters);
 return actions.every(([action,count])=>['already','create','update','reuse','updateBind','conflict'].includes(action)&&Number.isSafeInteger(count)&&count>=0)&&
  actions.reduce((total,[,count])=>total+count,0)===job.total&&job.hasConflicts===((counters.conflict??0)>0)&&
  (repairOnly?counters.already>0:(counters.create??0)+(counters.update??0)+(counters.reuse??0)+(counters.updateBind??0)>0);
}
const unlinkedCount=counts=>(counts.create??0)+(counts.reuse??0)+(counts.updateBind??0);
const autoRepairRecordPrefix='auto-repair-';
const autoRepairStorageKey='diy-erp-order-repair-v1:';
const autoRepairActions=new Set(['create','reuse','updateBind']);
const isAutoRepairTask=task=>typeof task?.recordId==='string'&&task.recordId.startsWith(autoRepairRecordPrefix);
const repairSourceId=task=>isAutoRepairTask(task)?task.recordId.slice(autoRepairRecordPrefix.length):task?.id;
const repairActor=session=>session?.connected&&session.user?JSON.stringify([session.domain??'',session.user]):null;
const sameRepairIdentity=(a,b)=>['configId','shopId','spu','sku'].every(k=>String(a[k])===String(b[k]));
// 组件按货号返回 BOM 字典，键顺序与预览无关。
const bomStamp=bom=>JSON.stringify(Object.entries(bom??{}).sort(([a],[b])=>a.localeCompare(b)));
// 明确协商新能力，旧组件只允许用户主动打开原只读流程。
export function supportsDirectUpdate(session){
 return session?.connected===true&&session.supportsDirectUpdate===true&&session.supportsShopMatching===true;
}
function packageRequest(job,updateOnly){
 // 此处仅用于手动确认的旧预览流程，订单修复只能从独立按钮发起。
 if(updateOnly&&unlinkedCount(job.actionCounts)&&job.supportsUpdateOnly!==true)throw Error('请先更新 ERP 组件，再单独更新原套餐。');
 return {matchingProtocol:2,jobId:job.id,previewDigest:job.previewDigest,confirmRematch:true,
  ...(updateOnly&&job.supportsUpdateOnly===true?{updateOnly:true}:{}),...(job.hasConflicts?{skipConflicts:true}:{})};
}
// 以全批统计和冻结编号核对范围，不能根据当前页或筛选出的几条记录决定写哪些配置。
export function matchingExecutionScope(job,ids,repairOnly=false){
 if(!completePreview(job,repairOnly)||ids.length!==job.total||new Set(ids).size!==ids.length)return null;
 // 仅修复已一致行，不能因翻页、筛选或混合预览而扩大写入范围。
 if(repairOnly){
  const rows=job.alreadyIds,selected=new Set(ids),blocked=new Set(job.conflictIds);
  return Array.isArray(rows)&&rows.length===job.actionCounts.already&&new Set(rows).size===rows.length&&
   rows.every(id=>selected.has(id)&&!blocked.has(id))?rows:null;
 }
 if(!job.hasConflicts)return ids;
 if(!Array.isArray(job.conflictIds)||job.conflictIds.length!==job.actionCounts.conflict)return null;
 const blocked=new Set(job.conflictIds),eligible=ids.filter(id=>!blocked.has(id));
 return eligible.length===ids.length-job.actionCounts.conflict?eligible:null;
}
function executionLabel(job){
 const counts=actionCounts(job),unlinked=unlinkedCount(counts);
 if(counts.update)return `仅更新原套餐（${counts.update} 套）`;
 if(counts.updateBind)return `匹配并绑定（${unlinked} 套）`;
 if(unlinked)return `新建或复用套餐（${unlinked} 套）`;
 return '暂无可匹配项';
}
// 其余行已一致时无需开启写任务，修正异常后也只需重查这些编号。
function retryConflictsOnly(job){
 const counts=job?.actionCounts;
 return job?.phase==='preview'&&job.hasConflicts&&Array.isArray(job.conflictIds)&&
  job.conflictIds.length===counts?.conflict&&counts.conflict>0&&counts.conflict+(counts.already??0)===job.total;
}
function executionPrompt(job,updateOnly){
 const counts=actionCounts(job);
 const skip=counts.conflict?`本次跳过 ${counts.conflict} 套异常配置。\n`:'';
 if(updateOnly)return skip+updatePrompt(counts.update,unlinkedCount(counts));
 return skip+`新建 ${counts.create??0} 套，更新原套餐 ${counts.update??0} 套，复用 ${counts.reuse??0} 套，更新原套餐并绑定 ${counts.updateBind??0} 套。\n确认按预览匹配套餐？`;
}
const panelHtml=`<section id="erp-match-panel">
 <header class="erp-controls">${runtimeBannerHtml}<div class="erp-control-row">
 <div class="erp-account"><span id="erp-match-session" role="status">正在读取本机 ERP 状态…</span><button type="button" id="erp-match-switch">连接账号</button><button id="erp-match-disconnect" type="button" hidden>断开</button></div>
  <span id="erp-match-summary"></span><button type="button" id="erp-match-preview">只读预览</button><button type="button" class="primary" id="erp-match-direct">直接匹配（更新和新建）</button><label id="erp-auto-orders-label"><input id="erp-match-auto-orders" type="checkbox" checked>匹配成功后自动修复当前未匹配订单</label><button type="button" id="erp-match-background" hidden>转到后台运行</button></div>
 <div class="erp-control-row" id="erp-order-repair" hidden><span id="erp-order-repair-result" role="status"></span><button id="erp-order-repair-manual" type="button" hidden>修复本批未匹配订单</button></div>
 <div class="erp-control-row" id="erp-review-tools" hidden>
 <button type="button" id="erp-review-list">待核验 / 待继续记录</button>
 <select id="erp-review-select" aria-label="原账号待核验记录" hidden></select>
 <button type="button" id="erp-review-open" hidden>查看原任务</button>
 </div>
 <div class="erp-control-row" id="erp-review-choice" hidden>
 <label><input id="erp-review-all" type="checkbox">跨页全选</label>
 <span id="erp-review-count" role="status"></span>
 <button type="button" id="erp-review-clear">取消选择</button>
 <button type="button" id="erp-review-close" hidden>人工核对后结束</button></div>
 <details id="erp-match-login"><summary>连接本机 ERP</summary><form id="erp-match-login-form" autocomplete="off"><label>ERP 账号<input id="erp-match-user" autocomplete="off"></label><label>ERP 密码<input id="erp-match-password" type="password" autocomplete="new-password"></label><button id="erp-match-connect" class="primary">连接 ERP</button></form></details></header>
 <div id="erp-match-notice" role="status" hidden></div>
 <div id="erp-match-cancel-confirm" hidden><div><strong>确认取消剩余匹配任务？</strong><span>当前进行中的这套会先完成写入与回读核验，其余套不再写入；结束后自动清空匹配界面。</span></div>
 <div><button type="button" id="erp-match-continue">继续执行</button><button type="button" class="erp-btn-danger" id="erp-match-confirm-stop">确认取消</button></div></div>
 <div class="erp-summary"><div id="erp-filters" role="group" aria-label="筛选匹配动作"></div><span id="erp-match-progress"></span></div>
 <div id="erp-match-results" class="erp-match-scroll"><table><colgroup><col style="width:25%"><col style="width:145px"><col></colgroup><thead><tr><th>配置 / SPU / SKU</th><th>动作 / 回执</th><th>差异与目标 BOM</th></tr></thead><tbody></tbody></table></div>
 <div id="erp-match-pager" hidden><button type="button" data-erp-page="prev">上一页</button><span></span><button type="button" data-erp-page="next">下一页</button></div>
 <footer class="erp-footer"><div><span id="erp-match-message" role="status"></span><span id="erp-match-hint"></span></div><div class="erp-footer-actions">
 <button type="button" id="erp-match-orders" hidden>仅修复未关联订单</button>
 <button type="button" id="erp-match-all" hidden>匹配全部套餐</button>
 <button type="button" class="primary" id="erp-match-resume" hidden>继续剩余任务</button><button id="erp-match-recover" hidden>只读核验远端结果</button><button id="erp-match-retry" hidden>重新预览未完成项</button><button type="button" id="erp-match-cancel" class="erp-btn-danger" hidden>取消任务</button><button id="erp-match-close">关闭</button><button class="primary" id="erp-match-execute" disabled>暂无可匹配项</button></div></footer></section>`;

export function createErpMatchingUi(api){
 let job=null,selected=0,panel=null,timer=null,disposed=false,offset=0,filter='all',revision=0;
 let previewStamp=null,previewIds=[],previewJobId=null,dismissed=null,connected=false,available=true,submitting=false,lastRows=null;
 // 勾选只属于当前窗口、原任务版本与当前筛选，不存入跨账号缓存。
 const pickedReviews=new Set();
 // 原批必须完整核验，不能按可见页或尚存在的配置缩小写入范围。
 let rejectedRevision=null;
 function resumeProblem(task,scope){
  if(!task?.resumeIds?.length||task.active)return '';
  if(rejectedRevision&&rejectedRevision===task.resumeRevision)return '原批快照与当前配置不一致，无法续跑。';
  if(!scope)return '';
  if(task.recordId?.startsWith('stock-')&&scope.history?.read().some(row=>row.id===task.recordId.slice(6)&&row.cancelledJobs?.includes(task.id)))
   return '原任务已取消，仅供查看。请从库存替换记录重新勾选。';
  if(scope.shop!==task.resumeShop)return '请切换到原店铺 '+task.resumeShop+' 后查看原任务。';
  const missing=task.resumeIds.filter(id=>!scope.ids.has(id));
  return missing.length?'当前店铺配置列表缺少 '+missing.length+' 套，无法整批续跑。':'';
 }
 const scopeName=()=>filter==='all'?'全部':filter==='remaining'?'未处理':actions[filter];
 function reviewScope(){
  const targets=job?.reviewTargets;
  if(!openedReview||openedReview.jobId!==job?.id||job.phase!=='needs_review'||!job.reviewRevision||
     openedReview.revision!==job.reviewRevision||!Array.isArray(targets)||targets.length!==job.reviewCount||
     targets.some(r=>typeof r.configId!=='string'||!r.configId)||new Set(targets.map(r=>r.configId)).size!==targets.length)return null;
  return filter==='all'?targets:targets.filter(r=>r.action===filter);
 }
 let supportsReviews=false,reviews=[],openedReview=null;
 let pollError='',panelError='',validationError=null,background=null,supportsDirect=false,supportsCreate=false,autoSubmitting=false,supportsSkip=false,supportsShopMatching=false;

 let confirmCancel=false,cancelling=null,clearing=null,noticeElement=null,noticeTimer=null,doneNoticeSnapshot=null;
 let orderRepairBusy=false,orderRepairActor=null,latestRepairId=null;
 const registrationErrors=new Map();
 const floatHub=()=>globalThis.window?.workbenchBackgroundTasksHub??null;
 const unregisterFloat=floatHub()?.registerSource?.('erp-matching',{
  onOpen:()=>open(false),
  onDismiss:()=>{doneNoticeSnapshot=null;dismiss();update();}
 })??null;
 const clearedKey='diy-erp-matching-cleared-v1';
 let clearedId=null;
 const dismissalKey='diy-erp-matching-dismissed-v1';
 const storage=()=>api.storage===undefined?globalThis.localStorage:api.storage;
 function readRepair(id){return id?JSON.parse(storage()?.getItem(autoRepairStorageKey+id)??'null'):null;}
 function saveRepair(entry){
  const store=storage(),key=autoRepairStorageKey+entry.id;
  const json=JSON.stringify({...entry,updatedAt:Date.now()});
  store?.setItem(key,json);
  // 没有持久回执就不能请求 ERP，避免刷新或另一窗口重复发送。
  if(store?.getItem(key)!==json)throw Error('订单修复台账无法保存。');
  latestRepairId=entry.id;
 }
 function repairRecords(){
  const store=storage(),records=[];
  for(let index=0;index<(store?.length??0);index++){
   const key=store.key(index);
   if(key?.startsWith(autoRepairStorageKey))records.push(readRepair(key.slice(autoRepairStorageKey.length)));
  }
  return records.filter(Boolean);
 }
 function visibleRepair(){
  const inScope=entry=>entry&&entry.actor===orderRepairActor&&(!api.currentShopId||entry.localShopId===api.currentShopId());
  try{
   if(job){const entry=readRepair(repairSourceId(job));return inScope(entry)?entry:null;}
   const latest=readRepair(latestRepairId);
   return inScope(latest)?latest:repairRecords().filter(inScope).sort((a,b)=>b.updatedAt-a.updatedAt)[0]??null;
  }catch{return null;}
 }
 function repairLock(fn){
  if(!globalThis.navigator?.locks)throw Error('当前窗口无法取得订单修复防重锁。');
  // 同一工作台的多个窗口共享原生组件和本机台账，预览与发送必须在同一把锁内完成。
  return navigator.locks.request(autoRepairStorageKey,fn);
 }
 function registerRepair(id,items,session){
  const actor=repairActor(session),localShopId=items.find(item=>item.localShopId)?.localShopId;
  if(!actor||!localShopId||!items.every(item=>!item.localShopId||item.localShopId===localShopId))return;
  try{
   if(!readRepair(id))saveRepair({id,actor,localShopId,stage:'selected',automatic:panel?.querySelector('#erp-match-auto-orders')?.checked===true,
    versions:Object.fromEntries(items.filter(item=>item.localShopId).map(item=>[item.configId,item.savedVersion]))});
  }catch{registrationErrors.set(id,'套餐匹配可继续。订单修复台账无法保存，本批未自动发起。');}
 }
 try{clearedId=storage()?.getItem(clearedKey);}catch{}
 try{dismissed=JSON.parse(storage()?.getItem(dismissalKey)??'null');}catch{}
 // 沿用旧存储键，只按任务编号判断；旧记录中的阶段和进度不会让浮条重新出现。
 function rememberDismissal(value){
  dismissed=value;
  try{if(value)storage()?.setItem(dismissalKey,JSON.stringify(value));else storage()?.removeItem(dismissalKey);}catch{}
 }
 function dismiss(){if(job)rememberDismissal({id:job.id});}

 const details=new Map(),busy=()=>Boolean(job?.active);
 const terminalReceipt=()=>job&&!busy()&&['done','partial','failed','stopped','manual_closed'].includes(job.phase);
 const canRecover=()=>['needs_review','failed','partial','stopped'].includes(job?.phase);
 const floating=document.createElement('aside');
 floating.className='erp-match-floating';floating.hidden=true;floating.setAttribute('aria-label','ERP 后台匹配进度');
 const host=document.querySelector('#workbench-background-tasks')??document.body;
 host.append(floating);
 const request=(action,payload={})=>{
  // 主动执行或核验会继续同一任务；新预览则等收到新任务编号再显示。
  if(dismissed&&['match_execute','match_recover'].includes(action)){rememberDismissal(null);update();}
  return api.request({action,payload});
 };
 const partName=id=>api.partName?.(String(id));
 // 提示只播放一次，普通轮询和表格勾选变化都不能重新开始四秒计时。
 let matchCard;
 function hideNotice(){
  clearTimeout(noticeTimer);
  if(!noticeElement)return;
  noticeElement.hidden=true;
  noticeElement.classList.remove('is-closing','is-done-toast');
  noticeElement.replaceChildren();
  noticeElement=null;
 }
 function showNotice(task,reason){
  hideNotice();
  const modal=panel?.closest('dialog[open]');
  if(!modal&&reason)return;
  const element=modal?panel.querySelector('#erp-match-notice'):floating;
  const counts=actionCounts(task);
  const summary=task.direct&&!task.allowCreate?`更新 ${counts.update??0} 套 · 已一致 ${counts.already??0} 套`:`新建 ${counts.create??0} 套 · 更新 ${counts.update??0} 套 · 已一致 ${counts.already??0} 套`+(counts.updateBind?` · 更新并绑定 ${counts.updateBind} 套`:'')+(counts.reuse?` · 复用 ${counts.reuse} 套`:'');
  const total=task.total??task.items.length;
  const remaining=task.unfinishedIds?.length??Math.max(0,total-(task.finished??0));
  let message=modal?`✓ 本次 ERP 匹配已全部完成（${summary}），界面已自动清空`:`✓ ERP 匹配已完成 ${total}/${total}`;
  // 订单修复独立受理，平台回执不代表订单已全部修复。
  if(task.scanSummary)message+=' · '+task.scanSummary;
  if(task.orderRepairCount)message='✓ ERP 已受理 '+task.orderRepairCount+' 个 SKU 的订单修复，请在 ERP 订单页核对结果。';
  if(reason){
   message=reason==='running'?`已取消剩余 ${remaining} 套（已核验完成 ${total-remaining} 套），匹配界面已清空。`:
    ['preview','previewing'].includes(reason)?'已取消本次预览快照，匹配界面已清空。':'已取消本次匹配任务，匹配界面已清空。';
  }
  if(element===floating){matchCard=null;floating.classList.remove('is-running','is-attention','is-done');}
  element.dataset.kind=reason?'cancelled':'done';
  element.classList.toggle('is-done-toast',!modal);
  element.innerHTML=`<strong>${esc(message)}</strong>${modal?'':`<span>${esc(summary)}</span>`}<small>自动收起</small><div class="erp-notice-bar"></div>`;
  noticeElement=element;element.hidden=false;
  if(!reason){
   doneNoticeSnapshot={
    taskId:task.id||'erp-done',
    kind:'done',
    badge:'已完成',
    title:total>0?`ERP 匹配 · ${total}/${total}`:'ERP 匹配已完成',
    subtitle:task.orderRepairCount?`ERP 已受理 ${task.orderRepairCount} 个 SKU 的订单修复`:(summary||'全部匹配完成，点击可回到工作台查看详情'),
    progress:100,
    countText:total>0?`${total}/${total}`:'',
    actionLabel:'看结果',
    dismissible:true
   };
   floatHub()?.publish?.('erp-matching',doneNoticeSnapshot);
  }else{
   doneNoticeSnapshot=null;
   floatHub()?.publish?.('erp-matching',null);
  }
  noticeTimer=setTimeout(()=>{
   element.classList.add('is-closing');
   noticeTimer=setTimeout(hideNotice,350);
  },4000);
 }
 // 只有旧组件拒绝清理动作时才记住编号。磁盘故障等真实清理错误继续提示并允许重试。
 async function clearTask(task,reason){
  if(clearing)return clearing;
  clearing=(async()=>{
   try{
    const result=await request('match_clear',{jobId:task.id});
    if(result.job?.active){job=result.job;return;}
    // 明确取消与离页停止分开处理。只在清空成功后解除库存记录对旧回执的占用。
    if(reason&&task.remainingCount&&task.recordId?.startsWith('stock-')){
     if(result.job!==null)throw Error('取消回执不完整，请重新查看原任务。');
     if(releaseStockMatch(task,api.resumeScope?.()))api.onStockChange?.();
    }
   }catch(error){
    if(!/不支持|未知操作|UNKNOWN_ACTION|unsupported|unknown action|SQL 操作请通过/i.test(error?.message??String(error)))throw error;
    clearedId=task.id;
    try{storage()?.setItem(clearedKey,clearedId);}catch{}
   }
   if(task.bindingJobId&&background?.id===task.id)task.scanSummary=background.message;
   job=null;previewStamp=null;previewJobId=null;previewIds=[];details.clear();
   background=null;confirmCancel=false;cancelling=null;
   filter='all';offset=0;lastRows=null;panelError='';pollError='';validationError=null;
   rememberDismissal(null);
   if(!disposed){update();showNotice(task,reason);}
  })();
  try{await clearing;}finally{clearing=null;if(!disposed)update();}
 }
 async function allTaskRows(task,fullBom=false){
  if(!Number.isSafeInteger(task.total)||task.total<1)throw Error('ERP 回执范围无效。');
  const check=next=>next?.id===task.id&&next.phase===task.phase&&next.previewDigest===task.previewDigest;
  const rows=[];
  for(let offset=0;offset<task.total;offset+=pageSize){
   const result=await request('match_status',{offset,limit:pageSize,filter:'all',probeReviews:true});
   if(!check(result.job))throw Error('ERP 任务或预览已变化，请查看原任务。');
   for(let row of result.job.items??[]){
    // 普通页只返回前 40 个货号，较长 BOM 必须读取完整明细。
    if(fullBom&&row.expectedTotal>Object.keys(row.expected??{}).length){
     const detail=(await request('match_detail',{jobId:task.id,configId:row.configId})).job;
     if(!check(detail)||detail.items?.length!==1||detail.items[0].configId!==row.configId)throw Error('ERP 套餐明细已变化。');
     row=detail.items[0];
    }
    rows.push(row);
   }
  }
  if(rows.length!==task.total||new Set(rows.map(row=>row.configId)).size!==task.total)throw Error('ERP 回执范围不完整。');
  return rows;
 }
 function orderScopeHeld(items,id,actor){
  return repairRecords().some(entry=>entry.id!==id&&entry.actor===actor&&
   entry.rows?.some(row=>['sending','unknown'].includes(row.state)&&items.some(item=>item.shopId===row.shopId&&String(item.sku)===row.sku)));
 }
 function orderRepairMessage(entry){
  if(!entry||entry.stage==='skipped')return '';
  if(entry.stage==='selected')return '套餐核验后，将按本批勾选状态处理订单修复。';
  const accepted=entry.rows?.filter(row=>row.state==='accepted').length??0;
  const result=accepted?`ERP 已受理 ${accepted} 个 SKU 的订单修复，请在 ERP 订单页核对实际结果。`:'';
  const pending={pending:'可手动修复本批未匹配订单。',checking:orderRepairBusy?'正在只读核对订单修复范围。':'订单修复预览已暂停，请查看当前 ERP 任务。',
   sending:job?.id===entry.childId&&job.active?'订单修复已提交，等待 ERP 受理回执。':'已有订单修复发送记录，请核对原回执。',
   unknown:'订单修复回执未确认，已停发，请核对 ERP 订单页。',blocked:'订单修复已停止。',closed:'待核验项已人工结束。'};
  const counts=entry.rows?.reduce((out,row)=>{out[row.state]=(out[row.state]??0)+1;return out;},{});
  return [`已核验套餐 ${entry.verified??0} 套。`,result,pending[entry.stage],counts?.blocked?`未执行或未受理 ${counts.blocked} 个 SKU。`:'',entry.message].filter(Boolean).join(' ');
 }
 async function verifyRepairActor(entry){
  if(disposed||repairActor(await api.request({action:'status'}))!==entry.actor)throw Error('ERP 账号或工作台已变化。');
 }
 async function repairSnapshots(entry){
  const current=await api.snapshots(entry.rows.map(row=>row.configId),{verifyFresh:true,shopId:entry.localShopId});
  if(current.length!==entry.rows.length||current.some((item,index)=>!sameRepairIdentity(item,entry.rows[index])||
    item.localShopId!==entry.localShopId||item.saved!==true||item.savedVersion!==entry.versions[item.configId]))
   throw Error('本批配置版本、店铺或 SKU 已变化，请重新核对。');
  return current;
 }
 async function sendOrderRepair(entry){
  let next=null,submitted=false;
  const recordId=autoRepairRecordPrefix+entry.id,ids=entry.rows.map(row=>row.configId);
  try{
   await verifyRepairActor(entry);
   if(orderScopeHeld(entry.rows,entry.id,entry.actor))throw Error('同店 SKU 有未确认的订单修复回执，请核对 ERP 订单。');
   const snapshots=await repairSnapshots(entry);
   const original=(await request('match_status')).job;
   if(original?.active||original&&original.id!==entry.id)throw Error('当前 ERP 任务已变化，请先处理当前任务。');
   // 子任务走已签组件的独立只读预览和 repairOnly 协议。先保留套餐成功回执。
   saveRepair({...entry,stage:'checking'});
   next=(await request('match_preview',{items:snapshots,mode:'rematch',matchingProtocol:2,recordId})).job;
   if(!next?.id||next.recordId!==recordId)throw Error('订单修复预览回执不符。');
   const childId=next.id;
   entry={...entry,childId};
   saveRepair({...entry,stage:'checking'});
   while(next?.phase==='previewing'&&!disposed){
    await new Promise(resolve=>setTimeout(resolve,250));
    next=(await request('match_status')).job;
    if(next?.id!==childId||next.recordId!==recordId)throw Error('订单修复预览已被其他任务替换。');
   }
   if(next?.phase!=='preview')throw Error(next?.message||'订单修复未取得完整预览。');
   if(!Array.isArray(next.alreadyIds))throw Error('当前 ERP 组件不支持独立修复订单，请更新 ERP 组件。');
   if(matchingExecutionScope(next,ids,true)?.length!==ids.length){
    const consistent=new Set(next.alreadyIds);
    const changed=entry.rows.filter(row=>!consistent.has(row.configId)).map(row=>row.sku);
    throw Error((changed.length?`SKU ${changed.slice(0,12).join('、')}${changed.length>12?' 等':''}`:'本批 SKU')+' 的绑定或 BOM 已变化，订单修复已停止。');
   }
   const previewRows=new Map((await allTaskRows(next,true)).map(row=>[row.configId,row]));
   for(const row of entry.rows){
    const found=previewRows.get(row.configId);
    if(!found||!sameRepairIdentity(found,row)||found.action!=='already'||found.blockCode||
      String(found.goodsId)!==row.goodsId||bomStamp(found.expected)!==row.bom)
     throw Error('SKU '+row.sku+' 的店铺、套餐或 BOM 已变化，订单修复已停止。');
   }
   if(matchingStamp(await repairSnapshots(entry))!==matchingStamp(snapshots))throw Error('配置、草稿或店铺附加已变化。');
   await verifyRepairActor(entry);
   const current=(await request('match_status')).job;
   if(disposed||api.currentShopId&&api.currentShopId()!==entry.localShopId||current?.id!==childId||
      current.recordId!==recordId||current.phase!=='preview'||current.previewDigest!==next.previewDigest)
    throw Error('订单修复预览已变化，请核对原任务。');
   // 先落盘在途状态。超时、崩溃、应答丢失均只能核对原编号，不能重新发送。
   entry={...entry,versions:undefined,stage:'sending',rows:entry.rows.map(row=>({...row,bom:undefined,state:'sending'}))};
   saveRepair(entry);
   submitted=true;
   next=(await request('match_execute',{matchingProtocol:2,jobId:childId,previewDigest:next.previewDigest,repairOnly:true,recordId})).job;
   if(next?.id!==childId||next.recordId!==recordId)throw Error('订单修复执行回执不符。');
   return next;
  }catch(error){
   const unknown=submitted;
   saveRepair({...entry,stage:unknown?'unknown':'blocked',message:api.errorText(error),
    rows:entry.rows.map(row=>({...row,state:unknown?'unknown':'blocked',...(unknown?{}:{reason:'发前核验未通过'})}))});
   if(!entry.childId)return null;
   // 取回当前可见回执；预览失败或回查失败时仍保留台账供原账号核对。
   const receipt=await request('match_status').catch(()=>null);
   return receipt?.job?.id===entry.childId&&receipt.job.recordId===recordId?receipt.job:null;
  }
 }
 async function processSourceRepair(task,manual=false){
  if(!task||orderRepairBusy)return;
  const first=readRepair(task.id);
  if(!first||first.stage!==(manual?'pending':'selected'))return;
  orderRepairBusy=true;
  update();
  try{
   const next=await repairLock(async()=>{
    let entry=readRepair(task.id);
    if(!entry||entry.stage!==(manual?'pending':'selected'))return null;
    if(!manual){
     const rows=(await allTaskRows(task,true)).filter(row=>row.state==='verified'&&autoRepairActions.has(row.action)&&
      !row.blockCode&&!row.pendingStep&&Object.hasOwn(entry.versions,row.configId));
     const shops=new Set(rows.map(row=>row.shopId));
     const identities=new Set(rows.map(row=>JSON.stringify([row.shopId,row.sku])));
     if(shops.size>1||identities.size!==rows.length||rows.some(row=>!/^\d+$/.test(row.goodsId)||!/^\d+$/.test(row.sku)||
        !/^\d+$/.test(row.spu)||!row.expectedTotal||Object.keys(row.expected??{}).length!==row.expectedTotal))
      throw Error('本批已核验 SKU 的店铺、绑定或 BOM 证据不完整。');
     entry={...entry,stage:rows.length?'pending':'skipped',verified:task.verifiedCount??rows.length,
      rows:rows.map(({configId,shopId,spu,sku,goodsId,expected})=>({configId,shopId,spu:String(spu),sku:String(sku),goodsId:String(goodsId),bom:bomStamp(expected),state:'pending'}))};
     saveRepair(entry);
     if(!rows.length||!entry.automatic)return null;
    }
    return sendOrderRepair(entry);
   });
   if(next)await acceptJob(next);
  }catch(error){
   const current=readRepair(task.id);
   if(current&&['selected','pending','checking'].includes(current.stage)){
    try{saveRepair({...current,stage:'blocked',message:api.errorText(error)});}catch{registrationErrors.set(task.id,api.errorText(error));}
   }
   panelError={text:api.errorText(error),code:error?.code};
  }finally{orderRepairBusy=false;update();}
 }
 async function recordRepairResult(task){
  if(task.active||!['done','partial','needs_review','failed','stopped','manual_closed'].includes(task.phase))return;
  const id=repairSourceId(task),initial=readRepair(id);
  if(!initial||!['sending','unknown'].includes(initial.stage)||initial.childId!==task.id)return;
  await repairLock(async()=>{
   const entry=readRepair(id);
   if(!entry||!['sending','unknown'].includes(entry.stage)||entry.childId!==task.id)return;
   const receipts=new Map((await allTaskRows(task)).map(row=>[row.configId,row]));
   const rows=entry.rows.map(row=>{
    const receipt=receipts.get(row.configId);
    if(!receipt||!sameRepairIdentity(receipt,row)||String(receipt.goodsId)!==row.goodsId)
     return {...row,state:'unknown',reason:'本机回执范围不一致'};
    if(receipt.orderRepair==='confirmed')return {...row,state:'accepted'};
    if(receipt.state==='manual_closed')return {...row,state:'closed',reason:'已人工核对并结束'};
    if(receipt.pendingStep?.operation==='repair_orders'||
       task.phase==='needs_review'&&receipt.state==='needs_review')
     return {...row,state:'unknown',reason:'ERP 受理回执待核对'};
    return {...row,state:'blocked',reason:receipt.reason||'本次未获 ERP 受理'};
   });
   const stage=rows.some(row=>row.state==='unknown')?'unknown':rows.some(row=>row.state==='closed')?'closed':rows.some(row=>row.state==='blocked')?'blocked':'accepted';
   saveRepair({...entry,rows,stage,message:task.message||''});
  });
 }
 async function acceptJob(next){
  // Worker 重启或另一窗口替换任务时，旧的取消意图不可作用于新任务。
  if(cancelling&&next?.id!==cancelling.id)cancelling=null;
  // 同一份旧预览的轮询不能盖掉刚发现的校验问题。
  if(next&&(next.active||next.id!==job?.id||next.phase!==job?.phase)){
   validationError=null;panelError='';
  }
  if(next?.id!==job?.id||next?.reviewRevision!==job?.reviewRevision||next?.phase!=='needs_review')pickedReviews.clear();
  job=next?.id===clearedId?null:next;
  // 只读核验后可能仅剩部分异常，确认框使用最新回执版本和未决数量。
  if(openedReview&&job?.id===openedReview.jobId&&job.reviewRevision){
   openedReview={...openedReview,revision:job.reviewRevision,count:job.reviewCount};
  }
  if(job?.direct&&!busy()&&background?.id===job.id&&background.recordId===job.recordId){
   const ids=job.unfinishedIds;
   if(!Array.isArray(ids)||ids.length+job.verifiedCount+(job.manualClosedCount||0)!==job.total||job.total!==background.ids.length||
    new Set(ids).size!==ids.length||ids.some(id=>!background.ids.includes(id)))throw Error('未完成项回执不符，请核验。');
   // 续跑保留原批和完整范围，重开记录只能查看任务，不能自动发起新批。
   const hold=job.phase==='needs_review'||job.remainingCount>0;
   const ended=!hold&&job.resumeAttempt&&ids.length;
   background.save({jobId:job.id,ids:hold?background.ids:ended?[]:ids,unknown:hold,...(ended?{excluded:ids.length}:{}),...(job.remainingCount?{remaining:job.remainingCount}:{})});
  }
  const reason=job&&cancelling?.id===job.id?cancelling.phase:null;
  // 当前套回读失败时保留待核验状态，避免将未知写入显示成已成功收尾。
  const interruptedWrite=reason==='running'&&!busy()&&!['stopped','done'].includes(job.phase);
  if(interruptedWrite)cancelling=null;
  // 只有用户在库存匹配中明确取消才释放余项。离页停止保留原批续跑入口。
  const cancelStock=cancelling?.explicit&&reason==='running'&&job?.recordId?.startsWith('stock-')&&job.phase==='stopped'&&job.reviewCount===0&&job.remainingCount>0;
  if(job?.direct&&reason&&!busy())cancelling=null;
  const received=job;
  let repair;
  try{
   if(isAutoRepairTask(received))await recordRepairResult(received);
   else if(!reason&&!received?.active&&['done','partial'].includes(received?.phase)&&
      !received.reviewCount&&!received.recordId&&!received.actualAppend&&!received.updateOnly){
    await processSourceRepair(received);
    repair=readRepair(received.id);
   }
  }catch(error){
   // 台账读取或更新失败时仍保留套餐匹配及 ERP 的原始回执。
   registrationErrors.set(received.id,'订单修复台账无法核对。'+api.errorText(error));
  }
  if(received!==job){update();return;}
  if(cancelStock&&!busy()){await clearTask(job,reason);return;}
  const keepReceipt=registrationErrors.has(job?.id)||repair&&repair.stage!=='skipped';
  if(job&&!busy()&&((job.phase==='done'&&!keepReceipt&&(!job.recordId||background?.id===job.id))||(reason&&!interruptedWrite&&!job.direct))){
   await clearTask(job,reason);
  }else{
   if(job?.phase!=='running')confirmCancel=false;
   update();
  }
 }
 // 在途只读调用可能尚未返回；先移除已取消的预览，后台继续等待读取线程退出。
 function visibleJob(){return cancelling?.phase==='previewing'?null:job;}
 function publishFloatState(task,source){
  const hub=floatHub();
  if(task&&!(dismissed&&dismissed.id===task.id)){
   doneNoticeSnapshot=null;
   const recovering=task.phase==='recovering';
   const total=recovering?(task.recoveryProgress?.total??0):(task.total??task.items?.length??0);
   const finished=recovering?(task.recoveryProgress?.finished??0):(task.finished??0);
   const countText=total>0?`${finished}/${total}`:'';
   const child=isAutoRepairTask(task),repair=child?visibleRepair():null;
   const kind=task.active?'running':task.phase==='done'?'done':'attention';
   const progress=kind==='done'?100:(total>0?Math.max(0,Math.min(100,Math.round((finished/total)*100))):null);
   const badge=child?(task.active?'处理中':repair?.stage==='accepted'?'已受理':'待核对'):recovering?'核验中':task.phase==='previewing'?'预览中':task.active?'匹配中':
    task.phase==='needs_review'?'待核验':task.phase==='preview'?'待确认':task.phase==='done'?'已完成':'需处理';
   const title=child?'ERP 订单修复':task.active
    ?(countText?`ERP 匹配 · ${countText}`:'ERP 匹配')
    :task.phase==='needs_review'
     ?(countText?`ERP 匹配待核验 · ${countText}`:'ERP 匹配待核验')
     :task.phase==='done'
      ?(countText?`ERP 匹配 · ${countText}`:'ERP 匹配已完成')
      :(countText?`ERP 匹配需处理 · ${countText}`:'ERP 匹配需处理');
   const subtitle=child?(orderRepairMessage(repair)||task.message||'请核对订单修复受理回执。'):source
    ?(source.label+(source.message?' · '+source.message:''))
    :(task.message||(task.phase==='needs_review'?'存在待只读核验项，请确认原批次':task.active?'后台匹配进行中':(phases[task.phase]??'请查看任务状态')));
   if(noticeElement!==floating){
    if(!matchCard){
     matchCard=createTaskCard(floating,{dismissLabel:'关闭匹配提示'});
     matchCard.open.dataset.erpTask='';
     matchCard.close.dataset.erpDismiss='';
    }
    // 直接保留预览、核验与部分完成的阶段说明，统计优先于来源时间显示。
    const label=task.active&&!child?title:(child?title+' · ':'ERP 匹配 · ')+progressLabel(task);
    const summary=source?.message||subtitle;
    const detail=summary.replace(/^已绑定候选 (\d+) 套 · 未绑定 (\d+) 套 · 异常 (\d+) 套$/,'候选 $1 · 未绑 $2 · 异常 $3');
    matchCard.update({kind,pill:badge,title:label,sub:detail,pct:progress,dismissible:true,tooltip:subtitle});
   }
   hub?.publish('erp-matching',{
    taskId:task.id||'erp-current',
    kind,
    badge,
    title,
    subtitle,
    progress,
    countText,
    actionLabel:kind==='attention'?'立即处理':kind==='done'?'看结果':'查看任务',
    dismissible:!task.active
   });
   return;
  }
  hub?.publish('erp-matching',doneNoticeSnapshot);
 }
 function update(){
  const task=visibleJob();
  // 已有任务的核验按任务编号进行，取消表格勾选后仍可从工具栏进入。
  const reviewOnly=selected===0&&(canRecover()||supportsReviews);
  api.onLabel?.(task?.active?progressLabel(task):reviewOnly?'查看 ERP 匹配任务':`ERP 勾选匹配 (${selected})`,!task?.active&&selected===0&&!reviewOnly);
  if(job&&dismissed&&job.id!==dismissed.id)rememberDismissal(null);
  if(noticeElement===floating&&job)hideNotice();
  const source=background&&(background.id===job?.id||!background.id)?background:null;
  if(noticeElement!==floating){
   const hide=!task||Boolean(dismissed&&dismissed.id===job.id);
   if(floating.hidden!==hide)floating.hidden=hide;
   if(!task&&matchCard){floating.replaceChildren();matchCard=null;floating.classList.remove('is-running','is-attention','is-done');}
  }
  publishFloatState(task,source);
  if(panel?.isConnected)renderJob();
 }
 floating.onclick=event=>{
  if(event.target.closest('[data-erp-dismiss]')){dismiss();update();}
  if(event.target.closest('[data-erp-task]'))void open(false);
 };
 function schedulePoll(){
  clearTimeout(timer);
  if(!disposed&&!submitting&&!orderRepairBusy&&(busy()||cancelling||job?.phase==='done'&&!job.recordId&&!visibleRepair()||panel?.isConnected))
   timer=setTimeout(refresh,busy()?600:2500);
 }
 async function refresh(){
  if(disposed||orderRepairBusy)return;
  clearTimeout(timer);
  const token=++revision;
  try{
   const result=await request('match_status',{offset,limit:pageSize,filter,probeReviews:true});
   if(token===revision&&!disposed){pollError='';supportsReviews=result.supportsReviewQueue===true;await acceptJob(result.job);}
  }catch(error){if(token===revision){
   pollError={text:api.errorText(error),code:error?.code};update();
  }}
  finally{if(token===revision)schedulePoll();}
 }
 // 只在发起新操作前过滤，未知回执的恢复始终核对原任务全量身份。
 function effectiveIds(ids,shopId){
  if(!api.matchingScope)return ids;
  const scope=api.matchingScope(ids,shopId);
  if(scope.skipped)api.toast?.('已跳过 '+scope.skipped+' 套商品草稿，剩余 '+scope.ids.length+' 套。');
  return scope.ids;
 }
 async function direct(ids,{source=null,retry=null,panelGuard=null}={}){
  const original=ids;
  ids=effectiveIds(ids,source?.shopId);
  if(source?.bindingJobId&&ids.length!==original.length)throw Error('正式配置范围有变化，请重新勾选。');
  if(!ids.length&&original.length)return;
  if(!ids.length||ids.length>500||new Set(ids).size!==ids.length)throw Error('请勾选 1–500 套不重复的已保存配置。');
  const session=await api.request({action:'status'});
  // 库存与换件记录仍只更新原套餐，重试沿用原回执授权。
  const allowCreate=!source&&(retry?retry.allowCreate===true:true);
  if(!supportsDirectUpdate(session)||allowCreate&&session.supportsDirectCreate!==true)
   throw Error('请连接 ERP 并更新支持直接匹配的组件。');
  const items=await api.snapshots(ids,{verifyFresh:true,allowIssues:true,shopId:source?.shopId});
  if(disposed||panelGuard&&(panel!==panelGuard||!panelGuard.closest('dialog[open]'))||items.length!==ids.length||
   items.some((item,i)=>item.configId!==ids[i])||(!source&&!retry&&matchingStamp(api.selectedIds())!==matchingStamp(original)))
   throw Error('匹配范围已变化，请重新选择。');
  if(source?.bindingJobId&&items.some(item=>{
   const row=source.candidates.get(item.configId);
   return !row||['shopId','spu','sku'].some(k=>String(item[k])!==row[k]);
  }))throw Error('店铺、SPU 或 SKU 已变化，请重新勾选。');
  // 提交前冻结选择和任务号。旧预览的摘要、确认及后台意图不会进入直接写入。
  const jobId=crypto.randomUUID().replaceAll('-','');
  if(allowCreate&&!source)registerRepair(jobId,items,session);
  hideNotice();offset=0;filter='all';details.clear();previewStamp=null;previewJobId=null;validationError=null;
  previewIds=ids;background=source;
  if(source){
   source.id=jobId;source.ids=ids;source.markSent?.(ids);
   source.save({jobId,ids,unknown:true});
   source.registered?.();
  }
  const payload={matchingProtocol:2,mode:'rematch',updateOnly:!allowCreate,...(allowCreate?{allowCreate:true}:{}),items,jobId,
   ...(source?{recordId:source.recordId,bindingJobId:source.bindingJobId}:{}),...(retry?{retryJobId:retry.id}:{})};
  let next;
  try{next=(await request('match_direct',payload)).job;}
  catch(error){
   // 响应丢失只能按原编号回查，绝不重发。
   next=(await request('match_status')).job;
   if(next?.id!==jobId)throw error;
  }
  if(next?.id!==jobId||next.direct!==true||next.updateOnly!==!allowCreate||(next.allowCreate===true)!==allowCreate||next.recordId!==payload.recordId||next.bindingJobId!==payload.bindingJobId)
   throw Error('直接匹配回执不符，请核验原任务。');
  await acceptJob(next);
 }
 async function startBackgroundRematch({configIds,shopId,sourceLabel,recordId,save,previous,selection,markSent}){
  if(submitting||clearing||cancelling)throw Error('已有 ERP 匹配任务，请处理完成后再开始。');
  submitting=true;autoSubmitting=true;
  try{
   clearTimeout(timer);++revision;
   const status=await request('match_status',{probeReviews:true,probeBindings:true});
   let current=status.job;
   const source={id:previous?.jobId,label:sourceLabel,recordId,shopId,save,ids:configIds};
   if(previous?.unknown){
    // 记录重开后只接管对应回执，未知结果不能触发下一次写入。
    if(current?.id!==previous.jobId&&!current?.active&&status.supportsReviewQueue){
     const list=await request('match_recover',{reviewCommand:'list'});
     const entry=list.reviews.find(r=>r.jobId===previous.jobId&&r.recordId===recordId);
     if(entry)current=(await request('match_recover',{reviewCommand:'open',jobId:entry.jobId,recordId,revision:entry.revision})).job;
    }
    if(!current?.direct||current.id!==previous.jobId||current.recordId!==recordId)
     throw Error('原匹配回执不可用，请人工核验，禁止重复写入。');
    background=source;
    await acceptJob(current);
    if(job?.phase==='needs_review')await acceptJob((await request('match_recover',{jobId:job.id,recordId})).job);
    if(job)await open(false);
    return;
   }
   await acceptJob(current);
   if(busy()||job?.phase==='needs_review'&&!job.supportsReviewQueue)throw Error('已有 ERP 匹配任务待完成或核验。');
   // 用户点击后才查绑定。筛查不占用 500 套提交额度，所有页核对完成前禁止直接写。
   const {items,progress,signal,screened}=selection;
   const allowed=new Set(configIds);
   if(!items.length||new Set(items.map(r=>r.configId)).size!==items.length||items.some(r=>!allowed.has(r.configId)))
    throw Error('勾选范围与换件记录不一致。');
   const session=await api.request({action:'status'});
   if(!supportsDirectUpdate(session))throw Error('请先在 ERP 匹配中连接账号并更新组件。');
   const scan=await scanStockBindings(request,status,recordId,items,progress,signal);
   if(!scan||signal.aborted||disposed)return false;
   screened(scan.results);
   const candidates=scan.results.filter(r=>r.action==='bound'&&r.state==='previewed'&&/^[1-9]\d{0,23}$/.test(r.goodsId));
   const ids=[...new Set(candidates.map(r=>r.configId))];
   const unbound=scan.results.filter(r=>r.action==='unbound').length;
   const summary='已绑定候选 '+ids.length+' 套 · 未绑定 '+unbound+' 套 · 异常 '+(items.length-ids.length-unbound)+' 套';
   progress(summary);
   if(!ids.length||ids.length>500){
    progress(summary+(ids.length?'。超过 500 套，请缩小勾选范围。':'。没有可更新项。'));
    await request('match_clear',{jobId:scan.id});
    return false;
   }
   const conflicts=scan.results.filter(r=>r.blockCode==='BINDING_CONFLICT');
   if(conflicts.length&&!confirm('共用套餐或绑定冲突，已阻断相关 SKU：'+scan.blocks.skus.join('、')+'。仅继续更新其他 '+ids.length+' 套？')){
    await request('match_clear',{jobId:scan.id});
    progress('已取消，未提交更新。');return false;
   }
   source.bindingJobId=scan.id;source.ids=ids;source.message=summary;
   source.candidates=new Map(candidates.map(r=>[r.configId,r]));
   source.registered=selection.registered;source.markSent=markSent;progress(summary+' · 正在核对已保存配置…');
   try{await direct(ids,{source});}
   catch(error){
    // 仅清理未进入提交的筛查。已登记的写任务保留原编号，禁止重新发起。
    if(source.id===previous?.jobId)await request('match_clear',{jobId:scan.id});
    throw error;
   }
   return true;
  }finally{submitting=false;autoSubmitting=false;update();schedulePoll();}
 }
 function renderJob(job=visibleJob()){
  // dialog.close() 先隐藏窗口，close 事件稍后送达。期间保留用户关闭时实际看到的回执编号。
  if(!panel?.closest('dialog[open]'))return;
  const $=selector=>panel.querySelector(selector),counts=actionCounts(job),total=job?.total??job?.items.length??0;
  const active=busy()||submitting||orderRepairBusy,child=isAutoRepairTask(job),scope=child?null:matchingExecutionScope(job,previewIds);
  const repair=visibleRepair(),registrationError=registrationErrors.get(job?.id);
  $('#erp-match-auto-orders').disabled=active;
  $('#erp-auto-orders-label').hidden=Boolean(background);
  $('#erp-order-repair').hidden=!(repair&&repair.stage!=='skipped'||registrationError);
  $('#erp-order-repair-result').textContent=registrationError||orderRepairMessage(repair);
  $('#erp-order-repair-result').title=(repair?.rows??[]).map(row=>`SKU ${row.sku} · ${row.reason??({pending:'待发',sending:'待受理回执',accepted:'ERP 已受理',unknown:'待核对',blocked:'已停止'})[row.state]}`).join('\n');
  const manual=$('#erp-order-repair-manual');
  manual.hidden=repair?.stage!=='pending';
  manual.disabled=active||!connected||!available;
  const blocked=job?.hasConflicts||counts.conflict>0,needsPreview=job?.phase==='preview'&&(!previewStamp||previewJobId!==job.id);
  const source=background&&(background.id===job?.id||!background.id)?' · 来源：'+background.label:'';
  $('#erp-match-summary').textContent=(job?`当前表格已勾选 ${selected} 套 · 本次任务 ${total} 套`:`当前表格已勾选 ${selected} 套配置`)+(job?source:'');
  $('#erp-match-preview').disabled=(background&&job?.phase!=='needs_review'&&previewIds.length?previewIds.length:selected)===0||!connected||!available||!supportsShopMatching||active||Boolean(cancelling||clearing);
  const directButton=$('#erp-match-direct');
  const canDirect=supportsDirect&&(background||supportsCreate);
  directButton.textContent=background?'直接匹配（仅更新原套餐）':'直接匹配（更新和新建）';
  directButton.hidden=Boolean(job?.active||background?.id);
  directButton.disabled=$('#erp-match-preview').disabled||!canDirect||job?.phase==='needs_review'&&!supportsReviews;
  $('#erp-match-preview').hidden=Boolean(job?.active||background||job?.direct&&job.phase==='needs_review'&&!supportsReviews);
  $('#erp-match-preview').classList.toggle('primary',!canDirect&&!$('#erp-match-preview').disabled);
  $('#erp-match-cancel-confirm span').textContent=job?.direct&&job.recordId?.startsWith('stock-')?
   '先完成当前套回读。没有待核验写入时，可从库存替换记录重新勾选未执行项。':
   job?.direct?'当前套写入后会回读核验，保留未完成项供重试。':'当前进行中的这套会先完成写入与回读核验，其余套不再写入；结束后自动清空匹配界面。';
  $('#erp-match-connect').classList.toggle('primary',!connected);
  $('#erp-match-execute').hidden=child||job?.phase!=='preview';
  const orders=child?null:matchingExecutionScope(job,previewIds,true);
  $('#erp-match-orders').hidden=!orders;
  $('#erp-match-orders').disabled=!orders||!connected||!available||active||needsPreview;
  if(orders)$('#erp-match-orders').textContent=`仅修复未关联订单（已一致 ${orders.length} 套）`;
  if((orders||!job?.supportsShopMatching)&&!scope)$('#erp-match-execute').hidden=true;
  const reviewing=openedReview&&openedReview.jobId===job?.id;
  const external=job?.recordId&&background?.id!==job.id&&!reviewing;
  $('#erp-review-tools').hidden=!supportsReviews;
  for(const button of panel.querySelectorAll('#erp-review-tools button,#erp-review-tools select'))button.disabled=active||!connected||!available;
  const choose=supportsReviews&&reviewing&&job.phase==='needs_review'&&$('#erp-review-select').value===job.id;
  const targets=choose?reviewScope():null,eligible=new Set(targets?.map(r=>r.configId));
  const locked=active||!connected||!available||Boolean(pollError||validationError);
  if(!targets||[...pickedReviews].some(id=>!eligible.has(id)))pickedReviews.clear();
  const toggle=$('#erp-review-all'),count=pickedReviews.size;
  $('#erp-review-choice').hidden=!choose;
  toggle.disabled=locked||!eligible.size;
  toggle.checked=count>0&&count===eligible.size;
  toggle.indeterminate=count>0&&count<eligible.size;
  $('#erp-review-count').textContent=targets?
   '「'+scopeName()+'」跨页已选 '+count+' / '+eligible.size+' 项 · 本任务待核验 '+job.reviewCount+' 项 · 切换筛选清空选择':
   '当前组件或回执不支持逐项结束，请核对 ERP 组件版本。';
  $('#erp-review-clear').disabled=active||!count;
  $('#erp-review-close').hidden=!targets;
  $('#erp-review-close').disabled=locked||!count;
  $('#erp-match-cancel').hidden=!job||job.phase==='manual_closed'||Boolean(external)||Boolean((supportsReviews||job?.direct)&&job?.phase==='needs_review');
  $('#erp-match-cancel').disabled=submitting||Boolean(cancelling||clearing);
  $('#erp-match-cancel').textContent=cancelling?.phase==='running'?'正在完成当前套…':cancelling?'正在取消…':'取消任务';
  $('#erp-match-cancel-confirm').hidden=!confirmCancel||job?.phase!=='running'||Boolean(cancelling);
  $('.erp-summary').hidden=!job||Boolean(validationError);
  $('#erp-match-background').hidden=!job?.active;
  $('#erp-match-execute').textContent=executionLabel(job);
  const mixed=Boolean(counts.update&&unlinkedCount(counts)),needsComponent=mixed&&job.supportsUpdateOnly!==true;
  const disabled=!connected||!available||active||needsPreview||!scope;
  $('#erp-match-execute').disabled=disabled||needsComponent;
  $('#erp-match-all').hidden=child||job?.phase!=='preview'||!mixed;
  $('#erp-match-all').disabled=disabled;
  $('#erp-match-all').textContent=`含未绑定项，匹配 ${unlinkedCount(counts)+(counts.update??0)} 套`;
  $('#erp-match-recover').hidden=job?.phase!=='needs_review'||Boolean(external);
  $('#erp-match-retry').textContent=job?.direct?'直接重试未完成项':'重新预览未完成项';
  const resume=$('#erp-match-resume');
  const currentScope=job?.resumeIds?.length&&!job.active?api.resumeScope?.():null;
  const problem=resumeProblem(job,currentScope);
  resume.hidden=!job?.resumeIds?.length||!job.resumeRevision||Boolean(external);
  resume.disabled=Boolean(problem)||active||!connected||!available||!job?.resumeReady||!supportsDirect||Boolean(job?.allowCreate&&!supportsCreate);
  resume.textContent='继续剩余任务（'+(job?.remainingCount??0)+' 套）';
  $('#erp-match-retry').hidden=Boolean(job?.bindingJobId||job?.remainingCount||job?.resumeAttempt||job?.manualClosedCount&&!job.unfinishedIds?.length)||Boolean(external)||!['failed','partial','stopped'].includes(job?.phase)&&!retryConflictsOnly(job);
  $('#erp-match-recover').disabled=$('#erp-match-retry').disabled=active||!connected||!available;
  const closeButton=$('#erp-match-close');
  closeButton.dataset.receiptId=terminalReceipt()?job.id:'';
  closeButton.textContent='关闭';
  const skipHint=scope?`将跳过 ${counts.conflict} 套异常配置，完成后可单独重试。`:
   !Array.isArray(job?.conflictIds)?'请更新 ERP 匹配组件后重新预览，才能跳过异常。':'本批没有可执行的匹配，请核对异常配置。';
  const hint=counts.updateBind?'更新原套餐并绑定会保存预览中的配件差异，不修复订单。':needsComponent?'请更新 ERP 组件后再单独更新原套餐。':counts.update?updatePrompt(counts.update,unlinkedCount(counts)):'匹配套餐不会修复订单。';
  $('#erp-match-hint').textContent=job?.phase==='preview'&&!validationError&&!needsPreview?((blocked?skipHint:'')+(scope?hint:'')):'';
  // 业务错误显示原文；正常状态提示明确下一步可执行的操作。
  const ready=connected&&canDirect?(background?'仅更新已绑定套餐，跳过未绑定和异常项，不修复订单。':'已绑定的更新原套餐，未绑定且无同名商品的将新建并绑定。复用请先只读预览。'):connected&&!supportsShopMatching?'请更新支持单店匹配的 ERP 组件。':connected?'请更新 ERP 组件以使用直接匹配。':'请先在上方连接本机 ERP 账号。';
  // 所有套餐均已一致时只剩单独修复按钮，明确告诉用户重新匹配已无需操作。
  const previewMessage=blocked?'可在「异常阻断」中查看原因。':counts.already===total?'原套餐均已一致，无需操作，可以直接关闭。':'请核对预览差异，确认后执行，或点「取消任务」放弃本次快照。';
  const instructions={
   previewing:'正在只读预览（尚未向 ERP 写入任何数据），可随时直接取消。',
   preview:needsPreview?'请重新只读预览当前配置。':connected?previewMessage:'请先在上方连接 ERP，再执行或重新预览。',
   partial:blocked&&job?.verifiedCount+counts.conflict===total?`已核验 ${job.verifiedCount} 套，已跳过 ${counts.conflict} 套异常配置。修正后可只预览未完成项。`:
    job?.updateOnly&&unlinkedCount(counts)?`已核验 ${job.verifiedCount} 套，已跳过 ${unlinkedCount(counts)} 套待新建或复用的配置${blocked?`及 ${counts.conflict} 套异常配置`:''}。`:'',
   running:cancelling?'已收到取消请求，正在完成当前套的写入与回读核验，其余套不再执行。':'正在逐套写入 ERP 并回读核验，可转后台运行或点「取消任务」终止剩余项。',
  };
  if(job?.direct&&job.phase==='partial')instructions.partial=job.allowCreate?`已核验 ${job.verifiedCount} 套，异常 ${counts.conflict??0} 套。`:`已核验 ${job.verifiedCount} 套，未绑定 ${counts.unbound??0} 套，异常 ${counts.conflict??0} 套。`;
  $('#erp-match-message').textContent=validationError?.summary||panelError.text||pollError.text||problem||background?.message||job?.message||instructions[job?.phase]||phases[job?.phase]||ready;
  if(job?.orderRepairCount)$('#erp-match-message').textContent+=` · ERP 已受理 ${job.orderRepairCount} 个 SKU 的订单修复，请在订单页核对结果。`;
  if(job?.phase==='preview'&&!Array.isArray(job.alreadyIds))$('#erp-match-hint').textContent+=' 请更新 ERP 组件后使用订单修复。';
  if(job?.phase==='preview'&&(job.matchingProtocol!==2||job.supportsShopMatching!==true))$('#erp-match-hint').textContent='请更新 ERP 匹配组件后重新预览。';
  // 按当前按钮状态生成唯一的任务指引，恢复后不沿用旧操作。
  const usable=id=>{const button=$(id);return !button.hidden&&!button.disabled;};
  const issue=panelError||pollError;
  const advice=()=>{
   if(validationError)return '点「定位配置」修正标出的字段，保存后重新预览。';
   if(issue.empty)return '请确认当前连接的是原任务使用的 ERP 账号。';
   const cause=matchingAdvice(issue?issue.text:job?.message,issue?issue.code:job?.errorCode);
   if(pollError&&!panelError)return cause+'状态未刷新，请等待同步，勿重复提交。';
   if(submitting)return '';
   if(job?.active)return issue?cause+'等待当前任务返回，勿重复提交。':'';
   if(job?.phase==='needs_review'){
    if(/订单修复回执未确认/.test(job.message))return matchingAdvice(job.message);
    // 核验后仍有疑点时，引向原记录，不引导连续点击核验或重新写入。
    const checked=job.recoveryProgress?.finished||job.items?.some(row=>row.state==='needs_review'&&row.reviewResult);
    if(checked&&!issue&&supportsReviews&&usable('#erp-review-list')){
     if(targets)return count?'核对所选绑定、明细和订单后才可点「人工核对后结束」，勿重写。':'请先核对绑定、明细和订单，仅勾选已人工核实的项。';
     const entry=usable('#erp-review-open')?'选中对应记录，点「查看原任务」':'从「待核验 / 待继续记录」找回原任务';
     return '请原账号'+entry+'，核对绑定、明细与订单，勿重复写入。';
    }
    const check=usable('#erp-match-recover')?'请原账号点「只读核验远端结果」。':
     !connected?'先连接原账号，再只读核验。':supportsReviews&&usable('#erp-review-list')?'用原账号从「待核验 / 待继续记录」打开原任务核验。':'请原账号检查组件并只读核验。';
    const finish=supportsReviews&&usable('#erp-review-close')?'仍未确认时，核实绑定、明细和订单后才可点「人工核对后结束」。':'勿重复写入。';
    return cause+check+finish;
   }
   if(problem)return '核对原店铺和未处理项。刷新后仍不一致时，仅对确认未写入的配置按原模式重新预览，勿重发整批。';
   if(issue)return cause||'请核对账号、任务状态与回执，未确认结果前勿重复提交。';
   if(job?.phase==='manual_closed'||job?.phase==='done')return '';
   if(job?.phase==='preview'&&cause)return cause;
   if(job?.remainingCount){
    if(!job.resumeReady)return '核对原批保存版本、绑定和明细，勿直接重跑整批。';
    if(usable('#erp-match-resume'))return cause+'先筛选「未处理」核对范围，再点「继续剩余任务」；只读核验不会续跑。';
    if(!connected)return '连接原 ERP 账号后查看原批次。';
    if(external&&supportsReviews&&usable('#erp-review-list'))return '请原账号从「待核验 / 待继续记录」找回原批次。';
    return '请核对原账号、原批次和 ERP 组件版本，勿重跑整批。';
   }
   if(['failed','stopped','partial'].includes(job?.phase)){
    if(cause)return cause;
    if(blocked)return '查看「异常阻断」逐项核对原因，已核验项无需重做。';
    if(!counts.unbound)return '先核对回执及未完成范围，结果不明时勿重写。';
   }
   return '';
  };
  const tip=advice();
  if(tip)$('#erp-match-hint').textContent='处理建议 · '+tip;
  const filters=job?.direct&&!job.allowCreate?['all','update','already','unbound','conflict']:['all',...(counts.updateBind?['updateBind']:[]),'create','update','already','conflict',...(counts.reuse||filter==='reuse'?['reuse']:[])];
  if(job?.remainingCount||filter==='remaining')filters.push('remaining');
  const chips=job?.phase==='previewing'?'<span>正在从 ERP 读取平台商品与套餐 BOM…</span>':job?filters.map(key=>`<button type="button" data-erp-filter="${key}" aria-pressed="${key===filter}">${key==='remaining'?'未处理':actions[key]??'全部'} <b>${key==='all'?total:key==='remaining'?job.remainingCount:counts[key]??0}</b></button>`).join(''):'';
  const filterBox=$('#erp-filters');if(filterBox.innerHTML!==chips)filterBox.innerHTML=chips;
  const progress=$('#erp-match-progress');
  if(job?.phase==='recovering'){
   const r=job.recoveryProgress;
   progress.textContent=progressLabel(job)+(r?.sku?' · SKU '+r.sku:'');
   if(r?.total){
    const bar=document.createElement('progress');bar.max=r.total;bar.value=r.finished;
    bar.setAttribute('aria-label','本轮只读核验进度');progress.append(bar);
   }
  }else if(job?.active){
   progress.innerHTML=`<span>${esc(phases[job.phase])} ${esc(job.finished)} / ${esc(total)}</span><progress aria-label="匹配读取进度" value="${esc(job.finished)}" max="${esc(total||1)}"></progress>`;
  }else{
   const progressLabels={preview:'冻结快照 · 预览有效期 30 分钟',needs_review:supportsReviews?'仅阻断相关 SKU 和套餐，请只读核验':'可只读核验，也可直接取消清空或重新预览',partial:'部分完成 · 可重新预览未完成项或取消清空'};
   progress.textContent=job?.direct?(job.phase==='needs_review'?(supportsReviews?'仅阻断相关 SKU 和套餐，可继续其他匹配':'请先只读核验，禁止重复写入'):`已处理 ${job.finished} / ${total}`):progressLabels[job?.phase]??'';
  }
  if(job?.recoveryProgress||job?.remainingCount&&!job.active){
   const r=job.recoveryProgress;
   if(!job.active)progress.textContent='';
   if(r){
    const title=job.phase==='recovering'?'':'最近只读核验 '+r.finished+' / '+r.total+' · ';
    progress.append(title+'一致 '+r.verified+' · 未确认 '+r.unconfirmed+' · 异常 '+r.errors);
   }
   if(job.direct&&job.remainingCount!==undefined){
    progress.append('原批累计 '+job.finished+' / '+total+' · 跳过 '+job.skippedCount+' · 待核验 '+job.reviewCount+' · 未处理 '+job.remainingCount);
    if(job.resumeIds?.length)progress.append(' · 店 '+job.resumeShop+' · '+(job.updateOnly?'仅更新原套餐':'更新和新建')+(job.resumeReady?'':' · 缺少原保存版本，请重新核对'));
   }
  }
  if(job?.manualClosedCount)progress.append(' · 人工结束 '+job.manualClosedCount+' 项（未核验）');
  const visible=job?.items??[],seenAdvice=new Set();
  const markup=validationError?validationError.issues.map(renderValidationRow).join(''):visible.map(row=>{
   const full=details.get(job.id+':'+row.configId);
   const item=full?{...row,expected:full.expected,diff:full.diff,componentNames:full.componentNames}:row;
   const remaining=!job.active&&job.resumeIds?.includes(row.configId);
   const missing=remaining&&currentScope?.shop===job.resumeShop&&!currentScope.ids.has(row.configId);
   return renderMatchRow(item,id=>item.componentNames?.[id]||partName(id),Boolean(full),seenAdvice,eligible.has(row.configId),missing?'配置缺失':remaining?'未处理':'');
  }).join('')||`<tr><td colspan="3" class="erp-empty">${job?'此筛选下暂无配置':`<div class="erp-empty-title">暂无进行中的匹配任务</div><div class="erp-empty-sub">勾选已保存的配置后，点击「直接匹配」${background?'更新已绑定套餐':'更新或新建套餐'}。</div><div class="erp-empty-sub">任务完成或取消后自动清空界面。已确认结束的本机回执超过 7 天后可回收。</div>`}</td></tr>`;
  // 状态轮询保留已展开的配件列表与内部滚动位置。
  if(markup!==lastRows){
   const body=$('#erp-match-results tbody'),opened=new Set([...body.querySelectorAll('details[open]')].map(el=>el.dataset.bomId));
   body.innerHTML=markup;lastRows=markup;
   for(const fold of body.querySelectorAll('details'))fold.open=opened.has(fold.dataset.bomId);
  }
  // 轮询不重建复选框，保留当前焦点与展开状态。
  for(const box of panel.querySelectorAll('[data-review-id]')){
   box.checked=pickedReviews.has(box.dataset.reviewId);box.disabled=locked;
  }
  const filteredTotal=job?.filteredTotal??total,pager=$('#erp-match-pager');
  pager.hidden=Boolean(validationError)||filteredTotal<=pageSize;
  pager.querySelector('span').textContent=`${Math.floor(offset/pageSize)+1} / ${Math.max(1,Math.ceil(filteredTotal/pageSize))} 页`;
  pager.querySelector('[data-erp-page=prev]').disabled=!offset;pager.querySelector('[data-erp-page=next]').disabled=offset+pageSize>=filteredTotal;
 }
 async function stopForLeave(message='后台 ERP 匹配尚未结束。确认停止后续配置、等待当前配置处理完成，再退出或切换账号？'){
  if(orderRepairBusy){api.toast?.('订单修复正在核对回执，请稍后重试。');return false;}
  await refresh();if(!busy()&&!autoSubmitting)return true;
  if(autoSubmitting&&!busy())throw Error('ERP 正在确认原任务，请稍后再切换或退出。');
  if(!confirm(message))return false;
  clearTimeout(timer);++revision;
  cancelling={id:job.id,phase:job.phase};
  try{await acceptJob((await request('match_stop',{jobId:job.id})).job);}
  catch(error){cancelling=null;schedulePoll();throw error;}
  for(let i=0;i<250&&busy();i++){await new Promise(resolve=>setTimeout(resolve,600));await refresh();}
  if(busy()||cancelling)throw Error('当前 ERP 配置尚未结束，请稍后再切换或退出账号。');
  return true;
 }
 async function sessionChange(action,credentials={}){
  if(!await stopForLeave())return;
  reviews=[];openedReview=null;pickedReviews.clear();
  if(panel)panel.querySelector('#erp-review-select').replaceChildren();
  const result=await api.request({action,...credentials});
  previewStamp=null;
  return result;
 }
 async function preview(){
  // 旧组件仍可查看回执；发起匹配前必须确认其使用单店接口。
  if(!supportsShopMatching)throw Error('请更新支持单店匹配的 ERP 组件。');
  hideNotice();
  offset=0;filter='all';details.clear();previewStamp=null;previewJobId=null;validationError=null;renderJob();
  const ids=effectiveIds(previewIds.length?previewIds:api.selectedIds(),background?.shopId);
  if(!ids.length)return;
  const items=await api.snapshots(ids,{allowIssues:supportsSkip});
  job=(await request('match_preview',{items,mode:'rematch',matchingProtocol:2})).job;
  previewIds=items.map(item=>item.configId);previewStamp=matchingStamp(items);previewJobId=job.id;
  update();
 }
 function showValidationError(error){
  if(error?.code!=='MATCHING_VALIDATION')return false;
  validationError=error;previewStamp=null;previewJobId=null;
  panel.querySelector('#erp-match-results').scrollTop=0;
  return true;
 }
 async function open(fresh=true){
  doneNoticeSnapshot=null;
  pickedReviews.clear();openedReview=null;
  if(fresh&&!busy()){
   // 重新打开同一批选择可沿用原预览。换勾选后须重新预览，执行前仍逐项核对冻结快照。
   const picked=new Set(api.selectedIds());
   const resume=job?.phase==='preview'&&previewJobId===job.id&&previewStamp&&
    picked.size===previewIds.length&&previewIds.every(id=>picked.has(id));
   if(!resume&&(supportsReviews||!(job?.phase==='needs_review'&&background?.id===job.id))){previewIds=[];previewStamp=null;background=null;}
  }
  hideNotice();confirmCancel=false;offset=0;filter='all';lastRows=null;panelError='';pollError='';validationError=null;
  api.openDialog('ERP 勾选匹配',panelHtml);
  const own=panel=document.querySelector('#erp-match-panel'),$=selector=>own.querySelector(selector);
  connected=false;available=true;
  function showSession(session){
   if(panel!==own||!own.isConnected)return;
   connected=session.connected===true;supportsSkip=session.supportsSkipConflicts===true;
   orderRepairActor=repairActor(session);
   supportsShopMatching=session.supportsShopMatching===true;supportsDirect=supportsDirectUpdate(session);supportsCreate=session.supportsDirectCreate===true;
   $('#erp-match-session').dataset.connected=String(connected);
   $('#erp-match-session').textContent=connected?`已连接本机 ERP：${session.user||'当前账号'}`:'未连接本机 ERP';
   $('#erp-match-login').open=!connected;$('#erp-match-disconnect').hidden=!connected;
   $('#erp-match-switch').textContent=connected?'切换账号':'连接账号';
   renderJob();
  }
  async function refreshSession(){
   try{showSession(await api.request({action:'status'}));}
   catch(error){if(panel===own&&own.isConnected){$('#erp-match-session').textContent=api.errorText(error)+' '+(matchingAdvice(api.errorText(error),error?.code)||'检查本机 ERP 组件状态与账号连接。');$('#erp-match-login').open=true;}}
  }
  bindRuntimeBanner(own,refreshSession,ready=>{if(panel===own){available=ready;renderJob();}});
  function safe(fn,lock=false){
   return async event=>{
    event?.preventDefault();if(submitting||clearing||orderRepairBusy)return;
    panelError='';pollError='';
    if(lock){clearTimeout(timer);++revision;submitting=true;renderJob();}
    try{await fn(event);}
    catch(error){if(panel===own&&own.closest('dialog[open]')&&!showValidationError(error))panelError={text:api.errorText(error),code:error?.code};}
    finally{if(lock){submitting=false;schedulePoll();}if(panel===own)renderJob();}
   };
  }
  $('#erp-match-switch').onclick=()=>{const form=$('#erp-match-login');form.open=!form.open;if(form.open)$('#erp-match-user').focus();};
  $('#erp-match-login-form').onsubmit=safe(async()=>{const password=$('#erp-match-password');try{const session=await sessionChange('connect',{username:$('#erp-match-user').value.trim(),password:password.value});if(session)showSession(session);}finally{password.value='';}},true);
  $('#erp-match-disconnect').onclick=safe(async()=>{const session=await sessionChange('disconnect');if(session)showSession(session);},true);
  async function cancelTask(){
   const task=job;
   if(!task||cancelling)return;
   confirmCancel=false;cancelling={id:task.id,phase:task.phase,explicit:true};renderJob();
   try{
    if(task.active)await acceptJob((await request('match_stop',{jobId:task.id})).job);
    else await clearTask(task,task.phase);
   }catch(error){cancelling=null;throw error;}
  }
  $('#erp-match-cancel').onclick=safe(async()=>{
   if(job?.phase==='running'){confirmCancel=true;renderJob();return;}
   await cancelTask();
  },true);
  $('#erp-match-continue').onclick=()=>{confirmCancel=false;renderJob();};
  $('#erp-match-confirm-stop').onclick=safe(cancelTask,true);
  $('#erp-match-direct').onclick=safe(async()=>{
   const source=background&&!background.id?background:null;
   await direct(source?source.ids:api.selectedIds(),{source,panelGuard:own});
  },true);
  $('#erp-order-repair-manual').onclick=safe(async()=>{
   const entry=visibleRepair();
   if(entry?.stage!=='pending'||!confirm(`修复本批 ${entry.rows.length} 个已核验 SKU 的当前未匹配订单？`))return;
   await processSourceRepair({id:entry.id},true);
  },true);
  $('#erp-match-preview').onclick=safe(async()=>{
   previewIds=[];background=null;
   await preview();
  },true);
  const execute=mode=>safe(async()=>{
   const repairOnly=mode==='orders',updateOnly=mode==='primary'&&job?.actionCounts?.update>0;
   const stamp=previewStamp,task=job;
   const scope=matchingExecutionScope(task,previewIds,repairOnly);
   if(!stamp||!scope||task.id!==previewJobId)throw Error('请重新只读预览当前配置。');
   // 对即将执行的配置复核已保存版本和附加件，不为跳过的异常项再发起 ERP 巡检。
   const allowed=new Set(scope),frozen=JSON.parse(stamp).filter(row=>allowed.has(row.configId));
   const expected=matchingStamp(frozen);
   const current=await api.snapshots(scope,{verifyFresh:true,shopId:frozen[0].localShopId});
   if(matchingStamp(current)!==expected||stamp!==previewStamp||task.id!==previewJobId||task.id!==job?.id||task.previewDigest!==job.previewDigest||!own.closest('dialog[open]'))throw Error('配置、草稿或店铺附加已变化，请重新预览。');
   if(!confirm(repairOnly?`仅对本批 ${scope.length} 个已一致的 SKU 修复未关联订单？其他配置全部跳过，不新建、修改或重新绑定套餐。`:
    executionPrompt(task,updateOnly)))return;
   offset=0;filter='all';
   const payload=repairOnly?{matchingProtocol:2,jobId:task.id,previewDigest:task.previewDigest,repairOnly:true}:packageRequest(task,updateOnly);
   if(!repairOnly){
    if(!updateOnly&&!task.recordId&&unlinkedCount(task.actionCounts))registerRepair(task.id,current,await api.request({action:'status'}));
    await acceptJob((await request('match_execute',payload)).job);
    return;
   }
   // 旧手动入口仍可修复已一致 SKU，但同一 SKU 有未确认的新回执时必须先核对。
   const next=await repairLock(async()=>{
    const actor=repairActor(await api.request({action:'status'}));
    if(orderScopeHeld(current,task.id,actor))throw Error('部分 SKU 有未确认的订单修复回执，请在 ERP 订单页核对。');
    return (await request('match_execute',payload)).job;
   });
   await acceptJob(next);
  },true);
  $('#erp-match-execute').onclick=execute('primary');
  $('#erp-match-all').onclick=execute('all');
  $('#erp-match-orders').onclick=execute('orders');
  // 仅由原账号获取队列。人工结束必须先展示选中的回执，再确认相同版本。
  const reviewSelect=$('#erp-review-select');
  reviewSelect.onchange=()=>{pickedReviews.clear();openedReview=null;renderJob();};
  $('#erp-review-all').onchange=event=>{
   pickedReviews.clear();
   if(event.target.checked)for(const row of reviewScope()||[])pickedReviews.add(row.configId);
   renderJob();
  };
  $('#erp-review-clear').onclick=()=>{pickedReviews.clear();renderJob();};
  $('#erp-match-results').addEventListener('change',event=>{
   const box=event.target,id=box.dataset.reviewId;
   if(!id||box.disabled||!reviewScope()?.some(r=>r.configId===id))return;
   if(box.checked)pickedReviews.add(id);else pickedReviews.delete(id);
   renderJob();
  });
  const reviewRequest=async(reviewCommand,entry={},extra={})=>request('match_recover',{
   reviewCommand,jobId:entry.jobId,recordId:entry.recordId??undefined,revision:entry.revision,...extra
  });
  $('#erp-review-list').onclick=safe(async()=>{
   pickedReviews.clear();openedReview=null;
   reviews=(await reviewRequest('list')).reviews;
   reviewSelect.replaceChildren(...reviews.map(r=>new Option(
    new Date(r.createdAt*1000).toLocaleString()+' · 店 '+r.shopId+' SKU '+r.sku+(r.goodsId?' 套餐 #'+r.goodsId:'')+' · 待核验 '+r.count+' · 未处理 '+(r.remaining??0),r.jobId)));
   reviewSelect.hidden=$('#erp-review-open').hidden=!reviews.length;
   if(!reviews.length)panelError={text:'当前 ERP 账号没有待核验或待继续记录。',empty:true};
  },true);
  $('#erp-review-open').onclick=safe(async()=>{
   const entry=reviews.find(r=>r.jobId===reviewSelect.value);
   if(!entry)return;
   const result=await reviewRequest('open',entry);
   pickedReviews.clear();openedReview=entry;offset=0;filter='all';details.clear();background=null;previewStamp=null;previewIds=[];
   await acceptJob(result.job);
  },true);
  $('#erp-review-close').onclick=safe(async()=>{
   const original=openedReview,targets=reviewScope();
   const rows=targets?.filter(r=>pickedReviews.has(r.configId));
   if(!rows?.length||rows.length!==pickedReviews.size||reviewSelect.value!==job.id||!connected||!available)return;
   const sample=rows.slice(0,6).map(r=>'店 '+r.shopId+' SKU '+r.sku).join('、');
   if(!confirm('仅结束当前任务「'+scopeName()+'」跨页勾选的 '+rows.length+' 项（待核验共 '+job.reviewCount+' 项），未选 '+(job.reviewCount-rows.length)+' 项保留。\n'+sample+(rows.length>6?' 等':'')+
    '\n已在 ERP 核实所选绑定、套餐明细及相关订单？确认后解除所选限制，保留记录，不计核验成功，不重写 ERP。'))return;
   // 新命令在旧组件中会被拒绝，绝不回退到旧版全批结束。
   const result=await reviewRequest('close_selected',original,{confirmed:true,filter,selectedIds:rows.map(r=>r.configId)});
   pickedReviews.clear();offset=0;filter='all';
   if(result.job.phase!=='needs_review'){
    openedReview=null;reviews=[];reviewSelect.replaceChildren();reviewSelect.hidden=$('#erp-review-open').hidden=true;
   }else reviewSelect.selectedOptions[0].textContent='当前任务 · 店 '+original.shopId+' · 待核验 '+result.job.reviewCount;
   await acceptJob(result.job);
  },true);
  $('#erp-match-recover').onclick=safe(async()=>{offset=0;filter='all';await acceptJob((await request('match_recover',{jobId:job.id,recordId:job.recordId})).job);},true);
  // 只有这一处明确确认后才发续跑写请求；核验、历史查看、轮询都不调用它。
  $('#erp-match-resume').onclick=safe(async()=>{
   const task=job,ids=task.resumeIds;
   if(resumeProblem(task,api.resumeScope?.()))return;
   if(!task.resumeReady||!ids?.length||ids.length!==task.remainingCount||new Set(ids).size!==ids.length)return;
   const mode=task.updateOnly?'仅更新原套餐，未绑定跳过':'按原模式更新和新建';
   if(!confirm('继续店 '+task.resumeShop+' 原批次中未处理的 '+ids.length+' / '+task.total+' 套？'+mode+'。已处理、跳过和待核验项均不重发，不修复订单。'))return;
   const items=await api.snapshots(ids,{verifyFresh:true});
   if(panel!==own||!own.closest('dialog[open]')||job!==task||items.length!==ids.length||
      items.some((i,n)=>i.configId!==ids[n]||i.shopId!==task.resumeShop))throw Error('续跑范围或店铺已变化，请重新查看。');
   offset=0;filter='all';details.clear();
   const payload={matchingProtocol:2,jobId:task.id,recordId:task.recordId,resumeRevision:task.resumeRevision,
    confirmed:true,mode:task.mode,updateOnly:task.updateOnly,...(task.allowCreate?{allowCreate:true}:{}),items};
   // 仅锁定组件明确拒绝的原批版本，网络或回执未知仍走原核验流程。
   let next;
   try{next=(await request('match_direct',payload)).job;}
   catch(error){
    if(String(error?.message).includes('原批配置版本、身份或明细变化'))rejectedRevision=task.resumeRevision;
    throw error;
   }
   if(next?.id!==task.id||next.recordId!==task.recordId)throw Error('续跑回执不符，请查看原任务。');
   await acceptJob(next);
  },true);
  $('#erp-match-retry').onclick=safe(async()=>{
   if(job.direct){
    if(!Array.isArray(job.unfinishedIds)||!job.unfinishedIds.length)throw Error('没有可重试的配置。');
    await direct(job.unfinishedIds,{source:background?.id===job.id?background:null,retry:job,panelGuard:own});
    return;
   }
   previewIds=retryConflictsOnly(job)?job.conflictIds:job.unfinishedIds??job.items.filter(item=>item.state!=='verified').map(item=>item.configId);
   if(!previewIds.length)throw Error('本批已全部完成。');
   await preview();
  },true);
  $('#erp-filters').onclick=safe(async event=>{const button=event.target.closest('[data-erp-filter]');if(button){pickedReviews.clear();filter=button.dataset.erpFilter;offset=0;await refresh();}},true);
  $('#erp-match-pager').onclick=safe(async event=>{const button=event.target.closest('[data-erp-page]');if(button){offset=Math.max(0,offset+(button.dataset.erpPage==='next'?pageSize:-pageSize));await refresh();}},true);
  $('#erp-match-results').onclick=event=>{
   const locate=event.target.closest('[data-erp-locate]');
   if(locate){
    api.closeDialog();
    void api.locateConfig(locate.dataset.erpLocate);
    return;
   }
   const button=event.target.closest('[data-erp-detail]');if(!button)return;
   void safe(async()=>{const id=job.id,result=await request('match_detail',{jobId:id,configId:button.dataset.erpDetail});if(panel===own&&job?.id===id){const item=result.job.items[0];details.set(id+':'+item.configId,item);}})(event);
  };
  // 转入后台只关闭弹窗，即使任务恰在此时完成，也保留浮条。
  let backgrounded=false;
  $('#erp-match-background').onclick=()=>{backgrounded=true;api.closeDialog();};
  $('#erp-match-close').onclick=()=>api.closeDialog();
  const dialog=own.closest('dialog');
  dialog.addEventListener('close',function onClose(){
   // 同一个原生弹窗可能已重新打开，此前排队的 close 不应卸载新面板。
   if(panel===own&&dialog.open&&own.isConnected)return;
   dialog.removeEventListener('close',onClose);
   if(panel!==own)return;
   if(!backgrounded&&job&&$('#erp-match-close').dataset.receiptId===job.id)dismiss();
   if(noticeElement!==floating)hideNotice();confirmCancel=false;validationError=null;panel=null;update();
  });
  clearTimeout(timer);++revision;renderJob();await refreshSession();if(panel===own&&!submitting)await refresh();
 }
 void refresh();
 return {open,startBackgroundRematch,stopForLeave,changeSession:sessionChange,selected(count){selected=count;update();},active:()=>busy()||autoSubmitting||orderRepairBusy,
  async confirmClose(){await refresh();return !submitting&&!busy()&&!orderRepairBusy||confirm('后台 ERP 任务尚未结束，关闭后请先核对原回执。确认关闭？');},
  dispose(){disposed=true;clearTimeout(timer);hideNotice();doneNoticeSnapshot=null;unregisterFloat?.();floating.remove();}};
}
