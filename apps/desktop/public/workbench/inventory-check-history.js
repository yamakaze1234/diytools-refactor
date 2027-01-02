import {isProductDraft} from './product-drafts.js';
import {inventoryLinks} from './inventory-export.js';

export const STOCK_HISTORY_RETENTION_DAYS=30;
export const STOCK_HISTORY_RETENTION_MS=STOCK_HISTORY_RETENTION_DAYS*86400000;

const legacyKey=shopId=>'diy-stock-replace-history-v1:'+shopId;
const partOk=value=>value&&typeof value.name==='string'&&typeof value.goodsId==='string';
const validRecord=(shopId,row)=>row&&row.shopId===shopId&&typeof row.id==='string'&&
 Number.isFinite(Date.parse(row.savedAt??row.createdAt))&&
 Array.isArray(row.configs)&&row.configs.every(c=>typeof c?.id==='string')&&Array.isArray(row.tasks)&&
 row.tasks.every(task=>task&&partOk(task.before)&&partOk(task.after)&&Array.isArray(task.comparisons));

export const deliveredImageFile=file=>['saved','downloaded'].includes(file?.state);

// 存在未结案的 ERP 未知回执、正在提交/部分确认状态或挂起 NAS 计划的记录受保护，不参与 30 天自动清理。
export function isProtectedStockRecord(row){
 if(!row)return false;
 if(row.matching?.unknown===true)return true;
 if(row.savePhase==='committing'||row.savePhase==='partial')return true;
 if(row.pendingNasPlanId||row.stockPending)return true;
 return false;
}

export function isExpiredStockRecord(row,now=Date.now()){
 if(!row||isProtectedStockRecord(row))return false;
 const stamp=Date.parse(row.savedAt??row.createdAt);
 return Number.isFinite(stamp)&&stamp<now-STOCK_HISTORY_RETENTION_MS;
}

/** 单调合并逐图交付回执：已落盘成功的图片绝不因后续重试或迟到回执回退为失败或待导出。 */
export function mergeStockImageReceipt(record,receipt){
 if(!record||!receipt)return record;
 const batchId=receipt.batchId??record.imageBatch?.id??null;
 if(!batchId)return record;
 const existing=record.imageBatch?.id===batchId?record.imageBatch:null;
 if(existing&&record.imagePhase==='completed'&&Array.isArray(existing.files)&&existing.files.length&&existing.files.every(deliveredImageFile)){
  return record;
 }
 const incoming=new Map((receipt.items??[]).map(item=>[item.key,item]));
 let files;
 if(existing&&Array.isArray(existing.files)&&existing.files.length){
  files=existing.files.map(file=>deliveredImageFile(file)?file:(incoming.get(file.key)?{...file,...incoming.get(file.key)}:file));
  for(const item of receipt.items??[]){
   if(!files.some(file=>file.key===item.key))files.push({...item});
  }
 }else{
  files=(receipt.items??[]).map(item=>({...item}));
 }
 const saved=files.filter(deliveredImageFile);
 const failed=files.filter(file=>file.state==='failed');
 const skipped=files.filter(file=>file.state==='skipped');
 const dirs=[...new Set([...(receipt.directory?[receipt.directory]:[]),...saved.map(file=>file.directory)].filter(Boolean))];
 let imagePhase=receipt.phase;
 if(['queued','rendering','saving','running'].includes(receipt.phase)){
  imagePhase=receipt.phase==='queued'?'queued':'running';
 }else if(receipt.phase==='cancelled'){
  imagePhase='cancelled';
 }else if(files.length&&saved.length+skipped.length===files.length&&failed.length===0&&receipt.phase==='completed'){
  imagePhase='completed';
 }else if(saved.length>0&&(failed.length>0||receipt.phase==='partial'||saved.length+skipped.length<files.length)){
  imagePhase='partial';
 }else if(failed.length>0||receipt.phase==='failed'){
  imagePhase='failed';
 }else if(saved.length===files.length){
  imagePhase='completed';
 }
 return {
  ...record,
  imagePhase,
  images:saved.length,
  directory:dirs.join('；')||record.directory||'',
  imageBatch:{
   id:batchId,
   source:receipt.source??existing?.source??'snapshot',
   directory:dirs.join('；')||receipt.directory||existing?.directory||'',
   total:files.length,
   savedCount:saved.length,
   failedCount:failed.length,
   skippedCount:skipped.length,
   updatedAt:new Date().toISOString(),
   files,
  },
 };
}

