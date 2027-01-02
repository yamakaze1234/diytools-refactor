import {nasVersionNumber} from './nas-detail-cache.js';
import {inspectDetailShift,validate as validateMap,replaceImageKey,computeRecordVersion,stableDigest,restoreSlotOwners,retainedCaptureBindings,bindingDiff,activeConfigs,applyManualBindings,bandsFromCounts,bandsSpan,bandsTotal,defaultLayoutBands,imageKey,imageUrl,isLayoutBandsInput,layoutBandsOf,normalizeLayoutBands,orderedActiveConfigs,plan as planDetailSlots} from './detail-map-model.js';
import {buildExportManifest,buildExportManifestMeta,computeExportConfigDigest,normalizeManifestRelativePath,sha256HexBytes} from './image-export-manifest.js';
import {imageConfigFilename} from './image-export-order.js';
import {makeZip} from './zip.js';

export const DETAIL_IMAGE_MAX_COUNT=50;
export const DETAIL_MIN_WIDTH=620;
export const DETAIL_MAX_WIDTH=1600;
export const IMAGE_MAX_BYTES=5*1024*1024;
export const ALLOWED_IMAGE_MIME=new Set(['image/png','image/jpeg','image/jpg']);

/** Phase 3 受控真机批量换图店铺列表（与 Rust/C# 三端严格一致，仅允许合法店铺 + 合法数字抖店商品 ID）。 */
export const LIVE_BATCH_SHOPS=Object.freeze(['intel','gigabyte','jonsbo']);

export function isLiveBatchAllowed(shopId,doudianProductId){
 const sid=String(shopId||'').trim(),pid=String(doudianProductId||'').trim();
 return LIVE_BATCH_SHOPS.includes(sid)&&digits(pid);
}

/** 兼容 Phase 2 旧导出别名，与 isLiveBatchAllowed 保持同口径。 */
export function isPhase2GrayscaleAllowed(shopId,doudianProductId){
 return isLiveBatchAllowed(shopId,doudianProductId);
}

export const LINK_STATES=Object.freeze({
 queued:'queued',
 preflight:'preflight',
 replacing:'replacing',
 readyForTakeover:'ready_for_takeover',
 submittedPendingVerify:'submitted_pending_verify',
 committed:'committed',
 partialKinds:'partial_kinds',
 underReview:'under_review',
 rejected:'rejected',
 unknownOutcome:'unknown_outcome',
 blocked:'blocked',
 failed:'failed',
 reconcileOnly:'reconcile_only',
 manualDone:'manual_done'
});

/** 顶部快捷切换条最多展示的最近换图任务数。 */
export const MAX_RECENT_TASKS=3;
/** 仅限制单店历史视图，不参与持久化和恢复。 */
export const MAX_HISTORY_TASKS=5;

/** 仅在详情工具已安装且保存和导图回执通过验证时关联，不触发上传。 */
export const AUTO_LINK_BATCH_EDIT_TASKS=true;

export const TASK_SOURCES=Object.freeze({
 batchParts:'batch-parts',
 batchAddons:'batch-addons',
 externalFolder:'external-folder',
 manual:'manual'
});

const VALID_TASK_SOURCES=new Set(Object.values(TASK_SOURCES));
const normalizeTaskSource=src=>VALID_TASK_SOURCES.has(src)?src:TASK_SOURCES.manual;
const defaultTitleForSource=src=>{
 if(src===TASK_SOURCES.batchParts)return '批量修改配件换图';
 if(src===TASK_SOURCES.batchAddons)return '批量修改加购说明换图';
 if(src===TASK_SOURCES.externalFolder)return '正式图文件夹换图';
 return '自选商品换图';
};

/** 判断任务是否包含未解除的待确认发布锁定（淘汰旧任务时必须保护，严禁静默丢弃）。 */
export function hasLockedUnknownLink(job){
 if(!job||!Array.isArray(job.links))return false;
 return job.links.some(l=>Boolean(
  l&&(
   l.status===LINK_STATES.unknownOutcome||
   l.status===LINK_STATES.reconcileOnly||
   l.status===LINK_STATES.underReview||
   l.status===LINK_STATES.readyForTakeover||
   l.status===LINK_STATES.submittedPendingVerify||
   (l.commitIntent&&l.status!==LINK_STATES.committed&&l.status!==LINK_STATES.failed&&l.status!==LINK_STATES.blocked)
  )
 ));
}

/** 将旧版或新版存储任务规范化为统一结构（100% 向后兼容旧单任务记录）。 */
export function normalizeStoredTask(rawJob,fallbackShopId=''){
 if(!rawJob||typeof rawJob!=='object')return null;
 const id=cleanText(rawJob.id||rawJob.jobId)||crypto.randomUUID();
 const shopId=cleanText(rawJob.shopId||fallbackShopId);
 const links=Array.isArray(rawJob.links)?rawJob.links.map(l=>structuredClone(l)):[];
 const validTs=v=>v!=null&&Number.isFinite(Number(v))&&Number(v)>0;
 const createdAt=validTs(rawJob.createdAt)?Number(rawJob.createdAt):(validTs(rawJob.updatedAt)?Number(rawJob.updatedAt):Date.now());
 const updatedAt=validTs(rawJob.updatedAt)?Number(rawJob.updatedAt):createdAt;
 const source=normalizeTaskSource(rawJob.source);
 const folderName=cleanText(rawJob.folderName);
 const folderPath=cleanText(rawJob.folderPath);
 const title=cleanText(rawJob.title)||(source===TASK_SOURCES.externalFolder&&folderName?`文件夹 · ${folderName}`:defaultTitleForSource(source));
 const wantDetail=typeof rawJob.wantDetail==='boolean'?rawJob.wantDetail:(links.length?links.some(l=>l?.wantDetail!==false):true);
 const wantSku=typeof rawJob.wantSku==='boolean'?rawJob.wantSku:(links.length?links.some(l=>l?.wantSku!==false):true);
 const selectedProductIds=Array.isArray(rawJob.selectedProductIds)
  ? unique(rawJob.selectedProductIds.map(cleanText))
  : unique(links.map(l=>cleanText(l?.workbenchProductId)));
 const targetConfigsByPid={};
 if(rawJob.targetConfigsByPid&&typeof rawJob.targetConfigsByPid==='object'){
  for(const [pid,list] of Object.entries(rawJob.targetConfigsByPid)){
   const key=cleanText(pid);
   if(!key||!Array.isArray(list))continue;
   targetConfigsByPid[key]=unique(list.map(cleanText));
  }
 }else{
  for(const l of links){
   const key=cleanText(l?.workbenchProductId);
   if(!key)continue;
   const ids=unique([
    ...(Array.isArray(l?.requestedConfigIds)?l.requestedConfigIds:[]),
    ...(Array.isArray(l?.allTargets)?l.allTargets.map(t=>t?.configId):[]),
    ...(Array.isArray(l?.targets)?l.targets.map(t=>t?.configId):[])
   ].map(cleanText));
   if(ids.length)targetConfigsByPid[key]=ids;
  }
 }
 return {
  ...structuredClone(rawJob),
  schema:rawJob.schema||'doudian.replace-job.v1',
  id,
  jobId:id,
  shopId,
  source,
  title,
  folderName,
  folderPath,
  wantDetail,
  wantSku,
  selectedProductIds,
  targetConfigsByPid,
  createdAt,
  updatedAt,
  links
 };
}

/** 先按任务键去重，避免旧锁或置顶逻辑改变历史顺序。 */
export function sortReplaceTasks(jobs){
 const byId=new Map();
 for(const raw of jobs||[]){
  const norm=normalizeStoredTask(raw);
  if(!norm)continue;
  const prev=byId.get(norm.jobId);
  if(!prev||(norm.updatedAt>=prev.updatedAt))byId.set(norm.jobId,norm);
 }
 const list=[...byId.values()].sort((a,b)=>(b.createdAt-a.createdAt)||(b.updatedAt-a.updatedAt)||String(b.jobId).localeCompare(String(a.jobId)));
 return list;
}

const closedStates=new Set([LINK_STATES.committed,LINK_STATES.manualDone]);
export function closedReplaceTask(job){
 return !job?.paused&&(!job?.status||job.status==='idle'||job.status==='done')&&
  Array.isArray(job?.links)&&job.links.length>0&&job.links.every(l=>closedStates.has(l?.status)&&
   !(l.status===LINK_STATES.manualDone&&l.commitIntent)&&
   !(l.status===LINK_STATES.committed&&l.skippedItems?.length&&!l.manualDoneForSkipped));
}
export function needsTaskRecovery(job){
 return !closedReplaceTask(job);
}

/** 异常与待执行任务在单独入口接续，不挤占最近五条。 */
export function projectTaskLists(sorted){
 return {history:sorted.slice(0,MAX_HISTORY_TASKS),recovery:sorted.slice(MAX_HISTORY_TASKS).filter(needsTaskRecovery)};
}

/** 生成顶部任务切换卡所需的状态徽章与简明进度文案。 */
export function summarizeTaskCard(job){
 const links=Array.isArray(job?.links)?job.links:[];
 const linkCount=links.length;
 const configCount=links.reduce((sum,l)=>{
  const n=l?.doudianProductId?(l?.targets?.length||0):(l?.requestedConfigIds?.length||0);
  return sum+n;
 },0);
 const exSummary=summarizeLinkExceptions({links});
 const runningStates=new Set([
  LINK_STATES.preflight,
  LINK_STATES.replacing,
  LINK_STATES.readyForTakeover,
  LINK_STATES.submittedPendingVerify
 ]);
 const committed=links.filter(l=>l?.status===LINK_STATES.committed).length;
 const manualDone=links.filter(l=>l?.status===LINK_STATES.manualDone).length;
 const running=links.filter(l=>runningStates.has(l?.status)).length;
 const queued=links.filter(l=>l?.status===LINK_STATES.queued).length;
 const unknown=links.filter(l=>l?.status===LINK_STATES.unknownOutcome||l?.status===LINK_STATES.underReview||l?.status===LINK_STATES.reconcileOnly).length;
 const exceptions=exSummary.totalExceptions;

 let badge={label:'待开始',tone:'neutral'};
 let summaryText=linkCount?`待换图 ${queued} 条`:'暂未选商品';
 if(running>0){
  badge={label:'进行中',tone:'info'};
  summaryText=`已发 ${committed}`+(manualDone?` · 人工 ${manualDone}`:'')+` · 换图中 ${running}`+(exceptions?` · 异常 ${exceptions}`:'');
 }else if(unknown>0){
  badge={label:'待确认',tone:'danger'};
  summaryText=`已发 ${committed}`+(manualDone?` · 人工 ${manualDone}`:'')+` · 待确认 ${unknown}`+(exceptions>unknown?` · 异常 ${exceptions-unknown}`:'');
 }else if(linkCount>0&&(committed+manualDone)===linkCount&&exceptions===0){
  badge={label:'全部完成',tone:'ok'};
  summaryText=manualDone>0?`已发 ${committed} · 已人工完成 ${manualDone} ✓`:`已发布 ${committed}/${linkCount} ✓`;
 }else if(exceptions>0){
  badge={label:`剩 ${exceptions} 异常`,tone:'warn'};
  summaryText=`已发 ${committed}`+(manualDone?` · 人工 ${manualDone}`:'')+` · 异常 ${exceptions}`+(queued?` · 待换 ${queued}`:'');
 }else if(queued>0&&(committed+manualDone)>0){
  badge={label:'未完成',tone:'info'};
  summaryText=`已完成 ${committed+manualDone}/${linkCount} · 待换 ${queued}`;
 }
 return {linkCount,configCount,committed,manualDone,running,queued,unknown,exceptions,badge,summaryText};
}

/** 生成极简「换图记录」列表行所需的汇总信息（含范围标签、同图跳过张数与统一状态徽章）。 */
export function summarizeHistoryTask(job){
 const base=summarizeTaskCard(job);
 const links=Array.isArray(job?.links)?job.links:[];
 const skippedSameTotal=links.reduce((sum,l)=>{
  const rec=l?.receipt||{};
  return sum+Math.max(0,Number(rec.alreadySameDetailCount||0))+Math.max(0,Number(rec.alreadySameSkuCount||0));
 },0);
 const wantDetail=Boolean(job?.wantDetail);
 const wantSku=Boolean(job?.wantSku);
 const scopeLabel=wantDetail&&wantSku
  ? '配置图 + SKU 图'
  : wantDetail
   ? '仅配置图'
   : wantSku
    ? '仅 SKU 图'
    : '未选图种';
 const isCompleted=base.linkCount>0&&(base.committed+base.manualDone)===base.linkCount&&base.exceptions===0;
 const hasExceptions=base.exceptions>0;
 let badge={label:'待开始',tone:'neutral'};
 if(base.running>0){
  badge={label:'进行中',tone:'info'};
 }else if(base.unknown>0){
  badge={label:'待确认',tone:'danger'};
 }else if(isCompleted){
  badge={label:'已完成',tone:'ok'};
 }else if(hasExceptions){
  badge={label:`剩 ${base.exceptions} 异常`,tone:'warn'};
 }else if(job?.paused||(base.queued>0&&(base.committed+base.manualDone)>0)){
  badge={label:'已暂停',tone:'warn'};
 }
 return {
  ...base,
  skippedSameTotal,
  scopeLabel,
  isCompleted,
  hasExceptions,
  badge
 };
}

/** 将时间戳格式化为简明中文时间（今天 / 昨天 / 月-日 时:分）。 */
export function formatTaskTime(ts,nowMs=Date.now()){
 const d=new Date(Number(ts)||nowMs);
 const now=new Date(nowMs);
 const pad=n=>String(n).padStart(2,'0');
 const hm=`${pad(d.getHours())}:${pad(d.getMinutes())}`;
 const startOfDay=x=>new Date(x.getFullYear(),x.getMonth(),x.getDate()).getTime();
 const diffDays=Math.round((startOfDay(now)-startOfDay(d))/86400000);
 if(diffDays===0)return `今天 ${hm}`;
 if(diffDays===1)return `昨天 ${hm}`;
 return `${pad(d.getMonth()+1)}-${pad(d.getDate())} ${hm}`;
}

const LOCKED_EXECUTION_STATES=new Set([
 LINK_STATES.unknownOutcome,
 LINK_STATES.reconcileOnly,
 LINK_STATES.committed
]);
const EXECUTION_EVENTS=new Set([
 'retry-submit',
 'start-preflight',
 'start-replace',
 'replace-progress',
 'ready-for-takeover'
]);

const digits=s=>typeof s==='string'&&/^\d{1,40}$/.test(s);
const versionOf=c=>c?.version?.trim()||'未分版';
const cleanText=v=>typeof v==='string'?v.trim():Number.isSafeInteger(v)?String(v):'';
const unique=list=>[...new Set(list.filter(Boolean))];

// 共用同一套旧记录证据与冻结摘要，保留原有调用方的导出。
export {replaceImageKey,computeRecordVersion,stableDigest,restoreSlotOwners};

/** 仅接受最终已保存回执，显式排除草稿链接与未落库改动。 */
export function collectReplaceCandidates(receipt){
 if(!receipt||typeof receipt!=='object')throw Error('保存回执格式无效');
 if(receipt.saved!==true)throw Error('仅允许从最终已保存回执生成换图候选，禁止读取未保存草稿');
 const shopId=cleanText(receipt.shopId);
 if(!shopId)throw Error('保存回执缺少店铺标识');
 const source=cleanText(receipt.source)||'unknown';
 const operationId=cleanText(receipt.operationId);
 const salesFreezeId=cleanText(receipt.salesFreezeId);
 const out=new Map();
 const addProduct=(productId,configIds,allConfigs=false)=>{
  const pid=cleanText(productId);
  if(!pid)return;
  const entry=out.get(pid)||{shopId,workbenchProductId:pid,allConfigs:false,configIds:new Set(),sources:new Set(),operationIds:new Set(),salesFreezeIds:new Set()};
  entry.allConfigs=entry.allConfigs||Boolean(allConfigs);
  for(const cid of configIds||[])if(cleanText(cid))entry.configIds.add(cleanText(cid));
  entry.sources.add(source);
  if(operationId)entry.operationIds.add(operationId);
  if(salesFreezeId)entry.salesFreezeIds.add(salesFreezeId);
  out.set(pid,entry);
 };
 for(const item of receipt.products||[]){
  if(!item||item.inDraft||item.productDraft||item.emptyLinkDraft)continue;
  addProduct(item.workbenchProductId??item.productId,item.configIds,item.allConfigs);
 }
 // 加购包删改绑必须按旧引用 ∪ 新引用并集复算受影响链接。
 if(receipt.addonPackChange){
  const {beforeProductIds=[],afterProductIds=[]}=receipt.addonPackChange;
  for(const pid of unique([...beforeProductIds,...afterProductIds]))addProduct(pid,[],true);
 }
 return [...out.values()].map(item=>({
  shopId:item.shopId,
  workbenchProductId:item.workbenchProductId,
  allConfigs:item.allConfigs,
  configIds:[...item.configIds],
  sources:[...item.sources],
  operationIds:[...item.operationIds],
  salesFreezeIds:[...item.salesFreezeIds]
 }));
}

/** 补跑或多次保存时合并同链未完成候选，完整保留全部操作号与销售冻结号。 */
export function mergeLinkCandidates(existing=[],incoming=[]){
 const map=new Map();
 const ingest=row=>{
  if(!row?.workbenchProductId||!row?.shopId)return;
  const key=row.shopId+'::'+row.workbenchProductId;
  const cur=map.get(key)||{
   shopId:row.shopId,
   workbenchProductId:row.workbenchProductId,
   allConfigs:false,
   configIds:new Set(),
   sources:new Set(),
   operationIds:new Set(),
   salesFreezeIds:new Set()
  };
  cur.allConfigs=cur.allConfigs||Boolean(row.allConfigs);
  for(const id of row.configIds||[])cur.configIds.add(id);
  for(const s of row.sources||[])cur.sources.add(s);
  for(const op of row.operationIds||[])cur.operationIds.add(op);
  for(const fr of row.salesFreezeIds||[])cur.salesFreezeIds.add(fr);
  map.set(key,cur);
 };
 for(const r of existing)ingest(r);
 for(const r of incoming)ingest(r);
 return [...map.values()].map(item=>({
  shopId:item.shopId,
  workbenchProductId:item.workbenchProductId,
  allConfigs:item.allConfigs,
  configIds:[...item.configIds],
  sources:[...item.sources],
  operationIds:[...item.operationIds],
  salesFreezeIds:[...item.salesFreezeIds]
 }));
}

/**
 * 按整链已保存配置构建单链冻结计划（保留隐藏模块与全链编号，跳过项单列，严禁草稿）。
 * 主备链严格分传 workbenchProductId、doudianProductId、expectedSpu、linkedOriginalSpu。
 */
export function buildFrozenLinkPlan({
 product,
 fullConfigs,
 savedRecord,
 candidate,
 wantDetail=true,
 wantSku=true,
 addonSnapshot=null,
 templateDigest='',
 dirtyDraftIds=[]
}){
 const blockedReasons=[];
 if(!product)throw Error('缺少目标商品信息');
 savedRecord=restoreSlotOwners(savedRecord);
 if(!wantDetail&&!wantSku)blockedReasons.push('未勾选任何换图类型（配置图或 SKU 图）');

 const linkConfigs=(fullConfigs||[]).filter(c=>c&&!c.deletedAt&&c.shopId===product.shopId&&c.productId===product.workbenchProductId);
 const linkConfigIdSet=new Set(linkConfigs.map(c=>c.id));
 const explicitScope=Boolean(candidate&&candidate.allConfigs===false);
 const explicitConfigIds=explicitScope?unique((candidate.configIds||[]).map(cleanText)):[];
 const missingExplicitIds=explicitScope?explicitConfigIds.filter(id=>!linkConfigIdSet.has(id)):[];
 const requestedConfigIds=explicitScope
  ? explicitConfigIds.filter(id=>linkConfigIdSet.has(id))
  : (candidate?.allConfigs||!candidate?.configIds?.length)
   ? unique(linkConfigs.map(c=>c.id))
   : unique(candidate.configIds).filter(id=>linkConfigIdSet.has(id));
 const skuMode=['saved','dedicated','padded'].includes(candidate?.skuMode)?candidate.skuMode:'saved';
 if(!linkConfigs.length)blockedReasons.push('工作台未找到该链接的已保存配置');
 if(explicitScope){
  if(!explicitConfigIds.length){
   blockedReasons.push('本次仅替换变动配置，但该链接未匹配到任何已保存变动配置，已拦截以防扩大范围');
  }else if(missingExplicitIds.length){
   blockedReasons.push(`部分变动配置已不在当前链接的已保存配置中（${missingExplicitIds.join('、')}），已拦截以防范围偏差，请核对后重新生成`);
  }
 }
 if(linkConfigs.some(c=>c.productDraft||c.emptyLinkDraft))blockedReasons.push('该链接仍处于草稿状态，禁止自动换图');
 const dirtySet=new Set(dirtyDraftIds||[]);
 if(linkConfigs.some(c=>dirtySet.has(c.id)))blockedReasons.push('该链接存在未保存本机草稿，请先保存后再创建换图任务');
 if(product.urlConflict)blockedReasons.push('工作台商品链接无效或包含多个抖店 ID，可能已翻新');

 const doudianProductId=cleanText(savedRecord?.doudianProductId||savedRecord?.productId);
 if(!savedRecord||!digits(doudianProductId)){
  blockedReasons.push('尚未完成详情图定位，请导出图片后人工替换，或先去「详情图定位」补全定位');
 }
 if(savedRecord?.simulated)blockedReasons.push('当前定位记录为模拟数据，禁止用于正式链接换图');
 if(savedRecord){
  if(cleanText(savedRecord.shopId)!==product.shopId)blockedReasons.push('定位记录缺少或店铺与当前店铺不符');
  if(cleanText(savedRecord.workbenchProductId)!==product.workbenchProductId){
   blockedReasons.push('定位记录缺少或内部链接键与目标商品不符');
  }
  if(product.doudianProductId&&doudianProductId&&product.doudianProductId!==doudianProductId){
   blockedReasons.push(`链接后台地址对应抖店 ID（${product.doudianProductId}）与旧定位 ID（${doudianProductId}）不符，可能已翻新`);
  }
 }
 if(product.relation&&savedRecord&&doudianProductId&&doudianProductId!==product.relation.productId){
  blockedReasons.push('主备链抖店商品 ID 与主备关系清单不符，禁止借用主链');
 }

 const skippedConfigIds=savedRecord?.skippedConfigIds||[];
 const skippedSet=new Set(skippedConfigIds);
 const skippedItems=linkConfigs.filter(c=>skippedSet.has(c.id)).map(c=>({
  configId:c.id,
  name:c.name||'',
  shortName:c.shortName||'',
  skuId:cleanText(c.skuId),
  reason:'定位记录已设为跳过项（不参与详情图配对）'
 }));

 let mappedByConfigId=new Map();
 const hasManualBindings=Boolean(Array.isArray(savedRecord?.manualBindings)&&savedRecord.manualBindings.length>0);
 if(savedRecord&&!blockedReasons.length){
  try{
   // 严格保持工作台原顺序，绝不按版本名重排（避免穿插版本如「标准版主播推荐」错位）。
   const ordered=orderedActiveConfigs(product,skippedConfigIds);
   // 先查整链，再筛选本次变动项。手工记录的自动部分也只读取已确认的归属，不能用当前顺位重算。
   const diff=bindingDiff(product,savedRecord);
   if(diff.issues.length)blockedReasons.push(diff.issues.join('；')+'，请先重新定位');
   const live=new Map(linkConfigs.map(c=>[c.id,c]));
   const activeIds=new Set(ordered.map(c=>c.id));
   const skus=linkConfigs.map(c=>cleanText(c.skuId)).filter(Boolean);
   if(live.size!==linkConfigs.length||live.size!==product.configs.length||new Set(skus).size!==skus.length||
      product.configs.some(c=>!live.has(c.id)||cleanText(c.skuId)!==cleanText(live.get(c.id).skuId))){
    blockedReasons.push('整链配置 ID 或 SKU 重复、缺失或与最新配置不一致，请刷新后重新定位');
   }
   const slots=new Map(),keys=new Set();
   for(const [i,row] of savedRecord.detail.entries()){
    const key=replaceImageKey(row.url);
    if(row.position!==i+1||!key||row.pending||row.conflict)throw Error('第 '+(i+1)+' 张图位或素材无效');
    if(!row.configId){
     if(row.role==='v1'||row.role==='v2')throw Error('第 '+(i+1)+' 张缺少配置 ID，请手工重新定位');
     continue;
    }
    if(!activeIds.has(row.configId)||row.protected||!['v1','v2'].includes(row.role))
     throw Error('第 '+row.position+' 张配置已删除、跳过或保护，请重新定位');
    if(slots.has(row.configId)||keys.has(key))throw Error('配置 ID 或配置图素材重复，请重新定位');
    // 在整条链接上先编号，再筛本次变动项。手绑、间隔和保护图都以已生效的详情图位为准。
    slots.set(row.configId,{...row,specIndex:slots.size});
    keys.add(key);
   }
   // 同一张配置图不能有两套冲突的身份记录，不能以数组次序解释冲突。
   for(const mapped of savedRecord.mappedConfigs||[]){
    if(!slots.has(mapped.id)||slots.get(mapped.id).position!==mapped.position)
     throw Error('第 '+mapped.position+' 张配置快照不一致，请重新定位');
   }
   const manualPositions=new Set();
   for(const mb of savedRecord.manualBindings||[]){
    if(manualPositions.has(mb.position))throw Error('手工图位重复，请重新定位');
    manualPositions.add(mb.position);
    const row=savedRecord.detail[mb.position-1];
    if(!row||row.manualBinding!==mb.mode||(mb.mode==='config'?row.configId!==mb.configId:row.configId||!!row.protected!==(mb.mode==='protect')))
     throw Error('第 '+mb.position+' 张手工绑定或保护信息不一致，请重新定位');
   }
   if(!hasManualBindings&&slots.size!==ordered.length)
    throw Error('参与配置数量与定位配置图槽位不一致，请先重新定位');
   for(const [idx,cfg] of ordered.entries()){
    const c=live.get(cfg.id),slot=slots.get(cfg.id);
    if(!c)continue;
    mappedByConfigId.set(cfg.id,{
     configId:cfg.id,name:c.name||cfg.name||'',shortName:c.shortName||cfg.shortName||'',
     skuId:cleanText(c.skuId),skuExportMode:c.skuExportMode==='dedicated'?'dedicated':'padded',
     version:versionOf(c),nasVersion:cleanText(c.nasVersion),
     position:slot?.position??null,role:slot?.role||'protected',number:slot?.number??idx+1,
     specIndex:slot?.specIndex??null,specCount:slots.size,
     manualBinding:slot?.manualBinding||null,detailProtected:!slot,
     detailSkipReason:slot?'':'该配置未绑定独立详情图或已设固定保护，已跳过详情图替换',
     expectedOldDetailUrl:slot?.url||'',expectedOldDetailKey:slot?replaceImageKey(slot.url):''
    });
   }
  }catch(e){
   blockedReasons.push('定位槽位校验失败：'+(e?.message||String(e)));
  }
 }

 const bindingIssues=[...blockedReasons];
 const wantedConfigIds=candidate?.allConfigs
  ? [...mappedByConfigId.keys()]
  : unique(candidate?.configIds||[]).filter(id=>!skippedSet.has(id));

 const targets=[];
 if(!blockedReasons.length){
  if(!wantedConfigIds.length){
   blockedReasons.push('本次改动未涉及可参与换图的配置（或均属于已跳过项）');
  }else{
   let protectedSkippedCount=0;
   for(const cid of wantedConfigIds){
    const mapped=mappedByConfigId.get(cid);
    if(!mapped){
     blockedReasons.push(`受影响配置 ${cid} 不在当前已保存定位映射中，请重新定位后再换图`);
     continue;
    }
    const effectiveWantDetail=Boolean(wantDetail)&&!mapped.detailProtected&&Number.isSafeInteger(mapped.position)&&mapped.position>0;
     const effectiveWantSku=Boolean(wantSku)&&!mapped.detailProtected;
     if((wantDetail||wantSku)&&mapped.detailProtected){
     protectedSkippedCount++;
     skippedItems.push({
      configId:mapped.configId,
      name:mapped.name,
      shortName:mapped.shortName,
      skuId:mapped.skuId,
      reason:mapped.detailSkipReason||'该配置未绑定独立详情图或已设固定保护，已跳过详情图替换'
     });
    }
    if(!effectiveWantDetail&&!effectiveWantSku)continue;
    targets.push({
     ...mapped,
     wantDetail:effectiveWantDetail,
     wantSku:effectiveWantSku
    });
   }
   if(!blockedReasons.length&&targets.length===0&&protectedSkippedCount>0){
    blockedReasons.push('所选配置均未绑定独立详情图或已设固定保护，已保护跳过，无需自动替换详情图');
   }
  }
 }

 const recordVersion=computeRecordVersion(savedRecord);
 const frozenBasis={
  shopId:product.shopId,
  shop:product.shop,
  workbenchProductId:product.workbenchProductId,
  doudianProductId,
  expectedSpu:cleanText(product.spu),
  linkedOriginalSpu:product.relation?cleanText(product.relation.originalSpu):cleanText(savedRecord?.linkedOriginalSpu),
  configOrder:linkConfigs.map(c=>({
   id:c.id,
   nasVersion:cleanText(c.nasVersion),
   skuId:cleanText(c.skuId),
   version:versionOf(c),
   skuExportMode:c.skuExportMode==='dedicated'?'dedicated':'padded',
   hiddenModulesDigest:stableDigest(c.hiddenModules??null)
  })),
  skippedConfigIds:[...skippedConfigIds],
  ...(hasManualBindings?{manualBindings:savedRecord.manualBindings}:{}),
  addonDigest:stableDigest(addonSnapshot),
  templateDigest:cleanText(templateDigest),
  recordVersion,
  // 老任务没有身份快照，摘要自然失效。换图回写只更新素材键，配置归属保持不变。
  bindingOwners:(savedRecord?.detail||[]).map(r=>r.configId||null),
  bindingIssues,
  recordDetailKeys:(savedRecord?.detail||[]).map(r=>r.url?replaceImageKey(r.url):'')
 };

 return {
  shopId:product.shopId,
  shop:product.shop,
  workbenchProductId:product.workbenchProductId,
  productName:product.name,
  doudianProductId,
  expectedSpu:frozenBasis.expectedSpu,
  linkedOriginalSpu:frozenBasis.linkedOriginalSpu,
  wantDetail:Boolean(wantDetail),
  wantSku:Boolean(wantSku),
  requestedConfigIds,
  skuMode,
  operationIds:unique(candidate?.operationIds||[]),
  salesFreezeIds:unique(candidate?.salesFreezeIds||[]),
  sources:unique(candidate?.sources||[]),
  targets:targets.sort((a,b)=>a.position-b.position),
  skippedItems,
  blockedReasons,
  eligible:blockedReasons.length===0&&targets.length>0,
  recordVersion,
  expectedDetailKeys:frozenBasis.recordDetailKeys,
  frozenDigest:stableDigest(frozenBasis),
  frozenBasis
 };
}

