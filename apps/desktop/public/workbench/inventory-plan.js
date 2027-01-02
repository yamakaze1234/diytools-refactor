// 本地计划仅保存归属、选择及摘要，改前快照独立写一次。批次正文与服务端幂等键保持原样。
const labels={save:'仅保存',local:'保存并导出本地图片',replace:'保存并生成待执行换图任务'};
export const stockPlan=plan=>plan?.kind==='configurations'&&plan.batches?.[0]?.body.change_source==='inventory_replace';
export function assertStockOwner(plan,owner){
 const intent=plan.stockIntent;
 if(!intent)return; // 旧计划只能按原编号收取保存回执，不推断图片动作。
 if(!owner||intent.owner!==owner||!Object.hasOwn(labels,intent.action)||!intent.recordId||intent.planId!==plan.id||
  !stockPlan(plan)||plan.batches.some(b=>b.body.change_source!=='inventory_replace'||b.body.changes.some(c=>c.document?.shopId!==intent.shopId)))
  throw Error('库存原计划的账号、店铺或动作不符，请回到原账号核对');
}
export async function freezeStockPlan(plan,{owner,shopId,recordId,action,basis}){
 if(action==='replace'){
  const versions=new Map(plan.batches.flatMap(b=>b.body.changes.map(c=>[c.id,c.expected_version])));
  if(!basis||basis.shopId!==shopId||basis.source!=='inventory_replace'||basis.before?.length!==plan.total||
   !basis.before.every(c=>c.shopId===shopId&&c.nasVersion&&versions.get(c.id)===c.nasVersion&&versions.delete(c.id))||versions.size)
   throw Error('无法完整记录改前配置或原版本，本次尚未保存，请核对换图选择');
 }
 plan.stockIntent={owner,shopId,recordId,action,planId:plan.id};
 assertStockOwner(plan,owner);
}
export function stockProgress(plan,phase=plan.stockFlight||''){
 const done=plan.batches.filter(b=>b.status==='done'),confirmed=done.reduce((n,b)=>n+b.result.changes.length,0);
 const current=plan.batches.findIndex(b=>b.status!=='done'),batch=plan.batches[current];
 const flight={sending:'已发出，等待回执',retry:'已按原编号重发，等待回执',query:'正在查询原回执'}[phase];
 const error=batch?.lastError||batch?.error;
 const detail=error?' · '+[error.code,error.status?'HTTP '+error.status:''].filter(Boolean).join(' '):'';
 const next=batch?('第 '+(current+1)+'/'+plan.batches.length+' 批'+(flight||({unknown:'结果待查回执',ready:'待发送',rejected:'已拒绝'}[batch.status]||'')+detail)):'已保存 '+done.length+'/'+plan.batches.length+' 批';
 const label=labels[plan.stockIntent?.action]||'旧计划未记录图片动作，请人工核对';
 return {confirmed,complete:current<0&&confirmed===plan.total,operationIds:done.map(b=>b.body.operation_id),
  text:label+' · 已确认 '+confirmed+'/'+plan.total+' 套 · '+next};
}
export function stockHistoryPatch(plan,ended=false,phase=''){
 const {confirmed,complete,operationIds,text}=stockProgress(plan,phase);
 const rejected=plan.batches.some(b=>b.status==='rejected');
 const status=ended&&!complete?'原计划已结束，已确认 '+confirmed+'/'+plan.total+' 套':text;
 return {nasPlanId:plan.id,pendingNasPlanId:ended?null:plan.id,operationIds,stockFlight:phase,stockProgress:status,
  savePhase:complete?'confirmed':confirmed?'partial':ended||rejected?'failed':'committing',
  saveError:complete?'':ended?'原计划已结束，未全部保存':text,
  ...(plan.stockIntent?{stockOwner:plan.stockIntent.owner,stockAction:plan.stockIntent.action}:{}),
  ...(complete&&ended&&plan.stockIntent?.action==='replace'?{stockTicket:{...plan.stockIntent,report:undefined},stockTotal:new Set(plan.batches.flatMap(b=>b.body.changes.map(c=>c.document.productId))).size}:{}),
  stockPending:!!plan.stockIntent?.notice,stockReport:plan.stockIntent?.report??[],stockNotice:plan.stockIntent?.notice||
   (complete&&!ended&&plan.stockIntent?.action==='replace'?'已保存，换图任务尚待关联确认':'')};
}
// 逐链清单区分未开始、异常与已落盘，不由已保存套数推断换图结果。
export function stockLinkState(rows,total,stage=''){
 const errors=rows.filter(r=>r.status==='待查').length;
 return {stockReport:rows,stockLinkProgress:'换图已处理 '+rows.length+'/'+total+' 链接 · 异常 '+errors+(stage?' · '+stage:'')};
}
