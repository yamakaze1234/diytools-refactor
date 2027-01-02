import {autoSkippedConfigIds,restoreSlotOwners} from './detail-map-model.js';
import {buildFrozenLinkPlan,createReplaceJob,isLiveBatchAllowed,LINK_STATES,TASK_SOURCES,validateRenderedAsset} from './detail-replace-model.js';

const sources=new Set(['global_batch','link_parts','text_override','inventory_replace','source_follow','draft_batch_save']);
const formal=c=>c&&!c.deletedAt&&!c.archived&&!c.productDraft&&!c.emptyLinkDraft&&!c.isTemplate&&c.productCategory!=='主机模板';
const identity=c=>[c?.shopId,c?.productId,c?.spu,c?.id,c?.skuId??''];
const key=c=>JSON.stringify(identity(c));
const check=(ok,reason)=>{if(!ok)throw Error(reason);};
const positive=v=>typeof v==='string'&&/^[1-9]\d*$/.test(v);

// 只有本窗口明确选择的原请求可以使用这份基线。持久化旧副本、重启和改绑均不认领。
const issued=new WeakMap();
const binding=(plan,basis)=>JSON.stringify([plan.id,plan.kind,plan.batches.map(b=>b.body),basis]);
export function captureBatchBasis(plan,shopId,configs,project,versionOf,action){
 if(action!=='replace')return null;
 const first=plan.batches[0]?.body;
 const addon=plan.kind==='settings'&&first?.changes?.[0]?.fields?.addonPackChange;
 const source=addon?'addon_pack_change':first?.change_source;
 if(!addon&&(plan.kind!=='configurations'||!sources.has(source)))return null;
 const ids=new Set(plan.batches.flatMap(b=>b.body.changes.map(c=>c.id)));
 const rows=configs.filter(c=>addon?c.productId===addon.productId:ids.has(c.id));
 const basis={shopId,source,before:rows.map(c=>({...structuredClone(project(c)),nasVersion:versionOf(c.id)}))};
 issued.set(basis,binding(plan,basis));return basis;
}

// 严格按原批次逐行核对，数量相等不能替代操作号、店铺、配置键和版本。
function confirmedRows(plan,shopId){
 check(issued.get(plan.replaceBasis)===binding(plan,plan.replaceBasis),'本次换图选择或原请求已变化');
 const {source,before}=plan.replaceBasis;
 const addon=source==='addon_pack_change';
 check(plan.id&&plan.replaceBasis.shopId===shopId&&plan.batches.length&&!plan.addonRefreshPending,'店铺或保存回执待核');
 check(addon?plan.kind==='settings':sources.has(source)&&plan.kind==='configurations','非换图保存来源');
 const previous=new Map(before.map(c=>[c.id,c])),seen=new Set(),ops=new Set(),rows=[];
 check(previous.size===before.length&&before.every(c=>c.shopId===shopId),'原配置重复或混店');
 for(const {body,result,status} of plan.batches){
  const op=body.operation_id;
  check(op&&!ops.has(op)&&status==='done'&&result?.operation_id===op&&result.shop_id===shopId&&result.kind===plan.kind&&
   result.changes?.length===body.changes.length,'保存未全部确认或操作号不符');
  ops.add(op);
  for(const [i,change] of body.changes.entries()){
   const ack=result.changes[i];
   check(change.action==='replace'&&!seen.has(change.id)&&!ack.archived&&!ack.purged&&
    (ack.configuration_id??ack.id)===change.id&&(!ack.shop_id||ack.shop_id===shopId)&&(!ack.operation_id||ack.operation_id===op)&&
    positive(ack.version)&&(!change.expected_version||positive(change.expected_version)&&BigInt(ack.version)>BigInt(change.expected_version)),'保存明细或版本待核');
   seen.add(change.id);
   if(addon){
    const pack=change.fields?.addonPackChange;
    check(plan.total===1&&change.id===shopId&&pack?.productId&&before.every(c=>c.productId===pack.productId),'加购包链接待核');
    for(const c of before)rows.push({before:c,after:c,version:c.nasVersion,op,settingsVersion:ack.version});
   }else{
    const c=previous.get(change.id),after=change.document;
    check(body.change_source===source&&after?.shopId===shopId&&after.id===change.id,'配置来源或店铺不一致');
    rows.push({before:c,after,version:ack.version,op,baseVersion:change.expected_version});
   }
  }
 }
 check(seen.size===plan.total,'回执数量不符');
 return rows;
}

