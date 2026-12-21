import {exactStockId} from './cq360-inventory.js';
import {workbenchPreferences} from './workbench-preferences.js';
import {isProductDraft} from './product-drafts.js';
/** 库存检查及缺货替换规则：从配置实际用量构造报告，再校验替换计划是否仍可应用。 */
import {categoryFromErp,categoryFromName,observedErpCategory} from './component-category.js';
import {latestErpName} from './erp-part-description.js';
import {syncAutoShortName} from './short-name-poster.js';
import {actualParts} from './actual-parts.js';
import {inventoryLinks} from './inventory-export.js';
import {isSpecialComponent} from './special-components.js';
import {replaceBothParts} from './replace-both-parts.js';
import {mergeTaskPlans} from './batch-task-plans.js';
import {validateReplacement} from './global-batch.js';
import {moneyCents} from './pricing.js';

export function inventoryThreshold(value){
 const text=String(value).trim();if(!/^\d+$/.test(text)||Number(text)>100000000)throw Error('低库存阈值须为 0 至 100000000 的整数');return Number(text);
}
export function savedInventoryThreshold(){
 try{return inventoryThreshold(workbenchPreferences.getItem('diy-stock-threshold')??5);}catch{return 5;}
}
export const inventoryCategories=['CPU','主板','显卡','内存','硬盘','散热','风扇','机箱','电源','其他配件'];
// 成本表和绑定输出源的 ERP 大类优先，旧数据再从部位与型号识别。
export function inventoryCategory(part,cost,source){
 const category=observedErpCategory(cost?.erpCategory,source?.erpCategory,part.erpCategory)||categoryFromErp(part.slot);
 if(category)return category;
 // 展示名称可手工改成无型号文案；未识别时再用 ERP 原名和型号判断。
 for(const name of [part.name,latestErpName(cost),cost?.erpModel,source?.erpName,part.erpName,part.erpModel,part.originalName]){
  if(!name)continue;
  const inferred=categoryFromName(name);
  if(inferred)return inferred;
 }
 return '其他配件';
}
export function inventoryCounts(issues){
 const counts={out:0,low:0,unknown:0};
 for(const issue of issues)counts[issue.status]++;
 return counts;
}
/** 结合成本源和阈值计算商品库存状态，区分未知与不足。 */
export function componentStock(goodsId,costs,threshold=5){
 const hits=costs instanceof Map?(costs.get(goodsId)||[]):costs.filter(r=>r.goodsId===goodsId),row=hits.length===1?hits[0]:null;
 const validId=exactStockId(goodsId);
 const known=validId&&row&&(row.companyStock||!row.erpMissing)&&typeof row.stockAvailable==='number'&&Number.isFinite(row.stockAvailable);
 const value=known?row.stockAvailable:null;
 // 两个库存字段分别确认；旧快照没有待入数据时保持未知。
 const incoming=validId&&row&&(row.companyStock||!row.erpMissing)&&Number.isFinite(row.stockIncomingAvailable)?row.stockIncomingAvailable:null;
 return {goodsId,value,incoming,...(row?.companyStock?{company:true}:{}),status:value===null?'unknown':value<=0?'out':value<=threshold?'low':'ok',updatedAt:row?.stockUpdatedAt||null,
  reason:!validId?'未绑定有效 goodsId':hits.length>1?'库存源 ID 重复':!row?'库存源未找到':row.companyStock?row.stockReason:row.erpMissing?'最近一次 ERP 未匹配':value===null?'库存尚未确认':''};
}
/** 同一货号先合并每套用量，再分别按最终可销和待入可销计算能组成的整套数。 */
export function configurationStock(config,costs){
 const quantities=new Map();
 for(const part of actualParts(config)){
  if(isSpecialComponent(part)||(!part.name&&!part.goodsId))continue;
  const qty=Number(part.qty);
  quantities.set(part.goodsId,(quantities.get(part.goodsId)??0)+(Number.isSafeInteger(qty)&&qty>0?qty:NaN));
 }
 const components=[...quantities].map(([id,qty])=>({stock:componentStock(id,costs),qty}));
 const capacity=field=>{
  let result=null,unknown=false;
  const company=components.some(({stock})=>stock.company);
  for(const {stock,qty} of components){
   if(stock[field]===null||!Number.isSafeInteger(qty)){unknown=true;continue;}
   const sets=Math.max(0,Math.floor(stock[field]/qty));
   if(sets===0&&!company)return 0;
   result=result===null?sets:Math.min(result,sets);
  }
  return unknown?null:result;
 };
 return {stockAvailable:capacity('value'),stockIncomingAvailable:capacity('incoming')};
}
export const stockMoney=value=>Number.isFinite(value)?new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format(value):'—';
export const stockPrice=value=>Number.isFinite(value)&&value>=0?value:null;
export function stockTaskOptions(task={}){
 const qty=task.qtyMode==='set'?Number(task.targetQty):null;
 if(qty!==null&&(!Number.isInteger(qty)||qty<1||qty>1000))throw Error('统一数量须为 1–1000 的整数');
 const text=String(task.adjustment??'').trim();
 const amount=task.adjustPrice&&/^[+-]?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(text)?Number(text):null;
 const cents=amount===null?null:moneyCents(Math.abs(amount));
 if(task.adjustPrice&&cents===null)throw Error('请填写有效的加减金额，最多保留两位小数');
 return {qty,delta:cents===null?0:(amount<0?-cents:cents)};
}
/** 价格来自当前有效成本，配置级核算改价仍是该套的旧成本。 */
const costById=(rows,id)=>rows?.get(id)?.length===1?rows.get(id)[0]:null;
export const stockErp=row=>row?.erpUnknown===true||row?.erpMissing===true?null:stockPrice(row?.erp);
const observedPrices=row=>[stockErp(row),stockPrice(row?.tax)];
function replacementPrices(part,cost){
 return {erp:stockErp(cost??part),tax:stockPrice(part.taxOverride?part.tax:cost?.tax??part.tax)};
}
export const replacementDelta=(before,oldQty,after,newQty)=>Number.isFinite(before)&&Number.isFinite(after)&&Number.isFinite(oldQty)&&Number.isFinite(newQty)?
 Math.round((after*newQty-before*oldQty)*100)/100:null;
