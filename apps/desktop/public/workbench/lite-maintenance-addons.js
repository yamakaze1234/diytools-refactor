/** 轻量维护表销售加购投影，与 NAS 销售快照共用领域规则并通过对账测试约束输出。 */
import {addonItems,choiceAddon,effectiveNasAddons,sourceAddonsForSync} from './addon-data.js';
import {copyHardware} from './component-hardware.js';
import {posterModules,posterParts} from './core.js';
import {addonMatchesPart,attachAddonHardware,displayedAddon,hardwareUpgradeSelected,upgradeHiddenReason} from './hardware-upgrade.js';
import {displayUpgrade,doubleMemoryUpgrade,memoryUpgradeHidden,memoryUpgradeKey} from './memory-upgrade.js';
import {addonPackInputs,addonPackPosterText,assessAddonPack} from './link-addon-packs.js';
import {posterAddonEntries} from './poster-addon-entries.js';
import {isSpecialComponent,isSpecialPresetId} from './special-components.js';

import {sha256} from './cloud-sha256.js';

const skuCode=value=>typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value)?value:null;
const str=value=>typeof value==='string'?value.trim():'';
const qty=value=>Number.isSafeInteger(value)&&value>0?value:null;

const partRef=(row,take=row.qty)=>({line_id:row.line_id,goods_id:row.goods_id,qty:take});
function publicParts(document,byId,shop,goodsCode){
 return (document.actualParts??document.parts??[]).flatMap((part,index)=>{
  const name=str(part.name),gid=goodsCode(part.goodsId);
  if(!name&&!gid)return [];
  const special=isSpecialComponent(part)||isSpecialComponent(byId.get(part.sourceId))||isSpecialPresetId(part.sourceId,shop);
  const kind=special?'special':gid?'erp':'unmatched';
  return [{raw:part,line_id:str(part.lineId)||'actual:'+index,slot:str(part.slot)||'配件',
   part_kind:kind,goods_id:kind==='erp'?gid:null,name:name||byId.get(part.sourceId)?.name||gid,qty:qty(part.qty)??1}];
 });
}

function matchingPart(addon,part,actual,goodsCode){
 // 先使用来源。来源下可能有同型号或同槽位多行，只在唯一时允许销售替换。
 const source=addon.sourceId||part.sourceId;
 const gid=goodsCode(addon.originalGoodsId??part.goodsId);
 let pool=source?actual.filter(row=>row.raw.sourceId===source):[];
 if(!pool.length&&gid)pool=actual.filter(row=>row.goods_id===gid);
 if(!pool.length&&!source&&!gid)pool=actual.filter(row=>row.slot===part.slot);
 if(pool.length>1&&gid){
  const byGoods=pool.filter(row=>row.goods_id===gid);
  if(byGoods.length)pool=byGoods;
 }
 if(pool.length>1)pool=pool.filter(row=>row.slot===part.slot);
 return pool.length===1?pool[0]:null;
}

