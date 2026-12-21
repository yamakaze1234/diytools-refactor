const text=value=>typeof value==='string'&&value.trim()?value:null;

function ownerFor(owner,base){
 if(!owner?.sourceId&&!owner?.goodsId)return null;
 const matches=base.filter(({part})=>(!owner.goodsId||part.goodsId===owner.goodsId)&&
   (!owner.sourceId||part.sourceId===owner.sourceId)&&part.slot===owner.slot);
 if(matches.length===1)return matches[0];
 const lines=matches.filter(entry=>owner.lineId&&entry.lineId===owner.lineId);
 return lines.length===1?lines[0]:null;
}

function originalFor(reference,base){
 const matches=base.filter(entry=>entry.lineId===reference.line_id);
 return matches.length===1&&matches[0].value.goods_id===reference.goods_id?matches[0]:null;
}

function addition(item,lookup,note,location,resolveErpName){
 const source=lookup.byId.get(item.sourceId);
 if(source===null||source&&source.goodsId!==item.goods_id){
  note('UPGRADE_GOODS',location,'加购目标来源冲突 · '+item.goods_id,false);
  return null;
 }
 const original=resolveErpName(lookup,item.goods_id,source,note,location,'UPGRADE_ERP_NAME');
 const gift=item.isGift??item.gift;
 if(gift!==undefined&&typeof gift!=='boolean'||typeof item.isGift==='boolean'&&typeof item.gift==='boolean'&&item.isGift!==item.gift){
  note('GIFT_CONFLICT',location,'升级配件赠品标记无效 · '+item.goods_id,false);
  return null;
 }
 return {goods_id:item.goods_id,n:item.qty,商品名称:original.name,
  展示名称:text(item.displayName)??original.known??text(item.name)??original.name,是否赠品:gift===true};
}

// 直接适配轻量维护表的有效结构。公司方案只挂在一个基础 ERP 商品下，价差按方案记一次。
export const hasUpgradePrice=value=>/[￥¥]\s*\d|\d(?:[.,]\d+)?\s*元|[+＋]\s*\d+(?:[.,]\d+)?\s*(?:升级|加装|加购|换购|更换)/.test(value.normalize('NFKC'));
export const hasFreeUpgradeOffer=value=>/(?:免费|不加价|零元)\s*(?:升级|升配|加装|加购|换购|更换|替换)/.test(value.normalize('NFKC'));

function noteUpgradeCopy(note,slot,sourceText,structuredReason,hasPrice=false){
 if(structuredReason)note('UPGRADE_STRUCTURE_UNAVAILABLE',slot,structuredReason,false,{reason:structuredReason,sourceText});
 else if(hasPrice||hasUpgradePrice(sourceText))note('UPGRADE_PRICED_NO_PLAN',slot,'标价文案缺少可执行的普通加购方案',false,
  {reason:'priced_without_plan',sourceText});
 else if(hasFreeUpgradeOffer(sourceText))note('UPGRADE_FREE_NO_PLAN',slot,'免费升级文案缺少可执行的普通加购方案',false,
  {reason:'free_without_plan',sourceText});
 else note('UPGRADE_COPY_ONLY',slot,'保留展示文案，不生成加购',false,{reason:'display_copy',sourceText,level:'info'});
}

