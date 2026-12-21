import {createLiteMaintenanceAddonProjection} from './lite-maintenance-addons.js';
import {companyUpgradePlans} from './cq360-upgrade-plans.js';
import {isSpecialComponent,isSpecialPresetId} from './special-components.js';

export const detailLimit=200;
export const validCode=value=>typeof value==='string'&&/^\d{1,30}$/.test(value)&&/[1-9]/.test(value);
const text=value=>typeof value==='string'&&value.trim()?value:null;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const money=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
const present=part=>part&&Boolean(part.name||part.goodsId||part.sourceId);
const giftKey=part=>part.isGift??part.gift;
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

export function shipmentDocumentIssue(document){
 const missing=Object.entries({parts:'展示配件',actualParts:'实际 BOM'})
  .filter(([field])=>!Array.isArray(document[field])).map(([,label])=>label);
 if(missing.length)return '保存正文缺少'+missing.join('、')+'。';
 if(!document.parts.every(record)||!document.actualParts.every(record)||
    Object.hasOwn(document,'benefits')&&(!Array.isArray(document.benefits)||!document.benefits.every(record)))
  return '保存正文的展示、实际配件或赠品结构无法确认。';
 return null;
}

export function sourceLookup(sources,shop,inventoryNames=new Map()){
 const byId=new Map(),byGoods=new Map();
 for(const source of sources){
  if(source.shopId!==shop||source.deletedAt)continue;
  if(source.sourceId)byId.set(source.sourceId,byId.has(source.sourceId)?null:source);
  if(validCode(source.goodsId)){
   const rows=byGoods.get(source.goodsId)??[];
   rows.push(source);byGoods.set(source.goodsId,rows);
  }
 }
 // 公司预览保留货号前导零，只投影普通配件加购。维护表继续使用自身货号规则。
 return {byId,byGoods,inventoryNames,project:createLiteMaintenanceAddonProjection(shop,sources.filter(source=>source.shopId===shop&&!source.deletedAt),
  [],{goodsCode:value=>validCode(value)?value:null})};
}

// 原名只采信明确绑定的 ERP 来源、同货号一致原名或已核权的库存视图；展示名独立处理。
export function resolveErpName(lookup,goodsId,direct,note,location,missingCode){
 const original=text(direct?.erpName);
 if(original)return {name:original,known:original};
 const names=[...new Set((lookup.byGoods.get(goodsId)??[]).map(row=>text(row.erpName)?.trim()).filter(Boolean))];
 if(names.length===1)return {name:names[0],known:names[0]};
 const live=lookup.inventoryNames.get(goodsId);
 if(names.length>1||live?.status==='conflict'){
  note(missingCode,location,'同货号的 ERP 原名存在冲突',false,{goodsId,reason:'conflict'});
  return {name:null,known:null};
 }
 if(live?.status==='verified'&&text(live.name)){
  note('ERP_NAME_FROM_INVENTORY',location,'已按同一货号补充公司库存商品原名',false,
   {goodsId,level:'info',reason:'authorized_inventory',sourceText:live.name});
  return {name:live.name,known:null};
 }
 note(missingCode,location,'缺少可核实的 ERP 原名',false,{goodsId,reason:live?.status??'not_checked'});
 return {name:null,known:null};
}

const giftCopy=line=>line.split(/[。；;｜|\r\n]+/).some(section=>
 /赠(?:品|送)|附赠|加赠|随单送|下单送|买[^，,]{1,16}送/.test(section)&&
 !/不(?:附)?赠送|无赠品|不含赠品|不送|取消赠送/.test(section));

function noteGiftCopy(row,display,base,note,shipmentOnly){
 const copies=new Map();
 const add=(raw,proof)=>{
  const value=text(raw)?.trim();
  if(value)copies.set(value,Boolean(proof)||copies.get(value)===true);
 };
 for(const benefit of row.benefits??[]){
  add([benefit.text??benefit.label,benefit.note].filter(Boolean).join(' '),false);
 }
 for(const part of display){
  if(!giftCopy(part.name??''))continue;
  const actual=base.filter(entry=>entry.part.goodsId===part.goodsId&&entry.part.slot===part.slot&&
   (!part.sourceId||part.sourceId===entry.part.sourceId));
  add(part.name,actual.length===1&&actual[0].value.是否赠品);
 }
 if(shipmentOnly)for(const {part,value} of base)
  if(giftCopy(part.name??''))add(part.name,value.是否赠品===true);
 for(const [copy,confirmed] of copies){
  if(confirmed)continue;
  if(giftCopy(copy))note('GIFT_UNMAPPED','赠品',shipmentOnly?'赠品文案仅供参考，按实际配件出货，不推断赠品标记':'赠送文案缺少可对应的实际出货赠品标记',false,
   {reason:'no_bound_gift_marker',sourceText:copy});
  else note('BENEFIT_COPY','福利','保留福利文案，不作为出货赠品',false,
   {level:'info',reason:'benefit_text',sourceText:copy});
 }
}

// 对每个 SKU 独立校验。失败行有定位，整份 SKU 不生成残缺的规范候选。
export function generateCompanySku(row,lookup,project=lookup.project){
 return generateSku(row,lookup,project,false);
}

// 本期公司预览只核对实际出货，继续共用实际配件、展示名及赠品的身份规则。
export function generateCompanyShipmentSku(row,lookup){
 return generateSku(row,lookup,null,true);
}

