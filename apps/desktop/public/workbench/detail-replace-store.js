import {MAX_HISTORY_TASKS,normalizeStoredTask,pruneRecentTasks} from './detail-replace-model.js';

// 批量自动换图任务持久化存储（按分店独立隔离，默认保留最近 50 条换图记录并永久保护含待确认发布锁定的任务；IndexedDB + 内存存储用于离线单测）。
export function createMemoryReplaceStore(defaultShopId=''){
 const jobs=new Map();
 const candidates=new Map();
 const listForShop=(shopId,maxTasks=MAX_HISTORY_TASKS)=>{
  const target=shopId||defaultShopId;
  const matched=[...jobs.values()]
   .map(j=>normalizeStoredTask(j,target))
   .filter(j=>j&&(!target||j.shopId===target));
  return pruneRecentTasks(matched,maxTasks);
 };
 return {
  async saveJob(job,{maxTasks=MAX_HISTORY_TASKS}={}){
   const norm=normalizeStoredTask(job,defaultShopId);
   if(!norm)throw Error('无效的换图任务记录');
   jobs.set(norm.jobId,structuredClone(norm));
   const shopItems=[...jobs.values()].filter(j=>!norm.shopId||j.shopId===norm.shopId);
   const {evictedIds}=pruneRecentTasks(shopItems,maxTasks);
   for(const eid of evictedIds)jobs.delete(eid);
   return structuredClone(norm);
  },
  async getJob(jobId){
   return jobs.has(jobId)?normalizeStoredTask(jobs.get(jobId),defaultShopId):null;
  },
  async deleteJob(jobId){
   jobs.delete(jobId);
  },
  async listJobs(shopId,{maxTasks=MAX_HISTORY_TASKS}={}){
   return listForShop(shopId,maxTasks).kept.map(j=>structuredClone(j));
  },
  async saveCandidates(shopId,list){candidates.set(shopId,structuredClone(list));return structuredClone(list);},
  async loadCandidates(shopId){return structuredClone(candidates.get(shopId)||[]);},
  async clearCandidates(shopId){candidates.delete(shopId);}
 };
}

export function createReplaceStore(shopId,{dbFactory=typeof indexedDB!=='undefined'?indexedDB:null}={}){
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
 async function tx(storeName,write,fn){
  const db=await open();
  return new Promise((resolve,reject)=>{
   const t=db.transaction([storeName],write?'readwrite':'readonly');
   let result;
   t.oncomplete=()=>resolve(result);
   t.onabort=()=>reject(t.error||Error('换图任务存储写入失败'));
   try{
    const req=fn(t.objectStore(storeName));
    if(req&&typeof req==='object'&&'onsuccess' in req)req.onsuccess=()=>{result=req.result;};
    else result=req;
   }catch(e){t.abort();reject(e);}
  });
 }
 return {
  saveJob:async(job,{maxTasks=MAX_HISTORY_TASKS}={})=>{
   const norm=normalizeStoredTask(job,shopId);
   if(!norm)throw Error('无效的换图任务记录');
   await tx('jobs',true,s=>s.put(structuredClone(norm),norm.jobId));
   const all=(await tx('jobs',false,s=>s.getAll()))||[];
   const sameShop=all.filter(j=>!norm.shopId||!j?.shopId||j.shopId===norm.shopId);
   const {evictedIds}=pruneRecentTasks(sameShop,maxTasks);
   if(evictedIds.length){
    await tx('jobs',true,s=>{
     for(const eid of evictedIds)s.delete(eid);
    });
   }
   return structuredClone(norm);
  },
  getJob:async jobId=>{
   const raw=await tx('jobs',false,s=>s.get(jobId));
   return raw?normalizeStoredTask(raw,shopId):null;
  },
  deleteJob:jobId=>tx('jobs',true,s=>s.delete(jobId)),
  listJobs:async(sid,{maxTasks=MAX_HISTORY_TASKS}={})=>{
   const targetShop=sid||shopId;
   const all=(await tx('jobs',false,s=>s.getAll()))||[];
   const matched=all
    .map(j=>normalizeStoredTask(j,targetShop))
    .filter(j=>j&&(!targetShop||j.shopId===targetShop));
   return pruneRecentTasks(matched,maxTasks).kept;
  },
  saveCandidates:(sid,list)=>tx('candidates',true,s=>s.put(structuredClone(list),sid||shopId)),
  loadCandidates:async sid=>(await tx('candidates',false,s=>s.get(sid||shopId)))||[],
  clearCandidates:sid=>tx('candidates',true,s=>s.delete(sid||shopId))
 };
}