export function companyUpgradePlans(row,base,lookup,project,note,resolveErpName){
 const plans=new Map(),unmapped=[];
 let inspection;
 const projected=project(row,value=>{inspection=value;});
 if(inspection){
  const notes=new Map(inspection.unresolved?.map(issue=>[JSON.stringify(issue),issue]));
  for(const {slot,title,reason,rawText,hasTarget,hasPrice} of notes.values()){
   noteUpgradeCopy(note,slot,rawText??title,reason!=='仅文案'&&hasTarget?reason:null,hasPrice);
  }
  const offers=new Map(projected.addons.map(addon=>[addon.addon_key,addon.description]));
  for(const part of inspection.displayParts){
   // 只移除本行已匹配的确切文案。混合行的剩余标价和人工说明仍逐项保留。
   const described=[...part.addon_keys.map(key=>offers.get(key)),...[...notes.values()].filter(issue=>
    issue.slot===part.slot&&issue.lineId===part.lineId&&issue.sourceId===part.sourceId).map(issue=>issue.rawText??issue.title)];
   let remaining=part.upgrade_text??'';
   for(const copy of new Set(described))if(copy)remaining=remaining.replace(copy,'');
   const textOnly=remaining.replace(/^[\s、，,;；]+|[\s、，,;；]+$/g,'');
   if(textOnly)noteUpgradeCopy(note,part.slot,textOnly,null);
  }
  for(const addon of inspection.unavailable)note('UPGRADE_SOURCE',addon.displaySlot??addon.slot??'加购',
   '跟随的输出源或方案已失效',false);
 }

 function register({key,title,price,mode,targets,items,owner,maintenance}){
  const location='加购 '+(title??key);
  const reject=(code,message)=>{
   note(code,location,message,false);
   unmapped.push({key,title,code,maintenance});
  };
  // 一条配件加购只允许归属一个原行，避免在多行重复计价。
  if(targets.length>1){
   reject('UPGRADE_MULTI_ORIGINAL','配件加购涉及多个原行，无法确定归属');
   return;
  }
  const reference=targets[0];
  const anchor=reference?originalFor(reference,base):ownerFor(owner,base);
  const take=reference?.qty??0;
  if(!anchor||reference&&(!Number.isSafeInteger(take)||take<1||take>anchor.value.n)||
   mode==='replace'&&(!owner?.goodsId&&!owner?.sourceId)){
   reject('UPGRADE_ANCHOR','无法按工作台行标识和货号唯一定位基础 ERP 行');
   return;
  }
  if(!text(title)){
   reject('UPGRADE_TITLE','维护表方案未提供可用的展示名称');
   return;
  }
  const additions=items.map(item=>addition(item,lookup,note,location,resolveErpName));
  if(additions.some(item=>!item)){
   reject('UPGRADE_GOODS','方案目标未能完整确认');
   return;
  }
  const remaining=anchor.value.n-take;
  const upgraded=[...(remaining?[{...anchor.value,n:remaining}]:[]),...additions];
  if(!upgraded.length){
   reject('UPGRADE_EMPTY','公司升级配置至少需要一行，当前方案只有减配');
   return;
  }
  const entries=plans.get(anchor)??[];
  const existing=entries.find(entry=>entry.升级展示名称===title);
  if(existing){
   // 同名冲突时两条均不能可靠区分，产生诊断并移除已收录的一条。
   if(existing.plan){
    note('DUPLICATE_PLAN','加购 '+existing.key,'同一基础配件有重名方案',false);
    unmapped.push({key:existing.key,title,code:'DUPLICATE_PLAN',maintenance:existing.maintenance});
    existing.plan=null;
   }
   reject('DUPLICATE_PLAN','同一基础配件有重名方案');
   return;
  }
  entries.push({key,maintenance,升级展示名称:title,plan:{升级展示名称:title,升级价差:price/100,升级配置:upgraded}});
  plans.set(anchor,entries);
 }

 // 维护表结构将普通配件加购与 addon_packs 分开，只消费前者。
 for(const offer of projected.addons){
  const owner=inspection?.owners.get(offer.addon_key);
  const items=offer.items.map((item,index)=>({...owner?.items[index],...item}));
  register({key:offer.addon_key,title:owner?.title??offer.description,price:offer.additional_price_cents,
   mode:offer.mode,targets:offer.original_targets,items,owner,maintenance:offer});
 }
 for(const [entry,entries] of plans)plans.set(entry,entries.flatMap(option=>option.plan?[option.plan]:[]));
 return {plans,unmapped};
}
