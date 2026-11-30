/** 仅保存本机最近三次确认成功的替换记录，店铺之间使用独立的键。 */
export function stockHistory(shopId,storage=globalThis.localStorage){
 const key='diy-stock-replace-history-v1:'+shopId;
 const part=value=>value&&typeof value.name==='string'&&typeof value.goodsId==='string';
 const valid=row=>row&&row.shopId===shopId&&typeof row.id==='string'&&Number.isFinite(Date.parse(row.savedAt))&&
  Array.isArray(row.configs)&&row.configs.every(c=>typeof c?.id==='string')&&Array.isArray(row.tasks)&&
  row.tasks.every(task=>task&&part(task.before)&&part(task.after)&&Array.isArray(task.comparisons));
 const read=()=>{try{const rows=JSON.parse(storage?.getItem(key)??'[]');return Array.isArray(rows)?rows.filter(valid).slice(0,3):[];}catch{return [];}};
 const save=row=>{if(!valid(row))throw Error('替换记录无效');storage?.setItem(key,JSON.stringify([row,...read().filter(old=>old.id!==row.id)].slice(0,3)));};
 const update=(id,fields)=>{const rows=read(),row=rows.find(row=>row.id===id);if(!row)return;Object.assign(row,fields);storage?.setItem(key,JSON.stringify(rows));};
 return {read,save,update};
}
export function stockHistoryRecord(approved,shop){
 return {id:crypto.randomUUID(),shopId:shop.id,shopName:shop.name,savedAt:new Date().toISOString(),
  configs:approved.changes.map(row=>({id:row.id,name:row.name,productId:row.productId,product:row.product})),
  tasks:approved.taskPlans.map(task=>({before:{goodsId:task.issue.goodsId,name:task.issue.name,erp:task.issue.erp,tax:task.issue.tax},
   after:{goodsId:task.replacement.goodsId,name:task.replacement.name,erp:task.replacement.erp,tax:task.replacement.tax},
   qty:task.qty,adjustment:task.delta/100,comparisons:task.changes.flatMap(row=>row.comparisons??[])})),
  directory:'',images:0};
}