// 只认本次正规渲染器返回的两种图片。缓存、跨批次摘要及仅凭同名目录都不能充当配对依据。
export function verifyBatchAssets(link,assets,batchId,proof=null){
 const pairs=[];
 for(const t of link.targets){
  const pair={configId:t.configId,skuId:t.skuId};
  for(const kind of ['detail','sku']){
   const asset=assets.get(kind+':'+t.configId);
   check(asset?.kind===kind&&validateRenderedAsset(asset).ok&&asset.batchId===batchId&&
    asset.shopId===link.shopId&&asset.productId===link.workbenchProductId&&asset.spu===link.expectedSpu&&
    asset.configId===t.configId&&(asset.skuId??'')===t.skuId,'本批配置图和 SKU 图不齐或归属不符');
   pair[kind]=asset.sha256;
   if(proof)check(proof.some(p=>p.configId===t.configId&&p.skuId===t.skuId&&p[kind]===asset.sha256),'图片与本批出图摘要不一致，请重新核对');
   else check(/^[a-f0-9]{64}$/.test(asset.previousHash||''),'缺少修改前图片摘要');
  }
  check(pair.detail!==pair.sku,'配置图与 SKU 图重复，无法确认配对');
  if(proof||['detail','sku'].some(k=>pair[k]!==assets.get(k+':'+t.configId).previousHash))pairs.push(pair);
 }
 return pairs;
}

