import {closedReplaceTask as closed,LINK_STATES,normalizeStoredTask,sortReplaceTasks,stableDigest} from './detail-replace-model.js';

export const RETENTION_MS=30*24*60*60*1000;
// 独立的数组键与旧候选清单字符串店铺键互不相交，无需升级或重建旧库。
// 同店、同内部键、同发布操作才能核销。核销键不依赖某个历史副本的存活期。
const settledKey=['replace-history','settled'];
export const intentKey=(shopId,pid,op)=>shopId&&pid&&typeof op==='string'&&op.trim()?JSON.stringify([shopId,pid,op]):null;
export function resolvedLink(l,shopId,settled){
 if(l?.status==='committed'||!settled.has(intentKey(shopId,l?.workbenchProductId,l?.commitIntent?.operationId)))return l;
 return {...l,commitIntent:null,lastReconcileOutcome:null,status:'blocked',blockers:['此发布操作已在其他任务核对解锁，请重新检查']};
}
const cleanupKey=['replace-history','lastSweep'];
// 删除标记和任务位于同一表；旧窗口即使仍有任务内存副本，也无法保存或重新接续它。
const deletedKey=id=>['removed-task',id];
export function canDeleteReplaceJob(job){
 return !!job?.links?.length&&job.links.every(l=>!(
  [LINK_STATES.preflight,LINK_STATES.replacing,LINK_STATES.readyForTakeover,LINK_STATES.submittedPendingVerify,
   LINK_STATES.unknownOutcome,LINK_STATES.reconcileOnly,LINK_STATES.underReview].includes(l.status)||
  l.commitIntent&&l.status!==LINK_STATES.committed
 ));
}
const deletedError=()=>Object.assign(Error('本机换图任务已删除，请刷新任务列表'),{code:'REPLACE_TASK_DELETED'});
const sameLink=(a,b)=>!!a&&!!b&&stableDigest({...a,allTargets:a.allTargets||a.targets||[]})===
 stableDigest({...b,allTargets:b.allTargets||b.targets||[]});
const changedError=()=>Error('任务已变化，请重新打开核对');

// 只有本机观察到的结案转换才能计时。旧行读取和再次保存都不把更新时间当作结束时间。
function stampClosed(next,previous,now){
 delete next.endedAt;
 if(!closed(next))return;
 if(!closed(previous))next.endedAt=now;
 else if(previous.endedAt!=null)next.endedAt=previous.endedAt;
}
export function canExpire(job,shopId,now){
 return job?.schema==='doudian.replace-job.v1'&&job.shopId===shopId&&closed(job)&&
  Number.isSafeInteger(job.createdAt)&&job.createdAt>0&&Number.isSafeInteger(job.endedAt)&&
  job.endedAt>=job.createdAt&&job.endedAt<=now-RETENTION_MS;
}

// 同一批的多个窗口只补尚未关联的链接，不用旧计划覆盖已完成、正在执行或待核验的链接。
function mergeBatch(existing,incoming){
 if(!existing)return incoming;
 if(existing.batchId!==incoming.batchId||existing.shopId!==incoming.shopId)throw Error('批次身份不一致');
 const ids=new Set(existing.links.map(l=>l.workbenchProductId));
 const added=incoming.links.filter(l=>!ids.has(l.workbenchProductId));
 if(!added.length)return existing;
 // 二次核对并行窗口在预检后追加的后台商品，不能在合并时形成一对多。
 if(added.some(link=>existing.links.some(old=>old.doudianProductId===link.doudianProductId)))
  throw Error('同批已有其他链接占用此后台商品，请核对定位');
 const merged={...existing,links:[...existing.links,...added],batchReport:incoming.batchReport,
  selectedProductIds:[...ids,...added.map(l=>l.workbenchProductId)],updatedAt:incoming.updatedAt,
  targetConfigsByPid:{...incoming.targetConfigsByPid,...existing.targetConfigsByPid}};
 delete merged.endedAt;
 return merged;
}