/** 旧版同步 localStorage 视图：保留 3 条兼容旧单测与 ERP 取消回执同步桥接。 */
export function stockHistory(shopId,storage=globalThis.localStorage,owner=null){
 // 新账号的 ERP 桥接摘要使用独立键，原店铺历史仍由 IndexedDB 兼容读取。
 const key=legacyKey(shopId)+(owner?':'+owner:'');
 const valid=row=>validRecord(shopId,row);
 const read=()=>{try{const rows=JSON.parse(storage?.getItem(key)??'[]');return Array.isArray(rows)?rows.filter(valid).slice(0,3):[];}catch{return [];}};
 const save=row=>{if(!valid(row))throw Error('替换记录无效');storage?.setItem(key,JSON.stringify([row,...read().filter(old=>old.id!==row.id)].slice(0,3)));};
 const update=(id,fields)=>{const rows=read(),row=rows.find(row=>row.id===id);if(!row)return;Object.assign(row,fields);storage?.setItem(key,JSON.stringify(rows));};
 return {read,save,update};
}

/** 构造换件任务记录：支持写前预记（committing）、确认回执、失败原因与独立导图阶段。 */
export function stockHistoryRecord(approved,shop,options={}){
 const nowIso=options.nowIso??new Date().toISOString();
 return {
  id:options.id??crypto.randomUUID(),
  shopId:shop.id,
  shopName:shop.name,
  createdAt:nowIso,
  savedAt:nowIso,
  savePhase:options.savePhase??'confirmed',
  saveError:options.saveError??'',
  operationIds:Array.isArray(options.operationIds)?[...options.operationIds]:[],
  nasPlanId:options.nasPlanId??null,
  pendingNasPlanId:options.pendingNasPlanId??null,
  draftSkippedCount:Number.isInteger(options.draftSkippedCount)?options.draftSkippedCount:0,
  configs:approved.changes.map(row=>({id:row.id,name:row.name,productId:row.productId,product:row.product})),
  tasks:approved.taskPlans.map(task=>({before:{goodsId:task.issue.goodsId,name:task.issue.name,erp:task.issue.erp,tax:task.issue.tax},
   after:{goodsId:task.replacement.goodsId,name:task.replacement.name,erp:task.replacement.erp,tax:task.replacement.tax},
   qty:task.qty,adjustment:task.delta/100,comparisons:task.changes.flatMap(row=>row.comparisons??[])})),
  exportOptions:options.exportOptions?structuredClone(options.exportOptions):null,
  imagePhase:options.imagePhase??'idle',
  imageBatch:null,
  hasSnapshot:Boolean(options.hasSnapshot),
  directory:'',
  images:0,
 };
}

/** 捕获受影响链接变更后的完整渲染快照（仅含在用正式配置，不含 PNG 字节，保留整链顺序供图号对齐）。 */
export function buildStockReplacementSnapshots(configs,shopId,approved){
 const productIds=new Set(approved?.productIds??[]);
 const afterById=new Map((approved?.changes??[]).map(row=>[row.id,row.after]));
 const groups=inventoryLinks(configs,shopId).filter(g=>productIds.has(g.id));
 return groups.flatMap(g=>g.configs.filter(c=>!c.deletedAt&&!isProductDraft(c)).map(c=>structuredClone(afterById.get(c.id)??c)));
}

function normalizeRecord(shopId,raw){
 if(!raw||raw.shopId!==shopId)return null;
 const stamp=raw.savedAt??raw.createdAt;
 return {
  ...raw,
  createdAt:raw.createdAt??stamp,
  savedAt:raw.savedAt??stamp,
  savePhase:raw.savePhase??'confirmed',
  saveError:raw.saveError??'',
  operationIds:Array.isArray(raw.operationIds)?raw.operationIds:[],
  nasPlanId:raw.nasPlanId??null,
  pendingNasPlanId:raw.pendingNasPlanId??null,
  draftSkippedCount:Number.isInteger(raw.draftSkippedCount)?raw.draftSkippedCount:0,
  imagePhase:raw.imagePhase??(raw.images>0?'completed':'idle'),
  imageBatch:raw.imageBatch??null,
  hasSnapshot:Boolean(raw.hasSnapshot),
  directory:raw.directory??'',
  images:Number.isFinite(raw.images)?raw.images:0,
 };
}

