/** 匹配任务独立于价格表；关闭弹窗可继续后台处理同一份冻结快照。 */
import {matchingStamp} from './erp-matching-model.js';
import {actions,actionCounts,esc,renderMatchRow,renderValidationRow,updatePrompt} from './erp-matching-view.js';
import {runtimeBannerHtml,bindRuntimeBanner} from './erp-runtime-ui.js';

const phases={previewing:'正在只读预览',preview:'请核对预览',running:'正在匹配',needs_review:'需要只读核验',recovering:'正在只读核验',done:'已完成',failed:'未完成',stopped:'已停止',partial:'部分完成'};
const pageSize=50;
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
 return skip+`新建 ${counts.create??0} 套，更新原套餐 ${counts.update??0} 套，复用 ${counts.reuse??0} 套，更新原套餐并绑定 ${counts.updateBind??0} 套。\n本次不修复订单。确认按预览匹配套餐？`;
}
const panelHtml=`<section id="erp-match-panel">
 <header class="erp-controls">${runtimeBannerHtml}<div class="erp-control-row">
 <div class="erp-account"><span id="erp-match-session" role="status">正在读取本机 ERP 状态…</span><button type="button" id="erp-match-switch">连接账号</button><button id="erp-match-disconnect" type="button" hidden>断开</button></div>
 <span id="erp-match-summary"></span><button type="button" id="erp-match-preview">只读预览</button><button type="button" class="primary" id="erp-match-direct">直接匹配（更新和新建）</button><button type="button" id="erp-match-background" hidden>转到后台运行</button></div>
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
 <button id="erp-match-recover" hidden>只读核验远端结果</button><button id="erp-match-retry" hidden>重新预览未完成项</button><button type="button" id="erp-match-cancel" class="erp-btn-danger" hidden>取消任务</button><button id="erp-match-close">关闭</button><button class="primary" id="erp-match-execute" disabled>暂无可匹配项</button></div></footer></section>`;

