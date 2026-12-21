import {nasShopIds} from './nas-api-client.js';
import {requireErpSyncObservation} from './erp-sync.js';
import {shopById} from './shops.js';
import {applyNasPartCost} from './nas-effective-cost.js';
import {sameTaxCents} from './pricing.js';

/** 将有效成本应用到传入的副本；提交配件时仅校准 ERP 字段。 */
export function visibleNasCosts(config,byId,{erpOnly=false}={}){
 for(const part of [...(config.parts||[]),...(config.actualParts||[])])
  applyNasPartCost(part,byId.get(part.goodsId),erpOnly);
 return config;
}
/** ERP 快照只能应用当前店明确请求且存在的 ID；缺行保留原样，真实零与 null 分开。 */
export function planNasErpRows(rows,before,kind,at,{companyLocalEdits=false}={}){
 if(!Array.isArray(rows))throw Error('查询结果无效。');
 const seen=new Set(),changes=[],protectedRows=[],autoFollowRows=[];
 for(const row of rows){
  const id=kind==='erp'?row?.goodsId:row?.goods_id;
  if(!before.has(id)||!/^\d{1,20}$/.test(id)||seen.has(id))throw Error('结果含非预期或重复的商品 ID。');
  seen.add(id);
  const old=before.get(id);
  const amount=v=>v===null||typeof v==='number'&&Number.isFinite(v)&&v>=0;
  const stock=v=>v===null||typeof v==='number'&&Number.isFinite(v);
  let fields;
  if(kind==='erp'){
   const category=companyLocalEdits?{}:requireErpSyncObservation(row);
   if(!amount(row.erp)||!stock(row.stockAvailable)||!stock(row.stockIncomingAvailable??null)||typeof row.name!=='string'||typeof row.sku!=='string')
    throw Error('ERP 结果缺少完整成本或库存字段。');
   // 兼容只存 name 的旧行；已存的 ERP 原名与本次观察不一致时也要写回。
   const staleName=Object.hasOwn(old.document,'erpName')&&old.document.erpName!==row.name;
   if(old.document.nasErpOverride&&row.erp===old.document.erp&&row.stockAvailable===old.document.stockAvailable&&(row.stockIncomingAvailable??null)===(old.document.stockIncomingAvailable??null)&&
    !staleName&&(row.erpCategory===undefined||old.document.erpCategory===row.erpCategory)&&row.name===old.document.name&&row.sku===old.document.sku&&
    (!companyLocalEdits||row.stockUpdatedAt===old.document.stockUpdatedAt))continue;
   fields={...category,erp:row.erp,stockAvailable:row.stockAvailable,stockIncomingAvailable:row.stockIncomingAvailable,name:row.name,sku:row.sku,stockUpdatedAt:row.stockUpdatedAt??at,
    ...(companyLocalEdits?{erpManualSyncedAt:at}:{})};
  }else{
   if(!amount(row.tax))throw Error('成本表金额无效。');
   if(old.document.nasManualTax===true){
    const item={goodsId:id,before:old.document.tax??null,after:row.tax};
    if(companyLocalEdits||!sameTaxCents(old.document.tax,row.tax)){protectedRows.push(item);continue;}
    autoFollowRows.push(item);
   }else if(old.document.nasTaxOverride&&old.document.nasProvisionalTax!==true&&row.tax===old.document.tax)continue;
   fields={tax:row.tax,taxUpdatedAt:at};
  }
  changes.push({id,action:kind==='erp'?'erp_snapshot':'tax_file',expected_version:old.version,fields});
 }
 return {changes,missing:before.size-seen.size,protectedCount:protectedRows.length,protectedRows,autoFollowRows};
}