// 选项文案可展示报价，配件名称要去掉价格和泛用的营销前缀。
function cleanAddonLabel(label){
 const name=str(label).replace(/^[\s【\[（(]*[+＋]\s*[¥￥]?\s*\d+(?:\.\d+)?\s*元?\s*(?:升级|换购|更换|加装|加购)?\s*/, '')
  .replace(/^[【\[（(]+|[】\]）)]+$/g,'').trim();
 return /^(?:升级|加购|换购|更换|官方推荐|加装)?$/.test(name)?'':name;
}

// 来源定义按店复用，只在确有旧文案需要补绑时才装载硬件资料。
function fallbackCatalog(shop,sources){
 const catalog=new Map();
 return source=>{
  if(!catalog.has(source.sourceId)){
   const addons=sourceAddonsForSync(source,{follow:true});
   attachAddonHardware({shopId:shop,addons},sources);
   catalog.set(source.sourceId,addons);
  }
  return catalog.get(source.sourceId);
 };
}

function publicAddons(config,actual,byGoods,parts,inspect,goodsCode){
 const seen=new Map(),usedAddons=new Set(),usedCopy=new Set(),addons=[],owners=inspect?new Map():null,unresolved=inspect?[]:null;
 const displayParts=parts.filter(part=>str(part.name)).map(part=>{
  const slot=str(part.slot)||'配件',keys=[];
  const visible=config.showUpgrades!==false&&part.overviewAddonHidden!==true;
  const memoryHidden=memoryUpgradeHidden(part);
  const memoryConfirmed=part.memoryUpgradeConfirmed===memoryUpgradeKey(part);
  const actualText=visible?displayUpgrade(part,config):'';
  const upgrade=str(actualText),extra=[];
  const hiddenText=config.textStyles?.['part.'+slot+'.upgrade']?.hidden===true;
  // 工作台自动隐藏的升级（例如两根内存默认不展示 *2 加购）不同步给销售。
  if(visible&&!hiddenText&&!memoryHidden){
   for(const a of config.addons){
    // 确认加购归属，避免只因槽位名称相同将另一行的加购发出去。
    if(usedAddons.has(a)||!addonMatchesPart(a,part,slot))continue;
    if(a.choices===undefined&&a.showTogether===false)continue;
    if(!a.choices&&!hardwareUpgradeSelected(a,config)&&upgradeHiddenReason(a,config,slot))continue;
    const display=displayedAddon(a,config,slot),description=str(display.text);
    if(!description)continue;
    // 配件行未填升级文案时，仍按两根内存规则过滤未手动确认的双条加购项。
    if(!a.choices&&!memoryConfirmed&&doubleMemoryUpgrade({...part,upgrade:description}))continue;
    const rawChoices=a.choices===undefined?[display]:a.choices.filter(c=>c.enabled===true&&
      (hardwareUpgradeSelected(a,config)||!upgradeHiddenReason(c,config,slot,a))).map(c=>({...choiceAddon(c,a.sourceId),
       choiceId:c.id,customText:c.customText,label:c.label,mode:c.mode??a.mode,originalQty:c.originalQty}));
    const choices=a.choices===undefined?rawChoices:rawChoices.filter(option=>
      memoryConfirmed||!doubleMemoryUpgrade({...part,upgrade:str(option.text)||str(option.label)}));
    if(!choices.length)continue;
    const visibleCopy=a.choices===undefined?description:choices.map(option=>str(option.text)||str(option.label)).filter(Boolean).join('');
    if(visibleCopy&&!usedCopy.has(a)&&!upgrade.includes(visibleCopy))extra.push(visibleCopy);
    usedCopy.add(a);
    for(const option of choices){
     const title=str(option.label)||str(option.text)||description;
     const unrepresentable=(reason)=>unresolved?.push({slot,title,reason,lineId:part.lineId,sourceId:part.sourceId,
      rawText:str(option.text)||title,hasTarget:addonItems(option).length>0,
      hasPrice:option.customText!==true&&Number.isSafeInteger(option.priceCents)&&option.priceCents>=0});
     if(option.customText===true){unrepresentable('仅文案');continue;}
     if(!Number.isSafeInteger(option.priceCents)||option.priceCents<0){unrepresentable('缺少有效报价');continue;}
     const items=addonItems(option).map(item=>({goods_id:goodsCode(item.goodsId),
      name:str(byGoods.get(item.goodsId)?.name)||str(item.name)||cleanAddonLabel(option.label)||goodsCode(item.goodsId),qty:qty(item.qty)}));
     if(!items.length||items.some(item=>!item.goods_id||!item.name||!item.qty)){
      unrepresentable('缺少有效目标货号或数量');continue;
     }
     const mode=option.mode==='add'?'add':'replace';
     const row=mode==='replace'?matchingPart(option,part,actual,goodsCode):null;
     const take=row?(option.originalQty===undefined?row.qty:qty(option.originalQty)):null;
     if(mode==='replace'&&(!row||!take||take>row.qty)){
      unrepresentable('原行不唯一或换出数量无效');continue;
     }
     const hash=sha256(JSON.stringify([config.id,part.lineId||slot,a.id||a.variantId||a.sourceId||'',option.choiceId||'',
      mode,items.map(item=>item.goods_id)])).slice(0,32);
     const ordinal=(seen.get(hash)??0)+1;
     seen.set(hash,ordinal);
     const key='addon:'+hash+(ordinal===1?'':':'+ordinal);
     // 只有可兑现的加购才占用展示行，外观占位行不阻挡后续实际配件。
     usedAddons.add(a);
     keys.push(key);
     owners?.set(key,{slot,lineId:part.lineId,sourceId:part.sourceId,goodsId:part.goodsId,
      title,items:addonItems(option)});
     addons.push({addon_key:key,display_slot:slot,description:str(option.text)||description,
      additional_price_cents:option.priceCents,mode,original_slot:row?.slot??null,original_goods_id:row?.goods_id??null,
      original_qty:take,original_targets:row?[partRef(row,take)]:[],items});
    }
   }
  }
  return {slot,...(inspect?{lineId:part.lineId,sourceId:part.sourceId}:{}),display_name:str(part.name),qty:qty(part.qty)??1,
   upgrade_text:hiddenText?'':[upgrade,...new Set(extra)].filter(Boolean).join(''),addon_keys:keys};
 });
 return {display_parts:displayParts,addons,owners,unresolved};
}

// 先保留显式报价，再逐展示行试算。整行都能兑现才追加，避免销售端隐藏剩余参考文案。
function salesAddons(config,actual,byGoods,byId,getFallback,saved,inspect,goodsCode){
 const parts=posterParts(config).filter(part=>str(part.name));
 const result=publicAddons(config,actual,byGoods,parts,inspect,goodsCode);
 const occupiedSources=new Set([...saved,...config.addons].map(addon=>addon.sourceId).filter(Boolean));
 const occupiedSlots=new Set([...saved,...config.addons].filter(addon=>!addon.sourceId).map(addon=>str(addon.displaySlot??addon.slot)));
 const keys=new Set(result.addons.map(addon=>addon.addon_key));
 for(const [index,part] of parts.entries()){
  const display=result.display_parts[index],tracking=part.sourceFollow?.upgrade;
  if(!display.upgrade_text||display.addon_keys.length||occupiedSources.has(part.sourceId)||occupiedSlots.has(display.slot)||
   tracking?.mode==='manual'||tracking?.textOnly===true||tracking?.structured===true||
   (tracking?.value!==undefined&&tracking.value!==part.upgrade)||
   typeof config.textStyles?.['part.'+display.slot+'.upgrade']?.text==='string'||
   (part.sourceFollow?.sourceId&&part.sourceFollow.sourceId!==part.sourceId))continue;
  const source=byId.get(part.sourceId);
  if(!source||source.deletedAt||!goodsCode(part.goodsId)||source.goodsId!==part.goodsId)continue;
  const candidates=getFallback(source);
  if(!candidates.length||candidates.map(addon=>str(addon.text)).join('')!==str(part.upgrade))continue;
  // 复用既有兼容、价格、数量和标识算法，但只允许读取当前展示行。
  const trial=publicAddons({...config,addons:candidates},actual,byGoods,[part],inspect,goodsCode);
  const offers=trial.addons;
  if(!offers.length||offers.map(offer=>offer.description).join('')!==display.upgrade_text||
   offers.some(offer=>keys.has(offer.addon_key)))continue;
  if(offers.some(offer=>offer.mode==='replace')){
   const originals=actual.filter(row=>row.raw.sourceId===part.sourceId&&row.goods_id===part.goodsId&&row.part_kind==='erp');
   if(originals.length!==1||(originals[0].raw.qty!==undefined&&!qty(originals[0].raw.qty))||
    actual.some(row=>row!==originals[0]&&row.line_id===originals[0].line_id)||
    offers.some(offer=>offer.mode==='replace'&&(offer.original_targets[0]?.line_id!==originals[0].line_id||
     offer.original_goods_id!==part.goodsId)))continue;
  }
  occupiedSources.add(part.sourceId);
  display.addon_keys=offers.map(offer=>offer.addon_key);
  for(const offer of offers){
   keys.add(offer.addon_key);result.addons.push(offer);
   if(inspect)result.owners.set(offer.addon_key,trial.owners.get(offer.addon_key));
  }
 }
 return result;
}

function publicPacks(config,packs,sources,actual){
 const inputs=addonPackInputs(sources,[]);
 const rows=actual.map(part=>({...part.raw,goodsId:part.goods_id,qty:part.qty}));
 const projected=packs.filter(pack=>pack?.mode==='parts'&&Array.isArray(pack.rules)&&Number.isSafeInteger(pack.priceCents)&&pack.priceCents>=0)
  .flatMap(pack=>{
   const result=assessAddonPack({...config,actualParts:rows},pack,inputs);
   if(result.issue)return [];
   // 过滤目标主板与当前机箱板型不兼容的加购包，避免文案未显式标注板型时仍同步给销售。
   if(result.lines.some(line=>!line.same&&line.target&&upgradeHiddenReason(line.target,config,line.rule.slot)))return [];
   const description=addonPackPosterText(pack,result);
   const rules=result.lines.filter(line=>!line.same).map(line=>{
    // 兼容单值字段取实际首件；original_targets 逐行保留该套实际命中的全部原件。
    const originals=line.originals.map(row=>actual[rows.indexOf(row)]),first=originals[0];
    const target=line.target;
    return {kind:target?line.rule.kind:'remove',original_slot:first?.slot??null,
     original_goods_id:first?.goods_id??null,original_qty:first?line.originalQty:null,original_targets:originals.map(row=>partRef(row)),
     target_goods_id:target?.goodsId??null,target_name:target?(str(target.name)||target.goodsId):null,target_qty:line.qty};
   });
   return [{pack_id:pack.id,name:pack.name,description,additional_price_cents:pack.priceCents,rules}];
  });
 // 复用配置图实际展示的隐藏、兼容及重复文案规则，只从可见模块取结构化包。
 const poster={...config,posterAddonPacks:projected.map(pack=>({id:pack.pack_id,mode:'parts',text:pack.description}))};
 const visible=new Map();
 for(const module of posterModules(config).filter(module=>module.type==='addons'&&module.visible)){
  for(const {index,entry} of posterAddonEntries(poster,module.id)){
   if(typeof index==='string'&&index.startsWith('pack:'))visible.set(index.slice(5),entry.text);
  }
 }
 // 全减配使用配件明细预设时没有客户文案，销售仍需拿到兑现规则。
 return projected.filter(pack=>visible.has(pack.pack_id)||!pack.description&&pack.rules.every(rule=>rule.kind==='remove'))
  .map(pack=>({...pack,description:visible.get(pack.pack_id)??pack.description}));
}

// 从当前店铺有效输出源补齐配件最新硬件识别字段（例如机箱支持的板型），与工作台载入逻辑保持一致。
function syncPartHardware(parts,byId,byGoodsAll){
 return (parts??[]).map(part=>{
  const next={...part};
  const direct=part.sourceId?byId.get(part.sourceId):null;
  let source=direct&&direct.goodsId===part.goodsId?direct:null;
  if(!source&&part.goodsId){
   const matches=byGoodsAll.get(part.goodsId)??[];
   const exact=matches.filter(row=>row.name===part.name||row.originalName===part.name);
   source=exact.length===1?exact[0]:matches.length===1?matches[0]:null;
  }
  if(source)copyHardware(source,next);
  return next;
 });
}

// 已保存工作簿只取销售投影中可兑现的加购。保持和销售快照逐项对账，服务端无需参与导出。
export function createLiteMaintenanceAddonProjection(shop,sources=[],packs=[],{goodsCode=skuCode}={}){
 // NAS 的目录响应保留共享来源原店铺，销售读取把同一份候选目录统一标记成目标店。
 sources=sources.map(source=>({...source,shopId:shop}));
 const byId=new Map(sources.map(source=>[source.sourceId,source]));
 const getFallback=fallbackCatalog(shop,sources);
 const byGoods=new Map(),byGoodsAll=new Map();
 for(const source of sources){
  if(goodsCode(source.goodsId)&&str(source.name)&&!byGoods.has(source.goodsId))byGoods.set(source.goodsId,source);
  if(source.goodsId){
   const list=byGoodsAll.get(source.goodsId)??[];
   list.push(source);
   byGoodsAll.set(source.goodsId,list);
  }
 }
 return (document,inspect)=>{
  if(!str(document.spu)||document.isTemplate===true||document.productCategory==='主机模板'||
   document.emptyLinkDraft===true||document.productDraft===true)return {addons:[],addon_packs:[]};
  const saved=document.addons??[];
  const config={...document,shopId:shop,parts:syncPartHardware(document.parts,byId,byGoodsAll),
   ...(document.actualParts?{actualParts:syncPartHardware(document.actualParts,byId,byGoodsAll)}:{})};
  const effective=effectiveNasAddons(saved,byId,config.parts);
  config.addons=effective.filter(value=>value.available).map(value=>value.addon);
  attachAddonHardware(config,sources);
  const actual=publicParts(config,byId,shop,goodsCode);
  const {addons,owners,display_parts,unresolved}=salesAddons(config,actual,byGoods,byId,getFallback,saved,inspect,goodsCode);
  // 联调预览可用这些归属信息，维护表的结构明细和默认返回值维持原样。
  inspect?.({owners,displayParts:display_parts,unresolved,unavailable:effective.filter(value=>!value.available).map(value=>value.addon)});
  return {addons,addon_packs:publicPacks(config,packs,sources,actual)};
 };
}
