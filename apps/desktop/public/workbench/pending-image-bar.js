import {pendingCrossBatchProducts} from './nas-operation-plan.js';

export const salesSheetPending='销售端接口已更新，轻量维护表待同步';
export const salesSyncComplete='批量任务已完成，数据已更新至销售端';
const DAY=24*60*60*1000;
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const version=value=>typeof value==='string'&&/^[1-9]\d*$/.test(value);
const safeText=(value,size)=>String(value??'').replaceAll('\u0000','').trim().slice(0,size).toWellFormed();

/** 手动六个入口共用每条链接的简称与配置身份，拆批时只携带本批成员。 */
export function batchSalesHold(changes,{source,batchLabel,summary=batchLabel,batchId=crypto.randomUUID()}){
 const products=new Map();
 for(const row of changes){
  const document=row.after??row.document??row,productId=document.productId;
  if(!productId)continue;
  if(!products.has(productId))products.set(productId,{productId,configIds:[],configShortNames:[]});
  const product=products.get(productId);
  product.configIds.push(row.id??document.id);
  const shortName=document.shortNameAuto===true?document.name:document.shortName||document.name;
  product.configShortNames.push(safeText(shortName,256));
 }
 return {batchId,source,batchLabel:safeText(batchLabel,200),summary:safeText(summary,500),products:[...products.values()]};
}

export function salesHoldControl(id){
 return `<label class="sales-hold-control"><input id="${id}" type="checkbox" checked> <span>传图期间销售端暂保旧版</span></label>`;
}

const selectable=row=>!row.done&&!row.inDraft&&!row.locked&&row.members?.length&&
 row.members.every(member=>version(member.version))&&/^[a-f0-9]{32}$/i.test(row.sourceDigest??'')&&
 (row.settingsVersion===null||version(row.settingsVersion));
const canDismiss=state=>!state.busy&&!state.pending.size&&!state.receipt&&!state.attempt&&
 (state.complete||state.done.size>0);

function conflictText(result,row,errorText){
 const {changedMembers=[],addedIds=[],removedIds=[]}=result.details??{};
 const prices=new Map(row.members.map(member=>[member.id,member.price]));
 const detail=changedMembers.map(member=>{
  const name=member.shortName||member.name||member.id,before=prices.get(member.id),after=member.currentPrice;
  if(after!==before)return `${name} 价格 ${before??'空'} → ${after??'空'} 元`;
  return `${name} 配置已更新`;
 });
 if(addedIds.length)detail.push(`新增 ${addedIds.length} 套`);
 if(removedIds.length)detail.push(`移除 ${removedIds.length} 套`);
 return detail.length?`整链版本已变化：${detail.join('、')}，请重新核对后再同步`:
  errorText?.(result)||result.message||'该链接仍待同步，销售端未能确认更新。请刷新后核对链接再重试。';
}

function publishProduct(row){
 return {
  product_id:row.productId,settingsVersion:row.linkSourceDigest?null:row.settingsVersion,sourceDigest:row.linkSourceDigest??row.sourceDigest,
  members:row.members.map(member=>({id:member.id,expected_version:member.version})),
 };
}
function publishBody(rows){
 const [{settingsVersion,sourceDigest}]=rows;
 return {operation_id:crypto.randomUUID(),settingsVersion,sourceDigest,products:rows.map(publishProduct)};
}

function publishBatches(rows){
 const batches=[],encoder=new TextEncoder();
 let batch=[],bytes=512;
 for(const row of rows){
  const length=encoder.encode(JSON.stringify(publishProduct(row))).length+1;
  if(length+512>1024*1024)throw Error('单条链接成员过多，无法提交销售端发布。');
  if(batch.length&&(batch.length===500||bytes+length>1024*1024)){batches.push(batch);batch=[];bytes=512;}
  bytes+=length;batch.push(row);
 }
 if(batch.length)batches.push(batch);
 return batches.map(entries=>({entries,body:publishBody(entries)}));
}