export function createErpMatchingUi(api){
 let job=null,selected=0,panel=null,timer=null,disposed=false,offset=0,filter='all',revision=0;
 let previewStamp=null,previewIds=[],previewJobId=null,dismissed=null,connected=false,available=true,submitting=false,lastRows=null;
 let pollError='',panelError='',validationError=null,background=null,supportsDirect=false,supportsCreate=false,autoSubmitting=false,supportsSkip=false,supportsShopMatching=false;

 let confirmCancel=false,cancelling=null,clearing=null,noticeElement=null,noticeTimer=null;
 const clearedKey='diy-erp-matching-cleared-v1';
 let clearedId=null;
 const dismissalKey='diy-erp-matching-dismissed-v1';
 const storage=()=>api.storage===undefined?globalThis.localStorage:api.storage;
 try{clearedId=storage()?.getItem(clearedKey);}catch{}
 try{dismissed=JSON.parse(storage()?.getItem(dismissalKey)??'null');}catch{}
 // 沿用旧存储键，只按任务编号判断；旧记录中的阶段和进度不会让浮条重新出现。
 function rememberDismissal(value){
  dismissed=value;
  try{if(value)storage()?.setItem(dismissalKey,JSON.stringify(value));else storage()?.removeItem(dismissalKey);}catch{}
 }
 function dismiss(){if(job)rememberDismissal({id:job.id});}

 const details=new Map(),busy=()=>Boolean(job?.active);
 const terminalReceipt=()=>job&&!busy()&&['done','partial','failed','stopped'].includes(job.phase);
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
  if(task.orderRepairCount)message='✓ ERP 已受理 '+task.orderRepairCount+' 个 SKU 的订单修复，请在 ERP 订单页核对结果。';
  if(reason){
   message=reason==='running'?`已取消剩余 ${remaining} 套（已核验完成 ${total-remaining} 套），匹配界面已清空。`:
    ['preview','previewing'].includes(reason)?'已取消本次预览快照，匹配界面已清空。':'已取消本次匹配任务，匹配界面已清空。';
  }
  element.dataset.kind=reason?'cancelled':'done';
  element.classList.toggle('is-done-toast',!modal);
  element.innerHTML=`<strong>${esc(message)}</strong>${modal?'':`<span>${esc(summary)}</span>`}<small>自动收起</small><div class="erp-notice-bar"></div>`;
  noticeElement=element;element.hidden=false;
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
   }catch(error){
    if(!/不支持|未知操作|UNKNOWN_ACTION|unsupported|unknown action|SQL 操作请通过/i.test(error?.message??String(error)))throw error;
    clearedId=task.id;
    try{storage()?.setItem(clearedKey,clearedId);}catch{}
   }
   job=null;previewStamp=null;previewJobId=null;previewIds=[];details.clear();
   background=null;confirmCancel=false;cancelling=null;
   filter='all';offset=0;lastRows=null;panelError='';pollError='';validationError=null;
   rememberDismissal(null);
   if(!disposed){update();showNotice(task,reason);}
  })();
  try{await clearing;}finally{clearing=null;if(!disposed)update();}
 }
 async function acceptJob(next){
  // Worker 重启或另一窗口替换任务时，旧的取消意图不可作用于新任务。
  if(cancelling&&next?.id!==cancelling.id)cancelling=null;
  // 同一份旧预览的轮询不能盖掉刚发现的校验问题。
  if(next&&(next.active||next.id!==job?.id||next.phase!==job?.phase))validationError=null;
  job=next?.id===clearedId?null:next;
  if(job?.direct&&!busy()&&background?.id===job.id&&background.recordId===job.recordId){
   const ids=job.unfinishedIds;
   if(!Array.isArray(ids)||ids.length+job.verifiedCount!==job.total||job.total!==background.ids.length||
    new Set(ids).size!==ids.length||ids.some(id=>!background.ids.includes(id)))throw Error('未完成项回执不符，请核验。');
   background.save({jobId:job.id,ids:job.phase==='needs_review'?background.ids:ids,unknown:job.phase==='needs_review'});
  }
  const reason=job&&cancelling?.id===job.id?cancelling.phase:null;
  // 当前套回读失败时保留待核验状态，避免将未知写入显示成已成功收尾。
  const interruptedWrite=reason==='running'&&!busy()&&!['stopped','done'].includes(job.phase);
  if(interruptedWrite)cancelling=null;
  // 批量记录由其所属页面接收回执；直接取消保留未执行列表以便续跑。
  if(job?.direct&&reason&&!busy())cancelling=null;
  if(job&&!busy()&&((job.phase==='done'&&(!job.recordId||background?.id===job.id))||(reason&&!interruptedWrite&&!job.direct))){
   await clearTask(job,reason);
  }else{
   if(job?.phase!=='running')confirmCancel=false;
   update();
  }
 }
 // 在途只读调用可能尚未返回；先移除已取消的预览，后台继续等待读取线程退出。
 function visibleJob(){return cancelling?.phase==='previewing'?null:job;}
 function update(){
  const task=visibleJob();
  // 已有任务的核验按任务编号进行，取消表格勾选后仍可从工具栏进入。
  const reviewOnly=selected===0&&canRecover();
  api.onLabel?.(task?.active?`ERP 匹配中 (${job.finished}/${job.total})`:reviewOnly?'查看 ERP 匹配任务':`ERP 勾选匹配 (${selected})`,!task?.active&&selected===0&&!reviewOnly);
  if(job&&dismissed&&job.id!==dismissed.id)rememberDismissal(null);
  if(noticeElement===floating&&job)hideNotice();
  if(noticeElement!==floating){
   floating.hidden=!task||Boolean(dismissed&&dismissed.id===job.id);
   const source=background&&(background.id===job?.id||!background.id)?background:null;
   floating.innerHTML=task?`<strong>${esc(phases[job.phase]??job.phase)} ${esc(job.finished??0)}/${esc(job.total??job.items.length)}</strong>${source?'<small>'+esc(source.label)+(source.message?' · '+esc(source.message):'')+'</small>':''}<button data-erp-task type="button">查看任务</button><button data-erp-dismiss aria-label="关闭匹配提示" type="button">×</button>`:'';
  }
  if(panel?.isConnected)renderJob();
 }
 floating.onclick=event=>{
  if(event.target.closest('[data-erp-dismiss]')){dismiss();update();}
  if(event.target.closest('[data-erp-task]'))void open(false);
 };
 function schedulePoll(){
  clearTimeout(timer);
  if(!disposed&&!submitting&&(busy()||cancelling||job?.phase==='done'&&!job.recordId||panel?.isConnected))
   timer=setTimeout(refresh,busy()?600:2500);
 }
 async function refresh(){
  if(disposed)return;
  clearTimeout(timer);
  const token=++revision;
  try{
   const result=await request('match_status',{offset,limit:pageSize,filter});
   if(token===revision&&!disposed){pollError='';await acceptJob(result.job);}
  }catch(error){if(token===revision){
   pollError=api.errorText(error);update();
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
  // 提交前冻结选择和任务号。旧预览的摘要、确认及后台意图不会进入直接写入。
  const jobId=crypto.randomUUID().replaceAll('-','');
  hideNotice();offset=0;filter='all';details.clear();previewStamp=null;previewJobId=null;validationError=null;
  previewIds=ids;background=source;
  if(source){
   source.id=jobId;source.ids=ids;
   source.save({jobId,ids,unknown:true});
  }
  const payload={matchingProtocol:2,mode:'rematch',updateOnly:!allowCreate,...(allowCreate?{allowCreate:true}:{}),items,jobId,
   ...(source?{recordId:source.recordId}:{}),...(retry?{retryJobId:retry.id}:{})};
  let next;
  try{next=(await request('match_direct',payload)).job;}
  catch(error){
   // 响应丢失只能按原编号回查，绝不重发。
   next=(await request('match_status')).job;
   if(next?.id!==jobId)throw error;
  }
  if(next?.id!==jobId||next.direct!==true||next.updateOnly!==!allowCreate||(next.allowCreate===true)!==allowCreate||next.recordId!==payload.recordId)
   throw Error('直接匹配回执不符，请核验原任务。');
  await acceptJob(next);
 }
 async function startBackgroundRematch({configIds,shopId,sourceLabel,recordId,save,previous}){
  if(submitting||clearing||cancelling)throw Error('已有 ERP 匹配任务，请处理完成后再开始。');
  submitting=true;autoSubmitting=true;
  try{
   clearTimeout(timer);++revision;
   const current=(await request('match_status')).job;
   const source={id:previous?.jobId,label:sourceLabel,recordId,shopId,save,ids:configIds};
   if(previous?.unknown){
    // 记录重开后只接管对应回执，未知结果不能触发下一次写入。
    if(!current?.direct||current.id!==previous.jobId||current.recordId!==recordId)
     throw Error('原匹配回执不可用，请人工核验，禁止重复写入。');
    background=source;
    await acceptJob(current);
    if(job?.phase==='needs_review')await acceptJob((await request('match_recover',{jobId:job.id,recordId})).job);
    if(job)await open(false);
    return;
   }
   await acceptJob(current);
   if(busy()||job?.phase==='needs_review')throw Error('已有 ERP 匹配任务待完成或核验。');
   const ids=effectiveIds(configIds,shopId);
   if(!ids.length)return;
   source.ids=ids;
   const session=await api.request({action:'status'});
   if(!session.connected){background={...source,id:null};previewIds=ids;previewStamp=null;previewJobId=null;await open(false);return;}
   await direct(ids,{source});
  }finally{submitting=false;autoSubmitting=false;update();schedulePoll();}
 }
 function renderJob(job=visibleJob()){
  // dialog.close() 先隐藏窗口，close 事件稍后送达。期间保留用户关闭时实际看到的回执编号。
  if(!panel?.closest('dialog[open]'))return;
  const $=selector=>panel.querySelector(selector),counts=actionCounts(job),total=job?.total??job?.items.length??0;
  const active=busy()||submitting,scope=matchingExecutionScope(job,previewIds);
  const blocked=job?.hasConflicts||counts.conflict>0,needsPreview=job?.phase==='preview'&&(!previewStamp||previewJobId!==job.id);
  const source=background&&(background.id===job?.id||!background.id)?' · 来源：'+background.label:'';
  $('#erp-match-summary').textContent=(job?`当前表格已勾选 ${selected} 套 · 本次任务 ${total} 套`:`当前表格已勾选 ${selected} 套配置`)+(job?source:'');
  $('#erp-match-preview').disabled=(background&&job?.phase!=='needs_review'&&previewIds.length?previewIds.length:selected)===0||!connected||!available||!supportsShopMatching||active||Boolean(cancelling||clearing);
  const directButton=$('#erp-match-direct');
  const canDirect=supportsDirect&&(background||supportsCreate);
  directButton.textContent=background?'直接匹配（仅更新原套餐）':'直接匹配（更新和新建）';
  directButton.hidden=Boolean(job?.active||background?.id);
  directButton.disabled=$('#erp-match-preview').disabled||!canDirect||job?.phase==='needs_review';
  $('#erp-match-preview').hidden=Boolean(job?.active||background||job?.direct&&job.phase==='needs_review');
  $('#erp-match-preview').classList.toggle('primary',!canDirect&&!$('#erp-match-preview').disabled);
  $('#erp-match-cancel-confirm span').textContent=job?.direct?'当前套写入后会回读核验，保留未完成项供重试。':'当前进行中的这套会先完成写入与回读核验，其余套不再写入；结束后自动清空匹配界面。';
  $('#erp-match-connect').classList.toggle('primary',!connected);
  $('#erp-match-execute').hidden=job?.phase!=='preview';
  const orders=matchingExecutionScope(job,previewIds,true);
  $('#erp-match-orders').hidden=!orders;
  $('#erp-match-orders').disabled=!orders||!connected||!available||active||needsPreview;
  if(orders)$('#erp-match-orders').textContent=`仅修复未关联订单（已一致 ${orders.length} 套）`;
  if((orders||!job?.supportsShopMatching)&&!scope)$('#erp-match-execute').hidden=true;
  const external=job?.recordId&&background?.id!==job.id;
  $('#erp-match-cancel').hidden=!job||Boolean(external)||Boolean(job?.direct&&job.phase==='needs_review');
  $('#erp-match-cancel').disabled=submitting||Boolean(cancelling||clearing);
  $('#erp-match-cancel').textContent=cancelling?.phase==='running'?'正在完成当前套…':cancelling?'正在取消…':'取消任务';
  $('#erp-match-cancel-confirm').hidden=!confirmCancel||job?.phase!=='running'||Boolean(cancelling);
  $('.erp-summary').hidden=!job||Boolean(validationError);
  $('#erp-match-background').hidden=!job?.active;
  $('#erp-match-execute').textContent=executionLabel(job);
  const mixed=Boolean(counts.update&&unlinkedCount(counts)),needsComponent=mixed&&job.supportsUpdateOnly!==true;
  const disabled=!connected||!available||active||needsPreview||!scope;
  $('#erp-match-execute').disabled=disabled||needsComponent;
  $('#erp-match-all').hidden=job?.phase!=='preview'||!mixed;
  $('#erp-match-all').disabled=disabled;
  $('#erp-match-all').textContent=`含未绑定项，匹配 ${unlinkedCount(counts)+(counts.update??0)} 套`;
  $('#erp-match-recover').hidden=job?.phase!=='needs_review'||Boolean(external);
  $('#erp-match-retry').textContent=job?.direct?'直接重试未完成项':'重新预览未完成项';
  $('#erp-match-retry').hidden=Boolean(external)||!['failed','partial','stopped'].includes(job?.phase)&&!retryConflictsOnly(job);
  $('#erp-match-recover').disabled=$('#erp-match-retry').disabled=active||!connected||!available;
  const closeButton=$('#erp-match-close');
  closeButton.dataset.receiptId=terminalReceipt()?job.id:'';
  closeButton.textContent='关闭';
  const skipHint=scope?`将跳过 ${counts.conflict} 套异常配置，完成后可单独重试。`:
   !Array.isArray(job?.conflictIds)?'请更新 ERP 匹配组件后重新预览，才能跳过异常。':'本批没有可执行的匹配，请核对异常配置。';
  const hint=counts.updateBind?'更新原套餐并绑定会保存预览中的配件差异，不修复订单。':needsComponent?'请更新 ERP 组件后再单独更新原套餐。':counts.update?updatePrompt(counts.update,unlinkedCount(counts)):'匹配套餐不会修复订单。';
  $('#erp-match-hint').textContent=job?.phase==='preview'&&!validationError&&!needsPreview?((blocked?skipHint:'')+(scope?hint:'')):'';
  // 业务错误显示原文；正常状态提示明确下一步可执行的操作。
  const ready=connected&&canDirect?(background?'仅更新已绑定套餐，跳过未绑定和异常项，不修复订单。':'已绑定的更新原套餐，未绑定且无同名商品的将新建并绑定。复用请先只读预览。直接匹配不修复订单。'):connected&&!supportsShopMatching?'请更新支持单店匹配的 ERP 组件。':connected?'请更新 ERP 组件以使用直接匹配。':'请先在上方连接本机 ERP 账号。';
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
  $('#erp-match-message').textContent=validationError?.summary||panelError||pollError||background?.message||job?.message||instructions[job?.phase]||phases[job?.phase]||ready;
  if(job?.orderRepairCount)$('#erp-match-message').textContent+=` · ERP 已受理 ${job.orderRepairCount} 个 SKU 的订单修复，请在订单页核对结果。`;
  if(job?.phase==='preview'&&!Array.isArray(job.alreadyIds))$('#erp-match-hint').textContent+=' 请更新 ERP 组件后使用订单修复。';
  if(job?.phase==='preview'&&(job.matchingProtocol!==2||job.supportsShopMatching!==true))$('#erp-match-hint').textContent='请更新 ERP 匹配组件后重新预览。';
  const filters=job?.direct&&!job.allowCreate?['all','update','already','unbound','conflict']:['all',...(counts.updateBind?['updateBind']:[]),'create','update','already','conflict',...(counts.reuse||filter==='reuse'?['reuse']:[])];
  const chips=job?.phase==='previewing'?'<span>正在从 ERP 读取平台商品与套餐 BOM…</span>':job?filters.map(key=>`<button type="button" data-erp-filter="${key}" aria-pressed="${key===filter}">${actions[key]??'全部'} <b>${key==='all'?total:counts[key]??0}</b></button>`).join(''):'';
  const filterBox=$('#erp-filters');if(filterBox.innerHTML!==chips)filterBox.innerHTML=chips;
  const progress=$('#erp-match-progress');
  if(job?.active){
   progress.innerHTML=`<span>${esc(phases[job.phase])} ${esc(job.finished)} / ${esc(total)}</span><progress aria-label="匹配读取进度" value="${esc(job.finished)}" max="${esc(total||1)}"></progress>`;
  }else{
   const progressLabels={preview:'冻结快照 · 预览有效期 30 分钟',needs_review:'可只读核验，也可直接取消清空或重新预览',partial:'部分完成 · 可重新预览未完成项或取消清空'};
   progress.textContent=job?.direct?(job.phase==='needs_review'?'请先只读核验，禁止重复写入':`已处理 ${job.finished} / ${total}`):progressLabels[job?.phase]??'';
  }
  const visible=job?.items??[];
  const markup=validationError?validationError.issues.map(renderValidationRow).join(''):visible.map(row=>{
   const full=details.get(job.id+':'+row.configId);
   const item=full?{...row,expected:full.expected,diff:full.diff,componentNames:full.componentNames}:row;
   return renderMatchRow(item,id=>item.componentNames?.[id]||partName(id),Boolean(full));
  }).join('')||`<tr><td colspan="3" class="erp-empty">${job?'此筛选下暂无配置':`<div class="erp-empty-title">暂无进行中的匹配任务</div><div class="erp-empty-sub">勾选已保存的配置后，点击「直接匹配」${background?'更新已绑定套餐':'更新或新建套餐'}。</div><div class="erp-empty-sub">任务完成或取消后自动清空界面。已确认结束的本机回执超过 7 天后可回收。</div>`}</td></tr>`;
  // 状态轮询保留已展开的配件列表与内部滚动位置。
  if(markup!==lastRows){
   const body=$('#erp-match-results tbody'),opened=new Set([...body.querySelectorAll('details[open]')].map(el=>el.dataset.bomId));
   body.innerHTML=markup;lastRows=markup;
   for(const fold of body.querySelectorAll('details'))fold.open=opened.has(fold.dataset.bomId);
  }
  const filteredTotal=job?.filteredTotal??total,pager=$('#erp-match-pager');
  pager.hidden=Boolean(validationError)||filteredTotal<=pageSize;
  pager.querySelector('span').textContent=`${Math.floor(offset/pageSize)+1} / ${Math.max(1,Math.ceil(filteredTotal/pageSize))} 页`;
  pager.querySelector('[data-erp-page=prev]').disabled=!offset;pager.querySelector('[data-erp-page=next]').disabled=offset+pageSize>=filteredTotal;
 }
 async function stopForLeave(message='后台 ERP 匹配尚未结束。确认停止后续配置、等待当前配置处理完成，再退出或切换账号？'){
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
  if(fresh&&!busy()){
   // 重新打开同一批选择可沿用原预览。换勾选后须重新预览，执行前仍逐项核对冻结快照。
   const picked=new Set(api.selectedIds());
   const resume=job?.phase==='preview'&&previewJobId===job.id&&previewStamp&&
    picked.size===previewIds.length&&previewIds.every(id=>picked.has(id));
   if(!resume&&!(job?.phase==='needs_review'&&background?.id===job.id)){previewIds=[];previewStamp=null;background=null;}
  }
  hideNotice();confirmCancel=false;offset=0;filter='all';lastRows=null;panelError='';pollError='';validationError=null;
  api.openDialog('ERP 勾选匹配',panelHtml);
  const own=panel=document.querySelector('#erp-match-panel'),$=selector=>own.querySelector(selector);
  connected=false;available=true;
  function showSession(session){
   if(panel!==own||!own.isConnected)return;
   connected=session.connected===true;supportsSkip=session.supportsSkipConflicts===true;
   supportsShopMatching=session.supportsShopMatching===true;supportsDirect=supportsDirectUpdate(session);supportsCreate=session.supportsDirectCreate===true;
   $('#erp-match-session').dataset.connected=String(connected);
   $('#erp-match-session').textContent=connected?`已连接本机 ERP：${session.user||'当前账号'}`:'未连接本机 ERP';
   $('#erp-match-login').open=!connected;$('#erp-match-disconnect').hidden=!connected;
   $('#erp-match-switch').textContent=connected?'切换账号':'连接账号';
   renderJob();
  }
  async function refreshSession(){
   try{showSession(await api.request({action:'status'}));}
   catch(error){if(panel===own&&own.isConnected){$('#erp-match-session').textContent=api.errorText(error);$('#erp-match-login').open=true;}}
  }
  bindRuntimeBanner(own,refreshSession,ready=>{if(panel===own){available=ready;renderJob();}});
  function safe(fn,lock=false){
   return async event=>{
    event?.preventDefault();if(submitting||clearing)return;
    panelError='';pollError='';
    if(lock){clearTimeout(timer);++revision;submitting=true;renderJob();}
    try{await fn(event);}
    catch(error){if(panel===own&&own.closest('dialog[open]')&&!showValidationError(error))panelError=api.errorText(error);}
    finally{if(lock){submitting=false;schedulePoll();}if(panel===own)renderJob();}
   };
  }
  $('#erp-match-switch').onclick=()=>{const form=$('#erp-match-login');form.open=!form.open;if(form.open)$('#erp-match-user').focus();};
  $('#erp-match-login-form').onsubmit=safe(async()=>{const password=$('#erp-match-password');try{const session=await sessionChange('connect',{username:$('#erp-match-user').value.trim(),password:password.value});if(session)showSession(session);}finally{password.value='';}},true);
  $('#erp-match-disconnect').onclick=safe(async()=>{const session=await sessionChange('disconnect');if(session)showSession(session);},true);
  async function cancelTask(){
   const task=job;
   if(!task||cancelling)return;
   confirmCancel=false;cancelling={id:task.id,phase:task.phase};renderJob();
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
   await acceptJob((await request('match_execute',payload)).job);
  },true);
  $('#erp-match-execute').onclick=execute('primary');
  $('#erp-match-all').onclick=execute('all');
  $('#erp-match-orders').onclick=execute('orders');
  $('#erp-match-recover').onclick=safe(async()=>{await acceptJob((await request('match_recover',{jobId:job.id,recordId:job.recordId})).job);},true);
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
  $('#erp-filters').onclick=safe(async event=>{const button=event.target.closest('[data-erp-filter]');if(button){filter=button.dataset.erpFilter;offset=0;await refresh();}});
  $('#erp-match-pager').onclick=safe(async event=>{const button=event.target.closest('[data-erp-page]');if(button){offset=Math.max(0,offset+(button.dataset.erpPage==='next'?pageSize:-pageSize));await refresh();}});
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
 return {open,startBackgroundRematch,stopForLeave,changeSession:sessionChange,selected(count){selected=count;update();},active:busy,
  async confirmClose(){await refresh();return !submitting&&!busy()||confirm('后台 ERP 匹配尚未结束，关闭将中断任务。重启后需重新预览核对。确认关闭？');},
  dispose(){disposed=true;clearTimeout(timer);hideNotice();floating.remove();}};
}