/** 在店铺范围内检查配置配件库存，生成供界面筛选的报告。 */
export function checkInventory(configs,costs,shopId,threshold=5,catalog=[]){
 const sources=new Map(),goodsCategories=new Map();
 for(const row of catalog){
  if(row.deletedAt||row.shopId!==shopId)continue;
  sources.set(row.sourceId,row);
  const category=row.erpCategory===null?null:categoryFromErp(row.erpCategory);
  if(!row.goodsId||category===undefined)continue;
  // 老配置缺少来源绑定时，只采用同一货号所有输出源一致的大类。
  if(!goodsCategories.has(row.goodsId))goodsCategories.set(row.goodsId,category);
  else if(goodsCategories.get(row.goodsId)!==category)goodsCategories.set(row.goodsId,undefined);
 }
 threshold=inventoryThreshold(threshold);const groups=inventoryLinks(configs,shopId),map=new Map(),stocks=new Map();let skippedSpecial=0;
 for(const row of costs){if(!stocks.has(row.goodsId))stocks.set(row.goodsId,[]);stocks.get(row.goodsId).push(row);}
 for(const group of groups)for(const config of group.configs)for(const [index,part] of actualParts(config).entries()){
  if(isSpecialComponent(part)){skippedSpecial++;continue;}if(!part.name&&!part.goodsId)continue;
  const stock=componentStock(part.goodsId,stocks,threshold);if(stock.status==='ok')continue;
  const key=exactStockId(part.goodsId)?part.goodsId:JSON.stringify([config.id,index]);
  if(!map.has(key)){
   const hits=stocks.get(part.goodsId);
   const source=sources.get(part.sourceId);
   const bound=source&&source.goodsId===part.goodsId?source:undefined;
   const sourceCategory=bound?.erpCategory===undefined?goodsCategories.get(part.goodsId):bound.erpCategory;
   const category=inventoryCategory(part,hits?.length===1?hits[0]:null,{...bound,erpCategory:sourceCategory});
   const cost=hits?.length===1?hits[0]:null;
   map.set(key,{...stock,key,category,name:part.name||part.goodsId,erp:stockErp(cost),tax:stockPrice(cost?.tax),sources:[]});
  }
  map.get(key).sources.push({configId:config.id,config:config.name,productId:group.id,product:group.name,spu:group.spu,slot:part.slot,index,qty:part.qty,name:part.name});
 }
 const issues=[...map.values()].sort((a,b)=>({out:0,low:1,unknown:2}[a.status]-{out:0,low:1,unknown:2}[b.status]));
 return {shopId,threshold,issues,skippedSpecial,linkCount:groups.length,configCount:groups.reduce((n,g)=>n+g.configs.length,0),checkedAt:new Date().toISOString()};
}
/** 基于报告中的缺货配件和选择的来源生成替换预览。 */
export function stockReplacementPlan(configs,costs,catalog,report,key,productIds,sourceId,displayName='',options={}){
 const original=report.issues.find(r=>r.key===key);if(!original||original.status==='unknown')throw Error('请先选择一个低库存或无库存配件');
 if(!productIds.length)throw Error('请勾选要修改的链接');
 const current=checkInventory(configs,costs,report.shopId,report.threshold,catalog).issues.find(r=>r.key===key);
 // 大类用于展示；四参报告也可与随后补齐的输出源一起预览。
 if(!current||JSON.stringify({...current,category:original.category})!==JSON.stringify(original))throw Error('库存或配件使用情况已变化，请重新检查');
 const replacement=catalog.find(r=>r.sourceId===sourceId&&r.shopId===report.shopId&&!r.deletedAt);if(!replacement)throw Error('请选择本店有效的新配件');
 const {qty,delta}=stockTaskOptions(options);
 const costRows=Map.groupBy(costs,row=>row.goodsId);
 const cost=id=>costById(costRows,id);
 const selected=new Set(productIds),changes=[];
 for(const config of configs.filter(c=>!c.deletedAt&&!isProductDraft(c)&&c.shopId===report.shopId)){
  const targets=original.sources.filter(s=>s.configId===config.id&&selected.has(s.productId));if(!targets.length)continue;
  const after=structuredClone(config),comparisons=[];
  for(const target of targets){
   const previous=actualParts(config)[target.index];
   replaceBothParts(after,target.slot,replacement,qty,{displayName});
   const next=after.actualParts.find(part=>part.slot===target.slot);
   const beforePrice=replacementPrices(previous,cost(previous.goodsId)),afterPrice=replacementPrices(next,cost(next.goodsId));
   comparisons.push({slot:target.slot,oldQty:Number(previous.qty),newQty:Number(next.qty),
    erp:replacementDelta(beforePrice.erp,Number(previous.qty),afterPrice.erp,Number(next.qty)),
    tax:replacementDelta(beforePrice.tax,Number(previous.qty),afterPrice.tax,Number(next.qty))});
  }
  if(options.syncShortName!==false)syncAutoShortName(after);
  if(JSON.stringify(config)!==JSON.stringify(after)||delta)changes.push({id:config.id,productId:targets[0].productId,product:config.product,name:config.name,before:structuredClone(config),after,comparisons});
 }
 if(!changes.length)throw Error('所选链接没有需要替换的配件');
 return {changes,productIds:[...new Set(changes.map(c=>c.productId))],shopId:report.shopId,issue:structuredClone(original),displayName:typeof displayName==='string'?displayName.trim():'',threshold:report.threshold,replacement:structuredClone(replacement),qty,delta,
  observed:observedPrices(cost(replacement.goodsId))};
}
/** 确认报告、现有配置和候选商品仍匹配，防止应用过期替换计划。 */
export function validateStockReplacement(plan,configs,costs,catalog){
 if(plan.taskPlans){for(const taskPlan of plan.taskPlans)validateStockReplacement(taskPlan,configs,costs,catalog);validateReplacement(plan,configs);return;}
 const current=componentStock(plan.issue.goodsId,costs,plan.threshold);
 for(const key of ['value','incoming','status','updatedAt','reason'])if(current[key]!==plan.issue[key])throw Error('库存已变化，请重新检查');
 const row=catalog.find(r=>r.sourceId===plan.replacement.sourceId&&r.shopId===plan.shopId);if(JSON.stringify(row)!==JSON.stringify(plan.replacement))throw Error('新配件或绑定加购已变化，请重新预览');
 const indexed=Map.groupBy(costs,row=>row.goodsId);
 const [erp,tax]=observedPrices(costById(indexed,plan.issue.goodsId));
 if(erp!==plan.issue.erp||tax!==plan.issue.tax||!observedPrices(costById(indexed,row.goodsId)).every((value,index)=>value===plan.observed[index]))
  throw Error('配件成本已变化，请重新检查并预览');
 // 启用了现货筛选的任务，在保存前再次读取候选库存。
 if(plan.onlyAvailable&&!(componentStock(row.goodsId,costs,plan.threshold).value>0))throw Error('新配件已无可确认的现货，请重新选择');
 validateReplacement(plan,configs);
}