/** 选择时固定整链版本。保存目录刷新不能替用户确认已勾选版本。 */
export function createPendingImageSync(api,{shop,deployment,scope=deployment,storage,now=Date.now}){
 const key='diy-sales-sheet-receipt:'+JSON.stringify([scope,deployment,shop]),attemptKey=key+':attempt';
 const state={pending:new Map(),done:new Map(),checked:new Map(),issues:new Map(),confirmed:new Set(),
  receipt:null,plan:null,locks:new Map(),message:'',tone:'',busy:false,needsBinding:false,complete:false,attempt:null};
 function loadReceipt(){
  try{
   const value=JSON.parse(storage?.getItem(key)??'null');
   if(value?.shop===shop&&value.deployment===deployment&&value.scope===scope&&Array.isArray(value.productIds)&&value.productIds.length)state.receipt=value;
  }catch{/* 内存仍保留已确认回执。 */}
 }
 function saveReceipt(productIds){
  state.receipt=productIds.length?{shop,deployment,scope,productIds,count:productIds.length}:null;
  try{if(state.receipt)storage?.setItem(key,JSON.stringify(state.receipt));else storage?.removeItem(key);}
  catch{/* 当前会话中仍可按回执补写。 */}
 }
 loadReceipt();
 try{state.attempt=JSON.parse(storage?.getItem(attemptKey)??'null');}catch{/* 使用当前会话的提交。 */}
 function saveAttempt(attempt){
  state.attempt=attempt;
  try{if(attempt)storage?.setItem(attemptKey,JSON.stringify(attempt));else storage?.removeItem(attemptKey);}
  catch{/* 已发送操作仍可以在本会话按原号续接。 */}
 }
 function update(rows,plan=state.plan){
  state.plan=plan;
  state.locks=pendingCrossBatchProducts(plan,rows,state.confirmed);
  state.pending=new Map(rows.map(row=>[row.productId,{...row,locked:state.locks.get(row.productId)}]));
  for(const id of state.pending.keys())state.done.delete(id);
  for(const [id,selected] of state.checked){
   const row=state.pending.get(id);
   if(!selectable(row??{})){state.checked.delete(id);continue;}
   const previous=publishProduct(selected),current=publishProduct(row);
   if(JSON.stringify(previous.members)!==JSON.stringify(current.members))
    state.issues.set(id,{status:'version_conflict',text:'本链接成员或配置版本已变化。勾选仍保留，请重新核对该链接再同步。'});
   else if(previous.sourceDigest!==current.sourceDigest||previous.settingsVersion!==current.settingsVersion)
    state.issues.set(id,{status:'version_conflict',text:'本链接复核使用的来源或加购包已变化。勾选仍保留，请重新核对该链接再同步。'});
  }
  if(rows.length&&state.complete){state.complete=false;state.message='';state.tone='';}
 }
 function rows(){
  return [...state.pending.values(),...state.done.values()].map(row=>({...row,
   overdue:!row.done&&now()-Date.parse(row.frozenAt)>=DAY,checked:state.checked.has(row.productId),
   issue:state.issues.get(row.productId),selectable:!!selectable(row)}));
 }
 function select(ids,checked){
  for(const id of ids){
   const row=state.pending.get(id);
   if(checked&&row&&selectable(row)){
    if(!state.checked.has(id))state.checked.set(id,row);
    state.issues.delete(id);
   }else if(!checked)state.checked.delete(id);
  }
 }
 const message=(text,tone='notice')=>{state.message=text;state.tone=tone;};
 function dismiss(){
  // 关闭只清理本轮展示记录，待同步项、补写回执和重试检查点都必须保留。
  if(!canDismiss(state))return;
  state.complete=false;
  state.done.clear();
  message('','');
 }
 async function refresh(){
  const {freezes,plan}=await api.refresh();
  update(freezes,plan);
 }
 async function unlock(){
  if(state.busy||!state.locks.size)return;
  state.busy=true;
  try{
   const ids=[...new Set([...state.locks.values()].flatMap(row=>row.pendingOperationIds))];
   for(const id of await api.verify(ids))state.confirmed.add(id);
   await refresh();
   message(state.locks.size?'仍有跨批次保存未确认，请查看 NAS 批量操作。':'原操作号回执已确认，跨批次链接已解锁。',state.locks.size?'notice':'success');
  }catch(error){message(api.errorText?.(error)||error.message,'error');}
  finally{state.busy=false;}
 }
 async function applyBatch(entries,body){
  // 持久检查点只存整链复核所需的数据，不重复写入冻结正文。
  saveAttempt({entries:entries.map(({frozenConfigs,frozenAddons,...row})=>row),body});
  const result=await api.salesPublish(body);
  const results=new Map(result?.results?.map(row=>[row.product_id,row]));
  if(result?.operation_id!==body.operation_id||result.shop_id!==shop||results.size!==entries.length||
    !entries.every(row=>['published','version_conflict','failed'].includes(results.get(row.productId)?.status))){
   throw Error('销售端接口回执待确认，请再次点击「同步至销售端」查询原操作。');
  }
  const published=[];
  for(const row of entries){
   const id=row.productId,receipt=results.get(id);
   state.checked.delete(id);
   if(receipt.status==='published'){
    state.pending.delete(id);state.issues.delete(id);state.done.set(id,{...row,done:true});published.push(id);
   }else state.issues.set(id,{status:receipt.status,text:conflictText(receipt,row,api.errorText)});
  }
  if(published.length&&api.publishSheet)saveReceipt([...new Set([...(state.receipt?.productIds??[]),...published])]);
  saveAttempt(null);
  return published.length;
 }
 async function sync(){
  if(state.busy||!state.checked.size&&!state.receipt&&!state.attempt)return;
  state.busy=true;state.needsBinding=false;state.complete=false;
  const lock=api.lock??(run=>run());
  try{await lock(async()=>{
   loadReceipt();
   let published=0,failed=0;
   // 网络中断时始终复用原操作号和请求正文，避免重复发布。
   const retry=state.attempt;
   const selected=[...state.checked.values()].filter(row=>!retry?.entries.some(entry=>entry.productId===row.productId));
   const batches=publishBatches(selected);
   if(retry)batches.unshift(retry);
   for(const {entries,body} of batches){
    const count=await applyBatch(entries,body);
    published+=count;failed+=entries.length-count;
   }
   if(batches.length)await refresh();
   if(failed)message(`${failed} 条链接留在待办，请核对行内原因后再同步。`, 'error');
   if(!state.receipt){
    if(published)message(`销售端接口已更新 ${published} 条链接。当前环境无本机轻量维护表宿主。`+(failed?` ${failed} 条留在待办。`:''),'success');
    return;
   }
   if(!batches.length)await refresh();
   const receipt=state.receipt;
   try{await api.publishSheet(receipt);}
   catch(error){
    state.needsBinding=error.code==='LITE_PATH_REQUIRED';
    const hint=state.needsBinding?'绑定后点击「同步至销售端」补写。':error.code==='LITE_UNSAVED_EDITS'?'':'如 Excel 正在占用，请关闭后再次点击「同步至销售端」补写。';
    message(`${salesSheetPending}。${/请先保存并关闭/.test(error?.message||String(error))?error.message||String(error):api.errorText?.(error)||error.message} ${hint}`,'notice');
    return;
   }
   saveReceipt([]);
   state.complete=state.pending.size===0;
   message(state.complete?salesSyncComplete:published?
    `已同步 ${published} 条链接和本机轻量维护表${failed?`，${failed} 条留在待办`:''}。`:
    `已按回执补写轻量维护表，共 ${receipt.count} 条链接。`,'success');
  });}catch(error){
   const text=api.errorText?.(error)||error.message;
   message(state.receipt?`${salesSheetPending}。${text}`:text,'error');
   // 明确拒绝没有写入，允许复核并用新操作提交。未知回执仍保留原请求。
   if(state.attempt&&['VALIDATION_FAILED','INVALID_REQUEST','PAYLOAD_TOO_LARGE','DEPENDENCY_CONFLICT','VERSION_CONFLICT'].includes(error.code)&&
    error.status>=400&&error.status<500){
    for(const row of state.attempt.entries)state.checked.delete(row.productId);
    saveAttempt(null);
   }
  }finally{state.busy=false;}
 }
 return {state,rows,update,select,unlock,sync,message,dismiss};
}