// 兼容已冻结、尚未包含 specIndex 的旧目标，只可从全链归属还原，不能按当前选中项补序。
export function specOperation(target,basis){
 const owners=basis?.bindingOwners;
 if(!Array.isArray(owners)||owners.length!==basis.recordDetailKeys?.length||!target?.configId||
    !Number.isSafeInteger(target.position)||owners[target.position-1]!==target.configId)return null;
 const ids=owners.filter(id=>id!==null);
 const specIndex=ids.indexOf(target.configId),specCount=ids.length;
 if(ids.some(id=>!cleanText(id))||new Set(ids).size!==specCount||specIndex<0||
    (target.specIndex!==undefined&&target.specIndex!==specIndex)||
    (target.specCount!==undefined&&target.specCount!==specCount))return null;
 return {configId:target.configId,name:target.name,position:target.position,specIndex,specCount};
}

// 定位允许改变图位及图键，不能借此把新配置版本、商品身份或图片来源带进旧任务。
export function verifyRelocationVersions(link,live,next=null){
 const old=link?.frozenBasis,now=live?.frozenBasis;
 if(!old||!link.frozenDigest||stableDigest(old)!==link.frozenDigest||
    !old.configOrder?.length||old.configOrder.some(c=>!c.id||!/^[1-9]\d*$/.test(c.nasVersion))||
    new Set(old.configOrder.map(c=>c.id)).size!==old.configOrder.length)
  throw Error('原任务缺少完整配置版本，请核对后按原选区重新生成任务');
 // 目标和素材证明属于原任务，不能以新定位补齐缺失的原选区或篡改的图片凭据。
 const ids=link.requestedConfigIds;
 if(!ids?.length||new Set(ids).size!==ids.length||ids.some(id=>!old.configOrder.some(c=>c.id===id))||
    link.targets?.some(t=>!ids.includes(t.configId)||!old.configOrder.some(c=>c.id===t.configId&&
     c.skuId===t.skuId&&c.nasVersion===t.nasVersion)))
  throw Error('原任务选区或配置版本依据不完整，请重新核对');
 if(!now||live.hasDirtyDraft||!Array.isArray(live.fullConfigs))
  throw Error('无法核对最新已保存配置或存在未保存草稿');
 const identity=({recordVersion,recordDetailKeys,bindingOwners,bindingIssues,manualBindings,skippedConfigIds,...rest})=>stableDigest(rest);
 if(identity(old)!==identity(now)||link.shopId!==old.shopId||link.workbenchProductId!==old.workbenchProductId||
    link.doudianProductId!==old.doudianProductId||link.commitIntent||link.receipt||link.detailDone||link.skuDone)
  throw Error('原任务配置版本、归属或发布状态已变化，请重新核对');
 const full=live.fullConfigs.filter(c=>!c.deletedAt&&c.shopId===old.shopId&&c.productId===old.workbenchProductId);
 if(full.length!==old.configOrder.length||full.some((c,i)=>c.id!==old.configOrder[i].id||
    cleanText(c.nasVersion)!==old.configOrder[i].nasVersion))
  throw Error('整链已保存配置版本或顺序不一致，请重新核对');
 if(next){
  const scope=t=>[t.configId,t.skuId,t.wantDetail,t.wantSku];
  const targets=l=>stableDigest(l.targets.map(scope).sort((a,b)=>a[0].localeCompare(b[0])));
  if(next.shopId!==link.shopId||next.workbenchProductId!==link.workbenchProductId||next.doudianProductId!==link.doudianProductId||
     live.writebackError||next.frozenDigest!==stableDigest(now)||next.frozenDigest!==stableDigest(next.frozenBasis)||
     next.recordVersion!==now.recordVersion||stableDigest(link.batchProof)!==stableDigest(next.batchProof)||
     stableDigest(link.requestedConfigIds)!==stableDigest(next.requestedConfigIds)||
     link.wantSku!==next.wantSku||link.wantDetail!==next.wantDetail||
     (link.targets?.length?targets(link)!==targets(next):!link.requestedConfigIds?.length||
      link.requestedConfigIds.length!==next.targets.length||next.targets.some(t=>!link.requestedConfigIds.includes(t.configId)))||
     next.targets.some(t=>t.nasVersion!==old.configOrder.find(c=>c.id===t.configId)?.nasVersion||!specOperation(t,now)))
   throw Error(live.writebackError||'新定位无法完整保留原任务选区、图种或图片依据');
 }
 return full;
}

/** 三节点版本冻结校验（渲染前 / 首写前 / 提交前），任何变化或缺失基线立即 fail-closed 阻断。 */
export function verifyFrozenLinkPlan(frozenPlan,currentSnapshot,stage='before-render'){
 if(!frozenPlan?.frozenDigest)return {ok:false,stage,reason:'缺少冻结摘要'};
 if(!currentSnapshot||(!currentSnapshot.frozenBasis&&!currentSnapshot.shopId))return {ok:false,stage,reason:`[${stage}] 缺少实时状态快照，已拦截`};
 if(currentSnapshot.hasDirtyDraft)return {ok:false,stage,reason:`[${stage}] 检测到未保存本机草稿，已停止执行`};
 if(currentSnapshot.writebackError)return {ok:false,stage,reason:currentSnapshot.writebackError};
 const basis=currentSnapshot.frozenBasis??currentSnapshot;
 if(!basis.bindingOwners||basis.bindingIssues?.length)
  return {ok:false,stage,reason:basis.bindingIssues?.join('；')||'旧任务缺少图位归属，请重新生成换图任务'};
 for(const t of frozenPlan.targets||[]){
  const c=basis.configOrder.find(c=>c.id===t.configId);
  // 冻结和实时快照同时缺版本时，摘要相等也不代表已核验。
  if(currentSnapshot.requireNasVersion&&(!nasVersionNumber(c?.nasVersion)||
     !nasVersionNumber(frozenPlan.frozenBasis?.configOrder?.find(row=>row.id===t.configId)?.nasVersion)))
   return {ok:false,stage,reason:'所选配置缺少有效保存版本，请重新导出'};
  if(!c||cleanText(c.skuId)!==cleanText(t.skuId)||!specOperation(t,basis)||
     basis.recordDetailKeys[t.position-1]!==t.expectedOldDetailKey)
   return {ok:false,stage,reason:'配置、规格顺序或图位归属已变化，请重新生成换图任务'};
 }
 const currentDigest=stableDigest(basis);
 if(currentDigest!==frozenPlan.frozenDigest){
  // 摘要门槛仍严格比较；仅把可归因差异分项提示，不展示配置值。
  const old=frozenPlan.frozenBasis;
  const changed=(a,b)=>stableDigest(a)!==stableDigest(b);
  const parts=[];
  if(old){
   const fields=(keys)=>keys.some(key=>changed(old[key],basis[key]));
   const before=old.configOrder??[],after=basis.configOrder??[];
   const prevById=new Map(before.map(c=>[c.id,c]));
   const configField=(key)=>after.some(c=>prevById.has(c.id)&&changed(c[key],prevById.get(c.id)[key]));
   if(fields(['shopId','shop','workbenchProductId','doudianProductId','expectedSpu','linkedOriginalSpu']))
    parts.push('店铺、商品或主备关联');
   if(changed(before.map(c=>c.id),after.map(c=>c.id)))parts.push('配置范围或顺序');
   if(configField('nasVersion'))parts.push('配置版本');
   if(configField('skuId')||configField('version'))parts.push('SKU 或配置分版');
   if(configField('skuExportMode')||configField('hiddenModulesDigest'))parts.push('图片样式或隐藏项');
   if(fields(['addonDigest']))parts.push('加购方案');
   if(fields(['templateDigest']))parts.push('模板');
   if(fields(['recordVersion']))parts.push('定位记录版本');
   if(fields(['bindingOwners','skippedConfigIds','manualBindings']))parts.push('图位归属或跳过设置');
   if(fields(['recordDetailKeys']))parts.push('详情图键或图序');
  }
  return {ok:false,stage,reason:`[${stage}] 工作台配置快照已变化（${parts.join('、')||'冻结摘要不一致'}），请核对后重新关联图片或生成任务`};
 }
 return {ok:true,stage};
}

/** 校验工作台离线预渲染出的单张图片是否满足抖店硬规。 */
export function validateRenderedAsset(asset){
 const errors=[];
 if(!asset||typeof asset!=='object')return {ok:false,errors:['图片元数据为空']};
 const {kind,width,height,bytes,mime,sha256}=asset;
 if(!['detail','sku'].includes(kind))errors.push('图片类型无效');
 if(!Number.isSafeInteger(width)||width<=0||!Number.isSafeInteger(height)||height<=0)errors.push('图片尺寸无效');
 if(!Number.isSafeInteger(bytes)||bytes<=0||bytes>=IMAGE_MAX_BYTES)errors.push('图片体积为空或达到/超过 5MB 上限');
 if(!ALLOWED_IMAGE_MIME.has(String(mime||'').toLowerCase()))errors.push('图片格式须为 jpg/jpeg/png');
 if(typeof sha256!=='string'||!/^[a-f0-9]{64}$/i.test(sha256))errors.push('缺少有效 SHA-256 摘要');
 if(kind==='detail'&&(width<DETAIL_MIN_WIDTH||width>DETAIL_MAX_WIDTH)){
  errors.push(`配置图宽度 ${width}px 超出抖店普通视图允许范围（${DETAIL_MIN_WIDTH}-${DETAIL_MAX_WIDTH}px）`);
 }
 if(kind==='sku'&&width!==height){
  errors.push(`SKU 图尺寸 ${width}×${height} 不是严格 1:1 方图`);
 }
 return {ok:errors.length===0,errors};
}

/**
 * 分别比较配置图与 SKU 图的实际输出，一次报齐双图种错误，只把确有变化的目标图加入写入列表。
 */
export function diffRenderedTargets(targets,renderedAssets,previousHashes=new Map()){
 const detailOps=[],skuOps=[],unchanged=[],errors=[];
 for(const target of targets||[]){
  if(target.wantDetail&&Number.isSafeInteger(target.position)&&target.position>0){
   const asset=renderedAssets.get(`detail:${target.configId}`);
   const check=validateRenderedAsset(asset);
   if(!check.ok){
    errors.push(`配置「${target.name||target.configId}」配置图校验失败：${check.errors.join('；')}`);
   }else{
    const prev=previousHashes.get(`detail:${target.configId}`);
    if(prev&&prev===asset.sha256)unchanged.push({kind:'detail',configId:target.configId});
    else detailOps.push({
     configId:target.configId,name:target.name,position:target.position,role:target.role,number:target.number,
     expectedOldDetailKey:target.expectedOldDetailKey,sha256:asset.sha256,filePath:asset.filePath||'',width:asset.width,height:asset.height,bytes:asset.bytes
    });
   }
  }
  if(target.wantSku){
   const asset=renderedAssets.get(`sku:${target.configId}`);
   const check=validateRenderedAsset(asset);
   if(!check.ok){
    errors.push(`配置「${target.name||target.configId}」SKU 图校验失败：${check.errors.join('；')}`);
   }else{
    const prev=previousHashes.get(`sku:${target.configId}`);
    if(prev&&prev===asset.sha256)unchanged.push({kind:'sku',configId:target.configId});
    else skuOps.push({
     configId:target.configId,name:target.name,position:target.position,specIndex:target.specIndex,specCount:target.specCount,
     sha256:asset.sha256,filePath:asset.filePath||'',width:asset.width,height:asset.height,bytes:asset.bytes
    });
   }
  }
 }
 return {ok:errors.length===0,detailOps,skuOps,unchanged,errors};
}

function canonicalSpecGroups(list){
 return (list||[])
  .filter(g=>g&&!g.isDefault&&cleanText(g.name)!=='默认')
  .map(g=>({
   id:cleanText(g.id),
   name:cleanText(g.name),
   values:(g.values||[]).map(v=>({
    id:cleanText(v.id),
    name:cleanText(v.name),
    hasImg:Boolean(v.hasImg),
    imgKey:cleanText(v.imgKey),
    referencedSkuIds:[...(v.referencedSkuIds||[])].map(cleanText).sort()
   }))
  }));
}

function canonicalSkus(list){
 return (list||[]).map(s=>({
  skuId:cleanText(s?.skuId),
  specDetailIds:(s?.specDetailIds||[]).map(cleanText)
 }));
}

/**
 * Phase 0 实证的四重硬预检（完整值级 origin vs form 比对 + 严格有界详情上传器校验）：
 * - 过滤 is_default 占位组后比对完整规格组/规格值/图片键/SKU 全量映射
 * - 名称锁与图锁分开判定，Fiber 未知 fail-closed 阻断
 * - 多规格共用带图规格值（referencedSkuCount > 1）精准标黄跳过
 * - 满 50/50（maxCount === 0）及详情上传控件缺失/禁用阻断
 */
export function preflightDoudianPage(frozenPlan,pageProbe,{detailOps=[],skuOps=[]}={}){
 const blockers=[];
 const warnings=[];
 if(!pageProbe||pageProbe.ready!==true){
  return {ok:false,blockers:['编辑页表单尚未就绪，已停止'],warnings,detailPlan:[],skuPlan:[]};
 }
 // 1. 店铺与链接商品 ID 身份强锁（页面「上市时间」仅作温和提示，绝不阻断自动换图）
 if(cleanText(pageProbe.shop)!==frozenPlan.shop){
  blockers.push(`店铺不符：工作台为「${frozenPlan.shop}」，抖店页面为「${cleanText(pageProbe.shop)||'未识别'}」`);
 }
 if(cleanText(pageProbe.routeId)!==frozenPlan.doudianProductId||cleanText(pageProbe.originProductId)!==frozenPlan.doudianProductId){
  blockers.push(`抖店商品 ID 不符：预期 ${frozenPlan.doudianProductId}，页面为 route=${pageProbe.routeId||'空'} / origin=${pageProbe.originProductId||'空'}`);
 }
 const liveSpu=cleanText(pageProbe.spu);
 const expectedHintSpu=cleanText(frozenPlan.linkedOriginalSpu||frozenPlan.expectedSpu||frozenPlan.doudianProductId);
 if(!liveSpu){
  warnings.push('提示：页面上市时间为空，已按链接商品 ID 核对身份');
 }else if(expectedHintSpu&&liveSpu!==expectedHintSpu){
  warnings.push(`提示：页面上市时间（${liveSpu}）与预期 SPU（${expectedHintSpu}）不同，已按链接商品 ID 核对身份`);
 }

 if(pageProbe.auditStatus&&pageProbe.auditStatus!=='normal'){
  blockers.push(`商品当前审核状态为 ${pageProbe.auditStatus}，禁止叠加自动换图`);
 }
 if(pageProbe.formCleanliness?.readable!==true){
  blockers.push(`编辑页表单校验状态不可读，已拦截（${pageProbe.formCleanliness?.error||'缺少可读状态'}）`);
 }else{
  if((pageProbe.formCleanliness.modifiedFields||[]).length>0){
   blockers.push('编辑页打开时已有未保存修改字段，禁止叠加自动换图');
  }
  if((pageProbe.formCleanliness.errorFields||[]).length>0){
   blockers.push('编辑页打开时已有表单校验错误，已阻断');
  }
 }

 // 2. 详情区视图、多视图、复杂标签、上传控件边界、三源冲突、漂移与 50 张上限校验
 if(detailOps.length||skuOps.length){
  if(pageProbe.hasAdvancedView)blockers.push('当前处于高级装修画布视图，首期仅支持普通视图，请人工核对');
  if(pageProbe.hasMultiNormalViews)blockers.push('检测到多个可见详情图列表视图，存在视图歧义，已阻断');
  if(!pageProbe.hasNormalView)blockers.push('未检测到普通详情图列表视图');
  if(detailOps.length&&(pageProbe.detailDisabled===true))blockers.push('抖店详情图编辑区处于禁用锁定状态');
  if(detailOps.length&&(pageProbe.hasDetailFileInput===false))blockers.push('详情图区域未找到专属上传控件（可能已满额卸载或被平台禁用）');
  if(detailOps.length&&(pageProbe.detailFileDisabled===true))blockers.push('详情图上传控件已被平台禁用');
  if(pageProbe.detailSourceConflict===true)blockers.push('页面详情图数据不一致，已拦截');
  if(pageProbe.hasComplexTag)blockers.push('详情描述包含复杂标签/热区或正文文本，已阻断');
  if(pageProbe.liveDescEqualsOrigin===false)blockers.push('编辑页存在未保存草稿改动，禁止叠加自动换图');

  const liveDetail=Array.isArray(pageProbe.detailItems)?pageProbe.detailItems:[];
  if(liveDetail.length!==frozenPlan.expectedDetailKeys.length){
   blockers.push(`详情图总数已变更（原 ${frozenPlan.expectedDetailKeys.length} 张，现 ${liveDetail.length} 张），请先重新定位`);
  }else{
   const seenIds=new Set();
   for(let i=0;i<liveDetail.length;i++){
    const item=liveDetail[i];
    const liveKey=item?.url?replaceImageKey(item.url):'';
    const expectedKey=replaceImageKey(frozenPlan.expectedDetailKeys[i]);
    if(!liveKey||liveKey!==expectedKey){
     blockers.push(`详情图第 ${i+1} 张与本地定位不一致（图序已变化），请先重新定位`);
     break;
    }
    if(!cleanText(item.instanceId)||seenIds.has(item.instanceId)){
     blockers.push(`详情图第 ${i+1} 张缺少唯一 $instance-id$，无法安全定位删除旧图`);
     break;
    }
    seenIds.add(item.instanceId);
   }
  }
  const uniqueLiveKeys=new Set(liveDetail.map(x=>x?.url?replaceImageKey(x.url):'').filter(Boolean));
  if(liveDetail.length&&uniqueLiveKeys.size!==liveDetail.length){
   warnings.push('页面存在重复详情图 URL，将严格按 $instance-id$ 锁定旧图');
  }
  const remainingSlots=Number.isSafeInteger(pageProbe.maxUploadCount)
   ? pageProbe.maxUploadCount
   : DETAIL_IMAGE_MAX_COUNT-liveDetail.length;
  if(detailOps.length&&(liveDetail.length>=DETAIL_IMAGE_MAX_COUNT||remainingSlots<1)){
   blockers.push(`详情图已满 ${liveDetail.length}/${DETAIL_IMAGE_MAX_COUNT} 张（剩余上传名额 ${remainingSlots}），无法使用安全滑动窗口替换`);
  }
 }

 // 3. 过滤 is_default 占位组后，执行完整值级 origin vs form 比对（规格值名/图/SKU全量映射）
 const originGroupsCanon=canonicalSpecGroups(pageProbe.originSpecGroups);
 const formGroupsCanon=canonicalSpecGroups(pageProbe.formSpecGroups);
 const originSkusCanon=canonicalSkus(pageProbe.originSkus);
 const formSkusCanon=canonicalSkus(pageProbe.formSkus);
 if(stableDigest(originGroupsCanon)!==stableDigest(formGroupsCanon)||stableDigest(originSkusCanon)!==stableDigest(formSkusCanon)){
  blockers.push('页面原始规格/规格图/SKU 映射与当前表单状态不一致（存在未保存修改），已阻断');
 }
 const formGroups=(pageProbe.formSpecGroups||[]).filter(g=>g&&!g.isDefault&&cleanText(g.name)!=='默认');
 // 规格表以完整图位为顺序依据。核对整组的名称、图键与可见顺序，不能只验选中的几行。
 const skuPlan=[];
 if(skuOps.length){
  const groups=formGroups.filter(g=>(g.values||[]).some(v=>v.hasImg));
  const group=groups[0],values=group?.values||[];
  const ids=formGroups.flatMap(g=>(g.values||[]).map(v=>cleanText(v.id)));
  if(ids.some(id=>!id)||new Set(ids).size!==ids.length)blockers.push('表单规格值 ID 存在空值或重复，已阻断');
  const domGroups=(pageProbe.domSpecGroups||[]).filter(g=>g.domId==='skuValue-'+group?.name);
  const domGroup=domGroups[0],rows=domGroup?.rows||[];
  const refs=new Set(values.map(v=>cleanText(v.id)));
  if(formSkusCanon.length!==values.length||values.some(v=>v.referencedSkuCount>1)||
     !formSkusCanon.every(s=>s.specDetailIds.length===1&&refs.delete(s.specDetailIds[0])))
   blockers.push('多规格共用图跳过：实际规格值存在共用、缺项或歧义');
  if(formGroups.length!==1||groups.length!==1||!cleanText(group?.name)||pageProbe.skuImagesEnabled===false)
   blockers.push('未开启或未能确定唯一带图规格组，请核对');
  else if(domGroups.length!==1||domGroup.visible!==true||rows.length!==values.length||
          new Set(values.map(v=>cleanText(v.name))).size!==values.length||
          values.some((v,i)=>!v.hasImg||!cleanText(v.name)||!v.imgKey||rows[i]?.visible===false||
           cleanText(rows[i]?.name)!==cleanText(v.name)||replaceImageKey(rows[i]?.imgKey)!==replaceImageKey(v.imgKey)))
   blockers.push('规格组名称重复、行数、顺序或 DOM 规格图键与表单不一致，已阻断');
  const seen=new Set();
  for(const op of skuOps){
   const match=specOperation(op,frozenPlan.frozenBasis);
   if(!match||match.specCount!==values.length||seen.has(op.configId)||
      !frozenPlan.targets.some(t=>t.wantSku&&t.configId===op.configId&&t.position===op.position)){
    blockers.push('商品规格数量或目标与整链已绑定详情图顺序不符，已阻断');
    continue;
   }
   seen.add(op.configId);
   const val=values[match.specIndex],row=rows[match.specIndex];
   if(!row)continue;
   if(!row.hasFileInput||row.fileDisabled===true){
    blockers.push(`规格「${val.name}」的图片上传控件不可用或已被平台锁定`);
    continue;
   }
   if(row.imageOwner?.found!==true){
    blockers.push(`规格「${val.name}」无法识别规格图锁定状态，已拦截`);
    continue;
   }
   if(row.imageOwner.disabled===true){
    blockers.push(`规格「${val.name}」的规格图已被活动/平台锁定，无法替换`);
    continue;
   }
   if(row.textDisabled===true){
    warnings.push(`规格「${val.name}」处于活动名称锁，但规格图未锁，允许继续替换`);
   }
   skuPlan.push({
    ...op,
    specIndex:match.specIndex,specCount:match.specCount,
    specGroupId:group.id,
    specGroupName:group.name,
    specValueId:cleanText(val.id),
    specValueName:cleanText(val.name),
    domGroupId:domGroup.domId,
    domRowIndex:row.index,
    expectedOldImgKey:val.imgKey||''
   });
  }
 }

 const detailPlan=blockers.length?[] : detailOps.map(op=>{
  const item=(pageProbe.detailItems||[])[op.position-1];
  return {
   ...op,
   targetIndex:op.position-1,
   oldInstanceId:cleanText(item?.instanceId),
   oldUrl:cleanText(item?.url)
  };
 });

 return {
  ok:blockers.length===0,
  blockers:unique(blockers),
  warnings:unique(warnings),
  detailPlan,
  skuPlan
 };
}

