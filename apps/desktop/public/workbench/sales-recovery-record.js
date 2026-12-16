// 桌面编辑器和启动恢复页共用原有持久键及跨窗口锁。
export const SALES_PROTOCOL=3;
export const salesReceiptKey=({scope,deployment,shop})=>'diy-sales-sheet-receipt:'+JSON.stringify([scope??deployment,deployment,shop]);
export const salesViewKey=({actor,...scope})=>salesReceiptKey(scope)+JSON.stringify(actor??null)+':view';
export const salesRecoveryStorageKey=scope=>salesViewKey(scope)+':sales-operation';
export const salesRecoveryLockKey=(scope,shop)=>'diy-sales-sheet:'+JSON.stringify([scope,shop]);

export function readSalesRecoveryRecord(storage,key){
 if(!storage)throw Error('无法读取本机销售同步恢复记录，请重新打开工作台。');
 const raw=storage.getItem(key);
 if(raw==null)return null;
 let record;
 try{record=JSON.parse(raw);}catch{/* 无法核验时保留原件。 */}
 if(!record||!['workbook','finish','commit','rollback'].includes(record.phase)||record.body?.mode!=='finish'||
  ![2,SALES_PROTOCOL].includes(record.body.protocol)||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(record.body.operation_id??'')||
  !Array.isArray(record.body.products)||!record.body.products.length)
  throw Error('本机销售同步恢复记录无法核验，已保留原记录。请联系工作台管理员核对。');
 return record;
}

export function salesRecoveryOutcome(result,shop,operation){
 if(result?.operation_id!==operation||result.shop_id!==shop||
  !['prepared','complete','rejected','canceled'].includes(result.outcome))
  throw Error('原销售操作状态尚未确认，已保留原号与维护表。');
 return result.outcome;
}
