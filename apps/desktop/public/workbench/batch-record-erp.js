// 一次操作固定一份全批预览。写前先落未知状态，关闭窗口或丢回执都只能回读。
const actions=['create','reuse','update','updateBind','already','conflict'];
const bindingConflict='BINDING_CONFLICT';
const bindingReason='同店原记录已发现套餐共用或绑定冲突。';
const recordProtocol=1;
export const writable=row=>!row.blockCode&&['pending','retry'].includes(row.state);
export function matchChoice(rows,picked){
 const unknown=rows.filter(r=>r.state==='unknown');
 if(unknown.length)return {rows:unknown.filter(r=>picked.has(r.id)),read:true,label:'先回读未知结果'};
 const all=rows.filter(writable),selected=all.filter(r=>picked.has(r.id));
 return {rows:selected,label:!all.length?'无可匹配项':!selected.length?'请选择配置':
  selected.length<all.length?'匹配所选':selected.every(r=>r.state==='retry')?'重试失败项':'匹配未完成'};
}
function check(ok,message='ERP 回执与任务不符，已停止。'){
 if(!ok)throw Error(message);
}
function blockBinding(row,reason){
 const prior=row.blockCode===bindingConflict?row.reason:'';
 row.blockCode=bindingConflict;
 row.reason=reason||prior||bindingReason;
 if(row.state!=='unknown')row.state='blocked';
}
function applyBindingBlocks(record,job){
 const blocks=job.bindingBlocks;
 const goods=new Set(blocks.goodsIds),skus=new Set(blocks.skus);
 for(const row of record.rows){
  if(goods.has(String(row.goodsId??''))||skus.has(String(row.sku)))blockBinding(row);
 }
}
function validBlocks(blocks){
 return blocks&&[blocks.goodsIds,blocks.skus].every(ids=>
  Array.isArray(ids)&&ids.every(id=>typeof id==='string'&&/^\d{1,24}$/.test(id)));
}