/** 创建持久化批量换图任务队列（完整保留 frozenBasis 与最近任务元信息，便于断点恢复与任务切换）。 */
export function createReplaceJob({
 shopId,
 shop,
 mode='offline-mock',
 submitMode='manual-takeover',
 plans=[],
 title='',
 source=TASK_SOURCES.manual,
 folderName='',
 folderPath='',
 wantDetail=true,
 wantSku=true,
 selectedProductIds=null,
 targetConfigsByPid=null,
 jobId=null,
 createdAt:presetCreatedAt=null,
 now=Date.now
}){
 const ts=now();
 const createdAt=presetCreatedAt!=null&&Number.isFinite(Number(presetCreatedAt))&&Number(presetCreatedAt)>0?Number(presetCreatedAt):ts;
 const id=cleanText(jobId)||crypto.randomUUID();
 const normSource=normalizeTaskSource(source);
 const normFolderName=cleanText(folderName);
 const normFolderPath=cleanText(folderPath);
 const normTitle=cleanText(title)||(normSource===TASK_SOURCES.externalFolder&&normFolderName?`文件夹 · ${normFolderName}`:defaultTitleForSource(normSource));
 const normSelected=Array.isArray(selectedProductIds)
  ? unique(selectedProductIds.map(cleanText))
  : unique(plans.map(p=>cleanText(p?.workbenchProductId)));
 const normTargetMap={};
 if(targetConfigsByPid&&typeof targetConfigsByPid==='object'){
  for(const [pid,list] of Object.entries(targetConfigsByPid)){
   const k=cleanText(pid);
   if(!k||!Array.isArray(list))continue;
   normTargetMap[k]=unique(list.map(cleanText));
  }
 }else{
  for(const p of plans){
   const k=cleanText(p?.workbenchProductId);
   if(!k)continue;
   const ids=unique([...(p?.requestedConfigIds||[]),...(p?.targets||[]).map(t=>t?.configId)].map(cleanText));
   if(ids.length)normTargetMap[k]=ids;
  }
 }
 return {
  schema:'doudian.replace-job.v1',
  id,
  jobId:id,
  shopId,
  shop,
  mode,
  submitMode,
  source:normSource,
  title:normTitle,
  folderName:normFolderName,
  folderPath:normFolderPath,
  wantDetail:Boolean(wantDetail),
  wantSku:Boolean(wantSku),
  selectedProductIds:normSelected,
  targetConfigsByPid:normTargetMap,
  status:'idle',
  createdAt,
  updatedAt:ts,
  paused:false,
  links:plans.map(p=>({
   shopId:p.shopId||shopId,
   shop:p.shop||shop,
   workbenchProductId:p.workbenchProductId,
   productName:p.productName,
   doudianProductId:p.doudianProductId,
   expectedSpu:p.expectedSpu,
   linkedOriginalSpu:p.linkedOriginalSpu,
   wantDetail:p.wantDetail,
   wantSku:p.wantSku,
   requestedConfigIds:[...(p.requestedConfigIds||[])],
   skuMode:['saved','dedicated','padded'].includes(p.skuMode)?p.skuMode:'saved',
   manualExportedCount:0,
   detailDone:false,
   skuDone:false,
   status:p.eligible?LINK_STATES.queued:LINK_STATES.blocked,
   blockers:[...(p.blockedReasons||[])],
   warnings:[],
   skippedItems:[...(p.skippedItems||[])],
   operationIds:[...(p.operationIds||[])],
   salesFreezeIds:[...(p.salesFreezeIds||[])],
   frozenDigest:p.frozenDigest,
   frozenBasis:p.frozenBasis?structuredClone(p.frozenBasis):null,
   recordVersion:p.recordVersion,
   targets:p.targets,
   commitIntent:null,
   receipt:null,
   salesReadyForManualSync:false,
   updatedAt:ts
  }))
 };
}

/** 提交前持久化提交意图、前后清单、全量 SKU 映射与操作号。 */
export function recordCommitIntent(link,{operationId=crypto.randomUUID(),beforeDetailKeys=[],afterDetailKeys=[],detailReplaced=[],skuReplaced=[],alreadySameDetailCount=0,alreadySameSkuCount=0,replacedDetailCount=null,replacedSkuCount=null,expectedSkuIds=[],expectedSkus=[],exposedAt=null,now=Date.now}){
 if(!link)throw Error('缺少链接任务');
 if(LOCKED_EXECUTION_STATES.has(link.status)){
  throw Error(`当前状态 ${link.status} 禁止重新建立提交意图`);
 }
 const sameDetail=Math.max(0,Number(alreadySameDetailCount||0));
 const sameSku=Math.max(0,Number(alreadySameSkuCount||0));
 const intent={
  operationId,
  createdAt:now(),
  exposedAt:exposedAt||new Date(now()).toISOString(),
  shop:link.shop||'',
  doudianProductId:link.doudianProductId,
  frozenDigest:link.frozenDigest,
  recordVersion:link.recordVersion,
  beforeDetailKeys:[...beforeDetailKeys],
  afterDetailKeys:[...afterDetailKeys],
  detailReplaced:[...detailReplaced],
  skuReplaced:[...skuReplaced],
  alreadySameDetailCount:sameDetail,
  alreadySameSkuCount:sameSku,
  replacedDetailCount:Number.isFinite(Number(replacedDetailCount))?Math.max(0,Number(replacedDetailCount)):detailReplaced.filter(x=>!x?.alreadySame).length,
  replacedSkuCount:Number.isFinite(Number(replacedSkuCount))?Math.max(0,Number(replacedSkuCount)):skuReplaced.filter(x=>!x?.alreadySame).length,
  expectedSkuIds:unique(expectedSkuIds).sort(),
  expectedSkus:Array.isArray(expectedSkus)?expectedSkus.map(s=>({skuId:cleanText(s?.skuId),specDetailIds:(s?.specDetailIds||[]).map(cleanText)})):[]
 };
 return {...link,commitIntent:intent,updatedAt:now()};
}

/** 严密的状态流转：unknown_outcome / reconcile_only / committed 严禁重入执行或重提，仅允许只读对账收敛。 */
export function transitionLinkState(link,event,{now=Date.now}={}){
 const ts=now();
 if(LOCKED_EXECUTION_STATES.has(link.status)&&EXECUTION_EVENTS.has(event.type)){
  throw Error(`当前状态 ${link.status} 严禁执行 ${event.type}（禁止自动重提或重入写入，仅允许只读核验）`);
 }
 switch(event.type){
  case 'start-preflight':
   return {...link,status:LINK_STATES.preflight,updatedAt:ts};
  case 'block':
   return {...link,status:LINK_STATES.blocked,blockers:unique([...(link.blockers||[]),...(event.reasons||[])]),salesReadyForManualSync:false,updatedAt:ts};
  case 'start-replace':
   return {...link,status:LINK_STATES.replacing,warnings:unique([...(link.warnings||[]),...(event.warnings||[])]),updatedAt:ts};
  case 'replace-progress':{
   const detailDone=event.detailDone??link.detailDone;
   const skuDone=event.skuDone??link.skuDone;
   return {...link,detailDone,skuDone,updatedAt:ts};
  }
  case 'ready-for-takeover':{
   const detailDone=event.detailDone??link.detailDone;
   const skuDone=event.skuDone??link.skuDone;
   const allKindsDone=(!link.wantDetail||detailDone)&&(!link.wantSku||skuDone);
   if(!allKindsDone){
    return {...link,detailDone,skuDone,status:LINK_STATES.partialKinds,blockers:unique([...(link.blockers||[]),'部分图种未完成，禁止整链标绿或提交']),salesReadyForManualSync:false,updatedAt:ts};
   }
   return {...link,detailDone,skuDone,status:LINK_STATES.readyForTakeover,receipt:event.receipt??link.receipt,updatedAt:ts};
  }
  case 'submit-unknown':
   return {...link,status:LINK_STATES.unknownOutcome,blockers:unique([...(link.blockers||[]),event.reason||'提交超时或连接中断，状态未确认，禁止自动重提，请核验发布状态']),salesReadyForManualSync:false,updatedAt:ts};
  case 'submit-under-review':
   return {...link,status:LINK_STATES.underReview,receipt:event.receipt??link.receipt,salesReadyForManualSync:false,updatedAt:ts};
  case 'submit-rejected':
   return {...link,status:LINK_STATES.rejected,blockers:unique([...(link.blockers||[]),event.reason||'平台驳回本次发布，未更新定位与销售端']),salesReadyForManualSync:false,updatedAt:ts};
  case 'verify-committed':{
   const allKindsDone=(!link.wantDetail||link.detailDone)&&(!link.wantSku||link.skuDone);
   if(!allKindsDone){
    return {...link,status:LINK_STATES.partialKinds,salesReadyForManualSync:false,updatedAt:ts};
   }
   return {...link,status:LINK_STATES.committed,receipt:event.receipt??link.receipt,salesReadyForManualSync:true,updatedAt:ts};
  }
  case 'cas-conflict':
   return {...link,status:LINK_STATES.reconcileOnly,blockers:unique([...(link.blockers||[]),event.reason||'本地定位版本冲突或保存失败，请核对定位，禁止重复上传']),salesReadyForManualSync:false,updatedAt:ts};
  case 'fail':
   return {...link,status:LINK_STATES.failed,blockers:unique([...(link.blockers||[]),event.reason||'换图执行失败']),salesReadyForManualSync:false,updatedAt:ts};
  default:
   throw Error('未知状态事件：'+event.type);
 }
}

/**
 * 新开后台只读对账（用于提交后验收与 unknown_outcome 恢复）：
 * - 严格核对店铺、routeId、originProductId、审核状态（unknown 绝不当 normal）
 * - 核对新开页原始持久值（originData）与实时表单一致，显式排除恢复草稿假成功
 * - 校验回执数量齐全非空（禁止空数组 every 假通过）、完整 SKU 集与映射关系、完整详情序列与目标规格图
 */
export function reconcileUnknownOutcome(link,freshPageProbe){
 if(!link?.commitIntent)return {outcome:'no-intent',reason:'缺少提交前持久化意图'};
 if(!freshPageProbe||freshPageProbe.ready!==true)return {outcome:'unreadable',reason:'新开后台页读取失败'};
 const expectedShop=cleanText(link.shop||link.commitIntent.shop);
 if(expectedShop&&cleanText(freshPageProbe.shop)!==expectedShop){
  return {outcome:'mismatch',reason:`核验页面店铺不符（预期 ${expectedShop}，实际 ${cleanText(freshPageProbe.shop)||'空'}）`};
 }
 if(cleanText(freshPageProbe.routeId)!==link.doudianProductId||cleanText(freshPageProbe.originProductId)!==link.doudianProductId){
  return {outcome:'mismatch',reason:'核验页面商品 ID 与目标商品不符'};
 }
 if(freshPageProbe.auditStatus==='under_review')return {outcome:'under_review',reason:'平台受理审核中，暂不更新定位且不解除销售冻结'};
 if(freshPageProbe.auditStatus==='rejected')return {outcome:'rejected',reason:'平台已驳回，未生效'};
 if(freshPageProbe.auditStatus!=='normal'){
  return {outcome:'unknown',reason:`抖店审核状态不明确（${cleanText(freshPageProbe.auditStatus)||'未知'}），已保持待确认`};
 }
 if(freshPageProbe.formCleanliness?.readable!==true){
  return {outcome:'unknown',reason:'抖店表单校验状态不可读，已保持待确认'};
 }
 if((freshPageProbe.formCleanliness.modifiedFields||[]).length>0){
  return {outcome:'draft_restored',reason:'检测到页面存在未保存改动字段，无法确认已发布'};
 }
 if((freshPageProbe.formCleanliness.errorFields||[]).length>0){
  return {outcome:'unknown',reason:'页面存在表单校验错误，已保持待确认'};
 }
 if(freshPageProbe.detailSourceConflict===true){
  return {outcome:'unknown',reason:'抖店详情图数据暂不稳定，已暂停核验，请稍后重试'};
 }

 // 排除恢复草稿假成功：新开页必须满足原始持久值 originData 与实时表单完全一致（字段缺失一律 fail-closed）
 if(freshPageProbe.liveDescEqualsOrigin!==true){
  return {outcome:'draft_restored',reason:'检测到页面存在未保存草稿或详情状态不一致，无法确认已发布'};
 }
 if(!Array.isArray(freshPageProbe.originSpecGroups)||!Array.isArray(freshPageProbe.formSpecGroups)||
    !Array.isArray(freshPageProbe.originSkus)||!Array.isArray(freshPageProbe.formSkus)){
  return {outcome:'unknown',reason:'缺少完整的规格或 SKU 状态，已保持待确认'};
 }
 if(stableDigest(canonicalSpecGroups(freshPageProbe.originSpecGroups))!==stableDigest(canonicalSpecGroups(freshPageProbe.formSpecGroups))){
  return {outcome:'draft_restored',reason:'规格存在未保存改动，无法确认已发布'};
 }
 if(stableDigest(canonicalSkus(freshPageProbe.originSkus))!==stableDigest(canonicalSkus(freshPageProbe.formSkus))){
  return {outcome:'draft_restored',reason:'SKU 存在未保存改动，无法确认已发布'};
 }

 // 完整 SKU 集与规格关系核对（非仅子集）
 const liveSkusCanon=canonicalSkus(freshPageProbe.formSkus);
 const expectedSkusCanon=canonicalSkus(link.commitIntent.expectedSkus);
 if(expectedSkusCanon.length>0){
  if(stableDigest(liveSkusCanon)!==stableDigest(expectedSkusCanon)){
   return {outcome:'mismatch',reason:'核验页面完整 SKU 列表或规格关系与提交前不一致，可能已重建或翻新'};
  }
 }else{
  const liveSkuSet=new Set(liveSkusCanon.map(s=>s.skuId).filter(Boolean));
  const expectedSkus=link.commitIntent.expectedSkuIds||[];
  if(expectedSkus.length>0&&expectedSkus.some(id=>!liveSkuSet.has(id))){
   return {outcome:'mismatch',reason:'核验页面 SKU 集合缺少原目标 SKU，可能已重建或翻新'};
  }
 }

 // 严禁空数组 every 假通过：按本次请求的图种校验回执齐全非空（允许同图秒跳过计数覆盖无需重传的项）
 const detailOps=link.commitIntent.detailReplaced||[];
 const skuOps=link.commitIntent.skuReplaced||[];
 const sameDetailCount=Math.max(0,Number(link.commitIntent.alreadySameDetailCount||0));
 const sameSkuCount=Math.max(0,Number(link.commitIntent.alreadySameSkuCount||0));
 const expectedAfter=(link.commitIntent.afterDetailKeys||[]).map(k=>replaceImageKey(k));
 const expectedBefore=(link.commitIntent.beforeDetailKeys||[]).map(k=>replaceImageKey(k));
 if(link.wantDetail&&((detailOps.length===0&&sameDetailCount===0)||expectedAfter.length===0||expectedAfter.some(k=>!k))){
  return {outcome:'invalid-intent',reason:'缺少有效的详情图提交回执或完整目标序列，无法判定已生效'};
 }
 if(link.wantSku&&skuOps.length===0&&sameSkuCount===0){
  return {outcome:'invalid-intent',reason:'缺少有效的 SKU 图提交回执，无法判定已生效'};
 }
 if(!link.wantDetail&&!link.wantSku){
  return {outcome:'invalid-intent',reason:'提交意图未包含任何目标图种'};
 }

 const liveDetailItems=freshPageProbe.detailItems||[];
 if(link.wantDetail&&liveDetailItems.some(x=>x?.sourceConflict===true)){
  return {outcome:'unknown',reason:'抖店详情图数据暂不稳定，已暂停核验，请稍后重试'};
 }
 const liveKeys=liveDetailItems.map(x=>x?.key?replaceImageKey(x.key):(x?.url?replaceImageKey(x.url):''));
 // 若探针携带了 originDescKeys / liveDescKeys，强制要求其与详情图列表逐项等长同序
 if(link.wantDetail&&freshPageProbe.liveDescReadable===false){
  return {outcome:'unknown',reason:'实时详情表单不可读，已保持待确认'};
 }
 if(link.wantDetail&&Array.isArray(freshPageProbe.originDescKeys)){
  const oKeys=freshPageProbe.originDescKeys.map(k=>replaceImageKey(k));
  if(oKeys.length!==liveKeys.length||!oKeys.every((k,i)=>k&&k===liveKeys[i])){
   return {outcome:'unknown',reason:'详情描述与列表数量或顺序不一致，已保持待确认'};
  }
 }
 if(link.wantDetail&&Array.isArray(freshPageProbe.liveDescKeys)){
  const lKeys=freshPageProbe.liveDescKeys.map(k=>replaceImageKey(k));
  if(lKeys.length!==liveKeys.length||!lKeys.every((k,i)=>k&&k===liveKeys[i])){
   return {outcome:'unknown',reason:'实时详情描述与列表数量或顺序不一致，已保持待确认'};
  }
 }
 const detailMatchesAfter=!link.wantDetail||(
  liveKeys.length===expectedAfter.length&&
  liveKeys.every((k,i)=>Boolean(k&&k===expectedAfter[i]))&&
  detailOps.every(item=>{
   const pos=Number(item.position)-1;
   const nk=replaceImageKey(item.newKey||item.newUrl);
   return Number.isSafeInteger(pos)&&pos>=0&&pos<liveKeys.length&&nk&&liveKeys[pos]===nk;
  })
 );
 const detailMatchesBefore=!link.wantDetail||(
  expectedBefore.length>0&&liveKeys.length===expectedBefore.length&&
  liveKeys.every((k,i)=>Boolean(k&&k===expectedBefore[i]))
 );

 const skuValMap=new Map();
 for(const g of (freshPageProbe.formSpecGroups||[]).filter(g=>!g.isDefault&&cleanText(g.name)!=='默认')){
  for(const v of g.values||[])skuValMap.set(cleanText(v.id),replaceImageKey(v.imgKey||v.imgUrl));
 }
 const skuMatchesAfter=!link.wantSku||skuOps.every(item=>{
  const nk=replaceImageKey(item.newImgKey);
  return Boolean(item.specValueId&&nk&&skuValMap.get(cleanText(item.specValueId))===nk);
 });
 const skuMatchesBefore=!link.wantSku||skuOps.every(item=>{
  const ok=replaceImageKey(item.oldImgKey);
  return Boolean(item.specValueId&&ok&&skuValMap.get(cleanText(item.specValueId))===ok);
 });

 if(detailMatchesAfter&&skuMatchesAfter){
  return {
   outcome:'committed',
   verifiedDetail:(freshPageProbe.detailItems||[]).map((x,i)=>({position:i+1,url:x.url,pending:false}))
  };
 }
 if(detailMatchesBefore&&skuMatchesBefore){
  return {outcome:'not_applied',reason:'线上仍为旧图（尚未发布或生效延迟），未重复上传'};
 }
 const diffNotes=[];
 if(link.wantDetail){
  if(liveKeys.length!==expectedBefore.length){
   diffNotes.push(`详情图总数变为 ${liveKeys.length} 张（原 ${expectedBefore.length} 张）`);
  }else{
   const changedPos=[];
   for(let i=0;i<liveKeys.length;i++)if(liveKeys[i]!==expectedBefore[i])changedPos.push(i+1);
   if(changedPos.length)diffNotes.push(`详情第 ${changedPos.slice(0,5).join('、')}${changedPos.length>5?' 等':''} 张已变更`);
   else diffNotes.push('详情图仍为旧图');
  }
 }
 if(link.wantSku){
  diffNotes.push(skuMatchesAfter?'SKU 图已更新':skuMatchesBefore?'SKU 图仍为旧图':'SKU 图已变更');
 }
 const noteText=diffNotes.length?`（${diffNotes.join('；')}）`:'';
 return {outcome:'diverged',reason:`线上图片已变更${noteText}，与预期新旧图均不符，请核对后重新定位`};
}

/**
 * 定位记录条件回写（CAS）：基于复合内容+时间戳版本指纹校验，防止旧记录重定位后绕过 CAS；
 * 单次取时间写入 version / updatedAt / confirmedAt / reviewedDifferences，对齐测试库 save 契约。
 */
export function planCasDetailMapUpdate(savedRecord,verifiedDetail,expectedRecordVersion,{now=Date.now,targets}={}){
 if(!savedRecord)return {ok:false,conflict:true,reason:'缺少原定位记录'};
 const currentVersion=computeRecordVersion(savedRecord);
 if(!expectedRecordVersion||currentVersion!==expectedRecordVersion){
  return {ok:false,conflict:true,reason:'本地定位版本已变化（记录已被重新定位或调整），请核对定位，禁止重复上传'};
 }
 if(!Array.isArray(verifiedDetail)||verifiedDetail.length!==savedRecord.detail.length){
  return {ok:false,conflict:true,reason:'线上详情图总数与原定位长度不一致，禁止直接覆盖定位'};
 }
 // 自动换件只允许回写本次选中的图位；其他位置即使 URL 转码不同也保留原始记录。
 if(targets){
  const selected=new Map(targets.filter(t=>t.wantDetail).map(t=>[t.position,t.configId]));
  const original=savedRecord.detail;
  for(const [i,row] of verifiedDetail.entries()){
   const position=i+1;
   if(!row||row.position!==position||!replaceImageKey(row.url)||
     (selected.has(position)?original[i].configId!==selected.get(position):
      replaceImageKey(row.url)!==replaceImageKey(original[i].url)))
    return {ok:false,conflict:true,reason:'第 '+position+' 张不符合本次目标归属或非目标图片已变化，请重新定位'};
  }
  verifiedDetail=verifiedDetail.map((r,i)=>selected.has(i+1)?r:original[i]);
 }
 const hasManualBindings=Boolean(Array.isArray(savedRecord.manualBindings)&&savedRecord.manualBindings.length>0);
 const ts=now();
 const iso=new Date(ts).toISOString();
 // 对所有记录（含多段间隔与手工绑定）保留原 detail[i] 的 role/number/configId/manualBinding/protected 及 layoutBands，绝不因写回丢槽。
 const hasExplicitSlots=savedRecord.detail.some(r=>r&&(r.role==='v1'||r.role==='v2'||r.role==='gap'||r.role==='protected'||r.configId));
 const savedBands=layoutBandsOf(savedRecord);
 const fallbackSlots=hasExplicitSlots?null:planDetailSlots(verifiedDetail,savedRecord.start,savedBands.length?savedBands:savedRecord.counts);
 const nextDetail=savedRecord.detail.map((prev,i)=>{
  if(hasExplicitSlots){
   const row={
    ...verifiedDetail[i],
    role:prev.role,
    number:prev.number??null
   };
   if(Object.hasOwn(prev,'configId')||hasManualBindings)row.configId=prev.configId??null;
   if(Object.hasOwn(prev,'manualBinding')||hasManualBindings)row.manualBinding=prev.manualBinding??null;
   if(Object.hasOwn(prev,'protected')||hasManualBindings)row.protected=Boolean(prev.protected);
   return row;
  }
  const slot=fallbackSlots[i];
  return {...verifiedDetail[i],role:slot.role,number:slot.number};
 });
 const nextRecord={
  ...savedRecord,
  version:String(ts),
  updatedAt:iso,
  confirmedAt:iso,
  reviewedDifferences:true,
  detail:nextDetail,
  previousSnapshot:{
   version:currentVersion,
   capturedAt:iso,
   ...(Array.isArray(savedRecord.layoutBands)&&savedRecord.layoutBands.length?{layoutBands:savedRecord.layoutBands.map(b=>({...b}))}:{}),
   detail:savedRecord.detail.map(r=>({...r}))
  }
 };
 return {ok:true,conflict:false,nextRecord};
}

/**
 * 根据给定首图与分段布局，对比旧已存定位与最新线上详情图，逐张标注未变/单改/新增，并按真实未跳过配置号输出映射对照。
 */
export function classifyRelocateItems(savedRecord,liveDetailItems,start,countsOrBands,manualBindings=[],product=null,skippedConfigIds=null){
 const oldDetail=Array.isArray(savedRecord?.detail)?savedRecord.detail:[];
 const oldKeys=oldDetail.map(r=>replaceImageKey(r?.url||''));
 const oldKeySet=new Set(oldKeys.filter(Boolean));
 const oldStart=Math.max(1,Number(savedRecord?.start||1));
 const liveList=(Array.isArray(liveDetailItems)?liveDetailItems:[]).map((x,i)=>({
  position:i+1,
  url:cleanText(x?.url||''),
  key:replaceImageKey(x?.key||x?.url||''),
  pending:Boolean(x?.pending)
 }));
 let bands;
 if(isLayoutBandsInput(countsOrBands)){
  bands=normalizeLayoutBands(countsOrBands);
 }else{
  const safeCounts=[Math.max(1,Number(countsOrBands?.[0]||1)),Math.max(0,Number(countsOrBands?.[1]||0))];
  bands=bandsFromCounts(safeCounts);
 }
 const effStart=Math.max(1,Number(start||1));
 const slotSpan=bandsSpan(bands);
 const canPlan=liveList.length>0&&effStart>=1&&effStart-1+slotSpan<=liveList.length;
 const skipList=Array.isArray(skippedConfigIds)?skippedConfigIds:(Array.isArray(savedRecord?.skippedConfigIds)?savedRecord.skippedConfigIds:[]);
 const orderedActives=product
  ? orderedActiveConfigs(product,skipList)
  : [];
 const mbByPos=new Map((Array.isArray(manualBindings)?manualBindings:[]).filter(b=>b&&Number.isSafeInteger(Number(b.position))).map(b=>[Number(b.position),b]));
 let slotted=[];
 if(canPlan){
  const base=planDetailSlots(liveList,effStart,bands);
  if(Array.isArray(manualBindings)&&manualBindings.length){
   if(product){
    try{
     slotted=applyManualBindings(product,liveList,effStart,bands,skipList,manualBindings).detail;
    }catch{
     slotted=base;
    }
   }else{
    slotted=base.map((slot,i)=>{
     const mb=mbByPos.get(i+1);
     if(!mb)return slot;
     if(mb.mode==='config')return {...slot,role:'v1',number:mb.number??slot.number,configId:mb.configId||null,manualBinding:'config',protected:false};
     if(mb.mode==='protect')return {...slot,role:'protected',number:null,configId:null,manualBinding:'protect',protected:true};
     return {...slot,role:'original',number:null,configId:null,manualBinding:'unassigned',protected:false};
    });
   }
  }else{
   slotted=base;
  }
 }else{
  slotted=liveList.map((x,i)=>({...x,position:i+1,role:'original',number:null}));
 }
 const activeById=new Map(orderedActives.map(c=>[c.id,c]));
 const oldPosByConfigId=new Map();
 const oldPosByNumber=new Map();
 oldDetail.forEach((r,i)=>{
  if(r?.configId)oldPosByConfigId.set(r.configId,i+1);
  if(Number.isSafeInteger(r?.number)&&r.number>0)oldPosByNumber.set(r.number,i+1);
 });
 const shift=effStart-oldStart;
 const items=liveList.map((item,i)=>{
  const pos=i+1;
  const slot=slotted[i]||{role:'original',number:null};
  const role=slot.role||'original';
  const mbObj=mbByPos.get(pos)||null;
  const isManualCfg=mbObj?.mode==='config'||slot.manualBinding==='config'||slot.manualBinding?.mode==='config';
  const cfgObj=slot.configId?activeById.get(slot.configId):(slot.number?orderedActives[slot.number-1]:null);
  const oldAlignedIdx=i-shift;
  const oldAlignedKey=oldAlignedIdx>=0&&oldAlignedIdx<oldKeys.length?oldKeys[oldAlignedIdx]:'';
  const sameIdxKey=i<oldKeys.length?oldKeys[i]:'';
  let status='unchanged';
  if(role==='v1'||role==='v2'||isManualCfg){
   const prevPos=cfgObj&&oldPosByConfigId.has(cfgObj.id)
    ? oldPosByConfigId.get(cfgObj.id)
    : (slot.number&&oldPosByNumber.has(slot.number)?oldPosByNumber.get(slot.number):oldAlignedIdx+1);
   const prevKey=prevPos>=1&&prevPos<=oldKeys.length?oldKeys[prevPos-1]:'';
   if(item.key&&prevKey&&item.key===prevKey)status='unchanged';
   else if(item.key)status='changed';
  }else{
   const matchesOld=Boolean(item.key&&((oldAlignedKey&&item.key===oldAlignedKey)||(sameIdxKey&&item.key===sameIdxKey)));
   if(!matchesOld&&item.key){
    status=oldKeySet.has(item.key)?'unchanged':'inserted';
   }
  }
  const prevPosForSlot=cfgObj&&oldPosByConfigId.has(cfgObj.id)
   ? oldPosByConfigId.get(cfgObj.id)
   : (slot.number&&oldPosByNumber.has(slot.number)?oldPosByNumber.get(slot.number):null);
  const shifted=Boolean(prevPosForSlot&&prevPosForSlot!==pos);
  const verIdx=cfgObj&&product?Math.max(0,product.versions.indexOf(versionOf(cfgObj))):0;
  return {
   position:pos,
   url:item.url,
   key:item.key,
   pending:item.pending,
   role,
   segIndex:verIdx,
   versionLabel:cfgObj?versionOf(cfgObj):'',
   number:slot.number??null,
   configId:cfgObj?.id||slot.configId||'',
   configName:cfgObj?.shortName||cfgObj?.name||(slot.number?`配置${slot.number}`:''),
   configShortTag:cfgObj?.name||(slot.number?`配置${slot.number}`:''),
   manualBinding:mbObj,
   status,
   shifted,
   oldPosition:prevPosForSlot
  };
 });
 const mappings=items.filter(x=>x.role==='v1'||x.role==='v2'||x.manualBinding?.mode==='config');
 const changedPositions=items.filter(x=>x.status==='changed').map(x=>x.position);
 const insertedPositions=items.filter(x=>x.status==='inserted').map(x=>x.position);
 return {
  canPlan,
  layoutBands:bands,
  slotSpan,
  maxStart:Math.max(1,liveList.length-slotSpan+1),
  items,
  mappings,
  changedPositions,
  insertedPositions
 };
}

