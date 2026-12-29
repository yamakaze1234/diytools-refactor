/** Continuous editor projection and atomic row transfer; no persistence or source writes. */
import {slots} from './core.js';
import {actualParts} from './actual-parts.js';
import {accessorySlotNumber,insertPartBySlot} from './part-slot-order.js';
import {sourcePart} from './source.js';

export const continuousSlots=Object.freeze(slots.slice(0,14));
const clone=value=>structuredClone(value);
const occupied=part=>part&&Boolean(part.sourceId||part.goodsId||String(part.name||part.displayName||part.upgrade||'').trim()||Number(part.qty)>1);
const accessoryNumber=accessorySlotNumber;
const blank=slot=>({slot,name:'',goodsId:'',qty:1,erp:null,tax:null,upgrade:''});

/** 默认14栏，后续编号配件按序展示；空行也保留，便于保存后继续编辑。 */
// 11-19：配件1–5 固定行可以「减少」：超出 overviewAccessoryLimit 且没有内容的空行不显示。
const fixedAccessoryVisible=(config,slot)=>{
 const n=accessoryNumber(slot),limit=Number.isInteger(config.overviewAccessoryLimit)?config.overviewAccessoryLimit:0;
 if(!n||n>5||!Number.isInteger(limit)||n<=limit)return true;
 return [...(config.parts||[]),...actualParts(config)].some(p=>p.slot===slot&&occupied(p));
};
export function continuousSlotsFor(config){
 const extras=new Set([...(config.parts||[]),...actualParts(config)].map(p=>p.slot).filter(slot=>Number.isSafeInteger(accessoryNumber(slot))&&accessoryNumber(slot)>5));
 return [...continuousSlots.filter(slot=>fixedAccessoryVisible(config,slot)),...[...extras].sort((a,b)=>accessoryNumber(a)-accessoryNumber(b))];
}
export function appendAccessoryRow(config){
 // 固定的配件1–5 有被隐藏的，先恢复显示下一行。
 const shown=new Set(continuousSlotsFor(config).map(accessoryNumber));
 const hidden=[1,2,3,4,5].find(n=>!shown.has(n));
 if(hidden){
  config.overviewAccessoryLimit=Math.max(config.overviewAccessoryLimit??0,hidden);
  return `配件${config.overviewAccessoryLimit}`;
 }
 const next=Math.max(5,...continuousSlotsFor(config).map(accessoryNumber))+1;
 if(!Number.isSafeInteger(next))throw Error('配件编号超出有效范围');
 const slot=`配件${next}`;
 // 先复制旧版实际配件回退值，保证展示与实际列仍独立，并按规范槽位插入新行。
 config.actualParts=clone(actualParts(config));config.parts??=[];
 insertPartBySlot(config.parts,blank(slot));insertPartBySlot(config.actualParts,blank(slot));return slot;
}

/** 11-19：减少配件——去掉最后一个空的配件行；有内容时不动，避免误删。 */
export function removeLastAccessoryRow(config){
 const slots=continuousSlotsFor(config).filter(slot=>accessoryNumber(slot)>0);
 const slot=slots.at(-1);if(!slot)throw Error('没有可减少的配件行');
 const filled=[...(config.parts||[]),...actualParts(config)].some(p=>p.slot===slot&&occupied(p));
 if(filled)throw Error(slot+' 还有内容，请先清空再减少');
 const n=accessoryNumber(slot);
 if(n>5){const after=planRemoveRow(config,slot);Object.assign(config,after);}
 else config.overviewAccessoryLimit=n-1;
 return slot;
}
/** 11-29：批量设定配件数——配件行（风扇之后的配件1…N）调到 n 行；多的从最后一行起删掉（展示和实际一起删，可撤销）。 */
export const accessoryRowCount=config=>continuousSlotsFor(config).filter(slot=>accessoryNumber(slot)>0).length;
export function filledAccessoryRowsBeyond(config,n){
 assertAccessoryReduction(config,n);
 return continuousSlotsFor(config).filter(slot=>accessoryNumber(slot)>0).slice(n)
  .filter(slot=>[...(config.parts||[]),...actualParts(config)].some(p=>p.slot===slot&&occupied(p))).length;
}
export function setAccessoryRowCount(config,n){
 if(!Number.isInteger(n)||n<0||n>20)throw Error('配件数须为 0–20');
 assertAccessoryReduction(config,n);
 for(let guard=0;guard<60;guard++){
  const rows=continuousSlotsFor(config).filter(slot=>accessoryNumber(slot)>0);
  if(rows.length===n)return config;
  if(rows.length<n){appendAccessoryRow(config);continue;}
  const slot=rows.at(-1),num=accessoryNumber(slot);
  Object.assign(config,planRemoveRow(config,slot));
  if(num<=5)config.overviewAccessoryLimit=Math.min(Number.isInteger(config.overviewAccessoryLimit)?config.overviewAccessoryLimit:5,num-1);
 }
 throw Error('配件行数调整失败，请重试');
}
/** 删除展示和实际的当前行；共用输出源的加购仍保留，固定栏位回到空白占位。 */
export function planRemoveRow(config,slot){
 const row=projectedRows(config).find(row=>row.slot===slot);
 if(!row)throw Error('配件行已变化，请重新选择');
 const after=clone(config),sources=new Set([row.part?.sourceId,row.actual?.sourceId].filter(Boolean));
 after.actualParts=clone(actualParts(config));
 after.parts=(after.parts||[]).filter((_,i)=>i!==row.partIndex);
 after.actualParts=after.actualParts.filter((_,i)=>i!==row.actualIndex);
 const remaining=new Set([...after.parts,...after.actualParts].map(p=>p.sourceId).filter(Boolean));
 after.addons=(after.addons||[]).filter(a=>!sources.has(a.sourceId)||remaining.has(a.sourceId));
 return after;
}