export async function matchRecord(record,picked,{request,snapshots,save,confirm,signal,progress}){
 // 旧版的 retry 没有可信的未写证明，保留原原因，并保护原记录不再提交这行。
 const legacy=record.rows.filter(row=>row.state==='retry'&&row.recordProtocol!==recordProtocol);
 for(const row of legacy){
  row.state='blocked';row.blockCode='LEGACY_RECEIPT_UNVERIFIED';
  row.reason=row.reason||'旧回执无法确认是否存在共用或既有写入。';
 }
 if(legacy.length)await save();
 const {rows,read}=matchChoice(record.rows,picked);
 if(!rows.length)return;
 check(typeof record.id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(record.id),'原批量记录编号无效。');
 const recordId=record.id;
 const call=async(action,payload={})=>(await request({action,payload})).job;
 const session=await request({action:'status'});
 check(session.connected,'请先连接 ERP 账号。');
 check(session.supportsShopMatching===true&&session.supportsRecordBindingHold===true,
  '请更新支持原记录阻断的 ERP 匹配组件。');
 const safe=job=>check(job?.matchingProtocol===2&&job.supportsShopMatching===true&&
  job.supportsRecordBindingHold===true&&job.recordId===recordId&&job.id&&validBlocks(job.bindingBlocks));
 async function collect(job,id){
  safe(job);check(job.id===id);
  let stopped=false;
  while(job.active){
   progress(({previewing:'正在预览',running:'正在匹配',recovering:'只读回读',stopping:'正在停止'}[job.phase]||'正在核验')+' · '+job.finished+'/'+job.total);
   if(signal.aborted&&!stopped){stopped=true;await call('match_stop',{jobId:id});}
   await new Promise(resolve=>setTimeout(resolve,400));
   job=await call('match_status');safe(job);check(job.id===id);
  }
  const items=[...job.items];
  while(items.length<job.total){
   const page=await call('match_status',{offset:items.length,limit:50});safe(page);
   check(page.id===id&&page.phase===job.phase&&page.offset===items.length&&page.items.length&&page.total===job.total&&page.previewDigest===job.previewDigest);
   items.push(...page.items);
  }
  const map=new Map(items.map(item=>[item.configId,item]));
  check(map.size===job.total&&items.length===job.total&&rows.every(r=>map.has(r.id)));
  return {job,map};
 }
 async function receipt(result,id){
  const {job,map}=await collect(result,id);
  for(const row of rows){
   if(row.state!=='unknown')continue;
   const item=map.get(row.id);
   row.reason=item.reason||job.message||row.reason||'';
   row.goodsId=item.goodsId??row.goodsId;
   check(!item.blockCode||item.blockCode===bindingConflict);
   if(item.blockCode===bindingConflict){
    blockBinding(row,item.reason);
    // 已发出的写入继续只读回读，只有明确未写的绑定冲突才转为已阻断。
    if(!item.pendingStep&&['not_run','conflict','skipped'].includes(item.state))row.state='blocked';
   }else if(!row.blockCode&&item.state==='verified'&&!item.pendingStep){row.state='done';row.reason='';}
   else if(!row.blockCode&&!item.pendingStep&&['not_run','previewed'].includes(item.state)&&
    ['failed','partial','stopped','needs_review'].includes(job.phase))row.state='retry';
  }
  applyBindingBlocks(record,job);
  await save();
 }
 const previous=await call('match_status');
 if(read){
  const id=rows[0].jobId;
  check(id&&previous?.id===id&&rows.every(r=>r.jobId===id),'原回执不可用，请人工核验，禁止重复写入。');
  const {job}=await collect(previous,id);
  if(signal.aborted)return;
  await receipt(['needs_review','failed','partial','stopped'].includes(job.phase)?await call('match_recover',{jobId:id,recordId}):job,id);
  return;
 }
 check(!previous?.active&&previous?.phase!=='needs_review','请先完成 ERP 在途任务或回读未知结果。');
 check(rows.length<=500,'请分批勾选，每次最多 500 套。');
 const ids=rows.map(r=>r.id);
 const fresh=()=>snapshots(ids,{verifyFresh:true,shopId:record.shopId,allowIssues:true});
 const items=await fresh();
 check(items.length===rows.length&&items.every((s,i)=>s.configId===ids[i]&&
  (s.validationIssue||s.localShopId===record.shopId&&String(s.sku)===rows[i].sku&&String(s.spu)===rows[i].spu&&
   JSON.stringify(s.actualParts.map(p=>[String(p.goodsId),Number(p.qty)]))===JSON.stringify(rows[i].bom))),
  '已保存 SKU 或实际配件已变化，请核对最新配置。');
 if(signal.aborted)return;
 const preview=await call('match_preview',{items,mode:'rematch',matchingProtocol:2,recordId});
 const {job,map}=await collect(preview,preview?.id);
 if(signal.aborted)return;
 check(job.phase==='preview'&&job.previewDigest&&job.total===rows.length,job.message||'预览未完成。');
 const counts=job.actionCounts,blocked=new Set(job.conflictIds);
 check(Array.isArray(job.conflictIds)&&blocked.size===job.conflictIds.length&&blocked.size===(counts?.conflict??0)&&
  !job.sharedIds?.length&&!job.reviewIds?.length);
 check(counts&&Object.keys(counts).every(k=>actions.includes(k))&&actions.every(k=>
  (counts[k]??0)===[...map.values()].filter(i=>i.action===k).length)&&job.hasConflicts===(blocked.size>0));
 for(const row of rows){
  const item=map.get(row.id);
  check(actions.includes(item.action)&&item.state===(item.action==='conflict'?'conflict':'previewed')&&blocked.has(row.id)===(item.action==='conflict')&&!item.confirmation&&!item.sharedAction);
  check(!item.blockCode||item.blockCode===bindingConflict);
  row.action=item.action;row.reason=item.reason||row.reason||'';row.goodsId=item.goodsId??row.goodsId;
  row.diff=item.diff;row.diffTotal=item.diffTotal;
  if(item.blockCode===bindingConflict)blockBinding(row,item.reason);
  if(item.action==='conflict')row.state='blocked';
  if(item.action==='already'&&!row.blockCode){row.state='done';row.reason='';}
 }
 applyBindingBlocks(record,job);
 await save();
 // 如果 Worker 的冻结写入范围仍包含已阻断项，禁止发送执行。
 check(rows.every(row=>writable(row)||['already','conflict'].includes(map.get(row.id).action)));
 const targets=rows.filter(writable);
 if(!targets.length||signal.aborted||!await confirm(rows))return;
 check(JSON.stringify(await fresh())===JSON.stringify(items),'配置已变化，请重新预览。');
 const current=await call('match_status');safe(current);
 check(current.id===job.id&&current.phase==='preview'&&current.previewDigest===job.previewDigest);
 if(signal.aborted)return;
 for(const row of targets){row.state='unknown';row.jobId=job.id;row.recordProtocol=recordProtocol;}
 await save();
 if(signal.aborted){for(const row of targets)row.state='retry';await save();return;}
 await receipt(await call('match_execute',{matchingProtocol:2,jobId:job.id,previewDigest:job.previewDigest,confirmRematch:true,recordId,
  ...(blocked.size?{skipConflicts:true}:{})}),job.id);
}