/**
 * 异常行「一键重新定位」智能差异分析与首图推算（纯函数）：
 * - 支持任意 1/2/3/4+ 版与多间隔 layoutBands，自动比对总张数变化、全部头/间隔/尾锚点与未变配置图滑窗，精准推算 recommended start；
 * - 若旧定位含手工绑定（manualBindings），按图片指纹安全重映射，失配或冲突绝不沿用旧位置号。
 */
export function analyzeRelocateDrift(savedRecord,liveDetailItems,product=null){
 savedRecord=restoreSlotOwners(savedRecord);
 const oldDetail=Array.isArray(savedRecord?.detail)?savedRecord.detail:[];
 const oldKeys=oldDetail.map(r=>replaceImageKey(r?.url||''));
 const liveList=(Array.isArray(liveDetailItems)?liveDetailItems:[]).map((x,i)=>({
  position:i+1,
  url:cleanText(x?.url||''),
  key:replaceImageKey(x?.key||x?.url||''),
  pending:Boolean(x?.pending)
 }));
 const newKeys=liveList.map(x=>x.key);
 const oldCount=oldDetail.length;
 const newCount=liveList.length;
 const countDelta=newCount-oldCount;
 const oldStart=Math.max(1,Number(savedRecord?.start||1));
 let baseBands=layoutBandsOf(savedRecord);
 if(!baseBands.length&&product){
  baseBands=defaultLayoutBands(product,savedRecord?.skippedConfigIds||[]);
 }
 if(!baseBands.length){
  baseBands=bandsFromCounts([Math.max(1,Number(product?.counts?.[0]||1)),Math.max(0,Number(product?.counts?.[1]||0))]);
 }
 const totalConfigs=bandsTotal(baseBands);
 const baseCounts=[totalConfigs,0];
 const slotSpan=bandsSpan(baseBands);
 const maxStart=Math.max(1,newCount-slotSpan+1);

 // 从 layoutBands 提取全部配置槽位相对偏移与全部版间间隔相对偏移（兼容多段多间隔与 0 间隔）
 const configOffsets=[];
 const gapOffsets=[];
 let rel=0;
 for(let bIdx=0;bIdx<baseBands.length;bIdx++){
  const band=baseBands[bIdx];
  for(let k=0;k<band.count;k++){configOffsets.push(rel);rel++;}
  if(bIdx<baseBands.length-1){
   for(let g=0;g<band.gapAfter;g++){gapOffsets.push(rel);rel++;}
  }
 }

 // 1. 检查同总数且全部非配置图锚点（头图/全部间隔图/尾图）100% 吻合
 let headTailAllExact=oldCount>0&&oldCount===newCount&&oldStart<=maxStart;
 if(headTailAllExact){
  for(let i=0;i<oldCount;i++){
   const r=oldDetail[i];
   if(r?.role==='v1'||r?.role==='v2')continue;
   if(!oldKeys[i]||!newKeys[i]||oldKeys[i]!==newKeys[i]){
    headTailAllExact=false;
    break;
   }
  }
 }

 let suggestedStart=Math.min(Math.max(1,oldStart),maxStart);
 let anchorMatchKind=headTailAllExact?'head_tail_exact':'anchor_window';
 if(!headTailAllExact&&newCount>=slotSpan&&oldCount>0){
  let bestStart=suggestedStart;
  let bestScore=-1;
  const oldTailStart=oldStart-1+slotSpan;
  const headWeights=[12,6,4,2];
  const tailWeights=[10,5,3,2];
  for(let cand=1;cand<=maxStart;cand++){
   let score=0;
   // 头图紧邻锚点匹配
   for(let d=1;d<=headWeights.length;d++){
    const oi=oldStart-1-d;
    const ni=cand-1-d;
    if(oi>=0&&ni>=0&&oldKeys[oi]&&oldKeys[oi]===newKeys[ni])score+=headWeights[d-1];
   }
   // 全部版间间隔固定图锚点匹配（支持 1/2/3+ 个间隔锚点）
   for(const gOff of gapOffsets){
    const oi=oldStart-1+gOff;
    const ni=cand-1+gOff;
    if(oi>=0&&oi<oldKeys.length&&ni>=0&&ni<newKeys.length&&oldKeys[oi]&&oldKeys[oi]===newKeys[ni])score+=10;
   }
   // 尾图紧邻锚点匹配
   for(let d=0;d<tailWeights.length;d++){
    const oi=oldTailStart+d;
    const ni=cand-1+slotSpan+d;
    if(oi<oldKeys.length&&ni<newKeys.length&&oldKeys[oi]&&oldKeys[oi]===newKeys[ni])score+=tailWeights[d];
   }
   // 配置槽位内未变配置图指纹匹配
   for(const cOff of configOffsets){
    const oi=oldStart-1+cOff;
    const ni=cand-1+cOff;
    if(oi>=0&&oi<oldKeys.length&&ni>=0&&ni<newKeys.length&&oldKeys[oi]&&oldKeys[oi]===newKeys[ni])score+=4;
   }
   const better=score>bestScore||(score===bestScore&&Math.abs(cand-oldStart)<Math.abs(bestStart-oldStart));
   if(better){bestScore=score;bestStart=cand;}
  }
  suggestedStart=bestStart;
  if(bestScore<=0)anchorMatchKind='fallback';
 }

 // 普通图位也须按图键追踪，头尾锚点只能建议首图，不能证明归属。
 const oldManual=savedRecord?.manualBindings||[],skips=savedRecord?.skippedConfigIds||[];
 const basis=product||{configs:[...new Set(oldDetail.map(r=>r.configId).filter(Boolean).concat(skips))].map(id=>({id}))};
 const traced=retainedCaptureBindings(basis,savedRecord,liveList,skips,suggestedStart);
 const remappedManualBindings=traced.bindings;
 const unmatchedManualBindings=traced.unmatched.filter(b=>oldManual.some(m=>m.position===b.oldPosition));
 const unmatchedSlots=traced.unmatched.filter(b=>!unmatchedManualBindings.includes(b));

 const classified=classifyRelocateItems(savedRecord,liveList,suggestedStart,baseBands,remappedManualBindings,product,savedRecord?.skippedConfigIds||[]);
 const fmtPos=arr=>arr.length<=4?arr.map(n=>`#${n}`).join('、'):`${arr.slice(0,4).map(n=>`#${n}`).join('、')} 等 ${arr.length} 张`;
 const summaryParts=[];
 if(countDelta===0){
  summaryParts.push(`总张数未变（${newCount} 张）`);
 }else{
  summaryParts.push(`总张数已变更（原 ${oldCount} 张 → 现 ${newCount} 张，${countDelta>0?`增加 ${countDelta} 张`:`减少 ${Math.abs(countDelta)} 张`}）`);
 }
 if(headTailAllExact){
  const moved=classified.mappings.filter(row=>row.shifted).length;
  summaryParts.push('头尾原图全部吻合（含间隔图）');
  if(classified.changedPositions.length)summaryParts.push(`配置图素材变化 ${classified.changedPositions.length} 张`);
  else if(!unmatchedSlots.length&&!unmatchedManualBindings.length)summaryParts.push('配置图素材一致');
  if(moved)summaryParts.push(`配置图移位 ${moved} 张，请核对图序`);
 }else{
  if(classified.insertedPositions.length)summaryParts.push(`发现疑似新增图 ${fmtPos(classified.insertedPositions)}`);
  if(classified.changedPositions.length)summaryParts.push(`配置区变动 ${fmtPos(classified.changedPositions)}`);
 }
 if(unmatchedSlots.length)summaryParts.push('原配置图有 '+unmatchedSlots.length+' 张无法唯一匹配，请核对归属（'+unmatchedSlots[0].reason+'）');
 summaryParts.push(suggestedStart===oldStart
  ? `建议保持首图 #${suggestedStart}`
  : `已按头尾原图自动推荐新首图 #${suggestedStart}（原 #${oldStart}）`);

 return {
  oldCount,
  newCount,
  countDelta,
  oldStart,
  suggestedStart,
  counts:baseCounts,
  layoutBands:baseBands,
  anchorMatchKind,
  headTailAllExact,
  remappedManualBindings,
  unmatchedManualBindings,unmatchedSlots,
  ...classified,
  summaryText:summaryParts.join('；')
 };
}

// 登录、错店等全局异常应停队，单品数据异常则保留给人工处理。
export function shiftSessionIssue(capture,product){
 return capture?.errorCode==='NOT_LOGGED_IN'||capture?.wrongShop||capture?.reason==='wrong-shop'||
  capture?.needsLogin||capture?.session||[capture?.shop,capture?.detected?.shop].some(name=>name&&name!==product.shop);
}

// 自动更新只接受完整原始采集。先按旧布局找位，再用正式保存规则重放新布局。
export function automaticShiftDraft(product,savedRecord,capture){
 const skips=savedRecord.skippedConfigIds||[];
 if(!capture||capture.schema!=='doudian.detail-map.v1'||capture.error||capture.errorCode||capture.pending||capture.cancelled||capture.simulated||
    capture.manual||capture.wrongShop||capture.skuImageSwitchConflict||capture.loaded!==capture.detail?.length||
    savedRecord.simulated||savedRecord.pending||savedRecord.loaded!==savedRecord.detail.length)
  throw Error('采集不完整或来源冲突，请人工核对');
 const raw=validateMap(product,{...capture,skippedConfigIds:skips},savedRecord,true,true);
 if(raw.associationConflict||raw.differences.length||bindingDiff(product,savedRecord).issues.length||
    capture.detail.some(r=>r.sourceConflict||r.key&&replaceImageKey(r.key)!==replaceImageKey(r.url)))
  throw Error('配置、规格或图序存在差异，请人工核对');
 const shift=inspectDetailShift(product,savedRecord,capture,skips);
 if(!shift.pure){
  if(shift.stationary&&
     savedRecord.detail.length===capture.detail.length&&
     savedRecord.detail.every((r,i)=>replaceImageKey(r.url)===replaceImageKey(capture.detail[i].url)))return null;
  throw Error(shift.summary);
 }
 const draft=buildRelocatedRecordDraft({product,savedRecord,liveSnapshot:{fullCapture:capture},start:shift.start,
  layoutBands:shift.bands,manualBindings:shift.bindings,skippedConfigIds:skips});
 // 自动采集不能冒充手动确认，来源由 auto_realign 单独记录。
 draft.reviewedDifferences=false;
 const normalized=validateMap(product,draft,savedRecord);
 if(normalized.differences.length||!inspectDetailShift(product,savedRecord,capture,skips,normalized).pure)
  throw Error('新图位与旧归属不符，请人工核对');
 return {draft:normalized,shift};
}

/**
 * 构造重新定位后的待保存记录草稿（保存不区分版本：counts 恒为 [N, 0]、统一 role: 'v1' 并写 configId 与纯几何 layoutBands）。
 */
export function buildRelocatedRecordDraft({savedRecord,product,liveSnapshot,start,counts,layoutBands=null,skippedConfigIds=[],manualBindings=null,now=Date.now}){
 const ts=now();
 const iso=new Date(ts).toISOString();
 const full=liveSnapshot?.fullCapture||null;
 const rawDetail=Array.isArray(full?.detail)&&full.detail.length
  ? full.detail
  : (Array.isArray(liveSnapshot?.liveDetailItems)?liveSnapshot.liveDetailItems:[]);
 if(!rawDetail.length)throw Error('缺少最新线上详情图列表，无法保存新定位');
 const cleanDetail=rawDetail.map((x,i)=>({
  position:i+1,
  url:cleanText(x?.url||''),
  pending:Boolean(x?.pending)
 }));
 const nextStart=Math.max(1,Number(start||1));
 const baseRecord=savedRecord||{};
 const nextSkipped=[...(Array.isArray(skippedConfigIds)?skippedConfigIds:[])];
 let bands;
 if(Array.isArray(layoutBands)&&layoutBands.length){
  bands=normalizeLayoutBands(layoutBands);
 }else if(Array.isArray(counts)&&counts.length===2&&Number.isSafeInteger(Number(counts[0]))&&Number(counts[0])>0){
  const derived=layoutBandsOf(baseRecord);
  const c0=Math.max(1,Number(counts[0]||1)),c1=Math.max(0,Number(counts[1]||0));
  if(c1===0&&derived.length>1&&bandsTotal(derived)===c0)bands=derived;
  else bands=bandsFromCounts([c0,c1]);
 }else{
  bands=layoutBandsOf(baseRecord);
 }
 if(!bands.length&&product)bands=defaultLayoutBands(product,nextSkipped);
 if(!bands.length)bands=[{count:1,gapAfter:0}];
 let nextCounts=[bandsTotal(bands),0];
 // 直接构造草稿也沿用唯一图键；界面传入的已审核绑定（包括明确清空）优先。
 if(manualBindings==null&&product&&savedRecord)
  manualBindings=retainedCaptureBindings(product,savedRecord,cleanDetail,nextSkipped,nextStart).bindings;
 const cleanManualBindings=(Array.isArray(manualBindings)?manualBindings:[]).map(b=>({
  position:Number(b.position),
  mode:b.mode,
  ...(b.configId?{configId:b.configId}:{}),
  ...(Number.isSafeInteger(b.number)?{number:b.number}:{})
 }));
 const ordered=product
  ? orderedActiveConfigs(product,nextSkipped)
  : [];
 // 按正式槽位规则生成带 role/number/configId/manualBinding/protected 的 detail，确保严格通过 detail-map-model.js:validate() 校验。
 let slottedDetail;
 let finalManualBindings=cleanManualBindings;
 if(cleanManualBindings.length&&product){
  const applied=applyManualBindings(product,cleanDetail,nextStart,bands,nextSkipped,cleanManualBindings);
  slottedDetail=applied.detail.map((slot,i)=>({...cleanDetail[i],...slot}));
  finalManualBindings=applied.manualBindings;
  const mappedCnt=slottedDetail.filter(x=>x.configId).length;
  if(mappedCnt>0)nextCounts=[mappedCnt,0];
 }else{
  const planned=planDetailSlots(cleanDetail,nextStart,bands);
  slottedDetail=planned.map((slot,i)=>({
   ...cleanDetail[i],
   ...slot,
   configId:slot.number!==null?(ordered[slot.number-1]?.id??null):null
  }));
 }
 const baseProductId=cleanText(full?.productId||baseRecord.productId||baseRecord.doudianProductId||product?.doudianProductId||'');
 const baseSpu=cleanText(full?.spu??baseRecord.spu??product?.spu??'');
 const baseShop=cleanText(full?.shop||baseRecord.shop||product?.shop||'');
 const detected=full?.detected
  ? {...full.detected}
  : (baseRecord.detected
     ? {...baseRecord.detected}
     : {productId:baseProductId,shop:baseShop,spu:baseSpu});
 return {
  ...baseRecord,
  schema:'doudian.detail-map.v1',
  shopId:cleanText(baseRecord.shopId||product?.shopId||''),
  shop:baseShop,
  workbenchProductId:cleanText(baseRecord.workbenchProductId||product?.workbenchProductId||''),
  productId:baseProductId,
  doudianProductId:baseProductId,
  spu:baseSpu,
  actualSpu:cleanText(full?.actualSpu??baseRecord.actualSpu??baseSpu),
  detected,
  source:cleanText(full?.source||baseRecord.source||'表单'),
  skus:Array.isArray(full?.skus)?structuredClone(full.skus):(Array.isArray(baseRecord.skus)?structuredClone(baseRecord.skus):[]),
  specs:Array.isArray(full?.specs)?structuredClone(full.specs):(Array.isArray(baseRecord.specs)?structuredClone(baseRecord.specs):[]),
  shared:Array.isArray(full?.shared)?structuredClone(full.shared):(Array.isArray(baseRecord.shared)?structuredClone(baseRecord.shared):[]),
  warnings:Array.isArray(full?.warnings)?[...full.warnings]:[],
  loaded:slottedDetail.length,
  pending:false,
  start:nextStart,
  counts:nextCounts,
  layoutBands:bands,
  skippedConfigIds:nextSkipped,
  manualBindings:finalManualBindings,
  detail:slottedDetail,
  version:String(ts),
  updatedAt:iso,
  confirmedAt:iso,
  reviewedDifferences:true,
  ...(savedRecord?.detail?.length?{
   previousSnapshot:{
    version:computeRecordVersion(savedRecord),
    capturedAt:iso,
    start:savedRecord.start,
    counts:Array.isArray(savedRecord.counts)?[...savedRecord.counts]:undefined,
    ...(Array.isArray(savedRecord.layoutBands)&&savedRecord.layoutBands.length?{layoutBands:savedRecord.layoutBands.map(b=>({...b}))}:{}),
    detail:savedRecord.detail.map(r=>({...r}))
   }
  }:{})
 };
}

/**
 * 判定抖店当前详情图相对本地定位记录的漂移类型（纯函数，fail-closed）：
 * - 总张数不同、任一项缺有效 url/key 或存在 sourceConflict、或任意非配置锚点（头图/一二版间隔图/跳过项/尾图，即 role !== 'v1' && role !== 'v2'）变化：
 *   返回 shifted_or_count_changed（canInPlaceRefresh: false），禁止一键刷新；
 * - 逐项完全一致：返回 exact（canInPlaceRefresh: false）；
 * - 仅配置槽位（role === 'v1' || role === 'v2'）发生原地替换：
 *   返回 in_place_config_only（canInPlaceRefresh: true），附变动槽位明细与大白话说明。
 */
export function classifyDetailBaselineDrift(savedRecord,liveDetailItems,targetPositions=[]){
 const savedDetail=savedRecord?.detail;
 if(!Array.isArray(savedDetail)||!savedDetail.length){
  return {kind:'shifted_or_count_changed',canInPlaceRefresh:false,changedAnchorPositions:[],reason:'本地定位记录缺失或详情图为空，请去「详情图定位」重新采集定位'};
 }
 if(!Array.isArray(liveDetailItems)||!liveDetailItems.length){
  return {kind:'shifted_or_count_changed',canInPlaceRefresh:false,changedAnchorPositions:[],reason:'抖店当前详情图列表缺失或为空，请去「详情图定位」重新采集定位'};
 }
 if(liveDetailItems.length!==savedDetail.length){
  return {
   kind:'shifted_or_count_changed',
   canInPlaceRefresh:false,
   changedAnchorPositions:[],
   reason:`详情图总数已变更（原 ${savedDetail.length} 张，现 ${liveDetailItems.length} 张），已拦截；请去「详情图定位」重新定位`
  };
 }
 const hasManualBindings=Boolean(Array.isArray(savedRecord?.manualBindings)&&savedRecord.manualBindings.length>0);
 let canonicalSlots;
 if(hasManualBindings){
  canonicalSlots=savedDetail.map((row,i)=>({
   position:i+1,
   role:row?.protected||row?.role==='protected'?'protected':(row?.role||'original'),
   number:row?.number??null,
   configId:row?.configId??null,
   protected:Boolean(row?.protected||row?.role==='protected')
  }));
 }else{
  try{
   const savedBands=layoutBandsOf(savedRecord);
   canonicalSlots=planDetailSlots(savedDetail,savedRecord.start,savedBands.length?savedBands:savedRecord.counts);
  }catch(e){
   return {
    kind:'shifted_or_count_changed',
    canInPlaceRefresh:false,
    changedAnchorPositions:[],
    reason:'本地定位槽位结构异常（'+(e?.message||String(e))+'），请去「详情图定位」重新采集定位'
   };
  }
  const sameSlotKind=(a,b)=>!a||a===b||((a==='v1'||a==='v2')&&(b==='v1'||b==='v2'));
  if(!canonicalSlots.every((slot,i)=>sameSlotKind(savedDetail[i]?.role,slot.role))){
   return {
    kind:'shifted_or_count_changed',
    canInPlaceRefresh:false,
    changedAnchorPositions:[],
    reason:'本地定位槽位角色与起止配置不一致，请去「详情图定位」重新采集定位'
   };
  }
 }

 const targetPosSet=new Set((targetPositions||[]).map(Number).filter(n=>Number.isSafeInteger(n)&&n>0));
 const savedKeyPositions=new Map();
 const liveKeyCount=new Map();
 const changedAnchorPositions=[];
 const changedAnchorLabels=[];
 const changedConfigSlots=[];

 for(let i=0;i<savedDetail.length;i++){
  const live=liveDetailItems[i];
  const position=i+1;
  if(!live||typeof live!=='object'||live.sourceConflict===true){
   return {
    kind:'shifted_or_count_changed',
    canInPlaceRefresh:false,
    changedAnchorPositions:[],
    reason:`详情图第 ${position} 张信息不完整，无法自动同步，请去「详情图定位」重新采集`
   };
  }
  const liveUrl=cleanText(live.url);
  let validLiveUrl='';
  try{validLiveUrl=imageUrl(liveUrl);}catch{validLiveUrl='';}
  const liveUrlKey=replaceImageKey(validLiveUrl);
  const hasExplicitKey=Object.hasOwn(live,'key');
  const liveKey=hasExplicitKey?replaceImageKey(live.key):liveUrlKey;
  if(!validLiveUrl||!liveUrlKey||!liveKey||(hasExplicitKey&&liveKey!==liveUrlKey)){
   return {
    kind:'shifted_or_count_changed',
    canInPlaceRefresh:false,
    changedAnchorPositions:[],
    reason:`详情图第 ${position} 张图片地址缺失，无法自动同步，请去「详情图定位」重新采集`
   };
  }
  const savedKey=replaceImageKey(savedDetail[i]?.url);
  if(!savedKey){
   return {
    kind:'shifted_or_count_changed',
    canInPlaceRefresh:false,
    changedAnchorPositions:[],
    reason:`本地定位第 ${position} 张图片地址无效，请去「详情图定位」重新采集定位`
   };
  }
  if(!savedKeyPositions.has(savedKey))savedKeyPositions.set(savedKey,new Set());
  savedKeyPositions.get(savedKey).add(position);
  liveKeyCount.set(liveKey,(liveKeyCount.get(liveKey)||0)+1);
  if(savedKey===liveKey)continue;

  const slot=canonicalSlots[i];
  const role=slot.role;
  const isAnchor=slot.protected||(role!=='v1'&&role!=='v2')||(hasManualBindings&&!slot.configId);
  if(isAnchor){
   changedAnchorPositions.push(position);
   const anchorName=slot.protected||role==='protected'?'固定保护图':role==='gap'?'版间间隔图':(savedRecord.start>0&&position<savedRecord.start?'头图':'非配置/尾图');
   changedAnchorLabels.push(`第 ${position} 张（${anchorName}）`);
  }else{
   changedConfigSlots.push({
    position,
    number:slot.number,
    role,
    isTarget:targetPosSet.has(position),
    savedKey,
    liveKey
   });
  }
 }

 if(changedAnchorPositions.length>0){
  const shown=changedAnchorLabels.slice(0,5).join('、')+(changedAnchorLabels.length>5?` 等 ${changedAnchorLabels.length} 张`:'');
  return {
   kind:'shifted_or_count_changed',
   canInPlaceRefresh:false,
   changedAnchorPositions,
   reason:`非配置图位置已变更（${shown}），已拦截；请去「详情图定位」重新定位`
  };
 }

 if(changedConfigSlots.length===0){
  return {kind:'exact',canInPlaceRefresh:false};
 }

 const publicChangedSlots=changedConfigSlots.map(({position,number,role,isTarget})=>({position,number,role,isTarget}));
 const targetSlotsChanged=publicChangedSlots.filter(s=>s.isTarget);
 const nonTargetSlotsChanged=publicChangedSlots.filter(s=>!s.isTarget);
 const fmt=list=>{
  const items=list.slice(0,6).map(s=>`第 ${s.position} 张（配置 ${s.number}）`);
  return items.join('、')+(list.length>6?` 等 ${list.length} 张`:'');
 };

 // 硬拦 a：跨槽复用或互换顺序（变动槽位的新图 key 在原定位其他槽位出现过）
 const reusedSlots=changedConfigSlots.filter(s=>{
  const prevPositions=savedKeyPositions.get(s.liveKey);
  if(!prevPositions)return false;
  for(const pos of prevPositions)if(pos!==s.position)return true;
  return false;
 });
 if(reusedSlots.length>0){
  const posList=reusedSlots.slice(0,6).map(s=>`第 ${s.position} 张`).join('、')+(reusedSlots.length>6?` 等 ${reusedSlots.length} 张`:'');
  return {
   kind:'shifted_or_count_changed',
   canInPlaceRefresh:false,
   changedAnchorPositions:[],
   changedConfigSlots:publicChangedSlots,
   targetSlotsChanged,
   nonTargetSlotsChanged,
   reason:`检测到配置图跨位置调序或复用旧图（${posList}），为防错位已拦截，请去「详情图定位」重新定位`
  };
 }

 // 硬拦 b：重复素材键（变动槽位的新图 key 在当前抖店详情图中出现次数 > 1）
 const dupSlots=changedConfigSlots.filter(s=>(liveKeyCount.get(s.liveKey)||0)>1);
 if(dupSlots.length>0){
  const posNums=dupSlots.slice(0,6).map(s=>String(s.position)).join('、')+(dupSlots.length>6?` 等 ${dupSlots.length}`:'');
  return {
   kind:'shifted_or_count_changed',
   canInPlaceRefresh:false,
   changedAnchorPositions:[],
   changedConfigSlots:publicChangedSlots,
   targetSlotsChanged,
   nonTargetSlotsChanged,
   reason:`检测到详情图第 ${posNums} 张与其他位置重复，无法安全同步，请去「详情图定位」重新定位`
  };
 }

 // 硬拦 c：非目标配置漂移（当传入 targetPositions 非空且存在非本次目标的配置图变动）
 if(targetPosSet.size>0&&nonTargetSlotsChanged.length>0){
  return {
   kind:'shifted_or_count_changed',
   canInPlaceRefresh:false,
   changedAnchorPositions:[],
   changedConfigSlots:publicChangedSlots,
   targetSlotsChanged,
   nonTargetSlotsChanged,
   reason:`检测到非本次替换目标的配置图（${fmt(nonTargetSlotsChanged)}）已变动，为防错位已拦截，请去「详情图定位」重新定位`
  };
 }

 // 硬拦 d：多处配置图同时变动（无法确认未发生重排）
 if(changedConfigSlots.length>1){
  return {
   kind:'shifted_or_count_changed',
   canInPlaceRefresh:false,
   changedAnchorPositions:[],
   changedConfigSlots:publicChangedSlots,
   targetSlotsChanged,
   nonTargetSlotsChanged,
   reason:`检测到多张配置图同时变动（${fmt(publicChangedSlots)}），无法确认未发生重排，请去「详情图定位」重新定位`
  };
 }

 let summary=`检测到配置图有手动修改（${fmt(publicChangedSlots)}），总张数（${savedDetail.length} 张）与头尾顺序未变，可点下方按钮同步后继续`;
 if(targetSlotsChanged.length>0){
  summary+=`；其中 ${fmt(targetSlotsChanged)} 在本次替换范围内，继续后将更新为工作台最新图`;
 }
 return {
  kind:'in_place_config_only',
  canInPlaceRefresh:true,
  changedConfigSlots:publicChangedSlots,
  targetSlotsChanged,
  nonTargetSlotsChanged,
  summary
 };
}