/** 库存任务共享同一报告，验证全部任务后才交给一次批量保存。 */
export function stockReplacementTasksPlan(configs,costs,catalog,report,tasks){
 if(!report)throw Error('请先重新检查库存');
 const taskPlans=tasks.map((task,index)=>{
  try{
   const plan=stockReplacementPlan(configs,costs,catalog,report,task.issueKey,task.productIds,task.sourceId,task.displayName,{...task,syncShortName:false});
   if(task.available){
    plan.onlyAvailable=true;
    validateStockReplacement(plan,configs,costs,catalog);
   }
   return plan;
  }catch(error){throw Error(`任务 ${index+1}：${error.message}`);}
 });
 const merged=mergeTaskPlans(taskPlans),changes=new Map(merged.changes.map(row=>[row.id,row]));
 const adjustments=new Map(),comparisons=new Map();
 for(const task of taskPlans)for(const row of task.changes){
  if(task.delta)adjustments.set(row.id,(adjustments.get(row.id)??0)+task.delta);
  const details=comparisons.get(row.id)??[];details.push(...row.comparisons);comparisons.set(row.id,details);
  if(task.delta&&!changes.has(row.id))changes.set(row.id,{...row,after:structuredClone(row.before)});
 }
 let skippedPrices=0;
 for(const row of changes.values()){
  // 按合并后的配件整体重算，子任务不争写简称或海报覆盖。
  syncAutoShortName(row.after);
  row.comparisons=comparisons.get(row.id);
  const delta=adjustments.get(row.id);if(!delta)continue;
  const price=moneyCents(row.before.price);
  if(price===null){row.priceSkipped=true;skippedPrices++;continue;}
  const next=price+delta;
  if(!Number.isSafeInteger(next)||next<0)throw Error(row.product+' / '+row.name+' 的到手价会低于 0 或超出范围');
  row.after.price=next/100;
 }
 return {...merged,changes:[...changes.values()].filter(row=>JSON.stringify(row.before)!==JSON.stringify(row.after)),skippedPrices,
  taskPlans,replacements:taskPlans.map(plan=>plan.replacement)};
}