const tabs={pending:'待同步',overdue:'超24h',done:'已同步',all:'全部'};
function rowBatches(row){
 const meta=row.frozenMeta??{};
 return meta.batches?.length?meta.batches:[{batch_id:meta.batch_id??row.operationId,batch_label:meta.batch_label}];
}
function rowDisplay(row){
 const meta=row.frozenMeta??{},ids=new Set(meta.config_ids??[]);
 const members=row.members?.filter(row=>!ids.size||ids.has(row.id))??[];
 return {...row,summary:meta.summary||meta.batch_label||'待上传配置图',batches:rowBatches(row),
  names:(meta.config_short_names?.length?meta.config_short_names:members.map((member,i)=>member.name||member.shortName||`配置${i+1}`)).join('、'),
  skuTip:members.map((member,i)=>`${member.name||member.shortName||`配置${i+1}`} · SKU ${member.skuId||'未填写'}`).join('\n')};
}
function timeText(value){
 const date=new Date(value),today=new Date(),pad=n=>String(n).padStart(2,'0');
 if(!Number.isFinite(date.getTime()))return '—';
 const clock=`${pad(date.getHours())}:${pad(date.getMinutes())}`;
 return date.toDateString()===today.toDateString()?clock:`${pad(date.getMonth()+1)}-${pad(date.getDate())} ${clock}`;
}