export const EXCEPTION_CATEGORIES=Object.freeze([
 Object.freeze({
  code:'unmapped',
  label:'未定位',
  tone:'warn',
  actionHint:'去「详情图定位」补全定位，或直接导出图片人工替换'
 }),
 Object.freeze({
  code:'position_changed',
  label:'定位/图序已变',
  tone:'warn',
  actionHint:'单张修改可同步继续；增删图或调序请去「详情图定位」重新定位，或导出人工替换'
 }),
 Object.freeze({
  code:'manual_only',
  label:'需人工换图',
  tone:'warn',
  actionHint:'受多规格共用图、高级装修、活动锁图或图数上限等限制，建议直接导出图片人工替换'
 }),
 Object.freeze({
  code:'data_invalid',
  label:'工作台数据待处理',
  tone:'warn',
  actionHint:'回工作台保存草稿或补齐配置/SKUID 后再重跑，也可直接导出图片人工替换'
 }),
 Object.freeze({
  code:'session_or_page',
  label:'登录/页面异常',
  tone:'danger',
  actionHint:'请确认抖店登录、关闭页面未保存改动或稍后点击「重试」'
 }),
 Object.freeze({
  code:'publish_pending',
  label:'审核/待确认',
  tone:'info',
  actionHint:'请点击「核验发布状态（不重传）」确认线上结果，避免重复上传'
 })
]);

const EXCEPTION_CATEGORY_BY_CODE=new Map(EXCEPTION_CATEGORIES.map(c=>[c.code,c]));
const PUBLISH_PENDING_STATES=new Set([
 LINK_STATES.unknownOutcome,
 LINK_STATES.underReview,
 LINK_STATES.rejected,
 LINK_STATES.reconcileOnly
]);
const EXCEPTION_LINK_STATES=new Set([
 LINK_STATES.blocked,
 LINK_STATES.failed,
 LINK_STATES.rejected,
 LINK_STATES.partialKinds,
 LINK_STATES.underReview,
 LINK_STATES.unknownOutcome,
 LINK_STATES.reconcileOnly
]);
const PUBLISH_PENDING_RE=/审核中|审核驳回|审核状态|待确认发布/;
const UNMAPPED_RE=/尚未完成详情图定位|未完成详情图定位|未定位|定位记录为模拟数据/;
const DATA_INVALID_CORE_RE=/SKUID|没有可见配件|空白图|排版内容超出|不合格|未匹配到|不在当前链接|未勾选|未找到该链接|配置已变化|关联数据已变化|实时状态快照|工作台配置/;
const PAGE_DIRTY_DRAFT_RE=/(?:编辑页|页面)[^\n]*未保存(?:草稿|改动|修改)/;
const SESSION_OR_PAGE_RE=/未登录|登录|安全验证|店铺不符|编辑页打开时已有|编辑页存在未保存|页面详情描述存在未保存|表单校验|尚未稳定|尚未就绪|不可读|超时|连接异常|断开|换图后|换图终审|换图校验|保存本地防重|中止|窗口已关闭|未保存改动|未保存修改/;
const MANUAL_ONLY_RE=/多规格共用|SKU 引用数|带图规格组|高级装修|纯图片格式|非纯图片|复杂|活动锁定|活动\/平台锁定|禁用锁定|禁用状态|上传控件|已满|50 张|均属于已跳过|已跳过|视图歧义|非普通详情图|详情图列表视图|普通详情图列表/;
const POSITION_CHANGED_RE=/总张数|总数已变更|非配置图位置|跨位置|调序|复用旧图|与其他位置重复|多张配置图|配置图有手动修改|槽位|翻新|图序|SPU 不符|商品 ID 不符|商品 ID 与目标链不符|缺少工作台预期 SKU|未唯一找到 SKU|定位不一致|重新定位|主备链|内部链接键|已变化|定位记录缺少|详情图第[^\n]*不一致/;

function exceptionCategoryOf(code){
 const cat=EXCEPTION_CATEGORY_BY_CODE.get(code);
 return cat?{code:cat.code,label:cat.label,tone:cat.tone,actionHint:cat.actionHint}:null;
}

function isDataInvalidReasons(reasons){
 return reasons.some(r=>DATA_INVALID_CORE_RE.test(r)||(/草稿/.test(r)&&!PAGE_DIRTY_DRAFT_RE.test(r)));
}

/**
 * 按处理方式把异常链接归入 6 大业务分类；正常流转中及无变动跳过项的已发布链接返回 null。
 */
export function classifyLinkException(link){
 if(!link||typeof link!=='object')return null;
 const status=cleanText(link.status);
 if(status===LINK_STATES.committed){
  return collectManualExportTargets({links:[link]},{linkIndex:0}).totalLinks>0
   ? exceptionCategoryOf('manual_only')
   : null;
 }
 if(!EXCEPTION_LINK_STATES.has(status))return null;

 const reasons=[...(Array.isArray(link.blockers)?link.blockers:[]),...(Array.isArray(link.warnings)?link.warnings:[])]
  .map(cleanText)
  .filter(Boolean);
 const text=reasons.join('\n');

 if(PUBLISH_PENDING_STATES.has(status)||PUBLISH_PENDING_RE.test(text)){
  return exceptionCategoryOf('publish_pending');
 }
 const dataInvalid=isDataInvalidReasons(reasons);
 const unmappedFallback=status===LINK_STATES.blocked
  &&!cleanText(link.doudianProductId)
  &&!dataInvalid
  &&!SESSION_OR_PAGE_RE.test(text)
  &&!MANUAL_ONLY_RE.test(text)
  &&!link.inPlaceRefreshCandidate
  &&!POSITION_CHANGED_RE.test(text);
 if(UNMAPPED_RE.test(text)||unmappedFallback){
  return exceptionCategoryOf('unmapped');
 }
 // 定位归属异常应引导重绑，避免被“配置已变化”或“已跳过”归为普通数据异常。
 if(/请先重新定位|请重新定位|图位归属|请手工重新定位/.test(text))return exceptionCategoryOf('position_changed');
 if(dataInvalid){
  return exceptionCategoryOf('data_invalid');
 }
 if(SESSION_OR_PAGE_RE.test(text)){
  return exceptionCategoryOf('session_or_page');
 }
 if(status===LINK_STATES.partialKinds||MANUAL_ONLY_RE.test(text)){
  return exceptionCategoryOf('manual_only');
 }
 if(link.inPlaceRefreshCandidate||POSITION_CHANGED_RE.test(text)){
  return exceptionCategoryOf('position_changed');
 }
 return status===LINK_STATES.failed
  ? exceptionCategoryOf('session_or_page')
  : exceptionCategoryOf('manual_only');
}

/**
 * 汇总任务队列内全部异常链接的分类计数与索引映射（仅保留有数据的分类，按固定优先级排序）。
 */
export function summarizeLinkExceptions(job){
 const links=Array.isArray(job?.links)?job.links:[];
 const byLinkIndex=new Map();
 const grouped=new Map();
 for(let i=0;i<links.length;i++){
  const ex=classifyLinkException(links[i]);
  if(!ex)continue;
  byLinkIndex.set(i,ex);
  if(!grouped.has(ex.code))grouped.set(ex.code,[]);
  grouped.get(ex.code).push(i);
 }
 const categories=[];
 for(const cat of EXCEPTION_CATEGORIES){
  const linkIndices=grouped.get(cat.code);
  if(!linkIndices?.length)continue;
  categories.push({
   code:cat.code,
   label:cat.label,
   tone:cat.tone,
   actionHint:cat.actionHint,
   count:linkIndices.length,
   linkIndices
  });
 }
 return {
  totalExceptions:byLinkIndex.size,
  byLinkIndex,
  categories
 };
}

const PERSISTENT_LOCKED_LINK_STATES=new Set([
 LINK_STATES.unknownOutcome,
 LINK_STATES.reconcileOnly,
 LINK_STATES.underReview,
 LINK_STATES.readyForTakeover,
 LINK_STATES.submittedPendingVerify
]);

const TERMINAL_OR_POST_WRITE_OUTCOMES=new Set([
 'submitted_by_user',
 'closed_by_user',
 'cancelled_by_user',
 'unknown_outcome',
 'already_up_to_date'
]);

/** 判断链接是否处于发布防重锁定态（待确认、待更新定位、审核中、待发布、核验中或持有未收敛提交意图）。 */
export function isLockedReplaceLink(link){
 return Boolean(link&&(
  PERSISTENT_LOCKED_LINK_STATES.has(link.status)||
  (link.commitIntent&&link.status!==LINK_STATES.committed&&link.status!==LINK_STATES.failed&&link.status!==LINK_STATES.blocked)
 ));
}

// 批量「一键重试异常」排除清单（任一阻断文案命中即严格排除，绝不纳入批量重试）：
// 1) 配置版本变化 / 冻结配置漂移 / 缺少原配置版本 / 未保存草稿 / 工作台数据异常
// 2) 需要重新定位 / 详情图漂移 / 缺定位 / 归属冲突 / 翻新 / 主备错绑 / 外部导出文件夹失效
// 3) 写后状态 / 审核 / 防重 / 未知结果 / 执行中断 / 写入迹象
// 4) 明确不可自动恢复硬阻断（高级装修、非纯图片、SKU 开关明确关闭、多规格共用图、活动图锁、满 50 张、固定保护跳过无目标、店铺不符、编辑页表单校验报错）
const SAFE_BATCH_RETRY_DENY_RE=new RegExp([
 // 配置版本变化 / 冻结配置漂移 / 缺失原版本 / 草稿 / 工作台数据校验失败
 '工作台配置快照已变化',
 '配置版本',
 '缺少完整配置版本',
 '选区或配置版本依据不完整',
 '整链已保存配置版本或顺序不一致',
 '新定位无法完整保留',
 '配置已变化',
 '配置已修改',
 '导出后已被修改',
 '导出后已修改',
 '关联数据已变化',
 '缺少冻结摘要',
 '冻结摘要不一致',
 '配置范围或顺序',
 '加购方案',
 'SKU\\s*或配置分版',
 '图片样式或隐藏项',
 '草稿',
 '未保存',
 '无法读取最新已保存配置',
 '工作台未找到该链接的已保存配置',
 '不在当前链接',
 '未匹配到任何已保存变动配置',
 '配置图不合格',
 'SKU\\s*图不合格',
 '空白图',
 '排版内容超出',
 '没有可见配件',
 'SKUID',
 '摘要不一致',
 '本批配置图和\\s*SKU\\s*图不齐',
 // 需要重新定位 / 详情图漂移 / 缺定位 / 归属冲突 / 翻新 / 外部目录失效
 '尚未完成详情图定位',
 '未完成详情图定位',
 '未定位',
 '定位记录为模拟数据',
 '定位记录缺少',
 '定位记录版本',
 '本地详情图定位',
 '定位槽位校验失败',
 '定位不一致',
 '请先重新定位',
 '请重新定位',
 '请手工重新定位',
 '详情图定位',
 '图位归属',
 '缺少完整详情图归属',
 '已绑定详情图的配置身份缺失或重复',
 '换图目标与整链已绑定详情图顺序不符',
 '本地定位第',
 '旧定位',
 '详情图总数已变更',
 '总张数',
 '非配置图位置',
 '跨位置',
 '调序',
 '复用旧图',
 '与其他位置重复',
 '多张配置图',
 '配置图有手动修改',
 '图序已变',
 '详情图第[^\\n]*不一致',
 '第\\s*\\d+\\s*张详情图与本地定位不一致',
 '槽位\\s*\\d+\\s*越界',
 '重复详情图槽位',
 '翻新',
 '主备链',
 '主备错绑',
 '内部链接键',
 '商品\\s*ID\\s*不符',
 '商品\\s*ID\\s*与目标链不符',
 '缺少工作台预期\\s*SKU',
 '外部导出文件夹',
 '所选导出文件夹',
 '正式图文件夹',
 '外部图片',
 // 写入状态 / 审核 / 防重 / 未知结果 / 执行中断
 '审核中',
 '审核驳回',
 '审核状态',
 '待确认发布',
 '核验发布状态',
 '提交超时',
 '部分图种',
 '防重',
 '已解除锁定',
 '核对解锁',
 '写入迹象',
 '上次执行中断',
 '发布窗口',
 'submitted_by_user',
 'closed_by_user',
 'cancelled_by_user',
 'unknown_outcome',
 'reconcile_only',
 'partial_kinds',
 'already_up_to_date',
 // 不可自动恢复硬阻断（高级装修、非纯图片、SKU 开关明确关闭、共用图、活动锁、满额、保护跳过、店铺不符等）
 '高级装修',
 '非纯图片',
 '纯图片格式',
 '复杂标签',
 '包含文字或装修模块',
 '多个[^\\n]*详情图列表视图',
 '视图歧义',
 '未检测到普通详情图列表',
 '详情图编辑区处于禁用',
 '详情图专属上传控件缺失或已禁用',
 '详情图区域未找到专属上传控件',
 '详情图上传控件已被平台禁用',
 '抖店未开启规格图',
 '抖店未开启\\s*SKU\\s*图',
 '未开启规格图',
 '未开启\\s*SKU\\s*图',
 '未开启或未能确定唯一带图规格组',
 'SKU\\s*图开关[^\\n]*关闭',
 '规格图开关[^\\n]*关闭',
 '检测到\\s*[2-9]\\d*\\s*个带图规格组',
 '多规格共用',
 '规格值存在共用',
 '活动锁定',
 '活动\\/平台锁定',
 '已被平台锁定',
 '上传控件不可用',
 '无法识别规格图锁定状态',
 '已满\\s*\\d+\\/50',
 '详情图已满',
 '剩余上传名额\\s*0',
 '固定保护',
 '均属于已跳过',
 '未绑定独立详情图',
 '无需自动替换',
 '未勾选任何',
 '换图指令为空',
 '暂无可替换配置',
 '店铺不符',
 '当前店铺或抖店商品\\s*ID\\s*无效',
 '商品链接无效',
 '编辑页打开时已有表单校验错误'
].join('|'));

// 批量「一键重试异常」白名单（仅允许纯写前/临时环境预检阻断，须全部阻断原因逐条命中且零命中排除清单）：
// 1) 旧版读取器规格数量 / 规格区 / 规格行 / 可见行预检拦截
// 2) 编辑页表单未就绪、页面数据暂未稳定、单张详情图加载异常或临时环境超时等写前阻断
const SAFE_BATCH_RETRY_ALLOW_RE=new RegExp([
 '(?:实际)?商品规格数量(?:或目标)?与(?:整链)?已绑定(?:的)?详情(?:配置)?图(?:数量|顺序)不(?:一致|符)',
 '规格区(?:尚)?未(?:完整)?就绪',
 '规格列表未(?:完整)?加载',
 '规格行[^\\n]*(?:未就绪|不一致|未完整|拦截|阻断)',
 '可见行[^\\n]*(?:未就绪|不一致|不匹配|拦截|阻断)',
 '第\\s*\\d+\\s*行规格值、顺序或图片不一致',
 '规格组名称重复、行数、顺序或\\s*DOM\\s*规格图键与表单不一致',
 '未找到可见规格容器',
 'DOM\\s*规格容器存在空或重复\\s*ID',
 '未读到带图规格组',
 '无法确定唯一实际商品规格组',
 '未能确定唯一商品规格组',
 '规格预检[^\\n]*(?:拦截|未就绪|不一致|阻断)',
 '规格数量[^\\n]*预检[^\\n]*(?:拦截|阻断)',
 '编辑页表单尚未就绪',
 '编辑页表单校验状态不可读',
 '页面数据尚未稳定',
 '页面详情图数据不一致',
 '详情图第\\s*\\d+\\s*张数据异常或地址缺失',
 '详情图第\\s*\\d+\\s*张缺少唯一\\s*\\$instance-id\\$',
 '抖店读取器[^\\n]*(?:忙碌|使用中|超时|未就绪)',
 '(?:连接|请求|页面加载|等待预检)超时',
 '网络波动',
 '临时(?:环境|异常|阻断|拦截)',
 '任务已暂停(?:或账号、权限已变化)?，未开始换图'
].join('|'));

/**
 * 判定单条链接是否可纳入「一键重试异常」安全批量重试集合（纯函数，默认严格拦截）：
 * - 仅允许当前任务内处于 blocked 写前安全阻断态、零写后/防重风险、具备完整原冻结配置版本与选区目标、
 *   且全部阻断原因零命中排除清单并全部命中安全写前白名单的异常行。
 */
export function classifySafeBatchRetryLink(link,job=null){
 if(!link||typeof link!=='object')return {retryable:false,reason:'missing_link'};
 if(link.status!==LINK_STATES.blocked)return {retryable:false,reason:'status_not_blocked'};
 if(
  isLockedReplaceLink(link)||
  Boolean(link.commitIntent)||
  Boolean(link.receipt)||
  Boolean(link.detailDone||link.skuDone)||
  Boolean(link.salesReadyForManualSync)||
  Boolean(link.manualDoneAt||link.manualDoneForSkipped)||
  Boolean(link.clearIntentWarning)||
  Boolean(link.lastReconcileOutcome)||
  TERMINAL_OR_POST_WRITE_OUTCOMES.has(cleanText(link.outcome||link.takeoverStatus||link.lastOutcome))
 ){
  return {retryable:false,reason:'write_or_lock_risk'};
 }
 if(link.inPlaceRefreshCandidate||link.liveDriftSnapshot){
  return {retryable:false,reason:'relocation_drift'};
 }
 const shopId=cleanText(link.shopId);
 const pid=cleanText(link.workbenchProductId);
 const doudianId=cleanText(link.doudianProductId);
 if(!shopId||!pid||!digits(doudianId)){
  return {retryable:false,reason:'unmapped_or_invalid_identity'};
 }
 if(job&&cleanText(job.shopId)&&cleanText(job.shopId)!==shopId){
  return {retryable:false,reason:'shop_mismatch'};
 }
 if(job?.mode==='phase2-grayscale'&&!isLiveBatchAllowed(shopId,doudianId)){
  return {retryable:false,reason:'shop_not_allowed'};
 }
 if(!link.wantDetail&&!link.wantSku){
  return {retryable:false,reason:'missing_kind'};
 }
 const old=link.frozenBasis;
 if(!old||typeof old!=='object'||!cleanText(link.recordVersion)||!cleanText(link.frozenDigest)||stableDigest(old)!==link.frozenDigest){
  return {retryable:false,reason:'invalid_frozen_snapshot'};
 }
 if(cleanText(old.shopId)!==shopId||cleanText(old.workbenchProductId)!==pid||cleanText(old.doudianProductId)!==doudianId){
  return {retryable:false,reason:'frozen_identity_mismatch'};
 }
 if(!Array.isArray(old.bindingOwners)||!old.bindingOwners.length||
    !Array.isArray(old.recordDetailKeys)||old.recordDetailKeys.length!==old.bindingOwners.length||
    (Array.isArray(old.bindingIssues)&&old.bindingIssues.length>0)){
  return {retryable:false,reason:'invalid_frozen_bindings'};
 }
 // 与重定位版本保护保持同口径：旧任务若缺失或损坏任意配置的原 NAS 版本号，严禁纳入批量重试。
 if(!Array.isArray(old.configOrder)||!old.configOrder.length||
    old.configOrder.some(c=>!cleanText(c?.id)||!/^[1-9]\d*$/.test(cleanText(c?.nasVersion)))||
    new Set(old.configOrder.map(c=>cleanText(c?.id))).size!==old.configOrder.length){
  return {retryable:false,reason:'missing_or_invalid_nas_version'};
 }
 const rawIds=Array.isArray(link.requestedConfigIds)?link.requestedConfigIds:[];
 const ids=rawIds.map(cleanText).filter(Boolean);
 if(!ids.length||ids.length!==rawIds.length||new Set(ids).size!==ids.length||
    ids.some(id=>!old.configOrder.some(c=>c.id===id))){
  return {retryable:false,reason:'invalid_selection'};
 }
 const targets=Array.isArray(link.targets)?link.targets:[];
 if(!targets.length)return {retryable:false,reason:'empty_targets'};
 let hasKindTarget=false;
 for(const t of targets){
  const cfgId=cleanText(t?.configId);
  const cfg=old.configOrder.find(c=>c.id===cfgId);
  if(!cfgId||!ids.includes(cfgId)||!cfg||cleanText(cfg.skuId)!==cleanText(t?.skuId)||cleanText(cfg.nasVersion)!==cleanText(t?.nasVersion)){
   return {retryable:false,reason:'invalid_target_version'};
  }
  const wantD=Boolean(link.wantDetail&&t.wantDetail);
  const wantS=Boolean(link.wantSku&&t.wantSku);
  if(wantD&&(!Number.isSafeInteger(t.position)||t.position<1||t.position>old.bindingOwners.length||old.bindingOwners[t.position-1]!==cfgId)){
   return {retryable:false,reason:'invalid_detail_slot'};
  }
  if(wantS&&!specOperation(t,old)){
   return {retryable:false,reason:'invalid_sku_slot'};
  }
  if(wantD||wantS)hasKindTarget=true;
 }
 if(!hasKindTarget)return {retryable:false,reason:'empty_kind_targets'};
 const reasons=(Array.isArray(link.blockers)?link.blockers:[]).map(cleanText).filter(Boolean);
 if(!reasons.length)return {retryable:false,reason:'missing_blocker_reason'};
 if(reasons.some(r=>SAFE_BATCH_RETRY_DENY_RE.test(r)))return {retryable:false,reason:'excluded_blocker'};
 if(!reasons.every(r=>SAFE_BATCH_RETRY_ALLOW_RE.test(r)))return {retryable:false,reason:'unrecognized_blocker'};
 return {retryable:true,reason:'safe_preflight_retryable'};
}

/** 判断单条链接是否属于「一键重试异常」安全可重试集合。 */
export function isSafeBatchRetryableLink(link,job=null){
 return classifySafeBatchRetryLink(link,job).retryable;
}

/** 按任务原顺序收集当前可安全「一键重试异常」的链接条目（不改变原任务结构）。 */
export function collectSafeBatchRetryableLinks(job){
 const links=Array.isArray(job?.links)?job.links:[];
 const entries=[];
 for(let i=0;i<links.length;i++){
  if(isSafeBatchRetryableLink(links[i],job))entries.push({index:i,link:links[i]});
 }
 return entries;
}

const MANUAL_EXPORT_LINK_STATES=new Set([
 LINK_STATES.blocked,
 LINK_STATES.failed,
 LINK_STATES.rejected,
 LINK_STATES.partialKinds
]);

/**
 * 汇总需导出人工替换图片的异常链接及按「配置 × 图种」精确拆分的缺口清单：
 * - blocked / failed / rejected：覆盖 targets ∪ requestedConfigIds ∪ touchedSkippedIds 全集，导出全部所需图种
 * - partial_kinds：targets 内配置仅导出未完成图种，跳过项及未入 targets 的请求配置导出全部所需图种
 * - committed：正常不导出；仅当本次 requestedConfigIds 包含 skippedItems 时，仅导出这些跳过配置
 * - 其余状态（排队中、执行中、待发布、审核中、待确认发布、已人工完成等）：不纳入异常待导清单
 * - 支持可选 categoryCode 过滤，或 linkIndices / productIds 指定导出子集（严格按原任务顺序去重，绝不放宽既有导出资格）
 */