function mergeTaskLink(before,job,{previous,valid}){
 if(!valid()||before?.shopId!==job.shopId)throw changedError();
 const id=previous.workbenchProductId;
 const next=job.links.find(l=>l.workbenchProductId===id);
 const idx=before.links.findIndex(l=>l.workbenchProductId===id);
 if(!next||idx<0||!sameLink(before.links[idx],previous))throw changedError();
 const links=[...before.links];
 links[idx]=next;
 return {...before,links,updatedAt:job.updatedAt};
}

// 合并同一任务的独立链接。旧窗口未编辑的链接采用已存记录，同一链接两边改动则拒写。
function mergeTaskChanges(before,incoming,base){
 if(!base)return incoming;
 if(!before||before.shopId!==incoming.shopId)throw changedError();
 const key=l=>l.workbenchProductId;
 const prior=new Map(base.links.map(l=>[key(l),l]));
 const latest=new Map(before.links.map(l=>[key(l),l]));
 const wanted=new Map(incoming.links.map(l=>[key(l),l]));
 for(const id of new Set([...prior.keys(),...wanted.keys()])){
  const a=prior.get(id),b=wanted.get(id),c=latest.get(id);
  if(a===b||sameLink(a,b))continue;
  if(c!==a&&!sameLink(c,a)&&c!==b&&!sameLink(c,b))throw changedError();
  if(b)latest.set(id,b);
  else latest.delete(id);
 }
 return {...incoming,links:[...latest.values()]};
}

// 批量自动换图任务持久化存储（按分店独立隔离，容量不跟随界面显示条数；IndexedDB + 内存存储用于离线单测）。
export function createMemoryReplaceStore(defaultShopId=''){
 const jobs=new Map();
 const candidates=new Map();
 const deleted=new Set();
 return {
  async addBatchLinks(job,{guard}={}){
   guard?.();
   if(deleted.has(job.jobId))throw deletedError();
   const merged=mergeBatch(jobs.get(job.jobId),job);
   jobs.set(job.jobId,structuredClone(merged));
   return structuredClone(merged);
  },
  async saveJob(job,{updateLink=null,base=null}={}){
   const norm=normalizeStoredTask(job,defaultShopId);
   if(!norm)throw Error('无效的换图任务记录');
   if(deleted.has(norm.jobId))throw deletedError();
   const before=jobs.get(norm.jobId);
   const next=updateLink?mergeTaskLink(before,norm,updateLink):mergeTaskChanges(before,norm,base);
   stampClosed(next,before,Date.now());
   jobs.set(next.jobId,structuredClone(next));
   return structuredClone(next);
  },
  async getJob(jobId){
   return jobs.has(jobId)?normalizeStoredTask(jobs.get(jobId),defaultShopId):null;
  },
  async deleteJob(jobId,{expectedUpdatedAt}={}){
   const before=jobs.get(jobId);
   if(!before||!canDeleteReplaceJob(before)||expectedUpdatedAt!==undefined&&before.updatedAt!==expectedUpdatedAt)throw changedError();
   jobs.delete(jobId);
   deleted.add(jobId);
  },
  async isDeleted(jobId){return deleted.has(jobId);},
  async listJobs(shopId=defaultShopId){
   return sortReplaceTasks([...jobs.values()].filter(j=>!shopId||j.shopId===shopId));
  },
  async saveCandidates(shopId,list){candidates.set(shopId,structuredClone(list));return structuredClone(list);},
  async loadCandidates(shopId){return structuredClone(candidates.get(shopId)||[]);},
  async clearCandidates(shopId){candidates.delete(shopId);}
 };
}

