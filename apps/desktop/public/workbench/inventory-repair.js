// 手工恢复只认库存原记录、原操作号和已存版本，不使用旧候选和整链默认值。
import {buildFrozenLinkPlan,createReplaceJob,isLiveBatchAllowed,closedReplaceTask,LINK_STATES,TASK_SOURCES,stableDigest} from './detail-replace-model.js';
const check=(ok,message)=>{if(!ok)throw Error(message);};
// 同计划终态也防重。仅排除能证明无关的已结案记录，未结案和归属不明的仍保护。
function conflict(row,jobs,pid,backend){
 const batch='batch:'+row.shopId+':'+row.nasPlanId;
 const links=jobs.flatMap(j=>{
  const matching=j.links.filter(l=>l.workbenchProductId===pid||backend&&l.doudianProductId===backend);
  if(!matching.length)return [];
  if(!closedReplaceTask(j)||j.batchId===batch||j.jobId===batch||j.recoveryPlan===row.nasPlanId||
     matching.some(l=>l.operationIds?.some(op=>row.operationIds.includes(op))))return matching;
  // 旧任务最后一次变更早于本次库存操作，或另有明确的计划编号，才认作无关。
  const ended=Math.max(Number(j.updatedAt),...matching.map(l=>Number(l.updatedAt||0)));
  const unrelated=j.recoveryPlan||j.batchId?.startsWith('batch:'+row.shopId+':')||
   (ended>0&&ended<Date.parse(row.createdAt));
  return unrelated?[]:matching;
 });
 if(links.some(l=>l.commitIntent||[LINK_STATES.preflight,LINK_STATES.replacing,LINK_STATES.underReview,
  LINK_STATES.readyForTakeover,LINK_STATES.submittedPendingVerify,LINK_STATES.unknownOutcome,LINK_STATES.reconcileOnly].includes(l.status)))return '已有在途或待核验发布记录';
 return links.length?'已有同链接或同商品任务':'';
}
const kinds={detail:[true,false],sku:[false,true],both:[true,true]};
export async function previewStockRepair(options){
 const {rows,issues,plans,signature}=await inspect(options,'both');
 return {rows:rows.map(({pid,configs,versions,reason})=>({pid,configs,versions,reason})),issues,plans,signature};
}
async function inspect({history,id,api,scope,shopId,cancelled=()=>false},kind){
 const active=()=>!!scope&&scope===api.owner()&&!cancelled();
 check(active()&&Object.hasOwn(kinds,kind),'账号或图种不符');
 const row=await history.get(id);
 check(row&&row.shopId===shopId&&row.configs?.length&&active(),'原库存记录不存在或已切店');
 const groups=new Map(),ids=new Set(),acks=new Map(),issues=[];
 for(const c of row.configs){
  check(c.productId&&c.id&&!ids.has(c.id),'原配置编号缺失或重复');
  ids.add(c.id);
  if(!groups.has(c.productId))groups.set(c.productId,[]);
  groups.get(c.productId).push(c);
 }
 const ops=row.operationIds||[],plan=row.nasPlanId;
 if(!plan)issues.push('缺原计划编号');
 if(row.stockOwner!==scope)issues.push('缺原账号归属或归属不符');
 if(!ops.length)issues.push('缺原操作号与回执');
 if(row.pendingNasPlanId)issues.push('历史仍标记保存挂起，需核对原计划是否已结束');
 if(row.stockPending)issues.push('原换图关联待核对');
 if(new Set(ops).size!==ops.length)issues.push('操作号重复');
 const rows=[...groups].map(([pid,configs])=>({pid,configs,reason:issues.join('、')}));
 if(issues.length)return {rows,issues,plans:[]};
 const reader=api.reader(active);
 const guard=()=>check(active()&&reader?.allowed()&&reader.shop().id===shopId,'已取消或店铺、账号、权限发生变化');
 guard();
 // 一批一次纯查询。查不到的配置整条链接留待核对，不把其余未选配置带入。
 for(const op of ops){
  guard();
  check(typeof op==='string'&&/^[a-zA-Z0-9_-]+$/.test(op),'原操作号无效');
  let receipt;
  try{receipt=await api.receipt(op);}catch{issues.push('原回执未取得 '+op);continue;}
  check(receipt?.kind==='configurations'&&receipt.operation_id===op&&receipt.shop_id===shopId&&Array.isArray(receipt.changes),'回执归属不符');
  for(const c of receipt.changes){
   const key=c.configuration_id;
   check(ids.has(key)&&!acks.has(key)&&(!c.shop_id||c.shop_id===shopId)&&(!c.operation_id||c.operation_id===op),'回执范围重复或不符');
   acks.set(key,!c.archived&&!c.purged&&typeof c.version==='string'&&/^[1-9]\d*$/.test(c.version)?c.version:null);
  }
 }
 guard();
 const snapshots=await history.getSnapshots(id)||[],jobs=await reader.store.listJobs(shopId);
 const [wantDetail,wantSku]=kinds[kind],seen=new Map(),chainIds=new Set();
 for(const item of rows){
  guard();
  const {pid,configs}=item,configIds=configs.map(c=>c.id);
  item.versions=configIds.map(id=>acks.get(id));
  try{
   const prior=row.stockReport?.find(r=>r.pid===pid);
   if(prior?.status==='跳过')throw Error('原报告已跳过 · '+prior.reason);
   if(['已有','关联'].includes(prior?.status))throw Error('原报告已关联，请核对既有任务');
   const existing=conflict(row,jobs,pid);
   check(!existing,existing);
   check(item.versions.every(Boolean),'缺原保存回执或版本');
   const input=await reader.read(shopId,pid);
   guard();
   const {product,full,record,addonSnapshot}=input;
   check(record&&!record.associationConflict&&product?.workbenchProductId===pid&&product.shopId===shopId&&!product.simulatedOnly&&
    product.spu&&(record.actualSpu||record.spu)===product.spu,'定位缺失或归属异常');
   const backend=record.doudianProductId||record.productId;
   check(backend&&isLiveBatchAllowed(shopId,backend),'后台商品不在允许范围');
   if(seen.has(backend)){seen.get(backend).reason='后台商品重复';throw Error('后台商品重复');}
   seen.set(backend,item);
   const duplicate=conflict(row,jobs,pid,backend);
   check(!duplicate,duplicate);
   await input.load();guard();
   item.chain=full.map(c=>c.id);
   for(const cid of configIds){
    const saved=snapshots.filter(c=>c.id===cid),live=full.filter(c=>c.id===cid),c=live[0],old=saved[0];
    check(live.length===1&&saved.length===1&&c.shopId===shopId&&old.shopId===shopId&&c.productId===pid&&old.productId===pid&&
     !c.archived&&!c.deletedAt&&!c.isTemplate&&c.spu===product.spu&&old.spu===c.spu&&c.skuId&&c.skuId===old.skuId&&
     record.skus?.filter(s=>s.skuId===c.skuId).length===1,'原快照、配置或 SKU 归属缺失');
    check(c.nasVersion===acks.get(cid),'保存版本已变化');
   }
   const frozen=buildFrozenLinkPlan({product,fullConfigs:full,savedRecord:record,dirtyDraftIds:reader.dirty(),addonSnapshot,
    candidate:{configIds,allConfigs:false,skuMode:'saved'},wantDetail,wantSku});
   check(frozen.eligible&&frozen.targets.length===configIds.length&&configIds.every(cid=>frozen.targets.some(t=>t.configId===cid&&
    t.wantDetail===wantDetail&&t.wantSku===wantSku)),frozen.blockedReasons.join('、')||'定位未完整覆盖原选区');
   item.frozen=frozen;item.verify=input.verify;
  }catch(e){item.reason=e.message||'无法确认原配置';}
 }
 guard();
 const ready=rows.filter(r=>!r.reason&&r.frozen),plans=ready.map(r=>r.frozen);
 const signature=JSON.stringify([plan,ops,rows.map(r=>[r.pid,r.configs.map(c=>c.id),r.versions,r.reason,r.frozen?.frozenDigest])]);
 return {rows,issues,plans,signature,async save(){
  check(plans.length,'没有可补建项');
  for(const r of ready){
   guard();await r.verify();
   for(const cid of r.chain)chainIds.add(cid);
  }
  guard();
  const jobId='recovery:'+shopId+':'+plan+':'+stableDigest(ready.map(r=>r.pid));
  const job=createReplaceJob({shopId,shop:reader.shop().name,jobId,title:'库存历史补建',mode:'phase2-grayscale',source:TASK_SOURCES.batchParts,plans,wantDetail,wantSku});
  job.recoveryPlan=plan;
  return reader.store.addRecovery(job,all=>{
   guard();
   check(!reader.dirty().some(id=>chainIds.has(id)),'有未保存草稿，请重新预览');
   check(plans.every(p=>!conflict(row,all,p.workbenchProductId,p.doudianProductId)),'已有任务，请重新预览');
  });
 }};
}
// 用户确认后重新核对原回执与定位，任何范围漂移都必须重新预览。
export async function confirmStockRepair(options,preview,kind,confirmed){
 check(confirmed===true&&Object.hasOwn(kinds,kind)&&preview?.plans?.length,'请核对配置并明确选择图种');
 const next=await inspect(options,kind);
 check(next.signature===preview.signature&&next.plans.length===preview.plans.length,'记录或定位已变化，请重新预览');
 return next.save();
}