export function collectManualExportTargets(job,{linkIndex=null,categoryCode=null,linkIndices=null,productIds=null}={}){
 const links=Array.isArray(job?.links)?job.links:[];
 const filterCategory=cleanText(categoryCode);
 let indices;
 if(linkIndex!==null&&linkIndex!==undefined){
  indices=Number.isInteger(linkIndex)&&linkIndex>=0&&linkIndex<links.length?[linkIndex]:[];
 }else if(linkIndices!==null&&linkIndices!==undefined){
  const idxSet=new Set();
  for(const rawIdx of linkIndices){
   if(Number.isInteger(rawIdx)&&rawIdx>=0&&rawIdx<links.length)idxSet.add(rawIdx);
  }
  indices=links.map((_,i)=>i).filter(i=>idxSet.has(i));
 }else if(productIds!==null&&productIds!==undefined){
  const pidSet=new Set([...productIds].map(cleanText).filter(Boolean));
  indices=links.map((_,i)=>i).filter(i=>pidSet.has(cleanText(links[i]?.workbenchProductId)));
 }else{
  indices=links.map((_,i)=>i);
 }
 const items=[];
 const toKind=(d,s)=>d&&s?'both':d?'long':s?'square':'';
 for(const idx of indices){
  const link=links[idx];
  if(!link)continue;
  if(filterCategory&&classifyLinkException(link)?.code!==filterCategory)continue;
  const wantDetail=Boolean(link.wantDetail);
  const wantSku=Boolean(link.wantSku);
  if(!wantDetail&&!wantSku)continue;
  const requestedIds=unique((link.requestedConfigIds||[]).map(cleanText));
  const requestedSet=new Set(requestedIds);
  const targetIds=unique((link.targets||[]).map(t=>cleanText(t?.configId)));
  const targetSet=new Set(targetIds);
  const touchedSkippedIds=requestedSet.size
   ? unique((link.skippedItems||[]).map(s=>cleanText(s?.configId)).filter(id=>requestedSet.has(id)))
   : [];
  const planByConfig=new Map();
  const addNeed=(cid,d,s)=>{
   if(!cid||(!d&&!s))return;
   const cur=planByConfig.get(cid)||{needDetail:false,needSku:false};
   cur.needDetail=cur.needDetail||Boolean(d);
   cur.needSku=cur.needSku||Boolean(s);
   planByConfig.set(cid,cur);
  };
  let onlySkippedConfigs=false;

  if(link.status===LINK_STATES.partialKinds){
   const remainDetail=wantDetail&&!link.detailDone;
   const remainSku=wantSku&&!link.skuDone;
   const targetNeedDetail=(remainDetail||remainSku)?remainDetail:wantDetail;
   const targetNeedSku=(remainDetail||remainSku)?remainSku:wantSku;
   for(const cid of targetIds)addNeed(cid,targetNeedDetail,targetNeedSku);
   const nonTargetIds=unique([...requestedIds.filter(id=>!targetSet.has(id)),...touchedSkippedIds]);
   for(const cid of nonTargetIds)addNeed(cid,wantDetail,wantSku);
  }else if(MANUAL_EXPORT_LINK_STATES.has(link.status)){
   const allIds=unique([...targetIds,...requestedIds,...touchedSkippedIds]);
   for(const cid of allIds)addNeed(cid,wantDetail,wantSku);
  }else if(link.status===LINK_STATES.committed){
   if(link.manualDoneForSkipped||!touchedSkippedIds.length)continue;
   for(const cid of touchedSkippedIds)addNeed(cid,wantDetail,wantSku);
   onlySkippedConfigs=true;
  }else{
   continue;
  }

  const configPlans=[];
  const byKind=new Map();
  for(const [configId,{needDetail,needSku}] of planByConfig){
   const k=toKind(needDetail,needSku);
   if(!k)continue;
   configPlans.push({configId,imageKind:k});
   if(!byKind.has(k))byKind.set(k,[]);
   byKind.get(k).push(configId);
  }
  const exports=[...byKind.entries()].map(([imageKind,configIds])=>({configIds,imageKind}));
  const configIds=configPlans.map(cp=>cp.configId);
  const imageKind=exports.length===1?exports[0].imageKind:exports.length>1?'mixed':'';
  if(!configIds.length||!imageKind)continue;
  items.push({
   index:idx,
   workbenchProductId:cleanText(link.workbenchProductId),
   productName:link.productName||cleanText(link.workbenchProductId),
   doudianProductId:cleanText(link.doudianProductId),
   status:link.status,
   configIds,
   imageKind,
   configPlans,
   exports,
   skuMode:['saved','dedicated','padded'].includes(link.skuMode)?link.skuMode:'saved',
   onlySkippedConfigs
  });
 }
 const exportBatches=[];
 for(const item of items){
  for(const ex of item.exports){
   exportBatches.push({
    index:item.index,
    workbenchProductId:item.workbenchProductId,
    productName:item.productName,
    skuMode:item.skuMode,
    imageKind:ex.imageKind,
    configIds:[...ex.configIds]
   });
  }
 }
 return {
  items,
  exportBatches,
  totalLinks:items.length,
  totalConfigs:items.reduce((s,x)=>s+x.configIds.length,0)
 };
}

const IN_PROGRESS_MANUAL_EXPORT_STATES=new Set([
 LINK_STATES.preflight,
 LINK_STATES.replacing,
 LINK_STATES.readyForTakeover,
 LINK_STATES.submittedPendingVerify
]);

/**
 * 评估单条链接是否允许导出人工替换图片，并为不可导出行返回清晰、可理解的原因说明：
 * 严格以 collectManualExportTargets 为唯一判定来源，绝不放宽权限或改变既有导出资格规则。
 */
export function evaluateManualExportEligibility(link){
 if(!link||typeof link!=='object'){
  return {exportable:false,code:'missing_link',reason:'缺少商品记录，无法导出',item:null};
 }
 const res=collectManualExportTargets({links:[link]},{linkIndex:0});
 if(res.totalLinks===1&&res.items[0]){
  return {exportable:true,code:'exportable',reason:'',item:res.items[0]};
 }
 const status=cleanText(link.status);
 if(status===LINK_STATES.underReview){
  return {exportable:false,code:'under_review',reason:'商品正在抖店审核中，暂不可导出人工替换图片，请等待审核完成后核验发布状态',item:null};
 }
 if(status===LINK_STATES.unknownOutcome){
  return {exportable:false,code:'unknown_outcome',reason:'发布结果待确认，为防重复处理暂不可导出，请先点击「核验发布状态（不重传）」',item:null};
 }
 if(status===LINK_STATES.reconcileOnly){
  return {exportable:false,code:'reconcile_only',reason:'线上已发布仅待更新本地定位，暂不可导出，请先核对定位并解锁',item:null};
 }
 if(status===LINK_STATES.manualDone){
  return {exportable:false,code:'manual_done',reason:'该商品已标记为人工完成，无需再次导出',item:null};
 }
 if(status===LINK_STATES.committed){
  if(link.manualDoneForSkipped){
   return {exportable:false,code:'manual_done_for_skipped',reason:'该商品的跳过配置已标记人工完成，无需再次导出',item:null};
  }
  return {exportable:false,code:'committed',reason:'该商品已发布生效，无需导出人工替换图片',item:null};
 }
 if(status===LINK_STATES.queued){
  return {exportable:false,code:'queued',reason:'待换图商品尚未执行，暂无需导出人工替换图片',item:null};
 }
 if(IN_PROGRESS_MANUAL_EXPORT_STATES.has(status)){
  return {exportable:false,code:'in_progress',reason:'商品正在换图或核验流程中，暂不可导出',item:null};
 }
 if(!link.wantDetail&&!link.wantSku){
  return {exportable:false,code:'no_image_kind',reason:'未勾选配置图或 SKU 图，无可导出图片',item:null};
 }
 return {exportable:false,code:'no_target_configs',reason:'该记录缺少可导出的配置范围，无法导出',item:null};
}

/**
 * 计算当前右侧筛选视图下的人工导图勾选投影（所见即所导，严防隐藏行或不可导出行混入本次导出）。
 */
export function buildManualExportSelectionScope({job,visibleIndices=[],selectedKeys=new Set(),scopeKeyOf=null}={}){
 const links=Array.isArray(job?.links)?job.links:[];
 const keyOf=typeof scopeKeyOf==='function'
  ? scopeKeyOf
  : (link=>`${cleanText(link?.shopId)}::${cleanText(job?.jobId)}::${cleanText(link?.workbenchProductId)}`);
 const selectedSet=selectedKeys instanceof Set?selectedKeys:new Set(selectedKeys||[]);
 const seenVisible=new Set();
 const visibleExportable=[];
 const visibleExportableKeys=new Set();
 const visibleNonExportableExceptions=[];
 const selectedVisible=[];

 for(const idx of visibleIndices||[]){
  if(!Number.isInteger(idx)||idx<0||idx>=links.length||seenVisible.has(idx))continue;
  seenVisible.add(idx);
  const link=links[idx];
  if(!link)continue;
  const key=keyOf(link,idx);
  const elig=evaluateManualExportEligibility(link);
  if(elig.exportable){
   const item={...elig.item,index:idx};
   const entry={index:idx,link,key,item};
   visibleExportable.push(entry);
   visibleExportableKeys.add(key);
   if(selectedSet.has(key))selectedVisible.push(entry);
  }else if(classifyLinkException(link)){
   visibleNonExportableExceptions.push({index:idx,link,key,code:elig.code,reason:elig.reason});
  }
 }

 const hiddenSelectedKeys=[];
 for(const k of selectedSet){
  if(!visibleExportableKeys.has(k))hiddenSelectedKeys.push(k);
 }
 return {
  visibleExportable,
  visibleExportableKeys,
  visibleNonExportableExceptions,
  selectedVisible,
  hiddenSelectedKeys,
  allVisibleSelected:visibleExportable.length>0&&selectedVisible.length===visibleExportable.length,
  selectedConfigCount:selectedVisible.reduce((sum,x)=>sum+(x.item?.configIds?.length||0),0)
 };
}

const WINDOWS_RESERVED_STEM_RE=/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;

