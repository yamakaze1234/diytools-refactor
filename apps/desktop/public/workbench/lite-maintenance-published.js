import {isLegacyTemplateConfig} from './template-library.js';

/** 按链接替换整份快照，在第一次出现的位置插入原已发布成员。 */
export function applyPublishedSalesView(rawConfigs, pendingImageFreezes = []) {
 const frozen = new Map(pendingImageFreezes.filter(row=>row.frozenConfigs?.length)
  .map(row=>[row.productId,row.frozenConfigs.filter(c=>!isLegacyTemplateConfig(c))]).filter(([,rows])=>rows.length));
 const configs = [], inserted = new Set();
 for(const config of rawConfigs){
  if(isLegacyTemplateConfig(config))continue;
  if(!frozen.has(config.productId)){configs.push(config);continue;}
  if(inserted.has(config.productId))continue;
  configs.push(...frozen.get(config.productId));inserted.add(config.productId);
 }
 // 当前成员已全部移除的链接，在发布前仍需保留其销售快照。
 for(const [id,rows] of frozen)if(!inserted.has(id))configs.push(...rows);
 return configs;
}

export function pendingSalesProductIds(pendingImageFreezes = []){
 return new Set(pendingImageFreezes.map(row=>row.productId));
}

/** 写表切换保存正文与显示配置，写回锁一直使用真实工作台快照。 */
export function litePublishedSnapshot(snapshot){
 const freezes=snapshot.pendingImageFreezes??[];
 if(!freezes.length)return snapshot;
 const documents=new Map(snapshot.documents);
 for(const row of freezes)for(const config of row.frozenConfigs??[])documents.set(config.id,config);
 const publishedAddons=new Map(freezes.flatMap(row=>(row.frozenAddons??[]).map(addons=>[addons.id,addons])));
 return {...snapshot,configs:applyPublishedSalesView(snapshot.configs,freezes),documents,publishedAddons};
}