// 原选区逐链展示。关闭或取消只丢弃预览，确认按钮不调用执行、上传或保存入口。
export async function openStockRepair(options){
 const {root}=options;
 if(root.querySelector('dialog.stock-repair'))return;
 const dialog=document.createElement('dialog');
 dialog.className='stock-repair';
 dialog.style.cssText='max-width:min(760px,90vw);max-height:85vh;color:inherit;background:var(--wb-panel,white);overflow-wrap:anywhere';
 dialog.innerHTML=`<h3>按库存原选区补建待执行任务</h3>
 <p>没有可验证的改前图片基线，无法判断哪些图片变化。请逐项核对配置和图种。不会重提换件或执行换图。</p>
 <p role="status">只读核对原回执和定位中…</p><section style="max-height:42vh;overflow:auto"></section>
 <p><select aria-label="图种"><option value="">请选择图种</option><option value="detail">详情图</option><option value="sku">规格图</option><option value="both">详情图和规格图</option></select>
 <label><input type="checkbox">已核对可补建的原配置</label></p>
 <button disabled>仅生成待执行任务</button> <button>取消</button>`;
 root.append(dialog);dialog.showModal();
 const [submit,close]=dialog.querySelectorAll('button'),status=dialog.querySelector('[role=status]');
 const kind=dialog.querySelector('select'),ack=dialog.querySelector('input');
 const opts={...options,cancelled:()=>!dialog.open||!dialog.isConnected};
 close.onclick=()=>dialog.close();
 dialog.onclose=()=>dialog.remove();
 try{
  const preview=await previewStockRepair(opts);
  if(opts.cancelled())return;
  const {rows,plans,issues}=preview;
  status.textContent=rows.length+' 链接 · '+rows.reduce((n,r)=>n+r.configs.length,0)+' 套 · 可补建 '+plans.length+' 链接 · 待核 '+(rows.length-plans.length)+' 链接 '+issues.join('、');
  for(const r of rows){
   const line=document.createElement('p');
   line.textContent=[r.configs[0].product,r.pid,r.reason||'可补建',r.configs.map((c,i)=>[c.name,c.id,r.versions?.[i]?'v'+r.versions[i]:r.versions?'缺回执':'未核验'].join(' ')).join('、')].join(' · ');
   dialog.querySelector('section').append(line);
  }
  kind.onchange=ack.onchange=()=>{submit.disabled=!plans.length||!kind.value||!ack.checked;};
  submit.onclick=async()=>{
   if(submit.disabled)return;
   submit.disabled=kind.disabled=ack.disabled=true;
   status.textContent='正在复核原选区…';
   try{
    const job=await confirmStockRepair(opts,preview,kind.value,ack.checked);
    status.textContent='已生成 '+job.links.length+' 个链接的待执行任务，未执行换图。';
   }catch(e){status.textContent=e.message;}
   close.textContent='关闭';
  };
 }catch(e){status.textContent=e.message;}
}