/** 将导出目录名或文件名片段清洗为 Windows 与原生导出会话均合法的单段名称。 */
export function sanitizeExportPathSegment(raw,{fallback='未命名商品',maxLength=64}={}){
 let seg=String(raw??'')
  .replace(/[\x00-\x1f\x7f-\x9f]/g,'_')
  .replace(/[<>:"/\\|?*]/g,'_')
  .trim()
  .replace(/[. ]+$/g,'')
  .replace(/^\.+/,m=>'_'.repeat(m.length));
 if(maxLength>0&&seg.length>maxLength){
  seg=seg.slice(0,maxLength).replace(/[. ]+$/g,'');
 }
 if(!seg||/^\.+$/.test(seg))seg=fallback;
 const stem=seg.split('.')[0];
 if(WINDOWS_RESERVED_STEM_RE.test(stem))seg='_'+seg;
 return seg;
}

/**
 * 为批量导出人工替换图片的商品分配彼此独立且防覆盖的子目录名：
 * 清洗非法字符与 Windows 保留名，并按忽略大小写规则去重，杜绝同名商品或仅大小写不同的商品相互覆盖。
 */
export function allocateManualExportFolders(items=[]){
 const usedLower=new Set();
 const byProductId=new Map();
 const list=[];
 for(const item of Array.isArray(items)?items:[]){
  const pid=cleanText(item?.workbenchProductId);
  if(!pid||byProductId.has(pid))continue;
  const base=sanitizeExportPathSegment(item?.productName||pid,{fallback:'未命名商品',maxLength:64});
  let folder=base;
  let seq=1;
  while(usedLower.has(folder.toLowerCase())){
   seq++;
   const suffix=`_${seq}`;
   const trimmedBase=base.slice(0,Math.max(1,64-suffix.length)).replace(/[. ]+$/g,'')||'未命名商品';
   folder=`${trimmedBase}${suffix}`;
  }
  usedLower.add(folder.toLowerCase());
  byProductId.set(pid,folder);
  list.push({workbenchProductId:pid,folderName:folder});
 }
 return {byProductId,list};
}

/**
 * 构造单张人工替换图片的 3 段相对路径（<商品子目录>/<配置图|SKU图>/<文件名>.png），
 * 严格匹配原生会话 3 段路径上限与外部文件夹回读规则，并按忽略大小写防重名覆盖。
 */
export function buildManualExportFilePath(productFolder,layout,rawFileName,usedPathsLower=new Set()){
 const folder=sanitizeExportPathSegment(productFolder,{fallback:'未命名商品',maxLength:72});
 const kindDir=layout==='square'?'SKU图':'配置图';
 const rawNoExt=String(rawFileName||'图片.png').replace(/\.png$/i,'');
 const cleanStem=sanitizeExportPathSegment(rawNoExt,{fallback:'配置图',maxLength:96});
 let candidate=`${folder}/${kindDir}/${cleanStem}.png`;
 let seq=1;
 while(usedPathsLower.has(candidate.toLowerCase())){
  seq++;
  candidate=`${folder}/${kindDir}/${cleanStem}_${seq}.png`;
 }
 usedPathsLower.add(candidate.toLowerCase());
 return candidate;
}

const joinDisplayPath=(baseDir,child)=>{
 const base=String(baseDir||'').trim().replace(/[\\/]+$/,'');
 if(!base)return '';
 const sep=base.includes('\\')?'\\':'/';
 return child?`${base}${sep}${child}`:base;
};

/**
 * 统一执行单条或勾选批量人工替换图片导出（纯依赖注入，零业务写副作用）：
 * - 原生目录模式优先采用 direct:true + openSubfolder：仅弹出一次父目录选择器，在父目录下新建独立防覆盖批次子目录，
 *   并按单张写入回执独立隔离 I/O 错误（单张/单商品写盘失败不阻断后续商品继续写入）；
 * - 兼容仅实现旧非 direct 协议的外部/模拟会话（无 openSubfolder 时照常工作）；
 * - ZIP 回退模式按同样商品子目录结构打包为单个压缩包，仅在下载启动成功后计入成功；
 * - 显式区分图片结果、导出清单（导出清单.json）写入结果与会话收尾结果，绝不静默吞错；
 * - 取消选目录或中途取消/切店/失权时立即中止剩余项，未完成项绝不误记为已导出。
 */
export async function runManualReplaceBatchExport({
 shopId='',
 items=[],
 readLinkConfigs,
 loadMissingConfigs=null,
 hasFullDetail=c=>Array.isArray(c?.parts)&&Array.isArray(c.actualParts)&&Array.isArray(c.modules),
 projectConfig=c=>structuredClone(c),
 makeSkuConfig=(c)=>structuredClone(c),
 renderConfigImage,
 canOpenFolder=()=>false,
 openFolderSession=null,
 createZip=makeZip,
 downloadBlob=null,
 checkMemoryGuard=null,
 formatConfigFilename=imageConfigFilename,
 shouldContinue=()=>true,
 signal=null,
 status=()=>{},
 onProgress=null,
 now=Date.now
}={}){
 const sid=cleanText(shopId);
 const validItems=[];
 for(const item of Array.isArray(items)?items:[]){
  const pid=cleanText(item?.workbenchProductId);
  if(!pid)continue;
  const rawSlices=Array.isArray(item?.exports)&&item.exports.length
   ? item.exports
   : [{configIds:item?.configIds||[],imageKind:item?.imageKind}];
  const slices=[];
  const allCids=new Set();
  for(const sl of rawSlices){
   const kind=['both','long','square'].includes(sl?.imageKind)?sl.imageKind:'';
   const cids=unique((sl?.configIds||[]).map(cleanText));
   if(!kind||!cids.length)continue;
   slices.push({imageKind:kind,configIds:cids});
   for(const cid of cids)allCids.add(cid);
  }
  if(!slices.length)continue;
  validItems.push({
   ...item,
   workbenchProductId:pid,
   productName:cleanText(item?.productName)||pid,
   skuMode:['saved','dedicated','padded'].includes(item?.skuMode)?item.skuMode:'saved',
   slices,
   uniqueConfigIds:[...allCids]
  });
 }
 const emptyResult=(extra={})=>({
  exportedLinks:0,
  exportedConfigs:0,
  exportedFiles:0,
  cancelled:false,
  cancelReason:'',
  deliveryMode:'folder',
  archiveName:'',
  directory:'',
  directoriesByLink:{},
  folderNamesByLink:{},
  completedLinkIds:[],
  exportedLinkIds:[],
  partialLinkIds:[],
  failedItems:[],
  itemResults:[],
  manifestAttempted:false,
  manifestSaved:false,
  manifestError:'',
  finishError:'',
  ...extra
 });
 if(!validItems.length)return emptyResult();

 const checkActive=()=>{
  if(signal?.aborted)return {aborted:true,reason:String(signal?.reason?.message||signal?.reason||'')||'已取消导出'};
  if(shouldContinue&&!shouldContinue())return {aborted:true,reason:'上下文或权限已变化，已停止剩余导出'};
  return {aborted:false,reason:''};
 };
 const initialGuard=checkActive();
 if(initialGuard.aborted)return emptyResult({cancelled:true,cancelReason:initialGuard.reason});

 const allocated=allocateManualExportFolders(validItems);
 const folderNamesByLink=Object.fromEntries(allocated.byProductId.entries());
 const useFolder=Boolean(canOpenFolder?.()&&typeof openFolderSession==='function');
 const deliveryMode=useFolder?'folder':'zip';
 const batchFolderName=validItems.length===1
  ? sanitizeExportPathSegment(`${allocated.byProductId.get(validItems[0].workbenchProductId)}_人工替换图片`,{fallback:`人工替换图片_${now()}`,maxLength:80})
  : `人工替换图片_${now()}`;
 const archiveName=useFolder?'':`${batchFolderName}.zip`;

 let sharedSession=null;
 let primaryDirectory='';
 if(useFolder){
  status('正在选择人工替换图片保存位置…');
  // 使用 direct:true 仅选一次父目录，再由 openSubfolder 创建独立批次目录防覆盖，避免非 direct 会话一次写错锁死后续商品。
  sharedSession=await openFolderSession(batchFolderName,{direct:true});
  if(sharedSession?.cancelled){
   return emptyResult({cancelled:true,cancelReason:'已取消选择导出目录',deliveryMode:'folder',folderNamesByLink});
  }
  if(!sharedSession||typeof sharedSession.append!=='function'||typeof sharedSession.finish!=='function'){
   throw Error('未能创建人工替换图片导出目录会话');
  }
  if(sharedSession.directory)primaryDirectory=String(sharedSession.directory);
  const afterPick=checkActive();
  if(afterPick.aborted){
   let abortFinErr='';
   try{
    const fin=await sharedSession.finish();
    if(fin&&fin.ok===false&&fin.error)abortFinErr=String(fin.error);
   }catch(err){
    abortFinErr=String(err?.message||err||'');
   }
   return emptyResult({cancelled:true,cancelReason:afterPick.reason,deliveryMode:'folder',directory:primaryDirectory,folderNamesByLink,finishError:abortFinErr});
  }
  // 真实 Rust direct 会话须紧接着建立独立批次子目录（保旧批次不覆盖）；若创建失败则安全收尾并中止（0 写入）。
  if(typeof sharedSession.openSubfolder==='function'){
   try{
    await sharedSession.openSubfolder(batchFolderName);
    if(sharedSession.directory)primaryDirectory=String(sharedSession.directory);
   }catch(err){
    try{await sharedSession.finish();}catch{}
    throw Error('未能创建独立导出批次目录：'+(err?.message||String(err)));
   }
   const afterSub=checkActive();
   if(afterSub.aborted){
    let abortFinErr='';
    try{
     const fin=await sharedSession.finish();
     if(fin&&fin.ok===false&&fin.error)abortFinErr=String(fin.error);
    }catch(err){
     abortFinErr=String(err?.message||err||'');
    }
    return emptyResult({cancelled:true,cancelReason:afterSub.reason,deliveryMode:'folder',directory:primaryDirectory,folderNamesByLink,finishError:abortFinErr});
   }
  }
 }

 const usedPathsLower=new Set();
 const completedLinkIds=[];
 const partialLinkIds=[];
 const failedItems=[];
 const itemResults=[];
 const directoriesByLink={};
 const deliveredManifestItems=[];
 const failedManifestItems=[];
 const zipPendingFiles=[];
 const zipPerItemRecords=[];
 let exportedLinks=0;
 let exportedConfigs=0;
 let exportedFiles=0;
 let failedLinks=0;
 let cancelled=false;
 let cancelReason='';
 let manifestAttempted=false;
 let manifestSaved=false;
 let manifestError='';
 let finishError='';
 const recordedIoErrors=new Set();

 const emitProgress=(idx,item,extra={})=>{
  const total=validItems.length;
  const payload={
   phase:'running',
   currentIndex:idx+1,
   total,
   workbenchProductId:item.workbenchProductId,
   productName:item.productName,
   succeededLinks:exportedLinks,
   failedLinks,
   exportedFiles,
   message:`正在导出第 ${idx+1}/${total} 条：${item.productName}`,
   ...extra
  };
  try{onProgress?.(payload);}catch{}
  try{status(`${payload.message}（成功 ${exportedLinks} 条，失败 ${failedLinks} 条）`);}catch{}
 };

 try{
  for(let i=0;i<validItems.length;i++){
   const guard=checkActive();
   if(guard.aborted){
    cancelled=true;
    cancelReason=guard.reason;
    break;
   }
   const item=validItems[i];
   const pid=item.workbenchProductId;
   const prodFolder=allocated.byProductId.get(pid);
   emitProgress(i,item);

   // 1. 读取该商品完整已保存配置（保留全链序号，绝不修改业务配置或 SKU 模式）
   let linkConfigs;
   try{
    linkConfigs=(await Promise.resolve(readLinkConfigs(pid,item)))||[];
   }catch(err){
    const reason=err?.message||String(err)||'读取商品配置失败';
    failedLinks++;
    const expectedCount=item.slices.reduce((sum,sl)=>sum+sl.configIds.length*(sl.imageKind==='both'?2:1),0);
    partialLinkIds.push({workbenchProductId:pid,succeededFiles:0,failedFiles:expectedCount});
    failedItems.push({workbenchProductId:pid,productName:item.productName,succeededFiles:0,failedFiles:expectedCount,reason});
    itemResults.push({workbenchProductId:pid,productName:item.productName,status:'failed',succeededFiles:0,failedFiles:expectedCount,configCount:item.uniqueConfigIds.length,directory:'',folderName:prodFolder,reason});
    continue;
   }
   const afterRead=checkActive();
   if(afterRead.aborted){cancelled=true;cancelReason=afterRead.reason;break;}

   const activeLinkConfigs=linkConfigs.filter(c=>c&&!c.deletedAt&&!c.productDraft&&!c.emptyLinkDraft);
   const byId=new Map(activeLinkConfigs.map(c=>[cleanText(c.id),c]));
   const missingIds=item.uniqueConfigIds.filter(cid=>!byId.has(cid));
   const expectedTotalFiles=item.slices.reduce((sum,sl)=>sum+sl.configIds.length*(sl.imageKind==='both'?2:1),0);
   if(missingIds.length){
    const reason=`部分配置已不在当前已保存配置中（缺 ${missingIds.length} 套），已跳过该商品`;
    failedLinks++;
    partialLinkIds.push({workbenchProductId:pid,succeededFiles:0,failedFiles:expectedTotalFiles});
    failedItems.push({workbenchProductId:pid,productName:item.productName,succeededFiles:0,failedFiles:expectedTotalFiles,reason});
    itemResults.push({workbenchProductId:pid,productName:item.productName,status:'failed',succeededFiles:0,failedFiles:expectedTotalFiles,configCount:item.uniqueConfigIds.length,directory:'',folderName:prodFolder,reason});
    continue;
   }

   // 2. 按需补载完整配置详情（仅用于只读出图，绝不写库）
   const needLoadIds=item.uniqueConfigIds.filter(cid=>!hasFullDetail(byId.get(cid)));
   if(needLoadIds.length){
    if(typeof loadMissingConfigs!=='function'){
     const reason='部分配置详情未载入，已跳过该商品';
     failedLinks++;
     partialLinkIds.push({workbenchProductId:pid,succeededFiles:0,failedFiles:expectedTotalFiles});
     failedItems.push({workbenchProductId:pid,productName:item.productName,succeededFiles:0,failedFiles:expectedTotalFiles,reason});
     itemResults.push({workbenchProductId:pid,productName:item.productName,status:'failed',succeededFiles:0,failedFiles:expectedTotalFiles,configCount:item.uniqueConfigIds.length,directory:'',folderName:prodFolder,reason});
     continue;
    }
    try{
     const loaded=await loadMissingConfigs(needLoadIds,item);
     const afterLoad=checkActive();
     if(afterLoad.aborted){cancelled=true;cancelReason=afterLoad.reason;break;}
     if(!Array.isArray(loaded))throw Error('配置详情返回异常');
     const loadedById=new Map(loaded.filter(c=>c&&c.id).map(c=>[cleanText(c.id),c]));
     for(const cid of needLoadIds){
      const full=loadedById.get(cid);
      if(!full||!hasFullDetail(full)||full.deletedAt||cleanText(full.productId)!==pid||(sid&&cleanText(full.shopId)&&cleanText(full.shopId)!==sid)){
       throw Error('部分配置详情未完整载入');
      }
      byId.set(cid,structuredClone(full));
     }
    }catch(err){
     const afterErr=checkActive();
     if(afterErr.aborted){cancelled=true;cancelReason=afterErr.reason;break;}
     const reason=err?.message||String(err)||'补载配置详情失败';
     failedLinks++;
     partialLinkIds.push({workbenchProductId:pid,succeededFiles:0,failedFiles:expectedTotalFiles});
     failedItems.push({workbenchProductId:pid,productName:item.productName,succeededFiles:0,failedFiles:expectedTotalFiles,reason});
     itemResults.push({workbenchProductId:pid,productName:item.productName,status:'failed',succeededFiles:0,failedFiles:expectedTotalFiles,configCount:item.uniqueConfigIds.length,directory:'',folderName:prodFolder,reason});
     continue;
    }
   }

   // 3. 严格按该商品原导出范围、原图种与全链编号生成待渲染条目（绝不扩大范围）
   const fullIndexById=new Map(activeLinkConfigs.map((c,index)=>[cleanText(c.id),index]));
   const entries=[];
   const seenConfigLayout=new Set();
   for(const sl of item.slices){
    const layouts=sl.imageKind==='both'?['long','square']:[sl.imageKind];
    for(const cid of sl.configIds){
     const rawCfg=byId.get(cid);
     const fullIdx=fullIndexById.get(cid)??0;
     for(const layout of layouts){
      const dedupKey=`${cid}::${layout}`;
      if(seenConfigLayout.has(dedupKey))continue;
      seenConfigLayout.add(dedupKey);
      const projected=projectConfig(rawCfg);
      const renderCfg=layout==='square'
       ? {...makeSkuConfig(projected,item.skuMode==='saved'?null:item.skuMode),layout:'square'}
       : {...structuredClone(projected),layout:'long'};
      const relPath=buildManualExportFilePath(prodFolder,layout,formatConfigFilename(rawCfg,fullIdx),usedPathsLower);
      entries.push({configId:cid,layout,name:relPath,config:renderCfg});
     }
    }
   }

   if(typeof checkMemoryGuard==='function'){
    const okMem=await checkMemoryGuard(entries,item);
    if(!okMem){
     cancelled=true;
     cancelReason='已取消图片导出，请核对内存规格';
     break;
    }
    const afterMem=checkActive();
    if(afterMem.aborted){cancelled=true;cancelReason=afterMem.reason;break;}
   }

   // 4. 逐张渲染并交付（原生模式仅以确认回执计入成功；ZIP 模式暂存待整包下载成功后再记入）
   let itemSucceeded=0;
   let itemFailed=0;
   const itemErrors=[];
   const itemZipEntries=[];
   let itemCancelledMidway=false;

   for(const entry of entries){
    const beforeRender=checkActive();
    if(beforeRender.aborted){
     cancelled=true;
     cancelReason=beforeRender.reason;
     itemCancelledMidway=true;
     break;
    }
    let rendered=null;
    try{
     rendered=await renderConfigImage(entry.config,{item,entry,signal});
     const afterRender=checkActive();
     if(afterRender.aborted){
      cancelled=true;
      cancelReason=afterRender.reason;
      itemCancelledMidway=true;
      break;
     }
     if(!rendered||!(rendered.bytes instanceof Uint8Array)||!rendered.bytes.byteLength){
      throw Error('图片生成结果为空');
     }
     const sha=await sha256HexBytes(rendered.bytes);
     const afterHash=checkActive();
     if(afterHash.aborted){
      cancelled=true;
      cancelReason=afterHash.reason;
      itemCancelledMidway=true;
      break;
     }
     const manifestMeta=buildExportManifestMeta(
      {name:entry.name,config:entry.config},
      {
       report:{shopId:sid,source:'人工替换图片',skuMode:item.skuMode},
       sha256:sha,
       width:rendered.width||0,
       height:rendered.height||0,
       bytes:rendered.bytes.byteLength
      }
     );
     if(useFolder){
      const receipt=await sharedSession.append({name:entry.name,bytes:rendered.bytes});
      const written=Array.isArray(receipt?.files)?new Set(receipt.files):null;
      // 仅以本次 append 明确 ok 且回执 files 确认落盘为准，不因历史旧错误或无回执误记。
      const confirmed=Boolean(receipt?.ok&&written&&written.has(entry.name));
      if(!confirmed){
       const ioErr=String(receipt?.error||'未收到图片落盘确认回执');
       recordedIoErrors.add(ioErr);
       throw Error(ioErr);
      }
      if(!primaryDirectory&&receipt.directory)primaryDirectory=String(receipt.directory);
      itemSucceeded++;
      exportedFiles++;
      deliveredManifestItems.push({name:entry.name,config:entry.config,manifestMeta});
     }else{
      itemZipEntries.push({name:entry.name,bytes:rendered.bytes,config:entry.config,manifestMeta});
     }
    }catch(err){
     if(err?.name==='AbortError'||checkActive().aborted){
      cancelled=true;
      cancelReason=cancelReason||err?.message||'已取消导出';
      itemCancelledMidway=true;
      break;
     }
     const errMsg=err?.message||String(err)||'图片导出失败';
     itemFailed++;
     itemErrors.push(errMsg);
     failedManifestItems.push({name:entry.name,error:errMsg});
    }
   }

   if(useFolder){
    const itemDir=joinDisplayPath(primaryDirectory,prodFolder)||primaryDirectory;
    if(itemCancelledMidway){
     // 中途取消：未完整落盘项绝不记入 completedLinkIds；若该商品已真实落盘部分文件，如实记为部分结果。
     if(itemSucceeded>0){
      const remainFail=entries.length-itemSucceeded;
      partialLinkIds.push({workbenchProductId:pid,succeededFiles:itemSucceeded,failedFiles:remainFail});
      itemResults.push({workbenchProductId:pid,productName:item.productName,status:'partial',succeededFiles:itemSucceeded,failedFiles:remainFail,configCount:item.uniqueConfigIds.length,directory:itemDir,folderName:prodFolder,reason:cancelReason||'导出已取消'});
     }else{
      itemResults.push({workbenchProductId:pid,productName:item.productName,status:'cancelled',succeededFiles:0,failedFiles:0,configCount:item.uniqueConfigIds.length,directory:'',folderName:prodFolder,reason:cancelReason||'导出已取消'});
     }
     break;
    }
    if(itemSucceeded===entries.length&&itemFailed===0){
     completedLinkIds.push(pid);
     directoriesByLink[pid]=itemDir;
     exportedLinks++;
     exportedConfigs+=item.uniqueConfigIds.length;
     itemResults.push({workbenchProductId:pid,productName:item.productName,status:'succeeded',succeededFiles:itemSucceeded,failedFiles:0,configCount:item.uniqueConfigIds.length,directory:itemDir,folderName:prodFolder,reason:''});
    }else{
     failedLinks++;
     const reason=unique(itemErrors).join('；')||'部分图片未成功保存';
     partialLinkIds.push({workbenchProductId:pid,succeededFiles:itemSucceeded,failedFiles:entries.length-itemSucceeded});
     failedItems.push({workbenchProductId:pid,productName:item.productName,succeededFiles:itemSucceeded,failedFiles:entries.length-itemSucceeded,reason});
     itemResults.push({workbenchProductId:pid,productName:item.productName,status:itemSucceeded>0?'partial':'failed',succeededFiles:itemSucceeded,failedFiles:entries.length-itemSucceeded,configCount:item.uniqueConfigIds.length,directory:itemSucceeded>0?itemDir:'',folderName:prodFolder,reason});
    }
   }else{
    if(itemCancelledMidway){
     itemResults.push({workbenchProductId:pid,productName:item.productName,status:'cancelled',succeededFiles:0,failedFiles:0,configCount:item.uniqueConfigIds.length,directory:'',folderName:prodFolder,reason:cancelReason||'导出已取消'});
     break;
    }
    for(const z of itemZipEntries)zipPendingFiles.push(z);
    zipPerItemRecords.push({
     item,
     pid,
     prodFolder,
     totalExpected:entries.length,
     readyCount:itemZipEntries.length,
     failedCount:itemFailed,
     errors:unique(itemErrors)
    });
   }

   emitProgress(i,item,{
    message:`已处理第 ${i+1}/${validItems.length} 条：${item.productName}`
   });
  }

  // 5. 收尾交付：原生模式写入导出清单并独立核算成功/失败；ZIP 模式仅未取消且有图时单次打包下载并记账
  if(useFolder){
   if(!cancelled&&deliveredManifestItems.length>0){
    manifestAttempted=true;
    const manifestName='导出清单.json';
    const manifest=buildExportManifest({
     report:{shopId:sid,source:'人工替换图片'},
     deliveredItems:deliveredManifestItems,
     failedItems:failedManifestItems
    });
    try{
     const mReceipt=await sharedSession.append({
      name:manifestName,
      bytes:new TextEncoder().encode(JSON.stringify(manifest,null,2))
     });
     const written=Array.isArray(mReceipt?.files)?new Set(mReceipt.files):null;
     if(mReceipt?.ok&&written&&written.has(manifestName)){
      manifestSaved=true;
     }else{
      manifestSaved=false;
      manifestError=String(mReceipt?.error||'未收到导出清单落盘确认回执');
      recordedIoErrors.add(manifestError);
     }
    }catch(err){
     manifestSaved=false;
     manifestError=String(err?.message||err||'导出清单写入失败');
     recordedIoErrors.add(manifestError);
    }
   }
  }else if(!cancelled){
   if(zipPendingFiles.length>0){
    if(typeof downloadBlob!=='function')throw Error('当前环境不支持压缩包下载');
    const finalGuard=checkActive();
    if(finalGuard.aborted){
     cancelled=true;
     cancelReason=finalGuard.reason;
    }else{
     const manifest=buildExportManifest({
      report:{shopId:sid,source:'人工替换图片'},
      deliveredItems:zipPendingFiles,
      failedItems:failedManifestItems
     });
     const archiveEntries=[
      ...zipPendingFiles.map(z=>({name:z.name,bytes:z.bytes})),
      {name:'导出清单.json',bytes:new TextEncoder().encode(JSON.stringify(manifest,null,2))}
     ];
     const zipBlob=createZip(archiveEntries);
     await downloadBlob(zipBlob,archiveName);
     manifestAttempted=true;
     manifestSaved=true;
     for(const rec of zipPerItemRecords){
      exportedFiles+=rec.readyCount;
      if(rec.readyCount===rec.totalExpected&&rec.failedCount===0){
       completedLinkIds.push(rec.pid);
       exportedLinks++;
       exportedConfigs+=rec.item.uniqueConfigIds.length;
       itemResults.push({workbenchProductId:rec.pid,productName:rec.item.productName,status:'succeeded',succeededFiles:rec.readyCount,failedFiles:0,configCount:rec.item.uniqueConfigIds.length,directory:'',folderName:rec.prodFolder,reason:''});
      }else{
       failedLinks++;
       const reason=rec.errors.join('；')||'部分图片生成失败';
       partialLinkIds.push({workbenchProductId:rec.pid,succeededFiles:rec.readyCount,failedFiles:rec.totalExpected-rec.readyCount});
       failedItems.push({workbenchProductId:rec.pid,productName:rec.item.productName,succeededFiles:rec.readyCount,failedFiles:rec.totalExpected-rec.readyCount,reason});
       itemResults.push({workbenchProductId:rec.pid,productName:rec.item.productName,status:rec.readyCount>0?'partial':'failed',succeededFiles:rec.readyCount,failedFiles:rec.totalExpected-rec.readyCount,configCount:rec.item.uniqueConfigIds.length,directory:'',folderName:rec.prodFolder,reason});
      }
     }
    }
   }else{
    for(const rec of zipPerItemRecords){
     failedLinks++;
     const reason=rec.errors.join('；')||'全部图片生成失败';
     partialLinkIds.push({workbenchProductId:rec.pid,succeededFiles:0,failedFiles:rec.totalExpected});
     failedItems.push({workbenchProductId:rec.pid,productName:rec.item.productName,succeededFiles:0,failedFiles:rec.totalExpected,reason});
     itemResults.push({workbenchProductId:rec.pid,productName:rec.item.productName,status:'failed',succeededFiles:0,failedFiles:rec.totalExpected,configCount:rec.item.uniqueConfigIds.length,directory:'',folderName:rec.prodFolder,reason});
    }
   }
  }
 }finally{
  if(sharedSession){
   try{
    const fin=await sharedSession.finish();
    if(!primaryDirectory&&fin?.directory)primaryDirectory=String(fin.directory);
    if(fin&&fin.ok===false){
     const finErr=String(fin.error||'导出会话收尾失败');
     // 仅在会话收尾返回尚未归因的新错误时补充报告，不覆盖单张已确认的真实成功数。
     if(!recordedIoErrors.has(finErr)){
      finishError=finErr;
     }
    }
   }catch(err){
    finishError=String(err?.message||err||'导出会话收尾失败');
   }
  }
 }

 return {
  exportedLinks,
  exportedConfigs,
  exportedFiles,
  cancelled,
  cancelReason,
  deliveryMode,
  archiveName:useFolder?'':archiveName,
  directory:primaryDirectory,
  directoriesByLink,
  folderNamesByLink,
  completedLinkIds,
  exportedLinkIds:completedLinkIds,
  partialLinkIds,
  failedItems,
  itemResults,
  manifestAttempted,
  manifestSaved,
  manifestError,
  finishError
 };
}

const safeFolderLabel=s=>String(s||'').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/g,'').slice(0,90).toLowerCase();
const compactFolderLabel=s=>safeFolderLabel(s).replace(/[\s_\-]+/g,'');

const SHOP_FOLDER_SIGNATURES=Object.freeze([
 {shopId:'intel',label:'英特尔官方旗舰店',exact:['intel','英特尔','英特尔官方旗舰店','英特尔旗舰店'],official:['英特尔官方旗舰店','英特尔旗舰店']},
 {shopId:'gigabyte',label:'技嘉旗舰店',exact:['gigabyte','技嘉','技嘉旗舰店','技嘉官方旗舰店'],official:['技嘉旗舰店','技嘉官方旗舰店']},
 {shopId:'jonsbo',label:'乔思伯官方旗舰店',exact:['jonsbo','乔思伯','乔思伯官方旗舰店','乔思伯旗舰店'],official:['乔思伯官方旗舰店','乔思伯旗舰店']}
]);

function detectShopFromWrapperSegment(seg){
 const norm=cleanText(seg).toLowerCase();
 if(!norm)return null;
 for(const item of SHOP_FOLDER_SIGNATURES){
  if(item.exact.includes(norm))return item;
 }
 return null;
}

function detectShopFromRootFolderName(name){
 const raw=cleanText(name);
 if(!raw)return null;
 const hits=SHOP_FOLDER_SIGNATURES.filter(item=>item.official.some(tok=>raw.includes(tok)));
 return hits.length===1?hits[0]:null;
}

function parseChineseOrArabicNumber(raw){
 const s=cleanText(raw);
 if(!s)return null;
 if(/^\d+$/.test(s)){
  const n=Number(s);
  return Number.isSafeInteger(n)&&n>=1&&n<=999?n:null;
 }
 const map={一:1,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
 if(s==='十')return 10;
 if(/^十[一二三四五六七八九]$/.test(s))return 10+map[s[1]];
 if(/^[一二三四五六七八九]十$/.test(s))return map[s[0]]*10;
 if(/^[一二三四五六七八九]十[一二三四五六七八九]$/.test(s))return map[s[0]]*10+map[s[2]];
 if(/^[一二三四五六七八九]$/.test(s))return map[s];
 return null;
}

function parseConfigNumberFromName(name){
 const base=cleanText(name).replace(/\.(png|jpe?g)$/i,'');
 if(!base)return null;
 const m=/(?:^\d+[_-])?配置\s*([\d一二三四五六七八九十]+)(?:[_（(\s\-:：]|$)/.exec(base);
 if(m)return parseChineseOrArabicNumber(m[1]);
 return null;
}

function parsePureKindSegment(seg){
 const s=cleanText(seg);
 if(!s)return null;
 if(/^(?:配置图|配置清单图|清单图|长图)$/i.test(s))return 'detail';
 if(/^(?:sku\s*图?|方图)$/i.test(s))return 'sku';
 return null;
}

function parseFolderKindSegment(seg){
 const s=cleanText(seg);
 const m=/^(.+?)[_-](配置图|配置清单图|清单图|长图|sku\s*图?|方图)$/i.exec(s);
 if(!m)return null;
 return {linkLabel:m[1].trim(),kind:/sku|方/i.test(m[2])?'sku':'detail'};
}

/** 剥离单链双图种导出根目录自带的组合后缀（如「链接名_配置图和SKU图」），恢复原始链接名。 */
function stripCombinedKindSuffix(label){
 return cleanText(label).replace(/[_-](?:配置图(?:和|与|及)sku\s*图?|sku\s*图?(?:和|与|及)配置图)$/i,'').trim();
}

/**
 * 解析外部正式导出图片路径的归属链接名、图种与外层包裹目录，统一兼容：
 * 1) <链接名>/配置图/*.png 与 <链接名>/SKU图/*.png（含 <店铺名>/<链接名>/配置图 等外层包裹）
 * 2) 单链根目录（folderName=<链接名> 或 <链接名>_配置图和SKU图，子目录直接为 配置图/ 或 SKU图/）
 * 3) <链接名>_配置图/*.png 与 <链接名>_sku图/*.png（含直接选中单图种目录）
 */
function resolveExternalImageFolderMeta(relPath,folderName){
 const parts=String(relPath||'').split('/').filter(Boolean);
 const fileName=parts.at(-1)||'';
 const parentSegs=parts.slice(0,-1);
 for(let i=parentSegs.length-1;i>=0;i--){
  const suffixed=parseFolderKindSegment(parentSegs[i]);
  if(suffixed){
   return {
    linkLabel:suffixed.linkLabel,
    kind:suffixed.kind,
    fileName,
    wrapperSegs:parentSegs.slice(0,i),
    hasSubdirLinkLabel:true
   };
  }
  const pureKind=parsePureKindSegment(parentSegs[i]);
  if(pureKind){
   const rawLinkLabel=i>0?cleanText(parentSegs[i-1]):cleanText(folderName);
   const linkLabel=stripCombinedKindSuffix(rawLinkLabel);
   if(linkLabel){
    return {
     linkLabel,
     kind:pureKind,
     fileName,
     wrapperSegs:i>0?parentSegs.slice(0,i-1):[],
     hasSubdirLinkLabel:i>0
    };
   }
  }
 }
 if(parentSegs.length===0&&folderName){
  const rootSuffixed=parseFolderKindSegment(folderName);
  if(rootSuffixed){
   return {
    linkLabel:rootSuffixed.linkLabel,
    kind:rootSuffixed.kind,
    fileName,
    wrapperSegs:[],
    hasSubdirLinkLabel:false
   };
  }
 }
 return null;
}

function extractLongIds(text){
 return unique(String(text||'').match(/\d{10,40}/g)||[]);
}

function joinRelPath(baseRel,childRel){
 const cleanChild=normalizeManifestRelativePath(childRel);
 if(!cleanChild)return null;
 const normBase=baseRel?normalizeManifestRelativePath(baseRel):'';
 const dir=normBase?normBase.split('/').slice(0,-1).filter(Boolean).join('/'):'';
 return dir?`${dir}/${cleanChild}`:cleanChild;
}

function dirOfRelPath(relPath){
 const norm=normalizeManifestRelativePath(relPath);
 if(!norm)return '';
 const parts=norm.split('/');
 return parts.length>1?parts.slice(0,-1).join('/'):'';
}

/**
 * 将「工作台导出的图片文件夹」扫描结果严格匹配到当前店铺已定位商品与配置：
 * - 存在 v2 清单时优先按 (shopId, 稳定商品 ID/SPU, 完整 configId, 规范图种) 精确匹配，并严格校验 configDigest 与磁盘 sha256；
 * - 清单路径越界、大小写重名、摘要不符或归属冲突直接阻断，绝不降级去猜文件名；
 * - 仅在无 v2 清单（或旧版 success-only 清单）时走目录回退，遇到双版同名重号（如 s960 进阶版与进阶版32G+1T）直接阻断不撞槽。
 */
export function matchExternalExportFolder({shopId,checkedVersions=null,products=[],fullConfigs=[],folderName='',manifests=[],images=[]}){
 const sid=cleanText(shopId);
 if(!sid)return {ok:false,error:'缺少当前店铺信息'};
 const manifestList=Array.isArray(manifests)?manifests:[];
 for(const mf of manifestList){
  const mShop=cleanText(mf?.data?.shopId);
  if(mShop&&mShop!==sid){
   const label=cleanText(mf?.data?.shop)||mShop;
   return {ok:false,error:`所选文件夹属于其他店铺（${label}），禁止跨店导入`};
  }
  const mfEntries=Array.isArray(mf?.data?.entries)?mf.data.entries:[];
  for(const ent of mfEntries){
   const eShop=cleanText(ent?.shopId);
   if(eShop&&eShop!==sid){
    const label=cleanText(ent?.shop)||eShop;
    return {ok:false,error:`导出清单包含其他店铺图片（${label}），禁止跨店导入`};
   }
  }
  if(mf?.data?.multiShop&&mfEntries.some(ent=>cleanText(ent?.shopId)&&cleanText(ent?.shopId)!==sid)){
   return {ok:false,error:'所选文件夹包含多店铺混合导出内容，禁止跨店导入'};
  }
 }
 const rootShopHint=detectShopFromRootFolderName(folderName);
 if(rootShopHint&&rootShopHint.shopId!==sid){
  return {ok:false,error:`所选文件夹属于其他店铺（${rootShopHint.label}），禁止跨店导入`};
 }

 const fullConfigById=new Map();
 for(const fc of Array.isArray(fullConfigs)?fullConfigs:[]){
  const cid=cleanText(fc?.id);
  if(cid&&(!cleanText(fc.shopId)||cleanText(fc.shopId)===sid))fullConfigById.set(cid,fc);
 }

 const locatedProducts=[];
 const globalConfigIdMap=new Map();
 const globalSkippedIdMap=new Map();
 for(const p of Array.isArray(products)?products:[]){
  if(!p||!p.record||p.record.simulated||cleanText(p.shopId)!==sid)continue;
  const skippedList=Array.isArray(p.record.skippedConfigIds)?p.record.skippedConfigIds:[];
  const active=activeConfigs(p,skippedList);
  const skippedSet=new Set(skippedList.map(cleanText).filter(Boolean));
  const byConfigId=new Map();
  const byNumber=new Map();
  const numberCounts=new Map();
  const skippedNumbers=new Set();
  // 有效参与配置（已排除跳过的升级页/颜值包）中存在任意非「配置N」自定义编号时，标记该链接禁止散图回退
  let hasCustomConfigName=false;
  for(const [idx,c] of active.entries()){
   const cid=cleanText(c.id);
   if(!cid)continue;
   const parsedNum=parseConfigNumberFromName(c.name);
   if(parsedNum===null)hasCustomConfigName=true;
   const num=parsedNum??(idx+1);
   numberCounts.set(num,(numberCounts.get(num)||0)+1);
   const rawFull=fullConfigById.get(cid);
   const liveCfg=rawFull
    ? {...rawFull,shopId:cleanText(rawFull.shopId)||sid,productId:cleanText(rawFull.productId)||cleanText(p.workbenchProductId),spu:cleanText(rawFull.spu)||cleanText(p.spu)}
    : {...c,shopId:sid,productId:cleanText(p.workbenchProductId),spu:cleanText(p.spu)};
   const entry={
    product:p,
    configId:cid,
    number:num,
    name:cleanText(c.name)||`配置${num}`,
    version:cleanText(c.version),
    shortName:cleanText(c.shortName),
    liveConfig:liveCfg,
    configDigest:computeExportConfigDigest(liveCfg)
   };
   byConfigId.set(cid,entry);
   if(!byNumber.has(num))byNumber.set(num,entry);
   globalConfigIdMap.set(cid,entry);
  }
  const duplicateNumbers=new Set([...numberCounts.entries()].filter(([,cnt])=>cnt>1).map(([num])=>num));
  for(const c of p.configs||[]){
   const cid=cleanText(c.id);
   if(!skippedSet.has(cid))continue;
   const num=parseConfigNumberFromName(c.name);
   if(num!==null)skippedNumbers.add(num);
   globalSkippedIdMap.set(cid,{product:p,configId:cid,name:cleanText(c.name)||cid});
  }
  const spus=new Set([
   cleanText(p.spu),
   cleanText(p.record.productId),
   cleanText(p.record.doudianProductId),
   ...extractLongIds(p.name),
   ...extractLongIds(p.productUrl)
  ].filter(Boolean));
  locatedProducts.push({
   product:p,
   workbenchProductId:cleanText(p.workbenchProductId),
   doudianProductId:cleanText(p.record.productId||p.record.doudianProductId),
   productName:cleanText(p.name)||cleanText(p.workbenchProductId),
   safeLabel:safeFolderLabel(p.name),
   compactLabel:compactFolderLabel(p.name),
   spus,
   byConfigId,
   byNumber,
   duplicateNumbers,
   skippedNumbers,
   hasCustomConfigName,
   activeCount:byConfigId.size
  });
 }

 const matchProductByLabel=label=>{
  const raw=cleanText(label);
  if(!raw)return {kind:'none'};
  const norm=safeFolderLabel(raw);
  const compact=compactFolderLabel(raw);
  const ids=extractLongIds(raw);
  if(ids.length){
   const hits=locatedProducts.filter(lp=>ids.some(id=>lp.spus.has(id)));
   if(hits.length===1)return {kind:'matched',item:hits[0]};
   if(hits.length>1){
    const narrow=hits.filter(lp=>lp.productName===raw||(lp.safeLabel&&lp.safeLabel===norm)||(lp.compactLabel&&lp.compactLabel===compact));
    if(narrow.length===1)return {kind:'matched',item:narrow[0]};
    return {kind:'ambiguous',label:raw};
   }
  }
  let hits=locatedProducts.filter(lp=>lp.productName===raw);
  if(hits.length===1)return {kind:'matched',item:hits[0]};
  if(hits.length>1)return {kind:'ambiguous',label:raw};
  hits=locatedProducts.filter(lp=>lp.safeLabel&&lp.safeLabel===norm);
  if(hits.length===1)return {kind:'matched',item:hits[0]};
  if(hits.length>1)return {kind:'ambiguous',label:raw};
  if(compact){
   hits=locatedProducts.filter(lp=>lp.compactLabel&&lp.compactLabel===compact);
   if(hits.length===1)return {kind:'matched',item:hits[0]};
   if(hits.length>1)return {kind:'ambiguous',label:raw};
  }
  const stripped=norm.replace(/_\d+$/,'');
  if(stripped&&stripped!==norm){
   hits=locatedProducts.filter(lp=>lp.safeLabel&&lp.safeLabel===stripped);
   if(hits.length===1)return {kind:'matched',item:hits[0]};
   if(hits.length>1)return {kind:'ambiguous',label:raw};
  }
  return {kind:'none',label:raw};
 };

 const warnings=[];
 const blockedItems=[];
 const pushBlocked=(code,relPath,reason,{workbenchProductId='',productName='',configName=''}={})=>{
  blockedItems.push({code,relPath:String(relPath||''),workbenchProductId:cleanText(workbenchProductId),productName,configName,reason});
  warnings.push(reason);
 };

 // 统一规范化扫描图片路径，拒绝越界路径并做 Windows 大小写无关重名检测
 const imageByRel=new Map();
 const imageByLower=new Map();
 const collidedLowerPaths=new Set();
 for(const im of Array.isArray(images)?images:[]){
  const rawRel=String(im?.relPath||'');
  const norm=normalizeManifestRelativePath(rawRel);
  if(!norm){
   pushBlocked('path_invalid',rawRel,`图片路径「${rawRel}」越界或格式非法，已拒绝`);
   continue;
  }
  const lower=norm.toLowerCase();
  if(imageByLower.has(lower)){
   collidedLowerPaths.add(lower);
   const prev=imageByLower.get(lower);
   imageByRel.delete(prev.relPath);
   pushBlocked('path_collision',norm,`目录中存在大小写冲突的重复路径「${norm}」，已拦截`);
   continue;
  }
  const normalizedIm={...im,relPath:norm,sha256:cleanText(im?.sha256).toLowerCase(),assetId:cleanText(im?.assetId)};
  imageByLower.set(lower,normalizedIm);
  imageByRel.set(norm,normalizedIm);
 }

 const unmatchedFolders=new Set();
 const consumedRels=new Set();
 const matchedMap=new Map();
 const conflictedSlots=new Set();
 // 主卡 507 散图保护：含自定义编号的链接一旦缺失有效 v2 清单、收到损坏/旧版清单或混入未登记散图，整链停止匹配
 const customBlockedProducts=new Set();
 const customBlockReason=productName=>`链接『${productName}』包含自定义配置编号，缺少有效导出清单，已停止散图回退匹配，请携带新版完整『导出清单.json』重新导入，或直接使用工作台内置出图`;
 const blockCustomNameLink=(lp,relPath)=>{
  if(!lp)return;
  customBlockedProducts.add(lp.workbenchProductId);
  // 清理该链接已累积的部分匹配结果，杜绝放行半残匹配
  matchedMap.delete(lp.workbenchProductId);
  pushBlocked('custom_name_requires_manifest',relPath,customBlockReason(lp.productName),{
   workbenchProductId:lp.workbenchProductId,
   productName:lp.productName
  });
 };
 let unrecognizedStructureCount=0;
 let unmatchedConfigCount=0;
 let invalidImageCount=0;
 let skippedConfigCount=0;
 let usedV2Manifest=false;
 let usedLegacyV1Manifest=false;
 let usedFallbackScan=false;

 const ensureProductBucket=lp=>{
  if(!matchedMap.has(lp.workbenchProductId)){
   matchedMap.set(lp.workbenchProductId,{
    workbenchProductId:lp.workbenchProductId,
    productName:lp.productName,
    doudianProductId:lp.doudianProductId,
    activeConfigCount:lp.activeCount,
    detailByConfigId:new Map(),
    skuByConfigId:new Map()
   });
  }
  return matchedMap.get(lp.workbenchProductId);
 };

 const registerMatched=(lp,cfgEntry,kind,im,extra={})=>{
  // 旧清单缺版与当前索引缺版不能互相证明图片仍有效。
  if(checkedVersions?.pid===lp.workbenchProductId&&(!nasVersionNumber(cfgEntry.liveConfig.nasVersion)||
     checkedVersions.versions.get(cfgEntry.configId)!==cfgEntry.liveConfig.nasVersion)){
   pushBlocked('config_version_unknown',im.relPath,lp.productName+' / '+cfgEntry.name+' 配置版本缺失或已变化，请核对后重新导出',{workbenchProductId:lp.workbenchProductId,configName:cfgEntry.name});
   if(lp.hasCustomConfigName)blockCustomNameLink(lp,im.relPath);
   return;
  }
  const w=Number(im.width||0),h=Number(im.height||0),bytes=Number(im.bytes||0);
  if(!Number.isFinite(bytes)||bytes<=0||bytes>=IMAGE_MAX_BYTES){
   invalidImageCount++;
   pushBlocked('size_invalid',im.relPath,`${im.relPath} 体积超出 5MB 限制，已跳过`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:cfgEntry.name});
   return;
  }
  if(kind==='detail'&&(w<DETAIL_MIN_WIDTH||w>DETAIL_MAX_WIDTH||h<=0)){
   invalidImageCount++;
   pushBlocked('dim_invalid',im.relPath,`${im.relPath} 配置图宽度 ${w}px 不在 ${DETAIL_MIN_WIDTH}–${DETAIL_MAX_WIDTH}px 范围，已跳过`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:cfgEntry.name});
   return;
  }
  if(kind==='sku'&&(w<=0||w!==h)){
   invalidImageCount++;
   pushBlocked('dim_invalid',im.relPath,`${im.relPath} SKU 图尺寸 ${w}×${h} 不是 1:1 方图，已跳过`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:cfgEntry.name});
   return;
  }
  const slotKey=`${lp.workbenchProductId}::${cfgEntry.configId}::${kind}`;
  if(conflictedSlots.has(slotKey))return;
  const bucket=ensureProductBucket(lp);
  const targetMap=kind==='detail'?bucket.detailByConfigId:bucket.skuByConfigId;
  const prev=targetMap.get(cfgEntry.configId);
  if(prev){
   if(prev.sha256===im.sha256)return;
   targetMap.delete(cfgEntry.configId);
   conflictedSlots.add(slotKey);
   invalidImageCount++;
   pushBlocked('slot_conflict',im.relPath,`${lp.productName} / ${cfgEntry.name} 匹配到多张不同的${kind==='detail'?'配置图':'SKU 图'}，为防错传已跳过`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:cfgEntry.name});
   return;
  }
  targetMap.set(cfgEntry.configId,{
   relPath:im.relPath,
   assetId:im.assetId||'',
   sha256:String(im.sha256||''),
   width:w,
   height:h,
   bytes,
   mime:im.mime||'image/png',
   kind,
   configDigest:extra.configDigest||'',
   fromManifest:Boolean(extra.fromManifest),
   manifestSchemaVersion:extra.manifestSchemaVersion||0
  });
 };

 // 1. 优先解析「导出清单*.json」中的结构化 entries（按 shopId + 稳定商品 ID/SPU + 完整 configId + 规范图种严格校验）
 const v2ManifestDirs=new Set();
 const v2ManifestProductsByDir=new Map();
 const invalidManifestByDir=new Map();
 const recordV2Product=(mfDir,lp)=>{
  if(!lp)return;
  if(!v2ManifestProductsByDir.has(mfDir))v2ManifestProductsByDir.set(mfDir,new Set());
  v2ManifestProductsByDir.get(mfDir).add(lp);
 };
 // 供清单项提前失败分支（kind_invalid/path_collision 等）识别归属链接，以便对含自定义编号链接触发整链阻断
 const resolveEntryLink=(ent,relPath)=>{
  const cid=cleanText(ent?.id);
  if(cid&&globalConfigIdMap.has(cid)){
   const cfg=globalConfigIdMap.get(cid);
   return locatedProducts.find(x=>x.workbenchProductId===cleanText(cfg.product.workbenchProductId))||null;
  }
  if(cid&&globalSkippedIdMap.has(cid)){
   const sk=globalSkippedIdMap.get(cid);
   return locatedProducts.find(x=>x.workbenchProductId===cleanText(sk.product.workbenchProductId))||null;
  }
  let pm=matchProductByLabel(ent?.product);
  if(pm.kind==='none'&&relPath){
   const fm=resolveExternalImageFolderMeta(relPath,folderName);
   if(fm)pm=matchProductByLabel(fm.linkLabel);
  }
  return pm.kind==='matched'?pm.item:null;
 };
 for(const mf of manifestList){
  const mfDir=dirOfRelPath(mf?.relPath||'');
  const dataObj=mf?.data;
  const malformed=Boolean(mf?.error||mf?.parseError)||!dataObj||typeof dataObj!=='object'||Array.isArray(dataObj);
  if(malformed){
   invalidManifestByDir.set(mfDir,String(mf?.relPath||'导出清单.json'));
   continue;
  }
  const entries=Array.isArray(dataObj.entries)?dataObj.entries:[];
  if(!entries.length){
   if(Object.hasOwn(dataObj,'entries')||Number(dataObj.schemaVersion||0)>=2){
    invalidManifestByDir.set(mfDir,String(mf?.relPath||'导出清单.json'));
   }
   continue;
  }
  const mfSchema=Number(dataObj.schemaVersion||1);
  if(mfSchema>=2)v2ManifestDirs.add(mfDir);
  const rawSuccess=Array.isArray(dataObj.success)?dataObj.success:null;
  const successLower=rawSuccess?new Set(rawSuccess.map(x=>normalizeManifestRelativePath(x)?.toLowerCase()).filter(Boolean)):null;
  const seenManifestLower=new Set();
  for(const ent of entries){
   const rawFile=String(ent?.file||'');
   const normEntryFile=normalizeManifestRelativePath(rawFile);
   if(!normEntryFile){
    pushBlocked('path_invalid',rawFile,`导出清单包含越界或非法路径「${rawFile}」，已拒绝`);
    const badLp=resolveEntryLink(ent,'');
    if(badLp){
     if(mfSchema>=2)recordV2Product(mfDir,badLp);
     if(badLp.hasCustomConfigName)blockCustomNameLink(badLp,rawFile);
    }
    continue;
   }
   const fullRel=joinRelPath(mf?.relPath||'',normEntryFile);
   if(!fullRel){
    pushBlocked('path_invalid',rawFile,`导出清单路径「${rawFile}」超出所选目录范围，已拒绝`);
    const badLp=resolveEntryLink(ent,'');
    if(badLp){
     if(mfSchema>=2)recordV2Product(mfDir,badLp);
     if(badLp.hasCustomConfigName)blockCustomNameLink(badLp,rawFile);
    }
    continue;
   }
   const fullLower=fullRel.toLowerCase();
   if(seenManifestLower.has(fullLower)||collidedLowerPaths.has(fullLower)){
    pushBlocked('path_collision',fullRel,`导出清单存在重复或大小写冲突路径「${fullRel}」，已拦截`);
    consumedRels.add(fullRel);
    const badLp=resolveEntryLink(ent,fullRel);
    if(badLp){
     if(mfSchema>=2)recordV2Product(mfDir,badLp);
     if(badLp.hasCustomConfigName)blockCustomNameLink(badLp,fullRel);
    }
    continue;
   }
   seenManifestLower.add(fullLower);
   if(successLower&&!successLower.has(normEntryFile.toLowerCase()))continue;
   const im=imageByRel.get(fullRel)||imageByLower.get(fullLower)||imageByRel.get(normEntryFile)||imageByLower.get(normEntryFile.toLowerCase());
   if(!im)continue;
   // 凡清单提及的磁盘文件，无论校验通过还是拦截，绝不降级到目录文件名猜测
   consumedRels.add(im.relPath);
   const kind=(ent.kind==='sku'||ent.layout==='square')?'sku':(ent.kind==='config'||ent.layout==='long')?'detail':null;
   if(!kind){
    pushBlocked('kind_invalid',im.relPath,`导出清单中「${im.relPath}」缺少有效图种标识，已拦截`);
    const badLp=resolveEntryLink(ent,im.relPath);
    if(badLp){
     if(mfSchema>=2)recordV2Product(mfDir,badLp);
     // 含自定义编号链接任一清单项图种无效时，整链归零停止匹配
     if(badLp.hasCustomConfigName)blockCustomNameLink(badLp,im.relPath);
    }
    continue;
   }
   const cid=cleanText(ent.id);
   if(cid&&globalSkippedIdMap.has(cid)){
    const sk=globalSkippedIdMap.get(cid);
    const skLp=locatedProducts.find(x=>x.workbenchProductId===cleanText(sk.product.workbenchProductId))||null;
    if(mfSchema>=2&&skLp)recordV2Product(mfDir,skLp);
    skippedConfigCount++;
    warnings.push(`${sk.product.name} 的 ${sk.name} 在定位中已设为跳过，保持原图不变`);
    continue;
   }
   let lp=null,cfgEntry=null;
   if(cid&&globalConfigIdMap.has(cid)){
    cfgEntry=globalConfigIdMap.get(cid);
    lp=locatedProducts.find(x=>x.workbenchProductId===cleanText(cfgEntry.product.workbenchProductId))||null;
    if(mfSchema>=2&&lp)recordV2Product(mfDir,lp);
    // 核验清单声明的商品标识/SPU 与当前配置所属商品一致，防张冠李戴
    const entProdId=cleanText(ent.productId);
    const entSpu=cleanText(ent.spu);
    const entProdKey=cleanText(ent.productKey);
    if(lp&&((entProdId&&entProdId!==lp.workbenchProductId)||(entSpu&&lp.spus.size>0&&!lp.spus.has(entSpu))||(entProdKey&&entProdKey!==lp.workbenchProductId&&!lp.spus.has(entProdKey)))){
     pushBlocked('ownership_conflict',im.relPath,`「${im.relPath}」清单中的商品身份与当前工作台配置归属不一致，已拦截`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:cfgEntry.name});
     // 含自定义编号链接归属冲突时同步整链阻断，杜绝保留部分匹配
     if(lp.hasCustomConfigName)blockCustomNameLink(lp,im.relPath);
     continue;
    }
   }else if(cid){
    const prodLabel=cleanText(ent.product)||cleanText(ent.productId)||im.relPath;
    unmatchedFolders.add(prodLabel);
    continue;
   }else{
    // 旧清单缺少配置 ID（!ent.id）时，先尝试按商品标签或目录名定位链接；命中含自定义编号链接立即整链阻断，绝不猜编号
    let pm=matchProductByLabel(ent.product);
    if(pm.kind==='none'){
     const fm=resolveExternalImageFolderMeta(im.relPath,folderName);
     if(fm)pm=matchProductByLabel(fm.linkLabel);
    }
    if(pm.kind==='matched'){
     lp=pm.item;
     if(mfSchema>=2)recordV2Product(mfDir,lp);
     if(lp.hasCustomConfigName){
      blockCustomNameLink(lp,im.relPath);
      continue;
     }
     const num=parseConfigNumberFromName(ent.config)||parseConfigNumberFromName(normEntryFile.split('/').at(-1));
     if(num!==null){
      if(lp.duplicateNumbers.has(num)){
       pushBlocked('duplicate_version_name',im.relPath,`「${lp.productName}」存在双版同名配置（配置${num}）且清单缺少配置 ID，已拦截，请用新版重新导出`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:`配置${num}`});
       continue;
      }
      cfgEntry=lp.byNumber.get(num)||null;
     }
    }else if(pm.kind==='none'&&cleanText(ent.product)){
     unmatchedFolders.add(cleanText(ent.product));
     continue;
    }else if(pm.kind==='ambiguous'){
     pushBlocked('ambiguous_link',im.relPath,`目录或商品「${pm.label}」匹配到多条已定位链接，已拦截`);
     continue;
    }
   }
   if(!lp||!cfgEntry){
    unmatchedConfigCount++;
    continue;
   }
   // 校验图片磁盘内容 SHA-256 与清单记录一致
   const expectedSha=cleanText(ent.sha256).toLowerCase();
   if(expectedSha){
    if(!im.sha256||im.sha256!==expectedSha){
     pushBlocked('sha256_mismatch',im.relPath,`${lp.productName} / ${cfgEntry.name} 图片内容与导出清单不一致（可能已被修改或覆盖），已拦截`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:cfgEntry.name});
     // 含自定义编号链接任一清单项哈希不符时，清单不再完整有效，同步清理已累积项并整链阻断
     if(lp.hasCustomConfigName)blockCustomNameLink(lp,im.relPath);
     continue;
    }
   }
   // 校验导出时配置摘要与当前工作台配置一致
   const expectedCfgDigest=cleanText(ent.configDigest).toLowerCase();
   if(expectedCfgDigest){
    if(cfgEntry.configDigest&&cfgEntry.configDigest!==expectedCfgDigest){
     pushBlocked('config_digest_mismatch',im.relPath,`${lp.productName} / ${cfgEntry.name} 在导出后已被修改，请重新导出或直接使用内置出图`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:cfgEntry.name});
     // 含自定义编号链接任一清单项配置摘要不符时，同步清理已累积项并整链阻断
     if(lp.hasCustomConfigName)blockCustomNameLink(lp,im.relPath);
     continue;
    }
   }
   const isFullV2=mfSchema>=2&&Boolean(expectedSha)&&Boolean(expectedCfgDigest);
   if(lp.hasCustomConfigName&&!isFullV2){
    // 含自定义编号链接禁止接受旧版 v1 或缺失完整校验字段（sha256/configDigest）的清单
    blockCustomNameLink(lp,im.relPath);
    continue;
   }
   if(isFullV2){
    usedV2Manifest=true;
    recordV2Product(mfDir,lp);
   }else{
    usedLegacyV1Manifest=true;
   }
   if(customBlockedProducts.has(lp.workbenchProductId))continue;
   registerMatched(lp,cfgEntry,kind,im,{configDigest:expectedCfgDigest,fromManifest:true,manifestSchemaVersion:isFullV2?mfSchema:1});
  }
 }

 // 同目录下若同时存在损坏/无效清单，覆盖到的自定义编号链接整链停止匹配，避免放行半残结果
 for(const [badDir,badRel] of invalidManifestByDir.entries()){
  for(const [mDir,lps] of v2ManifestProductsByDir.entries()){
   if(badDir===''||mDir===badDir||mDir.startsWith(badDir+'/')){
    for(const lp of lps){
     if(lp.hasCustomConfigName)blockCustomNameLink(lp,badRel);
    }
   }
  }
 }

 // 2. 仅在无 v2 清单覆盖的目录下走回退规则：兼容旧目录与旧版 success-only 清单，绝不对双版同名重号或含自定义编号链接猜测
 const isUnderV2ManifestDir=rel=>{
  if(!v2ManifestDirs.size)return false;
  if(v2ManifestDirs.has(''))return true;
  const d=dirOfRelPath(rel);
  for(const mDir of v2ManifestDirs){
   if(d===mDir||d.startsWith(mDir+'/'))return true;
  }
  return false;
 };
 // 收集覆盖某图片所在目录的全部 v2 清单涉及链接，用于区分「已覆盖链接的残留旧图」与「未覆盖的标准编号链接子目录」
 const coveringV2ProductsOf=rel=>{
  const imgDir=dirOfRelPath(rel);
  const all=new Set(),custom=new Set();
  for(const [mDir,lps] of v2ManifestProductsByDir.entries()){
   if(mDir===''||imgDir===mDir||imgDir.startsWith(mDir+'/')){
    for(const item of lps){
     all.add(item);
     if(item.hasCustomConfigName)custom.add(item);
    }
   }
  }
  return {all,custom};
 };

 for(const im of imageByRel.values()){
  if(consumedRels.has(im.relPath))continue;
  if(isUnderV2ManifestDir(im.relPath)){
   const fm=resolveExternalImageFolderMeta(im.relPath,folderName);
   const pm=fm?matchProductByLabel(fm.linkLabel):{kind:'none'};
   const {all:coveringAll,custom:coveringCustom}=coveringV2ProductsOf(im.relPath);
   if(pm.kind==='matched'){
    if(pm.item.hasCustomConfigName){
     // v2 清单目录下混入属于含自定义编号链接的未登记散图，视为部分清单污染，整链停止匹配
     blockCustomNameLink(pm.item,im.relPath);
     continue;
    }
    if(fm?.hasSubdirLinkLabel&&!coveringAll.has(pm.item)){
     // 独立子目录明确归属未被任何覆盖 v2 清单登记过的标准编号链接：放行进入下方标准编号回退扫描，确保逐链接隔离
    }else{
     // 已被该 v2 清单覆盖的同一链接目录内多出的未登记旧图/残留图，仍维持 unlisted_in_v2_manifest 阻断
     pushBlocked('unlisted_in_v2_manifest',im.relPath,`「${im.relPath}」未登记在新版导出清单中（可能是同目录残留旧图），已忽略`,{
      workbenchProductId:pm.item.workbenchProductId,
      productName:pm.item.productName
     });
     continue;
    }
   }else{
    if(pm.kind==='none'&&coveringAll.size===1&&coveringCustom.size===1){
     // 单链自定义编号目录中出现未登记散图（目录名未带链接名时），同样判定为部分清单污染并整链阻断
     blockCustomNameLink([...coveringCustom][0],im.relPath);
     continue;
    }
    // 无法唯一识别为未覆盖标准链接的未登记图片，继续维持 unlisted_in_v2_manifest 阻断
    pushBlocked('unlisted_in_v2_manifest',im.relPath,`「${im.relPath}」未登记在新版导出清单中（可能是同目录残留旧图），已忽略`);
    continue;
   }
  }
  const folderMeta=resolveExternalImageFolderMeta(im.relPath,folderName);
  if(!folderMeta){
   unrecognizedStructureCount++;
   continue;
  }
  const wrongShopSeg=folderMeta.wrapperSegs.map(detectShopFromWrapperSegment).find(s=>s&&s.shopId!==sid);
  if(wrongShopSeg){
   return {ok:false,error:`所选文件夹包含其他店铺目录（${wrongShopSeg.label}），禁止跨店导入`};
  }
  const pm=matchProductByLabel(folderMeta.linkLabel);
  if(pm.kind==='none'){
   unmatchedFolders.add(folderMeta.linkLabel);
   continue;
  }
  if(pm.kind==='ambiguous'){
   pushBlocked('ambiguous_link',im.relPath,`文件夹「${folderMeta.linkLabel}」同时匹配多条已定位链接，已跳过`);
   continue;
  }
  const lp=pm.item;
  if(lp.hasCustomConfigName){
   // 含自定义编号链接禁止走散图按编号/位置回退匹配，立即整链阻断并提示携带完整导出清单重导
   blockCustomNameLink(lp,im.relPath);
   continue;
  }
  const num=parseConfigNumberFromName(folderMeta.fileName);
  if(num===null){
   unmatchedConfigCount++;
   continue;
  }
  if(lp.duplicateNumbers.has(num)){
   pushBlocked('duplicate_version_name',im.relPath,`「${lp.productName}」存在双版同名配置（配置${num}）且缺少新版导出清单，无法仅靠文件名区分版本，请用新版工作台重新导出，或直接使用内置出图`,{workbenchProductId:lp.workbenchProductId,productName:lp.productName,configName:`配置${num}`});
   continue;
  }
  const cfgEntry=lp.byNumber.get(num)||null;
  if(!cfgEntry){
   if(lp.skippedNumbers.has(num)){
    skippedConfigCount++;
    warnings.push(`${lp.productName} 的配置${num}在定位中已设为跳过，未纳入自动换图`);
   }else{
    unmatchedConfigCount++;
   }
   continue;
  }
  usedFallbackScan=true;
  registerMatched(lp,cfgEntry,folderMeta.kind,im,{fromManifest:false,manifestSchemaVersion:0});
 }

 // 兜底清理任何已触发自定义编号散图保护的整链桶，绝不输出半残匹配
 for(const pid of customBlockedProducts)matchedMap.delete(pid);

 const GLOBAL_HARD_BLOCK_CODES=new Set(['path_invalid','path_collision']);
 const globalHardBlockedItems=blockedItems.filter(b=>GLOBAL_HARD_BLOCK_CODES.has(b.code));
 const issuesByProduct=new Map();
 for(const b of blockedItems){
  if(!b.workbenchProductId)continue;
  if(!issuesByProduct.has(b.workbenchProductId))issuesByProduct.set(b.workbenchProductId,[]);
  issuesByProduct.get(b.workbenchProductId).push(b);
 }

 const matchedByProduct=new Map();
 const matchedLinks=[];
 let totalConfigs=0,totalActiveConfigs=0,totalDetail=0,totalSku=0;
 for(const bucket of matchedMap.values()){
  const matchedConfigIds=unique([...bucket.detailByConfigId.keys(),...bucket.skuByConfigId.keys()]);
  if(!matchedConfigIds.length)continue;
  const detailCount=bucket.detailByConfigId.size;
  const skuCount=bucket.skuByConfigId.size;
  const activeConfigCount=Number(bucket.activeConfigCount||matchedConfigIds.length);
  const isPartialConfigs=matchedConfigIds.length<activeConfigCount;
  const linkIssues=issuesByProduct.get(bucket.workbenchProductId)||[];
  const hasLinkIssues=linkIssues.length>0;
  matchedByProduct.set(bucket.workbenchProductId,{
   ...bucket,
   matchedConfigIds,
   detailCount,
   skuCount,
   activeConfigCount,
   isPartialConfigs,
   linkIssues,
   hasLinkIssues
  });
  matchedLinks.push({
   workbenchProductId:bucket.workbenchProductId,
   productName:bucket.productName,
   doudianProductId:bucket.doudianProductId,
   configCount:matchedConfigIds.length,
   activeConfigCount,
   detailCount,
   skuCount,
   isPartialConfigs,
   hasLinkIssues,
   linkIssueCount:linkIssues.length
  });
  totalConfigs+=matchedConfigIds.length;
  totalActiveConfigs+=activeConfigCount;
  totalDetail+=detailCount;
  totalSku+=skuCount;
 }

 const hasAmbiguity=blockedItems.length>0||unmatchedFolders.size>0||unrecognizedStructureCount>0||unmatchedConfigCount>0||conflictedSlots.size>0;
 const isPartialMatch=matchedLinks.some(x=>x.isPartialConfigs);
 const isLegacyManifest=usedLegacyV1Manifest;
 const requiresScopeConfirm=isPartialMatch||isLegacyManifest||usedFallbackScan||hasAmbiguity;

 return {
  ok:true,
  matchedByProduct,
  matchedLinks,
  unmatchedFolders:[...unmatchedFolders],
  blockedItems,
  globalHardBlockedItems,
  warnings:unique(warnings),
  usedV2Manifest,
  isLegacyManifest,
  usedFallbackScan,
  hasAmbiguity,
  isPartialMatch,
  requiresScopeConfirm,
  diagnostics:{
   scannedImages:imageByRel.size,
   matchedImages:totalDetail+totalSku,
   unrecognizedStructureCount,
   unmatchedConfigCount,
   invalidImageCount,
   skippedConfigCount,
   blockedCount:blockedItems.length
  },
  totals:{
   links:matchedLinks.length,
   configs:totalConfigs,
   totalActiveConfigs,
   detailImages:totalDetail,
   skuImages:totalSku
  }
 };
}