/**
 * 检查库存任务记录 IndexedDB 双表存储（records 摘要表 + snapshots 按需配置快照表）：
 * - 平滑兼容并只读迁移旧 localStorage（diy-stock-replace-history-v1:<shopId>）记录；
 * - 自动执行 30 天保留清理，并保护存在未结案 unknown 回执或待确认计划的记录；
 * - 无 IndexedDB 的最小测试环境自动降级到内存双表（仍具备完整 30 天清理与快照能力）。
 */
export function stockHistoryStore(shopId,{indexedDB:idb=globalThis.indexedDB,legacyStorage=globalThis.localStorage,now=()=>Date.now(),owner=null}={}){
 const legacy=legacyStorage?stockHistory(shopId,legacyStorage,owner):null;
 const visible=row=>!row?.stockOwner||row.stockOwner===owner;
 const memRecords=new Map(),memSnapshots=new Map();
 let opened,migrated=false;

 const open=()=>opened??=new Promise((resolve,reject)=>{
  if(!idb)return resolve(null);
  const req=idb.open('diy-stock-history-v2:'+shopId,1);
  req.onupgradeneeded=()=>{
   const db=req.result;
   if(!db.objectStoreNames.contains('records'))db.createObjectStore('records');
   if(!db.objectStoreNames.contains('snapshots'))db.createObjectStore('snapshots');
  };
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error||Error('库存任务记录库打开失败'));
 });

 async function tx(write,run){
  const db=await open();
  if(!db)return run(null,null);
  return new Promise((resolve,reject)=>{
   const t=db.transaction(['records','snapshots'],write?'readwrite':'readonly');
   t.onabort=()=>reject(t.error||Error('库存任务记录写入失败'));
   try{
    const out=run(t.objectStore('records'),t.objectStore('snapshots'));
    t.oncomplete=()=>resolve(out?.result);
   }catch(error){t.abort();reject(error);}
  });
 }

 const sortRecords=rows=>rows.filter(visible)
  .map(row=>normalizeRecord(shopId,row))
  .filter(Boolean)
  .sort((a,b)=>(Date.parse(b.savedAt??b.createdAt)||0)-(Date.parse(a.savedAt??a.createdAt)||0));

 function mirrorLegacy(row){
  if(!legacy||!row||row.savePhase==='failed')return;
  try{
   const existing=legacy.read().find(old=>old.id===row.id);
   // 若旧桥接层已由 releaseStockMatch 明确取消同一任务，晚到的异步 IndexedDB 写入不得覆盖取消状态。
   if(existing&&row.matching?.unknown&&existing.cancelledJobs?.includes(row.matching.jobId))return;
   const compact={id:row.id,shopId:row.shopId,stockOwner:row.stockOwner,shopName:row.shopName,savedAt:row.savedAt,configs:row.configs,tasks:row.tasks,
    directory:row.directory||'',images:row.images||0,
    ...(row.matching?{matching:row.matching}:{}),...(row.omitted?{omitted:row.omitted}:{}),
    ...(row.cancelledJobs?{cancelledJobs:row.cancelledJobs}:{})};
   if(existing)legacy.update(row.id,compact);
   else if(row.savePhase==='confirmed'||row.matching)legacy.save(compact);
  }catch{/* 仅作同步桥接，localStorage 配额或异常不阻断 IndexedDB 主记录。 */}
 }

 async function importLegacyOnce(){
  if(migrated||!legacy)return;
  migrated=true;
  const legacyRows=legacy.read();
  if(!legacyRows.length)return;
  await tx(true,r=>{
   if(!r){
    for(const row of legacyRows){
     if(!memRecords.has(row.id))memRecords.set(row.id,normalizeRecord(shopId,{...row,migratedFromLegacy:true,hasSnapshot:false}));
    }
    return {result:null};
   }
   const all=r.getAll(),out={result:null};
   all.onsuccess=()=>{
    const existing=new Map((all.result??[]).map(item=>[item.id,item]));
    for(const row of legacyRows){
     const current=existing.get(row.id);
     if(!current){
      r.put(normalizeRecord(shopId,{...row,migratedFromLegacy:true,hasSnapshot:false}),row.id);
     }else if(row.matching&&JSON.stringify(row.matching)!==JSON.stringify(current.matching)){
      // 同步 erp-matching-ui 通过 legacy stockHistory 写入的取消/释放回执。
      r.put({...current,matching:row.matching,cancelledJobs:row.cancelledJobs??current.cancelledJobs},row.id);
     }
    }
   };
   return out;
  });
 }

 async function syncLegacyMatchingBack(){
  if(!legacy)return;
  const legacyRows=legacy.read();
  if(!legacyRows.length)return;
  const byId=new Map(legacyRows.map(row=>[row.id,row]));
  await tx(true,r=>{
   if(!r){
    for(const [id,row] of byId){
     const cur=memRecords.get(id);
     if(!cur){memRecords.set(id,normalizeRecord(shopId,{...row,migratedFromLegacy:true,hasSnapshot:false}));continue;}
     if(JSON.stringify(row.matching)!==JSON.stringify(cur.matching)||JSON.stringify(row.cancelledJobs)!==JSON.stringify(cur.cancelledJobs)){
      const nextCancelled=row.cancelledJobs??(row.matching?.unknown?undefined:cur.cancelledJobs);
      memRecords.set(id,{...cur,matching:row.matching,...(nextCancelled?{cancelledJobs:nextCancelled}:{cancelledJobs:undefined})});
     }
    }
    return {result:null};
   }
   const all=r.getAll(),out={result:null};
   all.onsuccess=()=>{
    const existing=new Map((all.result??[]).map(item=>[item.id,item]));
    for(const [id,row] of byId){
     const cur=existing.get(id);
     if(!cur){r.put(normalizeRecord(shopId,{...row,migratedFromLegacy:true,hasSnapshot:false}),id);continue;}
     if(JSON.stringify(row.matching)!==JSON.stringify(cur.matching)||JSON.stringify(row.cancelledJobs)!==JSON.stringify(cur.cancelledJobs)){
      const next={...cur,matching:row.matching};
      const nextCancelled=row.cancelledJobs??(row.matching?.unknown?undefined:cur.cancelledJobs);
      if(nextCancelled)next.cancelledJobs=nextCancelled;else delete next.cancelledJobs;
      r.put(next,id);
     }
    }
   };
   return out;
  });
 }

 async function purgeExpired(at=now()){
  return tx(true,(r,s)=>{
   if(!r){
    const deletedIds=[],protectedIds=[];
    for(const [id,row] of [...memRecords.entries()]){
     if(row.shopId!==shopId||!visible(row))continue;
     if(isProtectedStockRecord(row)){protectedIds.push(id);continue;}
     if(isExpiredStockRecord(row,at)){memRecords.delete(id);memSnapshots.delete(id);deletedIds.push(id);}
    }
    return {result:{deletedIds,protectedIds}};
   }
   const all=r.getAll(),out={result:{deletedIds:[],protectedIds:[]}};
   all.onsuccess=()=>{
    for(const row of all.result??[]){
     if(!row||row.shopId!==shopId||!visible(row))continue;
     if(isProtectedStockRecord(row)){out.result.protectedIds.push(row.id);continue;}
     if(isExpiredStockRecord(row,at)){
      r.delete(row.id);s.delete(row.id);
      out.result.deletedIds.push(row.id);
     }
    }
   };
   return out;
  });
 }

 async function list({skipPurge=false}={}){
  await importLegacyOnce();
  await syncLegacyMatchingBack();
  if(!skipPurge)await purgeExpired(now());
  const rows=await tx(false,r=>r?r.getAll():{result:[...memRecords.values()]});
  return sortRecords(rows??[]);
 }

 async function get(id){
  await importLegacyOnce();
  const row=await tx(false,r=>r?r.get(id):{result:memRecords.get(id)??null});
  if(!visible(row))throw Error('当前账号无法访问该记录');
  return normalizeRecord(shopId,row);
 }

 async function getSnapshots(id){
  if(!await get(id))return null;
  const data=await tx(false,(_,s)=>s?s.get(id):{result:memSnapshots.get(id)??null});
  return Array.isArray(data)?data:null;
 }

 async function save(record,snapshots=null){
  if(!validRecord(shopId,record)||!visible(record))throw Error('替换记录无效');
  if(owner)record={...record,stockOwner:owner};
  const normalized=normalizeRecord(shopId,{...record,hasSnapshot:Array.isArray(snapshots)?snapshots.length>0:Boolean(record.hasSnapshot)});
  await tx(true,(r,s)=>{
   if(!r){
    memRecords.set(normalized.id,structuredClone(normalized));
    if(Array.isArray(snapshots))memSnapshots.set(normalized.id,structuredClone(snapshots));
    return {result:normalized};
   }
   r.put(normalized,normalized.id);
   if(Array.isArray(snapshots))s.put(snapshots,normalized.id);
   return {result:normalized};
  });
  mirrorLegacy(normalized);
  return normalized;
 }

 // 多窗口回读按已确认操作号前缀推进，较旧的对话框不能把已结束记录改回挂起。
 function mergeUpdate(current,fields){
  if(!visible(current)||!visible(fields))return null;
  if(fields.stockProgress&&current.nasPlanId){
   if(current.nasPlanId!==fields.nasPlanId||current.operationIds?.some((op,i)=>fields.operationIds[i]!==op)||
    (current.stockProgress&&!current.pendingNasPlanId&&fields.pendingNasPlanId))return current;
  }
  return normalizeRecord(shopId,{...current,...fields});
 }
 async function update(id,fields){
  if(legacy&&fields?.matching?.unknown){
   const mirror=legacy.read().find(row=>row.id===id);
   if(mirror?.cancelledJobs?.includes(fields.matching.jobId))return get(id);
  }
  const updated=await tx(true,r=>{
   if(!r){
    const current=memRecords.get(id);
    if(!current)return {result:null};
    const next=mergeUpdate(current,fields);
    if(!next)return {result:null};
    memRecords.set(id,structuredClone(next));
    return {result:next};
   }
   const req=r.get(id),out={result:null};
   req.onsuccess=()=>{
    const current=req.result;
    if(!current)return;
    const next=mergeUpdate(current,fields);
    if(!next)return;
    r.put(next,id);out.result=next;
   };
   return out;
  });
  if(updated)mirrorLegacy(updated);
  return updated;
 }

 async function mergeImageReceipt(id,batchId,receipt){
  const updated=await tx(true,r=>{
   if(!r){
    const current=memRecords.get(id);
    if(!current)return {result:null};
    const next=mergeStockImageReceipt(current,{...receipt,batchId});
    memRecords.set(id,structuredClone(next));
    return {result:next};
   }
   const req=r.get(id),out={result:null};
   req.onsuccess=()=>{
    const current=req.result;
    if(!current)return;
    const next=mergeStockImageReceipt(current,{...receipt,batchId});
    r.put(next,id);out.result=next;
   };
   return out;
  });
  if(updated)mirrorLegacy(updated);
  return updated;
 }

 return {list,get,getSnapshots,save,update,mergeImageReceipt,purgeExpired};
}

