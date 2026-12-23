import {runShipmentBatch} from './cq360-saved-preview.js';
import {isProductDraft} from './product-drafts.js';
import {pendingCrossBatchProducts} from './nas-operation-plan.js';
import {isLegacyTemplateConfig} from './template-library.js';
import {readSalesRecoveryRecord,SALES_PROTOCOL,salesReceiptKey,salesRecoveryOutcome,salesRecoveryStorageKey,salesViewKey} from './sales-recovery-record.js';
export {salesRecoveryStorageKey};

export const salesSheetPending='销售端接口已更新，轻量维护表待同步';
export const salesSyncComplete='批量任务已完成，数据已更新至销售端';
const DAY=24*60*60*1000;
const MAX_SALES_ATTEMPTS=4;
const salesProtocolRequired='当前服务端尚不支持核验维护表和断线恢复。待办已保留，请配套更新服务端与桌面工作台后再同步。';
const checkOriginal='原销售操作状态尚未确认，已保留操作号和本机文件。请使用原账号连接原店铺后，再点击「核对并恢复原同步」。';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const version=value=>typeof value==='string'&&/^[1-9]\d*$/.test(value);
const safeText=(value,size)=>String(value??'').replaceAll('\u0000','').trim().slice(0,size).toWellFormed();

/** 手动六个入口共用每条链接的简称与配置身份，拆批时只携带本批成员。 */
export function batchSalesHold(changes,{source,batchLabel,summary=batchLabel,batchId=crypto.randomUUID()}){
 const products=new Map();
 for(const row of changes){
  const document=row.after??row.document??row,productId=document.productId;
  if(!productId||isProductDraft(document)||isLegacyTemplateConfig(document)||isLegacyTemplateConfig(row.before))continue;
  if(!products.has(productId))products.set(productId,{productId,configIds:[],configShortNames:[]});
  const product=products.get(productId);
  product.configIds.push(row.id??document.id);
  const shortName=document.shortNameAuto===true?document.name:document.shortName||document.name;
  product.configShortNames.push(safeText(shortName,256));
 }
 return {batchId,source,batchLabel:safeText(batchLabel,200),summary:safeText(summary,500),products:[...products.values()]};
}

// 共用入口默认继续暂保，只有显式指定的弹窗改变新建初值，不参与已有任务回读。
export function salesHoldControl(id,{checked=true}={}){
 return `<label class="sales-hold-control"><input id="${id}" type="checkbox"${checked?' checked':''}> <span>传图期间销售端暂保旧版</span></label>`;
}

const selectable=row=>!row.done&&!row.inDraft&&!row.locked&&row.members?.length&&
 row.members.every(member=>version(member.version))&&/^[a-f0-9]{32}$/i.test(row.sourceDigest??'')&&
 (row.settingsVersion===null||version(row.settingsVersion));
// 服务端仍保留草稿待办，本轮完成度只看有资格发布的正式链接。
const hasPending=state=>[...state.pending.values()].some(row=>!row.inDraft);
const canDismiss=state=>!state.busy&&!hasPending(state)&&!state.receipt&&!state.attempt&&!state.latest&&
 (state.complete||state.done.size>0||Boolean(state.message));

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

function latestProduct(row){
 return {product_id:row.productId,freeze_id:row.operationId,task_id:row.taskId,
  members:row.members.map(member=>({id:member.id,spu:member.spu,sku:member.skuId??''}))};
}

