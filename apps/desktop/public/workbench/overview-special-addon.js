import {actualParts} from './actual-parts.js';
import {addonCheck,addonItems,choiceAddon,choiceDescription,detachAddonFollow,effectiveNasAddons,sourceAddonsForSync,validateAddon} from './addon-data.js';
import {hasConfigCost} from './config-cost.js';
import {isUpgradePage} from './config-order.js';
import {posterParts} from './core.js';
import {addonMatchesPart,attachAddonHardware,displayedAddon,hardwareUpgradeSelected,upgradeHiddenReason,withUpgradeHardware} from './hardware-upgrade.js';
import {displayUpgrade,doubleMemoryUpgrade,memoryUpgradeHidden,memoryUpgradeKey} from './memory-upgrade.js';
import {applyNasPartCost} from './nas-effective-cost.js';
import {markSourceFieldManual} from './source-follow.js';
import {isSpecialComponent,isSpecialPresetId} from './special-components.js';
import {applyStructuredUpgrade,upgradeAddonDefinition} from './upgrade-addon-sync.js';

const text=value=>typeof value==='string'?value.trim():'';
const sku=value=>typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value);
const positiveInt=value=>Number.isSafeInteger(value)&&value>0;
const nonnegativeInt=value=>Number.isSafeInteger(value)&&value>=0;
const money=cents=>Number((cents/100).toFixed(2));
const priceToken=()=>/[+＋]\s*[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元/g;

const unboundTitle='未捆绑加购配件，销售端仅显示文案，无法勾选加购';

/** 只解析唯一且明确的金额。保留原文字符，避免搜索底稿改变型号。 */
export function parseAddonCopy(value){
 const copy=text(value),matches=[...copy.matchAll(priceToken())];
 const match=matches.length===1?matches[0]:null,cents=match?Math.round(Number(match[1])*100):null;
 const label=(match?copy.replace(match[0],''):copy).replace(/^[\s【[(（]+|[\s】\])）]+$/g,'');
 return {priceCents:nonnegativeInt(cents)?cents:null,label};
}

/** 参照销售快照先按来源匹配，再按货号和槽位消歧义。 */
function replacement(option,part,actual){
 const sourceId=option.sourceId||part.sourceId,goodsId=option.originalGoodsId??part.goodsId;
 let pool=sourceId?actual.filter(row=>row.part.sourceId===sourceId):[];
 if(!pool.length&&sku(goodsId))pool=actual.filter(row=>row.goodsId===goodsId);
 if(!pool.length&&!sourceId&&!sku(goodsId))pool=actual.filter(row=>row.slot===part.slot);
 if(pool.length>1&&sku(goodsId)){
  const exact=pool.filter(row=>row.goodsId===goodsId);
  if(exact.length)pool=exact;
 }
 if(pool.length>1)pool=pool.filter(row=>row.slot===part.slot);
 const row=pool.length===1?pool[0]:null,take=row&&(option.originalQty===undefined?row.qty:option.originalQty);
 return row?.goodsId&&positiveInt(take)&&take<=row.qty&&
  !actual.some(other=>other!==row&&other.lineId===row.lineId)?{row,take}:null;
}

function sellableOffers(addon,part,config,actual){
 const selected=hardwareUpgradeSelected(addon,config),slot=part.slot;
 const legacy=addon.choices===undefined;
 if(legacy&&(addon.showTogether===false||!selected&&upgradeHiddenReason(addon,config,slot)))return [];
 const description=text(displayedAddon(addon,config,slot).text);
 if(!description)return [];
 const options=legacy?[{...addon,text:description}]:addon.choices.filter(c=>c.enabled===true&&
  (selected||!upgradeHiddenReason(c,config,slot,addon))).map(c=>({...choiceAddon(c,addon.sourceId),
   choice:c,customText:c.customText,mode:c.mode??addon.mode,originalQty:c.originalQty}));
 const confirmed=part.memoryUpgradeConfirmed===memoryUpgradeKey(part);
 return options.flatMap(option=>{
  if(!confirmed&&doubleMemoryUpgrade({...part,upgrade:option.text}))return [];
  const items=addonItems(option);
  if(option.customText===true||!nonnegativeInt(option.priceCents)||!items.length||
   items.some(item=>!sku(item.goodsId)||!positiveInt(item.qty)))return [];
  const target=option.mode==='add'?null:replacement(option,part,actual);
  return option.mode==='add'||target?[{addon,option,items,target}]:[];
 });
}

/** 组跟随按当前来源重建。展示顺序与销售相同，一组结构化报价只归到首个有效展示行。 */
export function overviewAddonContext(config,sources=[],costs=[],sourceIndex){
 const shop=config.shopId||'intel',catalog=sources.filter(row=>(row.shopId||shop)===shop&&!row.deletedAt);
 const byId=new Map(catalog.map(row=>[row.sourceId,row]));
 const saved=config.addons??[];
 const addons=effectiveNasAddons(saved,byId,config.parts).filter(row=>row.available).map(row=>row.addon);
 const view=withUpgradeHardware({...config,addons},catalog,sourceIndex);
 const actual=actualParts(view).flatMap((part,index)=>{
  if(!text(part.name)&&!sku(part.goodsId))return [];
  const special=isSpecialComponent(part)||isSpecialComponent(byId.get(part.sourceId))||isSpecialPresetId(part.sourceId,shop);
  return [{part,goodsId:!special&&sku(part.goodsId)?part.goodsId:null,slot:text(part.slot)||'配件',
   qty:positiveInt(part.qty)?part.qty:1,lineId:text(part.lineId)||'actual:'+index}];
 });
 const costIndex=costs instanceof Map?costs:new Map();
 if(Array.isArray(costs))for(const row of costs){
  const group=costIndex.get(row.goodsId)??[];
  group.push(row);costIndex.set(row.goodsId,group);
 }
 const byPart=new Map(),used=new Set();
 const occupiedSources=new Set([...saved,...view.addons].map(addon=>addon.sourceId).filter(Boolean));
 const occupiedSlots=new Set([...saved,...view.addons].filter(addon=>!addon.sourceId).map(addon=>text(addon.displaySlot??addon.slot)));
 for(const part of posterParts(view)){
  const style=view.textStyles?.['part.'+part.slot+'.upgrade'];
  if(!text(part.name)||part.overviewAddonHidden===true||view.showUpgrades===false||style?.hidden===true||memoryUpgradeHidden(part))continue;
  const offers=view.addons.flatMap(addon=>{
   if(used.has(addon)||!addonMatchesPart(addon,part))return [];
   const found=sellableOffers(addon,part,view,actual);
   if(found.length)used.add(addon);
   return found;
  });
  const visible=text(displayUpgrade(part,view)),tracking=part.sourceFollow?.upgrade;
  if(!offers.length&&visible&&!occupiedSources.has(part.sourceId)&&!occupiedSlots.has(part.slot)&&
   tracking?.mode!=='manual'&&tracking?.textOnly!==true&&tracking?.structured!==true&&
   (tracking?.value===undefined||tracking.value===part.upgrade)&&typeof style?.text!=='string'&&
   (!part.sourceFollow?.sourceId||part.sourceFollow.sourceId===part.sourceId)){
   const source=byId.get(part.sourceId);
   if(source&&sku(part.goodsId)&&source.goodsId===part.goodsId){
    const candidates=sourceAddonsForSync(source,{follow:true});
    if(candidates.map(addon=>text(addon.text)).join('')===text(part.upgrade)){
     attachAddonHardware({shopId:shop,addons:candidates},catalog);
     const trial=candidates.flatMap(addon=>sellableOffers(addon,part,view,actual));
     const originals=actual.filter(row=>row.part.sourceId===part.sourceId&&row.goodsId===part.goodsId);
     const replaces=trial.filter(offer=>offer.target);
     const validOriginal=!replaces.length||originals.length===1&&
      (originals[0].part.qty===undefined||positiveInt(originals[0].part.qty))&&replaces.every(offer=>offer.target.row===originals[0]);
     if(validOriginal&&trial.length&&trial.map(offer=>text(offer.option.text)).join('')===visible){
      occupiedSources.add(part.sourceId);offers.push(...trial);
     }
    }
   }
  }
  byPart.set(part.lineId??part.slot,{visible,offers});
 }
 return {view,actual,byId,catalog,costIndex,byPart};
}

/** 使用真实替换行的数量和单套核算覆盖；绑定键只用于调用既有差价规则。 */
function pricedOriginal(target,costIndex,sourceId){
 if(!target)return [];
 const original={...target.row.part,sourceId},shared=costIndex.get(target.row.goodsId);
 const cost=shared?.length===1?shared[0]:null;
 applyNasPartCost(original,cost);
 if(hasConfigCost(original))original.tax=original.taxOverride.value;
 else if(cost&&Object.hasOwn(cost,'tax'))original.tax=cost.tax;
 return [original];
}

function checkOffer({option,target,items},costIndex){
 const costs=[...new Set(items.map(item=>item.goodsId))].flatMap(id=>costIndex.get(id)??[]);
 if(option.mode==='add')return addonCheck(option,costs);
 const sourceId='overview-original';
 return addonCheck({...option,sourceId,originalQty:target?.take},costs,pricedOriginal(target,costIndex,sourceId));
}

const offerItemName=(item,option,context)=>context.costIndex.get(item.goodsId)?.[0]?.name||
 context.catalog.find(row=>row.goodsId===item.goodsId)?.name||item.name||option.choice?.label||item.goodsId;

const lossDetails=check=>check.fields.map(field=>`${field.label} 差价 −¥${money(-field.diffCents)}`).join(' · ');

export function inspectPartAddonStatus(context,part,auto){
 if(!text(part?.upgrade)||part.overviewAddonHidden===true||part.posterVisible===false||auto?.mode==='collapsed')return null;
 const {visible,offers}=context.byPart.get(part.lineId??part.slot)??{};
 if(!visible&&displayUpgrade(part,context.view).trim()==='')return null;
 if(!offers?.length||offers.map(offer=>text(offer.option.text)).join('')!==visible)return {kind:'unbound',title:unboundTitle};
 const kind=offers.some(offer=>offer.addon.followPolicy!=='follow')?'special':'source';
 const details=offers.map(offer=>{
  const check=kind==='special'&&offer.addon.followPolicy!=='follow'?checkOffer(offer,context.costIndex):null;
  const items=offer.items.map(item=>({...item,name:offerItemName(item,offer.option,context)}));
  return {...offer,items,name:items.map(item=>`${item.name} ×${item.qty}`).join('；'),check};
 });
 const losses=details.filter(offer=>offer.check?.needsAdjustment);
 const lossCents=losses.length?Math.max(...losses.flatMap(offer=>offer.check.fields.map(field=>-field.diffCents))):null;
 const title=(losses.length?losses:details).map(({name,option,check})=>
  `${name} · 加购 ¥${money(option.priceCents)}`+(check?.needsAdjustment?` · ${lossDetails(check)}`:'')).join('\n');
 let summary='';
 if(losses.length){
  const lines=losses.map(({items,check})=>`${items.map(item=>item.name).join('、')}（${lossDetails(check)}）`);
  summary=`⚠ 独立加购亏损超 ¥50：${lines.join('；')}，请点「独立加购」核对调价`;
 }else if(kind==='special'){
  const lines=details.filter(({addon})=>addon.followPolicy!=='follow').map(({items,option})=>
   `${items.map(item=>`${item.name}（货号 ${item.goodsId}）`).join('、')} · +¥${money(option.priceCents)}`);
  summary=`已绑独立加购：${lines.join('；')} · 不影响输出源`;
 }
 return {kind,offers:details,lossOver50:losses.length>0,lossCents,title,summary};
}

export function summarizeConfigAddonAlerts(rows){
 const unboundSlots=[],lossSlots=[];
 for(const {slot,addonStatus} of rows){
  if(addonStatus?.kind==='unbound')unboundSlots.push(slot);
  else if(addonStatus?.lossOver50)lossSlots.push(slot);
 }
 const details=[lossSlots.length>0&&`${lossSlots.length} 处独立加购亏超 ¥50（${lossSlots.join('、')}）`,
  unboundSlots.length>0&&`${unboundSlots.length} 处仅文案（${unboundSlots.join('、')}，${unboundTitle}）`].filter(Boolean).join('；');
 // 跳转先处理亏损，再按总表行序补绑文案。
 return {unboundSlots,lossSlots,firstSlot:lossSlots[0]??unboundSlots[0]??null,details};
}

export function resolveAddonSource(part,catalog){
 if(part.sourceId)return catalog.find(row=>row.sourceId===part.sourceId&&row.goodsId===part.goodsId);
 const matches=catalog.filter(row=>row.sourceId&&(part.goodsId?row.goodsId===part.goodsId:row.name===part.name));
 const exact=matches.filter(row=>row.name===part.name||row.originalName===part.name);
 return exact.length===1?exact[0]:matches.length===1?matches[0]:undefined;
}

const ownsAddon=(addon,part,sourceId=part.sourceId)=>addon.sourceId?addon.sourceId===sourceId:
 addonMatchesPart(addon,part);

function choiceFromLegacy(addon,id){
 const [item]=addonItems(addon);
 return {id,goodsId:item?.goodsId??'',qty:item?.qty??1,originalQty:addon.originalQty??1,priceCents:addon.priceCents??null,
  label:parseAddonCopy(addon.text).label||item?.name||'',enabled:addon.showTogether!==false,mode:addon.mode??'replace',...(!item?{customText:true}:{})};
}

/** 旧多商品报价作为整组保留，避免转换成多个可单选商品时改变销售含义。 */
export function specialAddonDraft(context,part,status){
 const source=resolveAddonSource(part,context.catalog),sourceId=part.sourceId||source?.sourceId;
 const snapshots=context.view.addons.filter(addon=>addon.followPolicy!=='follow'&&ownsAddon(addon,part,sourceId));
 const defaults=source?sourceAddonsForSync(source,{follow:true}):[];
 const owner={...part,sourceId};
 const canRestore=defaults.some(addon=>sellableOffers(addon,owner,context.view,context.actual).length);
 const combinations=[],choices=[],choiceIds=new Set();
 const append=choice=>{
  let id=choice.id;
  if(!id||choiceIds.has(id)){
   let index=choices.length;
   do{id='overview-choice-'+index++;}while(choiceIds.has(id));
  }
  choiceIds.add(id);choices.push({...choice,id});
 };
 const withQuantity=(option,originalQty)=>({...option,originalQty:originalQty??replacement(option,owner,context.actual)?.take??1});
 for(const addon of snapshots.length?snapshots:defaults){
  if(addon.choices)addon.choices.forEach(choice=>append(withQuantity({...choice,mode:choice.mode??addon.mode??'replace'},choice.originalQty)));
  else if(addonItems(addon).length>1)combinations.push(withQuantity(structuredClone(addon),addon.originalQty));
  else append(withQuantity(choiceFromLegacy(addon),addon.originalQty));
 }
 const parsed=status?.kind==='unbound'?parseAddonCopy(part.upgrade):null;
 let sourcePrice=null;
 if(!snapshots.length&&parsed?.priceCents!=null&&choices.length===1&&!combinations.length&&choices[0].goodsId&&
  choices[0].priceCents!==parsed.priceCents){
  sourcePrice={original:choices[0].priceCents,manual:parsed.priceCents};
  choices[0].priceCents=parsed.priceCents;
  if(choices[0].customText)choices[0].label=parseAddonCopy(choices[0].label).label;
  delete choices[0].customText;
 }
 if(!choices.length&&!combinations.length)choices.push({id:'overview-choice-0',goodsId:'',qty:1,originalQty:1,
  priceCents:parsed?.priceCents??null,label:parsed?.label??'',enabled:true,mode:replacement({},owner,context.actual)?'replace':'add'});
 return {choices,combinations,sourcePrice,canRestore,owner};
}

export function checkSpecialChoice(context,part,choice){
 const option={...choiceAddon(choice,part.sourceId),mode:choice.mode};
 return checkOffer({option,items:addonItems(option),target:replacement(option,part,context.actual)},context.costIndex);
}

export function specialAddonOriginals(context,part,option){
 return pricedOriginal(replacement(option,part,context.actual),context.costIndex,option.sourceId);
}

export function validateSpecialReplacement(context,part,{choices,combinations=[]}){
 const options=[...choices.filter(choice=>choice.enabled===true&&choice.goodsId&&choice.customText!==true)
  .map(choice=>({...choiceAddon(choice,part.sourceId),mode:choice.mode})),...combinations.filter(group=>addonItems(group).length)];
 if(options.some(option=>option.mode!=='add'&&!replacement(option,part,context.actual)))
  throw Error(`${context.view.name||'当前配置'}的「${part.slot}」没有唯一且数量足够的实际 ERP 配件，请检查替换数量或选择加装配件`);
}

/** 单行写入只修改展示绑定及该配件的加购组，实际 BOM 由调用方保留。 */
export function saveSpecialAddon(config,slot,{choices,combinations=[]},catalog){
 const next=structuredClone(config),part=next.parts.find(part=>part.slot===slot);
 if(!part)throw Error('展示配件已变化，请重新选择');
 const sourceId=part.sourceId||resolveAddonSource(part,catalog)?.sourceId;
 next.addons=(next.addons??[]).filter(addon=>!ownsAddon(addon,part,sourceId));
 if(sourceId){part.sourceId=sourceId;detachAddonFollow(next,sourceId);}
 const owner=sourceId?{sourceId}:{displaySlot:slot,...(part.goodsId?{originalGoodsId:part.goodsId}:{})};
 const saved=choices.length?[{...owner,text:choiceDescription(choices),choices:structuredClone(choices),items:[],followPolicy:'snapshot'}]:[];
 for(const group of combinations){
  // 保留组合内商品与替换数，移除底稿原本的来源跟随和槽位信息。
  const {sourceId,displaySlot,slot,originalGoodsId,followAll,variantId,variants,showTogether,...fields}=structuredClone(group);
  saved.push({...fields,...owner,items:addonItems(fields),followPolicy:'snapshot'});
 }
 saved.forEach(addon=>validateAddon(addon));
 next.addons.push(...saved);
 part.upgrade=saved.map(addon=>text(addon.text)).join('');
 if(part.upgrade)delete part.overviewAddonHidden;
 markSourceFieldManual(part,'upgrade');
 return next;
}

export function restoreSpecialAddon(config,slot,catalog){
 const next=structuredClone(config),part=next.parts.find(part=>part.slot===slot);
 const context=overviewAddonContext(next,catalog);
 if(!part||!specialAddonDraft(context,part).canRestore)throw Error('输出源没有可跟随的有效加购');
 const source=resolveAddonSource(part,context.catalog);
 next.addons=(next.addons??[]).filter(addon=>!ownsAddon(addon,part,source.sourceId));
 part.sourceId=source.sourceId;
 return applyStructuredUpgrade(next,part,upgradeAddonDefinition(source),{follow:true,sources:context.catalog});
}

function matchesSpecialPart(config,reference){
 return (config.parts??[]).some(part=>part.slot===reference.slot&&(
  part.sourceId&&reference.sourceId?part.sourceId===reference.sourceId:
  reference.goodsId?part.goodsId===reference.goodsId:part.name===reference.name));
}

export const specialAddonEditKey=(config,slot)=>JSON.stringify([config.parts?.find(part=>part.slot===slot),config.addons]);

/** 先构造所有命中配置的副本，跨配置检查失败时没有任何草稿被改写。 */
export function planSpecialAddonEdits(configs,anchor,slot,action,draft,catalog){
 const reference=anchor.parts?.find(part=>part.slot===slot);
 if(!reference||!(reference.name||reference.goodsId||reference.sourceId))throw Error('请先选择展示配件');
 const targets=[anchor];
 if(action==='link')targets.push(...configs.filter(config=>config.id!==anchor.id&&!config.deletedAt&&
  !config.isTemplate&&config.productCategory!=='主机模板'&&!isUpgradePage(config)&&config.shopId===anchor.shopId&&
  config.productId===anchor.productId&&matchesSpecialPart(config,reference)));
 return targets.flatMap(config=>{
  const after=action==='restore'?restoreSpecialAddon(config,slot,catalog):saveSpecialAddon(config,slot,draft,catalog);
  if(action!=='restore')validateSpecialReplacement(overviewAddonContext(after,catalog),after.parts.find(part=>part.slot===slot),draft);
  return JSON.stringify(after)===JSON.stringify(config)?[]:[{id:config.id,after}];
 });
}

export function detectInlinePriceShift(status,value){
 const offers=status?.offers??[],{priceCents,label}=parseAddonCopy(value);
 if(offers.length!==1||priceCents==null||priceCents===offers[0].option.priceCents)return null;
 const {addon,option,items,name,target}=offers[0];
 const choice=option.choice??choiceFromLegacy(addon,'overview-inline-choice');
 const normalizedLabel=label||choice.label||name;
 const originalQty=option.originalQty??target?.take??1;
 const draft=items.length>1?{choices:[],combinations:[{...addon,originalQty,priceCents,text:`【+${money(priceCents)}元${normalizedLabel}】`}]}:
  {choices:[{...choice,mode:option.mode??'replace',originalQty,priceCents,label:normalizedLabel,enabled:true}],combinations:[]};
 return {previous:option.priceCents,priceCents,name,draft};
}

/** 手改后销售端不能继续兑现旧的显式报价。来源定义仍可作为补绑底稿。 */
export function detachInlineAddon(config,part){
 if(!config.addons)return;
 config.addons=config.addons.filter(addon=>!ownsAddon(addon,part));
 if(part.sourceId)detachAddonFollow(config,part.sourceId);
}