// 组件清空的是当前会话，磁盘回执仍可查看。仅释放明确未执行的编号和此前未勾选项。
export function releaseStockMatch(task,scope){
 if(!task.recordId?.startsWith('stock-')||!scope?.history||scope.shop!==task.resumeShop||
    !task.direct||!task.updateOnly||task.active!==false||task.reviewCount!==0||
    !['partial','failed','stopped'].includes(task.phase))return false;
 const id=task.recordId.slice(6),record=scope.history.read().find(row=>row.id===id);
 const prior=record?.matching,remaining=task.resumeIds,queued=prior?.queued??[];
 if(!prior?.unknown||prior.jobId!==task.id||!Array.isArray(prior.ids)||prior.ids.length!==task.total||
    !Array.isArray(remaining)||!remaining.length||remaining.length!==task.remainingCount||
    !Array.isArray(queued)||!Array.isArray(task.unfinishedIds))return false;
 const all=new Set(record.configs.map(c=>c.id)),sent=new Set(prior.ids);
 if(sent.size!==task.total||prior.ids.some(key=>!all.has(key))||
    queued.some(key=>!all.has(key)||sent.has(key))||new Set(remaining).size!==remaining.length||
    remaining.some(key=>!sent.has(key)||!task.unfinishedIds.includes(key)))return false;
 const matching={jobId:task.id,unknown:false,ids:[...new Set([...remaining,...queued])]};
 scope.history.update(id,{matching,cancelledJobs:[...(record.cancelledJobs??[]),task.id]});
 return true;
}
