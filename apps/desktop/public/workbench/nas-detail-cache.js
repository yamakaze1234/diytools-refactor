/** 只缓存已保存的 NAS 详情。账号、部署和店铺均是 IndexedDB 复合主键的一部分。 */
const database='diy-nas-details',store='details';
const generations=new WeakMap();
export function createNasDetailCache({indexedDB=globalThis.indexedDB,keyRange=globalThis.IDBKeyRange}={}){
 let opening;
 const epoch=()=>indexedDB?generations.get(indexedDB)??0:0;
 function db(){
  if(!indexedDB||!keyRange)return Promise.resolve(null);
  return opening??=new Promise((resolve,reject)=>{
   const request=indexedDB.open(database,1);
   request.onupgradeneeded=()=>request.result.createObjectStore(store);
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
   const tx=conn.transaction(store,mode);
   let result;
   tx.oncomplete=()=>resolve(result?.());
   tx.onabort=()=>reject(tx.error??new Error('NAS 详情缓存事务中断'));
   apply(tx.objectStore(store),read=>{result=read;});
  });
 }
 const range=scope=>keyRange.bound(scope,[...scope,[]]);
 function prune(scope,active,current=()=>true){
  return transaction('readwrite',(table,finish)=>{
   const keys=table.getAllKeys(range(scope));
   keys.onsuccess=()=>{
    if(!current())return;
    const retained=new Set();
    for(const key of keys.result){
     if(active.has(key[4]))retained.add(key[4]);else table.delete(key);
    }
    finish(()=>retained);
   };
  });
 }
 return {
  epoch,
  get:(scope,id)=>transaction('readonly',(table,finish)=>{
   const read=table.get([...scope,id]);finish(()=>read.result);
  }),
  putMany:(scope,entries,started,current)=>transaction('readwrite',(table,finish)=>{
   // 清理、切店或队列取消期间返回的旧请求，不允许再次写入刚清理的缓存。
   if(started!==epoch()||!current())return;
   for(const [id,{version,document,effective_addons,dependencies}] of entries)
    table.put({version,document,effective_addons,dependencies},[...scope,id]);
   finish(()=>true);
  }),
  prune,
  remove(scope,ids){
   if(indexedDB)generations.set(indexedDB,epoch()+1);
   return transaction('readwrite',table=>{for(const id of ids)table.delete([...scope,id]);});
  },
  clear(scope){
   if(indexedDB)generations.set(indexedDB,epoch()+1);
   return transaction('readwrite',table=>{if(scope)table.delete(range(scope));else table.clear();});
  }
 };
}
/** 清除所有成员的已保存详情，草稿和登录数据保存在独立存储。 */
export function clearNasDetailCache(options){return createNasDetailCache(options).clear();}
