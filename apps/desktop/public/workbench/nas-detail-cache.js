/** 只缓存已保存的 NAS 详情。账号、部署和店铺均是 IndexedDB 复合主键的一部分。 */
const database='diy-nas-details',store='details',fences='catalog-fences',versions='confirmed-versions';
const generations=new WeakMap();
export const nasVersionNumber=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
export const newerNasVersion=(a,b)=>nasVersionNumber(a)&&(!nasVersionNumber(b)||BigInt(a)>BigInt(b));
export function createNasDetailCache({indexedDB=globalThis.indexedDB,keyRange=globalThis.IDBKeyRange}={}){
 let opening;
 const epoch=()=>indexedDB?generations.get(indexedDB)??0:0;
 function db(){
  if(!indexedDB||!keyRange)return Promise.resolve(null);
  return opening??=new Promise((resolve,reject)=>{
   const request=indexedDB.open(database,3);
   request.onupgradeneeded=event=>{
    if(event.oldVersion<1)request.result.createObjectStore(store);
    if(event.oldVersion<2)request.result.createObjectStore(fences);
    if(!request.result.objectStoreNames.contains(versions))request.result.createObjectStore(versions);
   };
   request.onsuccess=()=>{
    const result=request.result;
    result.onversionchange=()=>{result.close();opening=null;};
    resolve(result);
   };
   request.onerror=()=>reject(request.error);
  }).catch(error=>{opening=null;throw error;});
 }
 async function transaction(mode,apply){
  const conn=await db();
  if(!conn)return;
  return new Promise((resolve,reject)=>{
   const tx=conn.transaction([store,fences,versions],mode);
   let result;
   tx.oncomplete=()=>resolve(result?.());
   tx.onabort=()=>reject(tx.error??new Error('NAS 详情缓存事务中断'));
   apply(tx.objectStore(store),read=>{result=read;},tx.objectStore(fences),tx.objectStore(versions));
  });
 }
 const range=scope=>keyRange.bound(scope,[...scope,[]]);
 function prune(scope,active,current=()=>true,fence){
  return transaction('readwrite',(table,finish,markers)=>{
   const keys=table.getAllKeys(range(scope));
   const marker=fence===undefined?null:markers.get(scope);
   const pruneKeys=()=>{
    if(!current())return;
    const retained=new Set();
    for(const key of keys.result){
     if(active.has(key[4]))retained.add(key[4]);else table.delete(key);
    }
    finish(()=>retained);
   };
   if(marker)marker.onsuccess=()=>{if(marker.result?.token===fence)pruneKeys();};
   else keys.onsuccess=pruneKeys;
  });
 }
 return {
  epoch,
  beginCatalogRead:scope=>transaction('readwrite',(table,finish,markers)=>{
   const read=markers.get(scope);
   read.onsuccess=()=>{
    const previous=read.result??{},ticket=(previous.ticket??0)+1;
    markers.put({...previous,ticket},scope);finish(()=>ticket);
   };
  }),
  // 目录标记跨窗口持久化。先前发出的详情只能写入它观察时的那一代目录。
  reconcile:(scope,signature,validDetail,current=()=>true,ticket,indexSignature)=>transaction('readwrite',(table,finish,markers)=>{
   const read=markers.get(scope);
   read.onsuccess=()=>{
    if(!current())return;
    const previous=read.result;
    if(ticket!==undefined&&ticket<(previous?.accepted??0)){finish(()=>null);return;}
    const accepted=ticket??previous?.accepted;
    if(previous?.signature===signature&&(indexSignature===undefined||previous.indexSignature===indexSignature)){
     markers.put({...previous,accepted},scope);finish(()=>previous.token);return;
    }
    const token=crypto.randomUUID();
    markers.put({...previous,signature,token,accepted,...(indexSignature===undefined?{}:{indexSignature})},scope);
    const cursor=table.openCursor(range(scope));
    cursor.onsuccess=()=>{
     const row=cursor.result;
     if(!row||!current())return;
     if(!validDetail(row.value,row.key[4]))row.delete();
     row.continue();
    };
    finish(()=>token);
   };
  }),
  // 回执与详情原文独立持久化。清缓存或刷新索引不会抹除已确认的版本下限。
  confirmVersions:(scope,entries)=>transaction('readwrite',(table,finish,markers,confirmed)=>{
   for(const [id,version] of entries){
    const key=[...scope,id],read=confirmed.get(key);
    read.onsuccess=()=>{if(newerNasVersion(version,read.result))confirmed.put(version,key);};
   }
  }),
  get:(scope,id,fence)=>transaction('readonly',(table,finish,markers,confirmed)=>{
   const read=table.get([...scope,id]);
   const floor=confirmed.get([...scope,id]),marker=fence===undefined?null:markers.get(scope);
   finish(()=>!newerNasVersion(floor.result,read.result?.version)&&(!marker||marker.result?.token===fence)?read.result:undefined);
  }),
  // 网络详情回包后原子读取当前目录标记和已落盘配置版本。只比较版本，不从缓存替换正文。
  currentDetailVersion:(scope,id)=>transaction('readonly',(table,finish,markers,confirmed)=>{
   const key=[...scope,id],marker=markers.get(scope),detail=table.get(key),floor=confirmed.get(key);
   finish(()=>({fence:marker.result?.token,confirmed:floor.result,
    version:newerNasVersion(floor.result,detail.result?.version)?floor.result:detail.result?.version}));
  }),
  putMany:(scope,entries,started,current,fence)=>transaction('readwrite',(table,finish,markers,confirmed)=>{
   // 清理、切店或队列取消期间返回的旧请求，不允许再次写入刚清理的缓存。
   const write=()=>{
    if(started!==epoch()||!current())return;
    for(const [id,{version,document,effective_addons,dependencies,source_archives}] of entries){
     const key=[...scope,id],floor=confirmed.get(key),previous=table.get(key);
     previous.onsuccess=()=>{
      if(started!==epoch()||!current()||newerNasVersion(floor.result,version)||newerNasVersion(previous.result?.version,version))return;
      table.put({version,document,effective_addons,dependencies,...(source_archives?{source_archives}:{})},key);
     };
    }
    finish(()=>true);
   };
   if(fence===undefined){write();return;}
   const read=markers.get(scope);
   read.onsuccess=()=>{if(read.result?.token===fence)write();};
  }),
  prune,
  remove(scope,ids){
   if(indexedDB)generations.set(indexedDB,epoch()+1);
   return transaction('readwrite',table=>{for(const id of ids)table.delete([...scope,id]);});
  },
  clear(scope){
   if(indexedDB)generations.set(indexedDB,epoch()+1);
   return transaction('readwrite',(table,finish,markers)=>{
    if(scope){table.delete(range(scope));markers.delete(scope);}
    else{table.clear();markers.clear();}
   });
  }
 };
}
/** 清除所有成员的已保存详情，草稿和登录数据保存在独立存储。 */
export function clearNasDetailCache(options){return createNasDetailCache(options).clear();}