// 批量确认前预检所有目标，单独调用调整函数时也不能逐次删掉同槽的隐藏副本。
function assertAccessoryReduction(config,n){
 if(accessoryRowCount(config)<=n)return;
 const issues=projectedRows(config).slotIssues;
 if(issues.length)throw Error((config.name||'当前配置')+'存在'+issues.join('、')+'，请先核对，未减少配件');
}

// 只认可编辑器生成的空白字段。行标识用于保存对齐，零价、跟随关系及未知字段都不能当作空。
function purePlaceholder(part){
 return Object.entries(part).every(([key,value])=>{
  if(key==='slot'||key==='lineId')return true;
  if(key==='qty')return value===1||value==='1';
  if(key==='erp'||key==='tax')return value==null;
  return ['name','goodsId','sourceId','displayName','upgrade'].includes(key)&&(value==null||value==='');
 });
}

/** 两列各自按槽位核对，不将同一行的展示和实际算作重复，也不改变存储顺序。 */
export function projectedRows(config){
 const parts=config.parts||[],actual=actualParts(config),usedParts=new Set(),usedActual=new Set();
 const rows=continuousSlotsFor(config).map((slot,index)=>{
  const partIndex=parts.findIndex(p=>p.slot===slot),actualIndex=actual.findIndex(p=>p.slot===slot);
  if(partIndex>=0)usedParts.add(partIndex);if(actualIndex>=0)usedActual.add(actualIndex);
  return {slot,index,part:parts[partIndex]??null,actual:actual[actualIndex]??null,partIndex,actualIndex};
 });
 const issues=new Set();
 function inspect(list,used,side){
  const counts=new Map();
  for(const {slot} of list)counts.set(slot,(counts.get(slot)||0)+1);
  return list.filter((part,i)=>{
   const {slot}=part,n=accessoryNumber(slot),label=side+'「'+(slot||'未命名')+'」';
   const duplicate=counts.get(slot)>1;
   if(duplicate)issues.add(label+'重复');
   if(!n&&!continuousSlots.includes(slot))issues.add(label+'未知槽位');
   else if(n&&(!occupied(part)||(!part.name&&!part.goodsId&&part.sourceId))){
    if(!purePlaceholder(part))issues.add(label+'留有绑定或其他数据');
    else if(!used.has(i)&&!duplicate&&n<=5)return false;
   }
   return !used.has(i);
  });
 }
 rows.extras={parts:inspect(parts,usedParts,'展示'),actualParts:inspect(actual,usedActual,'实际')};
 rows.slotIssues=[...issues];
 return rows;
}

export function copyRows(config,indexes){
 const projected=projectedRows(config);
 if(!Array.isArray(indexes)||!indexes.length||indexes.some(i=>!Number.isInteger(i)||i<0||i>=projected.length))throw Error('请选择有效的配件行');
 return clone({shopId:config.shopId,rows:[...new Set(indexes)].sort((a,b)=>a-b).map(index=>{
  const {part,actual}=projected[index],sources=new Set([part?.sourceId,actual?.sourceId].filter(Boolean));
  return {part,actual,addons:(config.addons||[]).filter(a=>sources.has(a.sourceId))};
 })});
}

