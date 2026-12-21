// 每批只发送一次直接更新，先持久化任务编号，断线后只回读原任务。
const bindingConflict='BINDING_CONFLICT';
const bindingReason='原记录的套餐绑定存在冲突。';
const recordProtocol=1;
export const writable=row=>!row.blockCode&&['pending','retry'].includes(row.state);
export function matchChoice(rows,picked){
 const unknown=rows.filter(r=>r.state==='unknown');
 if(unknown.length)return {rows:unknown.filter(r=>picked.has(r.id)),read:true,label:'先回读未知结果'};
 const all=rows.filter(writable),selected=all.filter(r=>picked.has(r.id));
 return {rows:selected,label:!all.length?'无可匹配项':!selected.length?'请选择配置':
  selected.every(r=>r.state==='retry')?'重试失败项':'直接匹配'};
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

export async function matchRecord(record,picked,{request,snapshots,save,signal,progress,matchingScope}){
 // 旧版的 retry 没有可信的未写证明，保留原原因，并保护原记录不再提交这行。
 const legacy=record.rows.filter(row=>row.state==='retry'&&row.recordProtocol!==recordProtocol);
 for(const row of legacy){
  row.state='blocked';row.blockCode='LEGACY_RECEIPT_UNVERIFIED';
  row.reason=row.reason||'旧回执无法确认是否存在共用或既有写入。';
 }
 if(legacy.length)await save();
 let {rows,read}=matchChoice(record.rows,picked);
 // 回读未知结果不能裁剪。新提交和重试只登记实际发送的正式配置。
 if(!read&&matchingScope&&rows.length){
  const {ids,skipped}=matchingScope(rows.map(row=>row.id),record.shopId);
  if(skipped){
   const keep=new Set(ids);
   rows=rows.filter(row=>keep.has(row.id));
   progress?.('已跳过 '+skipped+' 套商品草稿。');
  }
 }
 if(!rows.length)return;
 check(typeof record.id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(record.id),'原批量记录编号无效。');
 const recordId=record.id;
 const call=async(action,payload={})=>(await request({action,payload})).job;
 const session=await request({action:'status'});
 check(session.connected,'请先连接 ERP 账号。');
 check(session.supportsShopMatching===true&&session.supportsRecordBindingHold===true&&session.supportsDirectUpdate===true,
  '请更新支持直接匹配和原记录阻断的 ERP 组件。');
 const safe=job=>check(job?.matchingProtocol===2&&job.supportsShopMatching===true&&
  job.supportsRecordBindingHold===true&&job.recordId===recordId&&job.id&&validBlocks(job.bindingBlocks)&&
  ((read&&rows.every(row=>!row.direct))||(job.direct===true&&job.updateOnly===true)));
 async function collect(job,id){
  safe(job);check(job.id===id);
  let stopped=false;
  while(job.active){
   progress(({running:'正在匹配',recovering:'只读回读',stopping:'正在停止'}[job.phase]||'正在核验')+' · '+job.finished+'/'+job.total);
   if(signal.aborted&&!stopped){stopped=true;await call('match_stop',{jobId:id});}
   await new Promise(resolve=>setTimeout(resolve,400));
   job=await call('match_status');safe(job);check(job.id===id);
  }
  check(Array.isArray(job.items)&&Number.isInteger(job.total)&&job.total>=rows.length&&job.total<=500);
  const items=[...job.items];
  while(items.length<job.total){
   const page=await call('match_status',{offset:items.length,limit:50});safe(page);
   check(page.id===id&&page.phase===job.phase&&page.offset===items.length&&page.items.length&&page.total===job.total&&page.direct===job.direct&&JSON.stringify(page.bindingBlocks)===JSON.stringify(job.bindingBlocks));
   items.push(...page.items);
  }
  const map=new Map(items.map(item=>[item.configId,item]));
  check(map.size===job.total&&items.length===job.total&&rows.every(r=>map.has(r.id)));
  return {job,map};
 }
 async function receipt(result,id){
  const {job,map}=await collect(result,id);
  check(read||job.total===rows.length);
  for(const row of rows){
   if(row.state!=='unknown')continue;
   const item=map.get(row.id);
   row.action=item.action??row.action;
   row.diff=item.diff;row.diffTotal=item.diffTotal;
   row.reason=item.reason||job.message||'';
   row.goodsId=item.goodsId??row.goodsId;
   check(!item.blockCode||item.blockCode===bindingConflict);
   if(item.state==='manual_closed'){row.state='blocked';row.reason='已人工结束，未核验成功。';continue;}
   if(item.blockCode===bindingConflict){
    blockBinding(row,item.reason);
    // 已发出的写入继续只读回读，只有明确未写的绑定冲突才转为已阻断。
    if(!item.pendingStep&&['not_run','pending','conflict','skipped'].includes(item.state))row.state='blocked';
   }else if(!row.blockCode&&item.state==='verified'&&!item.pendingStep){row.state='done';row.reason='';}
   else if(!row.blockCode&&!item.pendingStep){
    // 未绑定和改绑冲突均不重发，未发出的行才允许再次提交。
    if(item.state==='conflict')row.state='blocked';
    else if(item.state==='skipped'){
     row.state=item.action==='unbound'?'unbound':'blocked';
    }else if(['not_run','pending'].includes(item.state)||!job.direct&&item.state==='previewed')row.state='retry';
   }
  }
  applyBindingBlocks(record,job);
  await save();
 }
 // 重开原记录时按账号、原任务和记录编号取回冻结回执。
 const status=await request({action:'match_status',payload:{probeReviews:true}});
 let previous=status.job;
 if(read){
  const id=rows[0].jobId;
  if(id&&previous?.id!==id&&!previous?.active&&status.supportsReviewQueue){
   const list=await request({action:'match_recover',payload:{reviewCommand:'list'}});
   const entry=list.reviews.find(r=>r.jobId===id&&r.recordId===recordId);
   if(entry)previous=await call('match_recover',{reviewCommand:'open',jobId:id,recordId,revision:entry.revision});
  }
  check(id&&previous?.id===id&&rows.every(r=>r.jobId===id),'原回执不可用，请人工核验，禁止重复写入。');
  const {job}=await collect(previous,id);
  if(signal.aborted)return;
  await receipt(['needs_review','failed','partial','stopped'].includes(job.phase)?await call('match_recover',{jobId:id,recordId}):job,id);
  return;
 }
 check(!previous?.active&&(previous?.phase!=='needs_review'||status.supportsReviewQueue),'请先完成 ERP 在途任务或回读未知结果。');
 check(rows.length<=500,'请分批勾选，每次最多 500 套。');
 const ids=rows.map(r=>r.id);
 const items=await snapshots(ids,{verifyFresh:true,shopId:record.shopId,allowIssues:true});
 check(items.length===rows.length&&items.every((s,i)=>s.configId===ids[i]&&
  (s.validationIssue||s.localShopId===record.shopId&&String(s.sku)===rows[i].sku&&String(s.spu)===rows[i].spu&&
   JSON.stringify(s.actualParts.map(p=>[String(p.goodsId),Number(p.qty)]))===JSON.stringify(rows[i].bom))),
  '已保存 SKU 或实际配件已变化，请核对最新配置。');
 if(signal.aborted)return;
 const jobId=crypto.randomUUID().replaceAll('-','');
 for(const row of rows){row.state='unknown';row.jobId=jobId;row.recordProtocol=recordProtocol;row.direct=true;}
 await save();
 if(signal.aborted){for(const row of rows)row.state='retry';await save();return;}
 const job=await call('match_direct',{matchingProtocol:2,mode:'rematch',updateOnly:true,items,recordId,jobId});
 await receipt(job,jobId);
}