function generateSku(row,lookup,project,shipmentOnly){
 const issues=[];
 const note=(code,location,message,blocking=true,details={})=>issues.push({code,location,message,
  // 福利描述不改变实际清单。明确的赠品标记冲突仍由 GIFT_CONFLICT 拦截。
  blocking:blocking||shipmentOnly&&code==='ERP_NAME_MISSING',...details});
 const name=text(row.shortName)||text(row.name);
 if(!name)note('SKU_NAME','SKU名称','缺少工作台配置名称');
 if((shipmentOnly||row.price!=null)&&!money(row.price))note('SKU_PRICE','到手价','到手价须为非负金额');
 const terms={6:'6期',12:'12期',24:'24期','6期':'6期','12期':'12期','24期':'24期',0:'无分期','无分期':'无分期'};
 const hasTermType=['number','string'].includes(typeof row.installment);
 const term=row.installment==null||row.installment===''?'无分期':
  !shipmentOnly||hasTermType?terms[row.installment]:null;
 if(typeof term!=='string')note('INSTALLMENT','分期','分期方式不在公司规范内');
 const saved=Array.isArray(row.actualParts)?row.actualParts:null;
 if(!saved)note('NO_ACTUAL_BOM','实际配件','缺少已保存的实际 BOM');
 const display=(row.parts??[]).filter(present);
 const base=[];
 for(const [index,part] of (saved??[]).entries()){
  if(!present(part))continue;
  const location='实际配件 '+(index+1)+' '+(part.slot??'');
  const source=lookup.byId.get(part.sourceId);
  if(!part.goodsId&&(isSpecialComponent(part)||isSpecialComponent(source)||isSpecialPresetId(part.sourceId,row.shopId))){
   note('DISPLAY_ONLY',location,'工作台标记为展示配件，按非出货行排除',false,{level:'info',reason:'display_only'});continue;
  }
  if(!validCode(part.goodsId)){note('GOODS_ID',location,'缺少有效的 ERP 配件货号');continue;}
  if(!positive(part.qty)){note('QUANTITY',location+' · '+part.goodsId,'出货数量须为正整数');continue;}
  if(isSpecialComponent(part)||isSpecialComponent(source)){
   note('SPECIAL_GOODS_CONFLICT',location+' · '+part.goodsId,'展示占位同时含 ERP 货号，请确认是否实际出货');continue;
  }
  if(source===null||source&&source.goodsId!==part.goodsId){
   note('SOURCE_CONFLICT',location+' · '+part.goodsId,'输出源与实际货号不一致或来源标识重复');continue;
  }
  const supported=display.filter(item=>item.goodsId===part.goodsId&&item.slot===part.slot&&
   (!part.sourceId||!item.sourceId||part.sourceId===item.sourceId));
  // 手工覆写保存在展示行 displayName；实际配件仍提供货号、数量和赠品。
  // 同货号同槽位有多行时，优先使用能按行标识对应的展示记录。
  const sameLine=part.lineId?supported.filter(item=>item.lineId===part.lineId):[];
  const names=[...new Set((sameLine.length?sameLine:supported).map(item=>text(item.displayName)??text(item.name)).filter(Boolean))];
  if(names.length>1)note('DISPLAY_AMBIGUOUS',location+' · '+part.goodsId,'同货号同槽位存在多个展示名，需确认');
  const original=resolveErpName(lookup,part.goodsId,source,note,location,'ERP_NAME_MISSING');
  const gift=giftKey(part);
  const markers=shipmentOnly?[part.isGift,part.gift]:[gift];
  if(markers.some(marker=>marker!==undefined&&typeof marker!=='boolean')||
     typeof part.isGift==='boolean'&&typeof part.gift==='boolean'&&part.isGift!==part.gift)
   note('GIFT_CONFLICT',location+' · '+part.goodsId,'赠品标记格式有误或互相冲突');
  const lineId=text(part.lineId)?.trim()||'actual:'+index;
  base.push({part,lineId,location,value:{goods_id:part.goodsId,n:part.qty,商品名称:original.name,
   展示名称:(names.length===1?names[0]:null)??original.known??text(part.name)??original.name,
   ...(!shipmentOnly||typeof gift==='boolean'?{是否赠品:gift===true}:{})}});
 }
 if(!base.length&&saved)note('EMPTY_BOM','实际配件','没有可确认的 ERP 出货行');
 if(base.length>detailLimit)note('DETAIL_LIMIT','SKU明细',base.length+' 行，超过 '+detailLimit+' 行上限');
 noteGiftCopy(row,display,base,note,shipmentOnly);

 if(shipmentOnly){
  const detail=base.map(entry=>entry.value);
  return {value:issues.some(issue=>issue.blocking)?null:{SKU名称:name,到手价:row.price,分期:term,SKU明细:detail},
   issues,rows:detail.length,gifts:detail.filter(part=>part.是否赠品===true).length};
 }
 const {plans,unmapped}=companyUpgradePlans(row,base,lookup,project,note,resolveErpName);
 const detail=base.map(entry=>({...entry.value,升级项:plans.get(entry)??[]}));
 const value=issues.some(issue=>issue.blocking)?null:{SKU名称:name,到手价:row.price??null,分期:term,
  当前ERP利润:null,当前核算利润:null,内部备注:null,SKU明细:detail};
 return {value,issues,rows:detail.length,upgrades:[...plans.values()].reduce((n,entries)=>n+entries.length,0),
  gifts:base.filter(entry=>entry.value.是否赠品).length,unmapped};
}