function rebound(part,slot,shopId,catalog){
 if(!occupied(part))return null;
 // 11-29：没绑输出源的纯文字配件（如「不含显卡…」）原样带过去，跨链接整行粘贴不再报错。
 if(!part.sourceId&&!part.goodsId)return {...clone(part),slot};
 const source=catalog.find(row=>row.sourceId===part.sourceId&&row.goodsId===part.goodsId&&row.shopId===shopId&&!row.deletedAt);
 if(!part.sourceId||!source)throw Error('复制的配件尚未绑定有效输出源或已删除，请重新选择配件');
 // sourcePart enforces the same excluded-component policy as the existing picker.
 const next={...clone(part),...sourcePart(source),slot};
 // 保留加购开关；硬件确认在目标机箱不同时由指纹自动失效。
 for(const key of ['qty','upgrade','displayName','sourceFollow','taxOverride','memoryUpgradeConfirmed','hardwareUpgradeConfirmed','overviewAddonHidden'])if(Object.hasOwn(part,key))next[key]=clone(part[key]);
 if(part.sourceFollow?.name?.mode==='manual')next.name=part.name;
 if(part.taxOverride)next.tax=part.tax;
 return next;
}

/** Build a complete validated replacement; an exception never changes the input. */
export function planPasteRows(config,start,payload,catalog){
 if(!payload||payload.shopId!==config.shopId)throw Error('请先复制当前店铺的配件，不能跨店铺粘贴');
 if(!Array.isArray(payload.rows)||!payload.rows.length)throw Error('没有可粘贴的配件行');
 const targetSlots=continuousSlotsFor(config);
 if(!Number.isInteger(start)||start<0||start+payload.rows.length>targetSlots.length)throw Error('目标剩余行数不足，请先在底部新增配件；未粘贴任何配件');
 if(!Array.isArray(catalog))throw Error('输出源尚未加载');
 const after=clone(config),before=projectedRows(after);
 after.parts=after.parts||[];
 after.actualParts=clone(actualParts(after));
 after.addons=after.addons||[];
 const transfers=payload.rows.map((row,offset)=>{
  if(!row||typeof row!=='object'||!Array.isArray(row.addons))throw Error('复制内容无效');
  const slot=targetSlots[start+offset],extra=!continuousSlots.includes(slot),part=rebound(row.part,slot,after.shopId,catalog)||(extra?blank(slot):null),actual=rebound(row.actual,slot,after.shopId,catalog)||(extra?blank(slot):null);
  if(actual)delete actual.displayName;
  const sources=new Set([part?.sourceId,actual?.sourceId].filter(Boolean));
  if(row.addons.some(addon=>!addon||!sources.has(addon.sourceId)))throw Error('加购内容与复制配件不一致');
  return {part,actual,addons:clone(row.addons),target:before[start+offset]};
 });
 // 先按原索引就地替换或标记删除，过滤后再按规范槽位插入缺失行，避免中途插入引起索引错位。
 const removedParts=new Set(),removedActual=new Set(),addedParts=[],addedActual=[],oldSources=new Set();
 for(const {part,actual,target} of transfers){
  for(const old of [target.part,target.actual])if(old?.sourceId)oldSources.add(old.sourceId);
  for(const [key,index,value,removed,added] of [['parts',target.partIndex,part,removedParts,addedParts],['actualParts',target.actualIndex,actual,removedActual,addedActual]]){
   if(index>=0){if(value)after[key][index]=value;else removed.add(index);}else if(value)added.push(value);
  }
 }
 after.parts=after.parts.filter((_,i)=>!removedParts.has(i));
 after.actualParts=after.actualParts.filter((_,i)=>!removedActual.has(i));
 for(const value of addedParts)insertPartBySlot(after.parts,value);
 for(const value of addedActual)insertPartBySlot(after.actualParts,value);
 const remainingSources=new Set([...after.parts,...after.actualParts].map(part=>part.sourceId).filter(Boolean));
 after.addons=after.addons.filter(addon=>!oldSources.has(addon.sourceId)||remainingSources.has(addon.sourceId));
 // Addons are source-scoped in the existing model, so shared sources stay one group.
 const incoming=new Map();
 for(const transfer of transfers)for(const part of [transfer.part,transfer.actual])if(part?.sourceId&&!incoming.has(part.sourceId))incoming.set(part.sourceId,transfer.addons.filter(addon=>addon.sourceId===part.sourceId));
 for(const [sourceId,addons] of incoming){after.addons=after.addons.filter(addon=>addon.sourceId!==sourceId);after.addons.push(...addons);}
 return after;
}