export function mountPendingImageBar(root,controller,api,options){
 const {state}=controller;
 // 桌面布局的工作区固定占满视口，清单展开时把其实际占用高度从下方工作区扣除。
 const measure=new ResizeObserver(()=>document.body.style.setProperty('--pending-image-height',`${root.offsetHeight}px`));
 measure.observe(root);
 let expanded=false,tab='pending',batch='',query='',anchor=null,visible=[];
 let wasComplete=false,autoDismissTimer=null;
 const button=(action,text,attrs='')=>`<button type="button" data-pending-action="${action}" ${attrs}>${text}</button>`;
 function cancelAutoDismiss(){
  clearTimeout(autoDismissTimer);
  autoDismissTimer=null;
 }
 function dismiss(){
  cancelAutoDismiss();
  expanded=false;tab='pending';
  controller.dismiss();
  render();
 }
 function render(){
  const rows=controller.rows().map(rowDisplay),pending=rows.filter(row=>!row.done),done=rows.filter(row=>row.done),
   overdue=pending.filter(row=>row.overdue),checked=state.checked.size,receipt=state.receipt;
  const complete=state.complete&&!pending.length,closable=canDismiss(state);
  // 只在首次完成时收起，允许用户展开回看，收起后重新计时。
  if(complete&&!wasComplete)expanded=false;
  wasComplete=complete;
  const total=new Set([...rows.map(row=>row.productId),...(receipt?.productIds??[])]).size;
  root.hidden=!(pending.length||receipt||done.length||state.attempt||state.complete);
  if(root.hidden){
   cancelAutoDismiss();
   root.replaceChildren();
   document.body.style.setProperty('--pending-image-height','0px');
   return;
  }
  if(!complete||expanded||!closable)cancelAutoDismiss();
  else if(autoDismissTimer===null){
   const delay=[options?.autoDismissMs,globalThis.__PENDING_IMAGE_COMPLETE_HIDE_MS]
    .find(value=>Number.isFinite(value)&&value>0)??5000;
   autoDismissTimer=setTimeout(()=>{
    // 刷新可能刚带回新任务，到期时再核对一次状态。
    if(!root.hidden&&state.complete&&canDismiss(state))dismiss();
    else cancelAutoDismiss();
   },delay);
  }
  const scroller=root.querySelector('.pib-scroll'),scroll=scroller?.scrollTop??0;
  const counts={pending:pending.length,overdue:overdue.length,done:done.length,all:rows.length};
  const filter=query.trim().toLowerCase(),batches=new Map(rows.flatMap(row=>row.batches.filter(b=>b.batch_id)
   .map(b=>[b.batch_id,b.batch_label||b.source||b.batch_id])));
  if(batch&&!batches.has(batch))batch='';
  visible=rows.filter(row=>(tab==='all'||tab==='pending'&&!row.done||tab==='overdue'&&row.overdue||tab==='done'&&row.done)&&
   (!batch||row.batches.some(b=>b.batch_id===batch))&&
   (!filter||[row.spu,row.productName,row.names,row.summary,row.skuTip].join(' ').toLowerCase().includes(filter)));
  const eligible=visible.filter(row=>row.selectable),selected=eligible.filter(row=>row.checked).length;
  const progress=total?Math.round((total-pending.length)*100/total):100;
  const disabled=state.busy||api.blocked?.();
  const main=checked?`同步至销售端 (${checked})`:state.attempt?'同步至销售端（核对原回执）':
   receipt?'同步至销售端（补写轻量维护表）':'同步至销售端 (0)';
  root.innerHTML=`<div class="pib-line ${overdue.length?'pib-late':complete?'pib-good':''}">
   <span class="pib-dot"></span><strong>${complete?salesSyncComplete:`批量任务待同步：剩余 ${pending.length} / ${total} 条链接`}</strong>
   <progress aria-label="销售端链接进度" max="100" value="${progress}"></progress><span class="pib-mono">${progress}%</span>
   ${overdue.length?`<strong>其中 ${overdue.length} 条超 24 小时</strong>`:''}${receipt?`<strong>${salesSheetPending}</strong>`:''}
   <div class="pib-actions pib-end">${button('toggle',expanded?'收起清单':'展开清单',`aria-expanded="${expanded}"`)}
   ${closable?button('dismiss','关闭'):''}</div></div>
   ${state.locks.size?`<div class="pib-notice"><span>${state.locks.size} 条链接跨多批保存待确认</span>
   ${button('unlock','按原操作号查回执解锁',disabled?'disabled':'')}</div>`:''}
   ${state.message&&!state.complete?`<div class="pib-notice pib-${state.tone}" role="status">${esc(state.message)}
   ${state.needsBinding?button('bind','去绑定路径'):''}</div>`:''}
   ${expanded?`<div class="pib-tools"><nav aria-label="任务状态">${Object.entries(tabs).map(([id,name])=>
    `<button type="button" data-pending-tab="${id}" aria-pressed="${tab===id}">${name} (${counts[id]})</button>`).join('')}</nav>
    <div><select id="pending-image-batch" aria-label="来源批次"><option value="">全部来源批次</option>${[...batches].map(([id,label])=>
     `<option value="${esc(id)}" ${batch===id?'selected':''}>${esc(label)}</option>`).join('')}</select>
    <input id="pending-image-search" type="search" placeholder="搜 SPU / 链接 / 配置 / 摘要" aria-label="筛选任务" value="${esc(query)}">
    ${button('sync',main,`class="primary" ${disabled||!checked&&!receipt&&!state.attempt?'disabled':''}`)}</div></div>
   <div class="pib-meta"><label><input id="pending-image-all" type="checkbox" ${selected&&selected===eligible.length?'checked':''} ${disabled||!eligible.length?'disabled':''}>
   勾选当前筛选 (${selected}/${eligible.length})</label><span>支持 Shift 连选</span><span class="pib-end">显示 ${visible.length} 条</span></div>
   <div class="pib-scroll"><table><colgroup><col class="pib-select"><col class="pib-order"><col class="pib-spu-col"><col class="pib-name-col"><col class="pib-config-col"><col><col class="pib-time-col"><col class="pib-action-col"></colgroup>
   <thead><tr>${['选','序','SPU','商品链接','涉及配置','摘要','时间','操作'].map(name=>`<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>
   ${visible.map((row,i)=>`<tr class="${row.issue?'pib-conflict':row.checked?'pib-selected':row.done?'pib-done':''}" data-pending-row="${esc(row.productId)}">
    <td><input type="checkbox" data-pending-check="${esc(row.productId)}" aria-label="选择 ${esc(row.productName)}" ${row.checked||row.done?'checked':''} ${disabled||!row.selectable?'disabled':''}></td>
    <td class="pib-mono">${i+1}</td><td><div class="pib-spu"><span class="pib-mono pib-truncate" title="${esc(row.spu)}">${esc(row.spu||'—')}</span>
    ${row.spu?`<button type="button" data-pending-copy="${esc(row.spu)}">复制</button>`:''}</div></td>
    <td><div class="pib-link"><strong class="pib-truncate" title="${esc(row.productName)}">${esc(row.productName||'未命名链接')}</strong>
    ${row.overdue?'<span class="pib-tag pib-late">超24h</span>':''}${row.inDraft?'<span class="pib-tag">草稿区</span>':''}</div>
    ${row.issue?`<small>${esc(row.issue.text)}</small>`:''}${row.locked?'<small>跨多批保存待确认，请先查回执</small>':''}</td>
    <td title="${esc(row.skuTip)}">${esc(row.names)||'—'}</td><td><div class="pib-truncate" title="${esc(row.summary)}">${esc(row.summary)}</div></td>
    <td class="pib-mono">${timeText(row.frozenAt)}</td>
    <td>${row.done?'<span class="pib-tag pib-good">已同步</span>':`<button type="button" data-pending-locate="${esc(row.productId)}">定位</button>`}</td></tr>`).join('')||
    '<tr><td colspan="8">当前筛选无链接</td></tr>'}</tbody></table></div>`:''}`;
  const all=root.querySelector('#pending-image-all');
  if(all)all.indeterminate=!!selected&&selected<eligible.length;
  if(expanded)root.querySelector('.pib-scroll').scrollTop=scroll;
 }
 root.addEventListener('input',event=>{
  if(event.target.id!=='pending-image-search')return;
  const start=event.target.selectionStart,end=event.target.selectionEnd;
  query=event.target.value;anchor=null;render();
  const field=root.querySelector('#pending-image-search');field.focus();field.setSelectionRange(start,end);
 });
 root.addEventListener('change',event=>{
  if(event.target.id==='pending-image-batch'){batch=event.target.value;anchor=null;render();}
  if(event.target.id==='pending-image-all'){
   controller.select(visible.filter(row=>row.selectable).map(row=>row.productId),event.target.checked);render();
  }
 });
 root.addEventListener('click',async event=>{
  const target=event.target.closest('button,input[data-pending-check]');
  if(!target)return;
  const data=target.dataset;
  if(data.pendingTab){tab=data.pendingTab;anchor=null;render();return;}
  if(data.pendingCheck){
   const ids=visible.filter(row=>row.selectable).map(row=>row.productId),a=ids.indexOf(anchor),b=ids.indexOf(data.pendingCheck);
   if(b<0)return;
   controller.select(event.shiftKey&&a>=0?ids.slice(Math.min(a,b),Math.max(a,b)+1):[data.pendingCheck],target.checked);
   anchor=data.pendingCheck;render();return;
  }
  if(data.pendingCopy){
   try{await api.copy(data.pendingCopy);api.toast(`已复制 SPU ${data.pendingCopy}`);}
   catch(error){api.toast(error.message);}
   return;
  }
  if(data.pendingLocate){await api.locate(state.pending.get(data.pendingLocate));return;}
  if(data.pendingAction==='toggle'){expanded=!expanded;render();return;}
  if(data.pendingAction==='dismiss'){dismiss();return;}
  if(data.pendingAction==='bind'){await api.bind();return;}
  if(data.pendingAction==='sync'||data.pendingAction==='unlock'){
   if(api.blocked?.())return;
   const work=data.pendingAction==='sync'?controller.sync():controller.unlock();
   render();await work;render();
  }
 });
 render();
 let lastBlocked;
 return {render,updateBlocked(){
  const blocked=!!api.blocked?.();
  if(blocked!==lastBlocked){lastBlocked=blocked;if(!root.hidden)render();}
 }};
}