// NAS 每次从服务端读取三店基线，再用同一份 Excel 或 ERP 快照生成计划。
export function sharedCostGoods(snapshot){
 if(!snapshot?.common||!nasShopIds.every(shop=>snapshot.stores?.[shop]))throw Error('三店成本版本读取不完整，请重新读取。');
 return [...new Set([Object.keys(snapshot.common),...nasShopIds.map(shop=>Object.keys(snapshot.stores[shop]))].flat())];
}

export function planSharedCostSync(snapshot,rows,kind,shop){
 const goods=new Set(sharedCostGoods(snapshot)),seen=new Set();
 const changes=[],examples=[],protectedRows=[],autoFollowRows=[];
 const erp=kind==='erp';
 for(const row of rows){
  const id=erp?row.goodsId:row.goods_id;
  if(!goods.has(id)||!/^\d{1,20}$/.test(id)||seen.has(id))throw Error('读取结果包含非预期或重复的货号。');
  seen.add(id);
  const amount=value=>value===null||Number.isFinite(value)&&value>=0;
  if(erp?(!amount(row.erp)||row.stockAvailable!==null&&!Number.isFinite(row.stockAvailable)||row.stockIncomingAvailable!=null&&!Number.isFinite(row.stockIncomingAvailable)||typeof row.name!=='string'||typeof row.sku!=='string'):
   !Number.isFinite(row.tax)||row.tax<0)throw Error('读取结果包含无效成本或库存。');
  const category=erp?requireErpSyncObservation(row):{};
  const common=snapshot.common[id];
  const expected_versions={};
  const differences=[];
  const follows=[];
  if(!erp&&common&&(common.tax??null)!==row.tax)
   differences.push({goodsId:id,shop:'三店共用',before:common.tax??null,after:row.tax});
  for(const store of nasShopIds){
   const before=snapshot.stores[store][id]||{};
   expected_versions[store]=before.version??null;
   const label=shopById(store).shortName;
   if(erp){
    // 031 在剔除空值后单独追加类别，首次观察为 null 也应写入一次。
    const categoryChanged=before.erpCategory!==row.erpCategory;
    if(categoryChanged||!before.erpOverride||before.erpMissing||before.stockMissing||Boolean(before.erpUnknown)!==(row.erp===null)||(before.erp??null)!==row.erp||
     (before.stockAvailable??null)!==row.stockAvailable||(before.stockIncomingAvailable??null)!==(row.stockIncomingAvailable??null)||before.name!==row.name||before.sku!==row.sku||
     Object.hasOwn(before,'erpName')&&before.erpName!==row.name)
     differences.push({area:label,goodsId:id,name:row.name,
      ...(categoryChanged?{categoryBefore:before.erpCategory,categoryAfter:row.erpCategory}:{}),before:before.stockAvailable??null,after:row.stockAvailable,
      incomingBefore:before.stockIncomingAvailable??null,incomingAfter:row.stockIncomingAvailable??null,erpBefore:before.erp??null,erpAfter:row.erp});
   }else if(before.manual===true){
    const item={goodsId:id,shop:label,before:before.tax??null,after:row.tax};
    if(sameTaxCents(before.tax,row.tax))follows.push(item);
    else protectedRows.push(item);
   }else if(before.tax!==row.tax||before.taxOverride!==true||before.provisional===true||common?.overrideShops?.includes(store)){
    differences.push({goodsId:id,shop:label,before:before.tax??null,after:row.tax});
   }
  }
  if(!differences.length&&!follows.length)continue;
  autoFollowRows.push(...follows);
  changes.push({id,action:erp?'erp_sync':'tax_sync',expected_version:expected_versions[shop],expected_versions,
   ...(erp?{}:{expected_shared_version:common?.version??null}),
   fields:erp?{...category,erp:row.erp,stockAvailable:row.stockAvailable,stockIncomingAvailable:row.stockIncomingAvailable,name:row.name,sku:row.sku}:{tax:row.tax}});
  examples.push(...differences);
 }
 return {changes,examples,protectedRows,autoFollowRows,missing:goods.size-seen.size};
}