/** 勾选固定链接身份及待办代次，配置内容由服务端在执行事务中读取。 */
export function createPendingImageSync(api,{shop,deployment,scope=deployment,storage,viewStorage,actor,now=Date.now}){
 const key=salesReceiptKey({scope,deployment,shop}),attemptKey=key+':attempt';
 const viewKey=salesViewKey({scope,deployment,shop,actor}),latestKey=salesRecoveryStorageKey({scope,deployment,shop,actor});
 const state={pending:new Map(),done:new Map(),checked:new Map(),issues:new Map(),confirmed:new Set(),
  receipt:null,plan:null,locks:new Map(),message:'',tone:'',busy:false,needsBinding:false,complete:false,attempt:null,latest:null,
  salesBatchVersion:null};
 try{
  const saved=JSON.parse(viewStorage?.getItem(viewKey)??'null');
  if(saved)Object.assign(state,{...saved,checked:new Map(saved.checked),done:new Map(saved.done),issues:new Map(saved.issues)});
 }catch{/* 视图缓存失败仍可查阅服务端待办。 */}
 function saveView(){
  const {checked,done,issues,message,tone,complete}=state;
  try{viewStorage?.setItem(viewKey,JSON.stringify({checked:[...checked],done:[...done],issues:[...issues],message,tone,complete}));}
  catch{/* 服务端待办与本机草稿不依赖展示缓存。 */}
 }
 function loadReceipt(){
  try{
   const value=JSON.parse(storage?.getItem(key)??'null');
   state.receipt=value?.shop===shop&&value.deployment===deployment&&value.scope===scope&&Array.isArray(value.productIds)&&value.productIds.length?value:null;
  }catch{/* 内存仍保留已确认回执。 */}
 }
 function saveReceipt(productIds){
  state.receipt=productIds.length?{shop,deployment,scope,productIds,count:productIds.length}:null;
  try{if(state.receipt)storage?.setItem(key,JSON.stringify(state.receipt));else storage?.removeItem(key);}
  catch{/* 当前会话中仍可按回执补写。 */}
 }
 loadReceipt();
 try{state.attempt=JSON.parse(storage?.getItem(attemptKey)??'null');}catch{/* 使用当前会话的提交。 */}
 const readLatest=()=>readSalesRecoveryRecord(storage,latestKey);
 try{state.latest=readLatest();}catch(error){state.message=error.message;state.tone='error';}
 function saveLatest(checkpoint){
  // 先持久化，再写表或发收尾。原操作号未落盘时不得推进另一端。
  const current=readLatest()?.body.operation_id;
  if(current!==state.latest?.body.operation_id||current&&checkpoint&&checkpoint.body.operation_id!==current)
   throw Error('另一个窗口已登记销售同步，请先核对原操作。');
  if(checkpoint)storage.setItem(latestKey,JSON.stringify(checkpoint));
  else storage.removeItem(latestKey);
  state.latest=checkpoint;
 }
 function saveAttempt(attempt){
  state.attempt=attempt;
  try{if(attempt)storage?.setItem(attemptKey,JSON.stringify(attempt));else storage?.removeItem(attemptKey);}
  catch{/* 已发送操作仍可以在本会话按原号续接。 */}
 }
 function update(rows,plan=state.plan,salesBatchVersion=state.salesBatchVersion){
  if(!state.busy){
   try{state.latest=readLatest();}
   catch(error){message(error.message,'error');}
  }
  state.plan=plan;
  state.salesBatchVersion=salesBatchVersion;
  state.locks=pendingCrossBatchProducts(plan,rows,state.confirmed);
  state.pending=new Map(rows.map(row=>[row.productId,{...row,locked:state.locks.get(row.productId)}]));
  for(const id of state.pending.keys())state.done.delete(id);
  for(const id of state.checked.keys()){
   const row=state.pending.get(id);
   if(!selectable(row??{})){state.checked.delete(id);continue;}
  }
  if(hasPending(state)&&state.complete){
   // 新待办不能沿用上一次成功提示。
   state.complete=false;
   if(state.tone==='success')message('');
  }
  saveView();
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
  saveView();
 }
 const message=(text,tone='notice')=>{state.message=text;state.tone=tone;};
 let renderProgress=()=>{};
 function dismiss(){
  // 关闭只清理本轮展示记录，待同步项、补写回执和重试检查点都必须保留。
  if(!canDismiss(state))return;
  state.complete=false;
  state.done.clear();
  message('','');
  saveView();
 }
 async function refresh(){
  const {freezes,plan,salesBatchVersion}=await api.refresh();
  update(freezes,plan,salesBatchVersion??0);
  return state.salesBatchVersion;
 }
 async function unlock(){
  if(state.busy||!state.locks.size)return;
  state.busy=true;
  try{
   const ids=[...new Set([...state.locks.values()].flatMap(row=>row.pendingOperationIds))];
   for(const id of await api.verify(ids))state.confirmed.add(id);
   await refresh();
   message(state.locks.size?'仍有跨批次保存未确认，请查看服务端批量操作。':'原操作号回执已确认，跨批次链接已解锁。',state.locks.size?'notice':'success');
  }catch(error){message(api.errorText?.(error)||error.message,'error');}
  finally{state.busy=false;}
 }
 async function applyBatch(entries,body){
  // 持久检查点只存整链复核所需的数据，不重复写入冻结正文。
  saveAttempt({entries:entries.map(({frozenConfigs,frozenAddons,...row})=>row),body});
  // 旧协议重新提交会直接释放冻结。仅允许读取已发生的旧操作回执，再补写原表。
  let result;
  try{result=await api.salesReceipt(body.operation_id);}
  catch(error){
   if(error.status===404)throw Error('旧同步尚无可确认的销售回执，已保留原操作和待办。请核对服务端后再处理。');
   throw error;
  }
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
 function validateLatest(body,result){
  const {operation_id,mode,products}=body;
  const rows=new Map(result?.results?.map(row=>[row.product_id,row]));
  const ok=mode==='finish'?'complete':'staged';
  if(result?.operation_id!==operation_id||result.shop_id!==shop||rows.size!==products.length||
   !products.every(row=>{
    const value=rows.get(row.product_id);
    return ['failed','advanced'].includes(value?.status)||(value?.status===ok||mode==='finish'&&value?.status==='ready')&&
     /^[a-f0-9]{64}$/.test(value.digest)&&Array.isArray(value.members)&&value.members.length===row.members.length&&
     value.members.every(member=>version(member.version)&&row.members.some(item=>item.id===member.id))&&
     (mode==='finish'?value.digest===row.digest:Array.isArray(value.addons));
   }))throw Error('销售端回执无法核验，请刷新待办后再重试。');
  if(mode==='finish'&&[...rows.values()].some(row=>row.status==='complete')&&
   ![...rows.values()].every(row=>row.status==='complete'))throw Error('销售端回执部分生效，已保留本机记录，请核对原操作。');
  if(mode==='finish'&&[...rows.values()].every(row=>row.status==='ready'))
   throw Error('销售端回执没有最终结果，已保留原操作，请再次核对。');
  return rows;
 }
 async function stageLatest(body){
  let result;
  try{result=await api.salesPublish(body);}
  catch(error){
   if(error.status>=400&&error.status<500)throw error;
   result=await api.salesPublish(body);
  }
  return validateLatest(body,result);
 }
 const requestBody=(mode,products)=>({operation_id:crypto.randomUUID(),protocol:SALES_PROTOCOL,mode,products});
 const recoveryOutcome=(result,body)=>salesRecoveryOutcome(result,shop,body.operation_id);
 async function settleSheet(action){
  saveLatest({...state.latest,phase:action});
  await api.settleSheet(state.latest.body.operation_id,action);
  saveLatest(null);
 }
 async function releaseSheet(operation){
  if(state.latest?.body.operation_id!==operation)return;
  try{await api.settleSheet(operation,'release');}
  catch{/* 原记录保留，进程退出也会释放文件句柄。 */}
 }
 async function resolveLatest({confirmCancel=false}={}){
  const {body}=state.latest;
  try{
   let outcome;
   try{
    if(body.protocol===2){
     // 旧版没有撤销围栏，只接受已经存在并能逐条核验的原收尾回执。
     const receipt=await api.salesReceipt(body.operation_id);
     if(receipt?.action!=='sales_publish')throw Error(checkOriginal);
     const rows=validateLatest(body,receipt);
     outcome=[...rows.values()].every(row=>row.status==='complete')?'complete':'rejected';
    }else{
     outcome=recoveryOutcome(await api.salesRecovery(body.operation_id,false),body);
    }
   }catch{throw Error(checkOriginal);}
   if(outcome==='prepared'){
    if(confirmCancel&&api.confirmCancel&&!api.confirmCancel()){
     message('原同步待收尾，已保留原操作和维护表。');
     return outcome;
    }
    try{outcome=recoveryOutcome(await api.salesRecovery(body.operation_id,true),body);}
    catch{throw Error(checkOriginal);}
   }
   if(outcome==='prepared')throw Error(checkOriginal);
   await settleSheet(outcome==='complete'?'commit':'rollback');
   return outcome;
  }finally{await releaseSheet(body.operation_id);}
 }
 async function finishLatest(){
  const {body}=state.latest;
  try{
   const probe=await api.settleSheet(body.operation_id,'inspect');
   if(!probe?.installed)throw Error('绑定表与原销售同步记录不一致，请核对表格后恢复原操作。');
   saveLatest({...state.latest,phase:'finish'});
   let results;
   // 首次收尾只发一次。无法核验时保留同一操作号，由后续的只读查询确认。
   try{results=validateLatest(body,await api.salesPublish(body));}
   catch{throw Error(checkOriginal);}
   await settleSheet([...results.values()].every(row=>row.status==='complete')?'commit':'rollback');
   return results;
  }finally{await releaseSheet(body.operation_id);}
 }
 async function latestSync(selected){
  if(await refresh()!==SALES_PROTOCOL)throw Error(salesProtocolRequired);
  // 刷新期间移入草稿的链接不再提交，消失的正式任务仍交由服务端核验。
  const skipped=selected.filter(row=>state.pending.get(row.productId)?.inDraft===true);
  selected=selected.filter(row=>!skipped.includes(row));
  if(!selected.length){message('已跳过草稿 '+skipped.length+' 条，无需同步。');return;}
  if(!api.publishSheet||!api.settleSheet||!api.salesRecovery)throw Error('请使用支持维护表核验和恢复的桌面工作台同步。');
  if(selected.length>500)throw Error('单次最多核验 500 条链接，请减少勾选后分批同步。');
  const entries=new Map(selected.map(row=>[row.productId,row]));
  const requested=new Map(selected.map(row=>[row.productId,latestProduct(row)]));
  if([...requested.values()].some(row=>!row.freeze_id||!row.task_id||row.members.some(member=>typeof member.spu!=='string')))
   throw Error('服务端尚未提供待办版本，请更新工作台服务后再同步。');
  let unchangedProducts=0;
  const eligible=new Set(entries.keys()),attempts=new Map(),proofs=new Map(),confirmed=new Map();
  let restage=new Set(eligible);
  const progress=(text)=>{
   message(text);renderProgress();
  };
  const fail=(id,text)=>{
   eligible.delete(id);proofs.delete(id);confirmed.delete(id);
   state.issues.set(id,{status:'failed',text});
  };
  const reason=error=>error?.message&&!/^[A-Z][A-Z0-9_]+$/.test(error.message)?error.message:
   api.errorText?.(error)||'该链接同步失败，请核对后重试。';
  const advanced=error=>['LITE_SALES_ADVANCED','VERSION_CONFLICT'].includes(error?.code);
  while(eligible.size){
   for(const id of restage){
    progress(`正在检查 ${entries.get(id).productName||id} 的最新已保存版本（本批 ${entries.size} 条）。`);
    const count=attempts.get(id)??0;
    if(count>=MAX_SALES_ATTEMPTS){
     fail(id,'链接多次产生新版本，已暂停自动追补。请结束修改后重新勾选并同步。');continue;
    }
    attempts.set(id,count+1);confirmed.delete(id);proofs.delete(id);
    try{
     const result=(await stageLatest(requestBody('stage',[requested.get(id)]))).get(id);
     if(result.status==='staged')proofs.set(id,result);
     else{
      if(['LINK_IDENTITY_CHANGED','SALES_TASK_CHANGED'].includes(result.code))state.checked.delete(id);
      fail(id,reason(result));
     }
    }catch(error){
     if([401,403].includes(error.status))throw error;
     fail(id,reason(error));
    }
   }
   if(!proofs.size)break;
   const toWrite=[...proofs.values()];
   const body=requestBody('finish',toWrite.map(proof=>({...requested.get(proof.product_id),digest:proof.digest})));
   if(new TextEncoder().encode(JSON.stringify(body)).length>1024*1024)
    throw Error('本批链接成员超过服务端单次核验容量，请减少勾选后分批同步。');
   // 先登记请求摘要和待收尾状态，再持久化本机操作号并改表。
   const reserved=recoveryOutcome(await api.salesPublish({...body,mode:'reserve'}),body);
   if(reserved!=='prepared')throw Error(checkOriginal);
   saveLatest({body,phase:'workbook'});
   try{
    progress(`正在写入并核验本机轻量维护表（本轮 ${toWrite.length} 条）。`);
    const result=await api.publishSheet({shop,deployment,scope,operationId:body.operation_id,products:toWrite,
     productIds:toWrite.map(row=>row.product_id)});
    const verified=new Set(result?.products??[]);
    const mismatches=toWrite.filter(proof=>!verified.has(proof.product_id)).map(proof=>proof.product_id);
    if(mismatches.length)throw Object.assign(Error('轻量维护表回读版本与销售候选不一致，请核对绑定表格后重试。'),
     {code:'LITE_SALES_VERIFY',products:mismatches});
    // 维护表已核对、销售冻结尚未解除。公司未确认时保留待办，重试先查已落地内容。
    if(api.publishCompany){
     // 本轮销售预约完成或退出即释放，跨批次重新核对。
     const cache=new Map();
     const hits=api.compareCompanyGroups&&toWrite.length>1?await api.publishCompany(toWrite,cache,result.shipmentToken):new Map();
     let done=hits.size;
     unchangedProducts=[...hits.values()].filter(hit=>hit.skipped).length;
     await runShipmentBatch(toWrite.filter(row=>!hits.has(row.product_id)),cache,async proof=>{
      progress('本机表格已更新，正在同步公司数据库，最多 3 路，未变跳过 '+unchangedProducts+'，已处理 '+done+' / '+toWrite.length+' 个商品');
      try{const receipt=await api.publishCompany(proof,cache,result.shipmentToken);if(receipt?.skipped)unchangedProducts++;done++;}
      catch(error){throw Error('公司同步未完成（'+(entries.get(proof.product_id)?.productName||proof.product_id)+'）。'+
        (error?.message||String(error))+' 已通过的公司商品保留，再次同步会先查重。');}
     });
    }
   }catch(error){
    const outcome=await resolveLatest();
    if(outcome==='complete')throw Error('原操作已提交销售端，请刷新并核对原维护表记录。');
    if([401,403].includes(error.status))throw error;
    if(error.code==='LITE_SALES_DRAFT'){
     // 预约后又被移入草稿时先撤销整笔预约，再只为余下正式链接重新预约。
     for(const id of error.products){
      if(!entries.has(id))throw error;
      skipped.push(entries.get(id));entries.delete(id);
      eligible.delete(id);proofs.delete(id);state.checked.delete(id);
     }
     restage=new Set();
     continue;
    }
    if(advanced(error)){
     restage=new Set(error.products??toWrite.map(row=>row.product_id));
     continue;
    }
    state.needsBinding=error.code==='LITE_PATH_REQUIRED';
    const hint=state.needsBinding?'绑定后重新勾选并同步。':'处理后重新勾选并同步。';
    for(const id of error.products??toWrite.map(proof=>proof.product_id))
     fail(id,`销售端继续保留冻结版本。${reason(error)} ${hint}`);
    restage=new Set();
    continue;
   }
   // 一本表对应一个整批收尾事务。只有全部通过，服务端才同时解除冻结。
   const results=await finishLatest();
   restage=new Set();
   for(const [id,result] of results){
    if(result.status==='complete')confirmed.set(id,result.digest);
    else if(result.status==='advanced')restage.add(id);
    else if(result.status==='failed'){
     if(['LINK_IDENTITY_CHANGED','SALES_TASK_CHANGED'].includes(result.code))state.checked.delete(id);
     fail(id,reason(result));
    }
   }
   if(confirmed.size)break;
  }
  await refresh();
  for(const [id] of confirmed){
   if(state.pending.has(id)){fail(id,'该链接已有新保存或新待办，请继续核对并同步。');continue;}
   state.checked.delete(id);state.done.set(id,{...entries.get(id),done:true});state.issues.delete(id);
  }
  const failed=entries.size-confirmed.size;
  state.complete=!hasPending(state)&&!failed&&confirmed.size>0;
  const missing=[...entries].filter(([id])=>!state.pending.has(id)&&!confirmed.has(id));
  const details=missing.map(([id,row])=>`${row.productName||id}：${state.issues.get(id)?.text??'请刷新后核对。'}`);
  message(`已同步 ${confirmed.size} 条链接和本机轻量维护表${api.publishCompany&&confirmed.size?(globalThis.document?.getElementById?.('nas-pilot-badge')?'，试点本机回读一致，未向公司上传':unchangedProducts?'，无变化跳过 '+unchangedProducts+' 件，公司商品回读确认 '+(confirmed.size-unchangedProducts)+' 件':'，公司商品回读一致'):''}${skipped.length?`，跳过草稿 ${skipped.length} 条`:''}${failed?`，${failed} 条未完成，请查看行内原因`:''}。${details.join(' ')}`,failed?'error':'success');
 }
 async function sync(){
  if(state.busy)return;
  if(api.mainWindowRequired){message('请切回工作台主窗口同步至销售端。','error');return;}
  state.busy=true;state.needsBinding=false;state.complete=false;
  const lock=api.lock??(run=>run());
  try{await lock(async()=>{
   // 等到取得跨窗口锁才读取持久操作。另一个窗口可能刚登记、完成或撤销上一笔。
   const previous=state.latest;
   state.latest=readLatest();
   if(state.latest){
    const count=state.latest.body.products.length;
    const outcome=await resolveLatest({confirmCancel:true});
    if(outcome==='prepared')return;
    const complete=outcome==='complete';
    await refresh();
    // 只读面板只核对本人原操作，不能根据空列表宣布全店待办完成。
    state.complete=complete&&state.salesBatchVersion===SALES_PROTOCOL&&!hasPending(state);
    message(complete?`原操作已核验完成，共 ${count} 条链接。`:'原操作未解除冻结，维护表已恢复，请核对待办后重试。',
     complete?'success':'notice');
    return;
   }
   if(previous){
    await refresh();
    message('另一窗口已处理原操作，请核对当前待办后再同步。');
    return;
   }
   loadReceipt();
   state.attempt=JSON.parse(storage?.getItem(attemptKey)??'null');
   let published=0,failed=0;
   // 网络中断时始终复用原操作号和请求正文，避免重复发布。
   const retry=state.attempt;
   const selected=[...state.checked.values()].filter(row=>!retry?.entries.some(entry=>entry.productId===row.productId));
   if(!retry&&!state.receipt){
    if(!selected.length)return;
    for(const row of selected)state.issues.delete(row.productId);
    await latestSync(selected);
    return;
   }
   const batches=[];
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
   state.complete=!hasPending(state);
   message(state.complete?salesSyncComplete:published?
    `已同步 ${published} 条链接和本机轻量维护表${failed?`，${failed} 条留在待办`:''}。`:
    `已按回执补写轻量维护表，共 ${receipt.count} 条链接。`,'success');
  });}catch(error){
   const text=api.errorText?.(error)||error.message;
   message(state.receipt?`${salesSheetPending}。${text}`:text,'error');
  }finally{state.busy=false;saveView();}
 }
 return {state,rows,update,select,unlock,sync,message,dismiss,onProgress:callback=>renderProgress=callback};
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
  // 草稿仍留在服务端待办，移回正式区后可再次处理，不计入当前同步进度。
  const allRows=controller.rows().map(rowDisplay),rows=allRows.filter(row=>!row.inDraft||row.done);
  const skipped=allRows.length-rows.length;
  const pending=rows.filter(row=>!row.done),done=rows.filter(row=>row.done),
   overdue=pending.filter(row=>row.overdue),checked=state.checked.size,receipt=state.receipt;
  const complete=state.complete&&!pending.length,closable=canDismiss(state);
  // 只在首次完成时收起，允许用户展开回看，收起后重新计时。
  if(complete&&!wasComplete)expanded=false;
  wasComplete=complete;
  const total=new Set([...rows.map(row=>row.productId),...(receipt?.productIds??[])]).size;
  root.hidden=!(pending.length||receipt||done.length||state.attempt||state.latest||state.complete||state.message);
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
 const upgrade=state.salesBatchVersion!==null&&state.salesBatchVersion!==SALES_PROTOCOL&&!receipt&&!state.attempt&&!state.latest;
  const main=state.latest?'核对并恢复原同步':checked?`同步至销售端 (${checked})`:state.attempt?'同步至销售端（核对原回执）':
   receipt?'同步至销售端（补写轻量维护表）':'同步至销售端 (0)';
  root.innerHTML=`<div class="pib-line ${overdue.length?'pib-late':complete?'pib-good':''}">
   <span class="pib-dot"></span><strong>${complete?salesSyncComplete:`批量任务待同步：剩余 ${pending.length} / ${total} 条链接`}${skipped?` · 跳过草稿 ${skipped} 条`:''}</strong>
   <progress aria-label="销售端链接进度" max="100" value="${progress}"></progress><span class="pib-mono">${progress}%</span>
   ${overdue.length?`<strong>其中 ${overdue.length} 条超 24 小时</strong>`:''}${receipt?`<strong>${salesSheetPending}</strong>`:''}
   <div class="pib-actions pib-end">${button('toggle',expanded?'收起清单':'展开清单',`aria-expanded="${expanded}"`)}
   ${closable?button('dismiss','关闭'):''}</div></div>
   ${state.locks.size?`<div class="pib-notice"><span>${state.locks.size} 条链接跨多批保存待确认</span>
   ${button('unlock','按原操作号查回执解锁',disabled?'disabled':'')}</div>`:''}
   ${upgrade&&pending.length&&state.message!==salesProtocolRequired?`<div class="pib-notice" role="status">${esc(salesProtocolRequired)}</div>`:''}
   ${state.message?`<div class="pib-notice pib-${state.tone}" role="status">${esc(state.message)}
   ${state.needsBinding?button('bind','去绑定路径'):''}</div>`:''}
   ${expanded?`<div class="pib-tools"><nav aria-label="任务状态">${Object.entries(tabs).map(([id,name])=>
    `<button type="button" data-pending-tab="${id}" aria-pressed="${tab===id}">${name} (${counts[id]})</button>`).join('')}</nav>
    <div><select id="pending-image-batch" aria-label="来源批次"><option value="">全部来源批次</option>${[...batches].map(([id,label])=>
     `<option value="${esc(id)}" ${batch===id?'selected':''}>${esc(label)}</option>`).join('')}</select>
    <input id="pending-image-search" type="search" placeholder="搜 SPU / 链接 / 配置 / 摘要" aria-label="筛选任务" value="${esc(query)}">
    ${button('sync',main,`class="primary" ${disabled||upgrade||!checked&&!receipt&&!state.attempt&&!state.latest?'disabled':''}`)}
    ${api.previewCompany?button('company-preview','SKU 明细 · 只读预览',disabled||!checked||checked>20?'disabled':''):''}</div></div>
   <div class="pib-meta"><label><input id="pending-image-all" type="checkbox" ${selected&&selected===eligible.length?'checked':''} ${disabled||!eligible.length?'disabled':''}>
   勾选当前筛选 (${selected}/${eligible.length})</label><span>支持 Shift 连选</span><span class="pib-end">显示 ${visible.length} 条</span></div>
   <div class="pib-scroll"><table><colgroup><col class="pib-select"><col class="pib-order"><col class="pib-spu-col"><col class="pib-name-col"><col class="pib-config-col"><col><col class="pib-time-col"><col class="pib-action-col"></colgroup>
   <thead><tr>${['选','序','SPU','商品链接','涉及配置','摘要','时间','操作'].map(name=>`<th scope="col">${name}</th>`).join('')}</tr></thead><tbody>
   ${visible.map((row,i)=>`<tr class="${row.issue?'pib-conflict':row.checked?'pib-selected':row.done?'pib-done':''}" data-pending-row="${esc(row.productId)}">
    <td><input type="checkbox" data-pending-check="${esc(row.productId)}" aria-label="选择 ${esc(row.productName)}" ${row.checked||row.done?'checked':''} ${disabled||!row.selectable?'disabled':''}></td>
    <td class="pib-mono">${i+1}</td><td><div class="pib-spu"><span class="pib-mono pib-truncate" title="${esc(row.spu)}">${esc(row.spu||'—')}</span>
    ${row.spu?`<button type="button" data-pending-copy="${esc(row.spu)}">复制</button>`:''}</div></td>
    <td><div class="pib-link"><strong class="pib-truncate" title="${esc(row.productName)}">${esc(row.productName||'未命名链接')}</strong>
    ${row.overdue?'<span class="pib-tag pib-late">超24h</span>':''}${row.inDraft?'<span class="pib-tag">草稿区 · 自动跳过</span>':''}</div>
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
  if(data.pendingAction==='company-preview'){
   if(!api.blocked?.()&&state.checked.size<=20)await api.previewCompany?.([...state.checked.keys()]);
   return;
  }
  if(data.pendingAction==='sync'||data.pendingAction==='unlock'){
   if(api.blocked?.())return;
   const work=data.pendingAction==='sync'?controller.sync():controller.unlock();
   render();await work;render();
  }
 });
 controller.onProgress(render);
 render();
 let lastBlocked;
 return {render,updateBlocked(){
  const blocked=!!api.blocked?.();
  if(blocked!==lastBlocked){lastBlocked=blocked;if(!root.hidden)render();}
 }};
}