/**
 * 外部导出文件夹按链接独立评估自动发布闸门（Per-Link Gate）：
 * - 不再因为文件夹含无关未匹配目录、旧版目录回退或局部覆盖而一刀切锁死全部商品的「自动发布」；
 * - 存在至少 1 条无本链文件冲突/校验拦截的已匹配商品时，核对命中范围后即可放行该批无异常商品自动发布，
 *   自身含冲突或校验拦截的单条商品仍严格降级为 autoPublish=false 人工核对。
 */
export function evaluateExternalAutoPublishPolicy(curExt,job,{scopeConfirmed=false}={}){
 if(!curExt){
  return {
   canToggleAutoPublish:true,
   blockedAllReason:'',
   waitingScopeConfirm:false,
   noticeText:'',
   cleanCount:0,
   conflictedCount:0,
   perLinkAllowed:new Map()
  };
 }
 const perLinkAllowed=new Map();
 const globalHardCount=Array.isArray(curExt.globalHardBlockedItems)?curExt.globalHardBlockedItems.length:0;
 const links=Array.isArray(job?.links)?job.links:[];
 const queuedLinks=links.filter(l=>l&&l.status===LINK_STATES.queued);
 const evalLinks=queuedLinks.length?queuedLinks:(Array.isArray(curExt.matchedLinks)?curExt.matchedLinks:[]);
 let cleanCount=0;
 let conflictedCount=0;

 for(const item of evalLinks){
  const pid=cleanText(item?.workbenchProductId);
  if(!pid)continue;
  if(globalHardCount>0){
   perLinkAllowed.set(pid,false);
   conflictedCount++;
   continue;
  }
  const bucket=curExt.matchedByProduct?.get(pid)||null;
  if(!bucket||bucket.hasLinkIssues){
   perLinkAllowed.set(pid,false);
   conflictedCount++;
   continue;
  }
  const targets=Array.isArray(item?.targets)?item.targets:[];
  let missingRequested=false;
  for(const t of targets){
   if(t.wantDetail&&!bucket.detailByConfigId?.has(t.configId)){missingRequested=true;break;}
   if(t.wantSku&&!bucket.skuByConfigId?.has(t.configId)){missingRequested=true;break;}
  }
  if(missingRequested){
   perLinkAllowed.set(pid,false);
   conflictedCount++;
  }else{
   perLinkAllowed.set(pid,true);
   cleanCount++;
  }
 }

 if(globalHardCount>0){
  return {
   canToggleAutoPublish:false,
   blockedAllReason:'所选文件夹存在越界或路径冲突文件，已禁用自动发布并转为人工核对',
   waitingScopeConfirm:false,
   noticeText:'所选文件夹存在越界或路径冲突文件，已禁用自动发布并转为人工核对',
   cleanCount:0,
   conflictedCount,
   perLinkAllowed
  };
 }

 if(cleanCount===0){
  const reason='当前所选已匹配商品均存在文件冲突、校验拦截或缺图，已自动关闭自动发布并转为人工核对';
  return {
   canToggleAutoPublish:false,
   blockedAllReason:reason,
   waitingScopeConfirm:false,
   noticeText:reason,
   cleanCount:0,
   conflictedCount,
   perLinkAllowed
  };
 }

 const waitingScopeConfirm=Boolean(curExt.requiresScopeConfirm&&!scopeConfirmed);
 const unmatchedCount=Array.isArray(curExt.unmatchedFolders)?curExt.unmatchedFolders.length:0;
 let noticeText='';
 if(conflictedCount>0){
  noticeText=`其中 ${conflictedCount} 条已匹配商品含冲突或校验拦截，将自动转人工核对；其余 ${cleanCount} 条无异常商品${waitingScopeConfirm?'核对命中范围并':''}开启「自动发布」后可自动发布`;
 }else if(unmatchedCount>0){
  noticeText=`已跳过 ${unmatchedCount} 个未匹配目录（不参与本次换图）；${waitingScopeConfirm?'勾选下方范围确认后，即可':'已核对命中范围，可'}开启上方「自动发布（仅无异常商品）」，仅对无异常的已匹配商品自动发布`;
 }else if(curExt.requiresScopeConfirm){
  noticeText=waitingScopeConfirm
   ? '勾选下方命中范围确认后，可开启上方「自动发布（仅无异常商品）」，仅对无异常的已匹配商品自动发布'
   : '已核对命中范围，可按需开启上方「自动发布（仅无异常商品）」，其余未提供图片的配置保持原图';
 }

 return {
  canToggleAutoPublish:!waitingScopeConfirm,
  blockedAllReason:'',
  waitingScopeConfirm,
  noticeText,
  cleanCount,
  conflictedCount,
  perLinkAllowed
 };
}