export async function linkSavedBatch(plan,{shop,store,readLink,render,dirty,settingsVersion,canUse,onProgress,incremental}){
 const {shopId,source}=plan.replaceBasis;
 const active=()=>check(shop()?.id===shopId&&canUse(),'店铺或权限变化，待核');
 active();
 const rows=confirmedRows(plan,shopId);
 const id='batch:'+shopId+':'+plan.id,groups=new Map(),report=[];
 const existing=await store.getJob(id);
 if(existing)check(existing.batchId===id&&existing.shopId===shopId,'既有关联与当前批次不一致');
 const previous=new Set(existing?.links.map(l=>l.workbenchProductId));
 const pending=await store.listJobs(shopId);
 for(const row of rows){
  const pid=row.after.productId;
  if(!groups.has(pid))groups.set(pid,[]);
  groups.get(pid).push(row);
 }
 const plans=[],proofs=new Map(),owners=new Map();
 // 重跑只处理未关联键，但同批前次已占用的后台商品仍参与冲突判断。
 const track=(key,pid)=>{
  if(!key)return;
  if(!owners.has(key))owners.set(key,new Set());
  owners.get(key).add(pid);
 };
 for(const l of existing?.links||[])track(l.doudianProductId,l.workbenchProductId);
 // 进度只反映正在处理的链接，最终以事务成功落盘的任务为准。
 const progress=(stage,pid)=>{try{onProgress?.({stage,pid,processed:report.length,total:groups.size});}catch{/* 展示异常不影响任务 */}};
 // 库存后台先核对整批商品归属，防止第一条已落盘后才发现一对多冲突。
 const prepared=new Map();
 let saved=existing;
 if(incremental)for(const pid of groups.keys()){
  active();
  if(previous.has(pid))continue;
  progress('核对定位',pid);
  try{
   const input=await incremental.step(()=>readLink(shopId,pid));
   track(input.record?.doudianProductId||input.record?.productId,pid);
   prepared.set(pid,input);
  }catch(error){prepared.set(pid,{error});}
 }
 for(const [pid,group] of groups){
  active();
  progress('核对定位',pid);
  let changes=group;
  const result=(status,reason)=>report.push({pid,spu:changes[0].after.spu,status,reason});
  try{
   if(previous.has(pid)){result('已有','沿用已建任务');continue;}
   if(changes.some(r=>!formal(r.after)||!formal(r.before))){result('跳过','模板、草稿、归档或缺少原配置');continue;}
   active();
   check(!pending.some(j=>j.links.some(l=>l.workbenchProductId===pid&&[
    LINK_STATES.unknownOutcome,LINK_STATES.reconcileOnly,LINK_STATES.preflight,LINK_STATES.replacing,
    LINK_STATES.underReview,LINK_STATES.readyForTakeover,LINK_STATES.submittedPendingVerify
   ].includes(l.status))),'已有在途或待核验发布记录');
   const input=incremental?prepared.get(pid):await readLink(shopId,pid);
   if(input.error)throw input.error;
   const {product,full,record:raw,addonSnapshot}=input;
   if(incremental)await incremental.step(()=>input.load?.());
   active();
   // 手绑加购在冻结前就要筛掉保护图，先恢复可信归属，避免把旧格式误判为整链无图。
   const record=restoreSlotOwners(raw);
   active();
   check(product?.shopId===shopId&&product.workbenchProductId===pid&&product.spu&&!product.simulatedOnly&&
    (record?.actualSpu||record?.spu)===product.spu&&!record.associationConflict,'定位缺失或店铺、SPU、链接不符');
   track(record.doudianProductId||record.productId,pid);
   if(incremental)check(owners.get(record.doudianProductId||record.productId)?.size===1,'同一后台商品对应多个工作台链接');
   // 整链加购只展开有独立详情图且未被定位显式跳过的配置。普通配置无需 SKU 编号。
   if(source==='addon_pack_change'){
    const skips=record.skippedConfigIds||[],omit=new Set([...skips,...autoSkippedConfigIds(product)]);
    if(record.manualBindings?.length){
     // 加购包沿用已保存的真实归属，不能按重排后的配置顺位推算保护对象。
     const mapped=new Set(record.detail.filter(s=>s.configId&&!s.protected).map(s=>s.configId));
     for(const c of product.configs)if(!mapped.has(c.id))omit.add(c.id);
    }
    changes=group.filter(r=>!omit.has(r.after.id));
    if(!changes.length){changes=group;result('跳过','没有独立可配对的图片');continue;}
   }
   const configIds=changes.map(r=>r.after.id);
   // 保存前后业务身份必须稳定，图片归属只认配置 ID 和已生效图位。
   for(const {before,after,version,baseVersion,settingsVersion:settings} of changes){
    const live=full.filter(c=>c.id===after.id);
    check(identity(after).slice(0,4).every(v=>typeof v==='string'&&v.trim())&&key(before)===key(after)&&live.length===1&&
     formal(live[0])&&key(live[0])===key(after)&&after.spu===product.spu&&positive(version)&&live[0].nasVersion===version&&
     (settings?settingsVersion()===settings:positive(baseVersion)&&before.nasVersion===baseVersion),'配置身份或保存版本已变化');
   }
   const frozen=buildFrozenLinkPlan({product,fullConfigs:full,savedRecord:record,dirtyDraftIds:dirty(),addonSnapshot,
    candidate:{configIds,allConfigs:false,operationIds:[...new Set(changes.map(r=>r.op))],sources:[source]}});
   check(frozen.eligible&&isLiveBatchAllowed(shopId,frozen.doudianProductId)&&frozen.targets.length===configIds.length&&
    frozen.targets.every(t=>t.wantDetail&&t.wantSku&&changes.some(r=>r.after.id===t.configId&&(r.after.skuId??'')===t.skuId)),
    frozen.blockedReasons.join('、')||'定位不能完整配对');
   progress('生成并核对图片',pid);
   const draw=signal=>render({shopId,workbenchProductId:pid,targets:frozen.targets,batchId:id,changes,signal,loadedIds:incremental?new Set(full.map(c=>c.id)):null});
   const assets=incremental?await incremental.step(draw):await draw();
   if(incremental)await incremental.step(()=>input.verify?.());
   active();
   check(!dirty().some(cid=>full.some(c=>c.id===cid)),'出图期间有未保存编辑');
   const pairs=verifyBatchAssets(frozen,assets,id);
   if(!pairs.length){result('跳过','修改前后图片相同');continue;}
   const ids=pairs.map(p=>p.configId);
   frozen.targets=frozen.targets.filter(t=>ids.includes(t.configId));
   frozen.requestedConfigIds=ids;
   if(incremental){
    const job=createReplaceJob({shopId,shop:shop().name,plans:[frozen],jobId:id,mode:'phase2-grayscale',source:TASK_SOURCES.batchParts});
    job.links[0].batchProof=pairs;
    active();
    saved=await store.addBatchLinks({...job,batchId:id},{guard:active,signal:incremental.signal});
    check(saved?.links?.some(l=>l.workbenchProductId===pid),'未确认任务落盘');
   }else{
    proofs.set(pid,pairs);
    plans.push(frozen);
   }
   result('关联',ids.length+' 套'+(ids.length<changes.length?'，同图跳过 '+(changes.length-ids.length)+' 套':''));
  }catch(error){result('待查',error.message);}
  finally{
   if(incremental){active();await incremental.checkpoint([...report]);}
  }
 }
 active();
 if(incremental)return {jobId:saved?.jobId,shopId,productIds:saved?.links.map(l=>l.workbenchProductId)||[],report};
 // 同一抖店商品若被两个内部键同时指向，不允许重复占用后台链接。
 const conflicts=new Set(plans.filter(p=>owners.get(p.doudianProductId)?.size>1).map(p=>p.workbenchProductId));
 for(const r of report)if(conflicts.has(r.pid)){r.status='待查';r.reason='同一后台商品对应多个工作台链接';}
 const eligible=plans.filter(p=>!conflicts.has(p.workbenchProductId));
 const job=eligible.length?createReplaceJob({shopId,shop:shop().name,plans:eligible,jobId:id,mode:'phase2-grayscale',
  source:['text_override','addon_pack_change'].includes(source)?TASK_SOURCES.batchAddons:TASK_SOURCES.batchParts}):null;
 if(job)for(const link of job.links)link.batchProof=proofs.get(link.workbenchProductId);
 progress('保存关联结果');
 const stored=job?await store.addBatchLinks({...job,batchId:id,batchReport:report}):existing;
 return {jobId:stored?.jobId,shopId,productIds:stored?.links.map(l=>l.workbenchProductId)||[],report};
}