export function createReplaceStore(shopId,{dbFactory=typeof indexedDB!=='undefined'?indexedDB:null,now=Date.now}={}){
 if(!dbFactory)return createMemoryReplaceStore(shopId);
 let opened=null;
 const open=()=>{
  if(opened)return opened;
  const p=new Promise((resolve,reject)=>{
   const req=dbFactory.open('diy-doudian-replace-v1:'+shopId,1);
   req.onupgradeneeded=()=>{
    const db=req.result;
    if(!db.objectStoreNames.contains('jobs'))db.createObjectStore('jobs');
    if(!db.objectStoreNames.contains('candidates'))db.createObjectStore('candidates');
   };
   req.onsuccess=()=>resolve(req.result);
   req.onerror=()=>{opened=null;reject(req.error);};
  });
  opened=p;
  return p;
 };
 async function tx(storeName,write,fn,extra=[]){
  const db=await open();
  return new Promise((resolve,reject)=>{
   const t=db.transaction([storeName,...extra],write?'readwrite':'readonly');
   let result,failure;
   t.oncomplete=()=>resolve(result);
   t.onabort=()=>reject(failure||t.error||Error('换图任务存储写入失败'));
   try{
    const req=fn(t.objectStore(storeName),err=>{failure=err;t.abort();},t);
    if(req&&typeof req==='object'&&'onsuccess' in req)req.onsuccess=()=>{result=req.result;};
    else result=req;
   }catch(e){t.abort();reject(e);}
  });
 }
 // 计时、逐行复核和删除在同一读写事务中。并发窗口只能有一个进入到期扫描，失败时水位一并回滚。
 async function sweep(){
  const db=await open();
  return new Promise((resolve,reject)=>{
   const transaction=db.transaction(['jobs','candidates'],'readwrite');
   const meta=transaction.objectStore('candidates'),jobs=transaction.objectStore('jobs');
   const result={scanned:false,removed:0};
   transaction.oncomplete=()=>resolve(result);
   transaction.onabort=()=>reject(transaction.error||Error('换图记录清理未完成'));
   const last=meta.get(cleanupKey);
   last.onsuccess=()=>{
    const time=now();
    if(!Number.isSafeInteger(time)||time<=0)return;
    if(Number.isSafeInteger(last.result)&&time-last.result<RETENTION_MS)return;
    result.scanned=true;
    const cursor=jobs.openCursor();
    cursor.onsuccess=()=>{
     const row=cursor.result;
     if(!row){meta.put(time,cleanupKey);return;}
     if(row.key===row.value?.jobId&&canExpire(row.value,shopId,time)){
      row.delete();
      result.removed++;
     }
     row.continue();
    };
   };
  });
 }
 return {
  sweep,
  // 预览后其他窗口可能已接单。检查并写入在同一事务完成，删除过的同批也不复活。
  async addRecovery(job,guard){
   if(!job.recoveryPlan||job.shopId!==shopId||job.batchId||!job.links.length||
    job.links.some(l=>l.status!=='queued'||l.batchProof))throw Error('补建任务身份不符');
   await tx('jobs',true,(s,abort)=>{
    const removed=s.get(deletedKey(job.jobId)),all=s.getAll();
    all.onsuccess=()=>{
     try{
      if(removed.result||all.result.some(j=>j.jobId===job.jobId))throw changedError();
      guard(all.result.filter(j=>j?.shopId===shopId&&j.links));
      s.add(job,job.jobId);
     }catch(error){abort(error);}
    };
   });
   return job;
  },
  async addBatchLinks(job,{guard,signal}={}){
   if(!job.batchId||job.jobId!==job.batchId||job.shopId!==shopId)throw Error('批次或店铺不符');
   let merged;
   await tx('jobs',true,(s,abort,t)=>{
    // 仅在事务仍活动时允许提交，停止或切换账号后禁止迟到写入。
    guard?.();
    const stop=()=>{try{t.abort();}catch{/* 已完成事务由任务回读判定 */}};
    signal?.addEventListener('abort',stop,{once:true});
    for(const event of ['complete','abort'])t.addEventListener(event,()=>signal?.removeEventListener('abort',stop),{once:true});
    const tombstone=s.get(deletedKey(job.jobId));
    const previous=s.get(job.jobId);
    previous.onsuccess=()=>{
     if(tombstone.result){abort(deletedError());return;}
     // IDB 事件回调内的业务异常必须显式回滚，避免冒泡为未捕获 AbortError。
     try{
      guard?.();
      merged=mergeBatch(previous.result,job);
      if(merged!==previous.result)s.put(merged,job.jobId);
     }catch(error){abort(error);}
    };
   });
   return structuredClone(merged);
  },
  settled:async()=>new Set(await tx('candidates',false,s=>s.get(settledKey))),
  saveJob:async(job,{settle=null,resume=null,updateLink=null,base=null}={})=>{
   const norm=normalizeStoredTask(job,shopId);
   if(!norm)throw Error('无效的换图任务记录');
   if(norm.shopId!==shopId)throw Error('换图任务店铺不匹配');
   let stored=norm;
   await tx('jobs',true,(s,abort,t)=>{
    const tombstone=s.get(deletedKey(norm.jobId));
    tombstone.onsuccess=()=>{if(tombstone.result)abort(deletedError());};
    if(settle){
     const meta=t.objectStore('candidates'),old=meta.get(settledKey);
     old.onsuccess=()=>meta.put([...new Set([...(old.result||[]),settle])],settledKey);
    }
     if(resume){
      // 接续不是新建任务。与正在发布的链接互斥，且不得覆盖其他窗口已变更的任务。
      const all=s.getAll();
      all.onsuccess=()=>{
       const {idx,stamp,cur,valid,isLocked}=resume;
       const before=all.result.find(j=>j.jobId===norm.jobId);
       const link=before?.links?.[idx];
       const locked=all.result.some(j=>j.shopId===shopId&&j.links?.some(l=>
        l.workbenchProductId===cur.workbenchProductId&&isLocked(l)));
        // 同一任务已变化时不得继续整单落盘。另一任务的发布锁只影响本行。
        const staleTask=!valid()||!link||before.updatedAt!==stamp||
         JSON.stringify({...link,allTargets:link.allTargets||link.targets||[]})!==JSON.stringify({...cur,allTargets:cur.allTargets||cur.targets||[]});
        if(locked||staleTask){
         abort(Object.assign(Error('任务、权限或发布状态已变化，请重新核对'),{staleTask}));
        return;
       }
       const links=[...before.links];
       links[idx]=norm.links[idx];
       s.put({...before,links,updatedAt:norm.updatedAt},norm.jobId);
      };
      return;
     }
    const previous=s.get(norm.jobId);
    previous.onsuccess=()=>{
     try{
      stored=updateLink?mergeTaskLink(previous.result,norm,updateLink):mergeTaskChanges(previous.result,norm,base);
      stampClosed(stored,previous.result,now());
      s.put(stored,stored.jobId);
     }catch(err){abort(err);}
    };
   },settle?['candidates']:[]);
   return structuredClone(stored);
  },
  getJob:async jobId=>{
   const raw=await tx('jobs',false,s=>s.get(jobId));
   return raw?normalizeStoredTask(raw,shopId):null;
  },
  deleteJob:(jobId,{expectedUpdatedAt}={})=>tx('jobs',true,(s,abort)=>{
   const request=s.get(jobId);
   request.onsuccess=()=>{
    const row=request.result;
    if(!row||row.shopId!==shopId||!canDeleteReplaceJob(row)||
       expectedUpdatedAt!==undefined&&row.updatedAt!==expectedUpdatedAt){abort(changedError());return;}
    s.put(true,deletedKey(jobId));
    s.delete(jobId);
   };
  }),
  isDeleted:async jobId=>Boolean(await tx('jobs',false,s=>s.get(deletedKey(jobId)))),
  listJobs:async(sid)=>{
   const targetShop=sid||shopId;
   if(targetShop!==shopId)return [];
   const all=(await tx('jobs',false,s=>s.getAll()))||[];
   const settled=new Set(await tx('candidates',false,s=>s.get(settledKey)));
   const matched=all
    .map(j=>normalizeStoredTask(j,targetShop))
    .filter(j=>j&&(!targetShop||j.shopId===targetShop));
   for(const j of matched)j.links=j.links.map(l=>resolvedLink(l,shopId,settled));
   return sortReplaceTasks(matched);
  },
  saveCandidates:(sid,list)=>tx('candidates',true,s=>s.put(structuredClone(list),sid||shopId)),
  loadCandidates:async sid=>(await tx('candidates',false,s=>s.get(sid||shopId)))||[],
  clearCandidates:sid=>tx('candidates',true,s=>s.delete(sid||shopId))
 };
}
