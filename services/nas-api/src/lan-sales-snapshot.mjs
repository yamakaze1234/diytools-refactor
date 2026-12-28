
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {validateSalesConfiguration} from './sales-configuration-contract.mjs';
import {Fault,requireValue} from './config.mjs';
import {addonItems,choiceAddon,effectiveNasAddons,sourceAddonsForSync} from '../../../apps/desktop/public/workbench/addon-data.js';
import {copyHardware} from '../../../apps/desktop/public/workbench/component-hardware.js';
import {posterModules,posterParts} from '../../../apps/desktop/public/workbench/core.js';
import {addonMatchesPart,attachAddonHardware,displayedAddon,hardwareUpgradeSelected,upgradeHiddenReason} from '../../../apps/desktop/public/workbench/hardware-upgrade.js';
import {displayUpgrade,doubleMemoryUpgrade,memoryUpgradeHidden,memoryUpgradeKey} from '../../../apps/desktop/public/workbench/memory-upgrade.js';
import {addonPackInputs,addonPackPosterText,assessAddonPack} from '../../../apps/desktop/public/workbench/link-addon-packs.js';
import {posterAddonEntries} from '../../../apps/desktop/public/workbench/poster-addon-entries.js';
import {productInstallment} from '../../../apps/desktop/public/workbench/pricing.js';
import {isSpecialComponent,isSpecialPresetId} from '../../../apps/desktop/public/workbench/special-components.js';
import {createSourceIndex} from '../../../apps/desktop/public/workbench/component-index.js';

export const salesShops=Object.freeze({
 intel:'英特尔官方旗舰店',gigabyte:'技嘉旗舰店',jonsbo:'乔思伯官方旗舰店',
});
export const designKeys=['caseImage','fontFamily','footer','layout','modules','palette','posterDesignVersion',
 'showUpgrades','showWarranty','textStyles','theme','themePalettes','upgradeColor','upgradeSize','upgradeWeight','productCardColor',
 'fixedInitialFormat','freeCanvasLayouts','caseTransforms','skuExportMode','textTransforms','productTheme','posterImages',
 'previousSquareLayout','skuTextStyles','posterFields'];
export const skuCode=value=>typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value)?value:null;
const str=value=>typeof value==='string'?value.trim():'';
const qty=value=>Number.isSafeInteger(value)&&value>0?value:null;
const cents=value=>value!==null&&value!==''&&Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):null;
const sha=value=>createHash('sha256').update(value).digest('hex');

// 分店连接分别固定一次快照，异常回滚且连接由原池收回。
export function readSalesShops(databases,read){
 return Promise.all(Object.keys(salesShops).map(async shop=>{
  const db=await databases.get(shop).connect();
  try{
   await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   const result=await read(db,shop);
   await db.query('COMMIT');
   return result;
  }catch(error){
   try{await db.query('ROLLBACK');}catch{}
   throw error;
  }finally{db.release();}
 }));
}

export function salesPackageCache(read,{now=Date.now,refreshMs=2000,previousMs=300000}={}){
 let current,previous,previousUntil=0,nextRead=0,inFlight;
 async function latest(){
  if(current&&now()<nextRead)return current;
  if(!inFlight){
   inFlight=(async()=>{
    const revisionContent={schema_version:1,...await read()};
    const revision='sha256:'+sha(JSON.stringify(revisionContent));
    if(current?.revision!==revision){
     const offsetMs=8*3600*1000;
     const generated_at=new Date(now()+offsetMs).toISOString().replace('Z','+08:00');
     const data=Buffer.from(JSON.stringify({ok:true,revision,generated_at,...revisionContent}));
     const gzip=gzipSync(data);
     previous=current;
     previousUntil=now()+previousMs;
     const manifest={ok:true,schema_version:1,revision,generated_at,snapshot_sha256:sha(data),
      gzip_sha256:sha(gzip),gzip_size_bytes:gzip.length,shops:revisionContent.shops};
     current={revision,data,gzip,manifest};
    }
    nextRead=now()+refreshMs;
    return current;
   })();
  }
  const work=inFlight;
  try{return await work;}finally{if(inFlight===work)inFlight=null;}
 }
 return {
  latest,
  async version(revision){
   if(!revision)return latest();
   const find=()=>current?.revision===revision?current:
    previous?.revision===revision&&now()<previousUntil?previous:null;
   const cached=find();
   if(cached)return cached;
   await latest();
   const result=find();
   if(!result)throw new Fault('SNAPSHOT_REVISION_NOT_FOUND',404);
   return result;
  },
 };
}

function acceptsGzip(value){
 const tokens=String(value??'').toLowerCase().split(',').map(x=>x.trim().split(/\s*;\s*/));
 const gzip=tokens.find(([encoding])=>encoding==='gzip')??tokens.find(([encoding])=>encoding==='*');
 if(!gzip)return false;
 const quality=gzip.slice(1).find(param=>param.startsWith('q='));
 return quality===undefined||Number(quality.slice(2))>0;
}

export function sendSalesBytes(req,res,pack,header,{manifest=false}={}){
 const etag='"'+pack.revision+'"';
 const headers={'content-type':'application/json; charset=utf-8','cache-control':'no-store',
  'x-content-type-options':'nosniff',etag,[header]:pack.revision,vary:'Accept-Encoding'};
 if(!manifest&&String(req.headers['if-none-match']??'').split(',').some(tag=>['*',etag,'W/'+etag].includes(tag.trim()))){
  res.writeHead(304,headers);res.end();return;
 }
 const zipped=!manifest&&acceptsGzip(req.headers['accept-encoding']);
 const bytes=manifest?Buffer.from(JSON.stringify(pack.manifest)):zipped?pack.gzip:pack.data;
 if(zipped)headers['content-encoding']='gzip';
 res.writeHead(200,{...headers,'content-length':bytes.length});
 res.end(bytes);
}

const partRef=(row,take=row.qty)=>({line_id:row.line_id,goods_id:row.goods_id,qty:take});
function publicParts(document,byId,shop){
 return (document.actualParts??document.parts??[]).flatMap((part,index)=>{
  const name=str(part.name),gid=skuCode(part.goodsId);
  if(!name&&!gid)return [];
  const special=isSpecialComponent(part)||isSpecialComponent(byId.get(part.sourceId))||isSpecialPresetId(part.sourceId,shop);
  const kind=special?'special':gid?'erp':'unmatched';
  return [{raw:part,line_id:str(part.lineId)||'actual:'+index,slot:str(part.slot)||'配件',
   part_kind:kind,goods_id:kind==='erp'?gid:null,name:name||byId.get(part.sourceId)?.name||gid,qty:qty(part.qty)??1}];
 });
}

function matchingPart(addon,part,actual){
 // 先使用来源。来源下可能有同型号或同槽位多行，只在唯一时允许销售替换。
 const source=addon.sourceId||part.sourceId;
 const gid=skuCode(addon.originalGoodsId??part.goodsId);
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
function fallbackCatalog(shop,sources,hardwareIndex){
 const catalog=new Map();
 return source=>{
  if(!catalog.has(source.sourceId)){
   const addons=sourceAddonsForSync(source,{follow:true});
   attachAddonHardware({shopId:shop,addons},sources,hardwareIndex);
   catalog.set(source.sourceId,addons);
  }
  return catalog.get(source.sourceId);
 };
}

function publicAddons(config,actual,byGoods,parts=posterParts(config)){
 const seen=new Map(),usedAddons=new Set(),usedCopy=new Set(),addons=[];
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
     if(option.customText===true||!Number.isSafeInteger(option.priceCents)||option.priceCents<0)continue;
     const items=addonItems(option).map(item=>({goods_id:skuCode(item.goodsId),
      name:str(byGoods.get(item.goodsId)?.name)||str(item.name)||cleanAddonLabel(option.label)||skuCode(item.goodsId),qty:qty(item.qty)}));
     if(!items.length||items.some(item=>!item.goods_id||!item.name||!item.qty))continue;
     const mode=option.mode==='add'?'add':'replace';
     const row=mode==='replace'?matchingPart(option,part,actual):null;
     const take=row?(option.originalQty===undefined?row.qty:qty(option.originalQty)):null;
     if(mode==='replace'&&(!row||!take||take>row.qty))continue;
     const hash=sha(JSON.stringify([config.id,part.lineId||slot,a.id||a.variantId||a.sourceId||'',option.choiceId||'',
      mode,items.map(item=>item.goods_id)])).slice(0,32);
     const ordinal=(seen.get(hash)??0)+1;
     seen.set(hash,ordinal);
     const key='addon:'+hash+(ordinal===1?'':':'+ordinal);
     // 只有可兑现的加购才占用展示行，外观占位行不阻挡后续实际配件。
     usedAddons.add(a);
     keys.push(key);
     addons.push({addon_key:key,display_slot:slot,description:str(option.text)||description,
      additional_price_cents:option.priceCents,mode,original_slot:row?.slot??null,original_goods_id:row?.goods_id??null,
      original_qty:take,original_targets:row?[partRef(row,take)]:[],items});
    }
   }
  }
  return {slot,display_name:str(part.name),qty:qty(part.qty)??1,
   upgrade_text:hiddenText?'':[upgrade,...new Set(extra)].filter(Boolean).join(''),addon_keys:keys};
 });
 return {display_parts:displayParts,addons};
}

// 先保留显式报价，再逐展示行试算。整行都能兑现才追加，避免销售端隐藏剩余参考文案。
function salesAddons(config,actual,byGoods,byId,getFallback,saved){
 const parts=posterParts(config).filter(part=>str(part.name));
 const result=publicAddons(config,actual,byGoods,parts);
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
  if(!source||source.deletedAt||!skuCode(part.goodsId)||source.goodsId!==part.goodsId)continue;
  const candidates=getFallback(source);
  if(!candidates.length||candidates.map(addon=>str(addon.text)).join('')!==str(part.upgrade))continue;
  // 复用既有兼容、价格、数量和标识算法，但只允许读取当前展示行。
  const trial=publicAddons({...config,addons:candidates},actual,byGoods,[part]);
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
  for(const offer of offers){keys.add(offer.addon_key);result.addons.push(offer);}
 }
 return result;
}

function publicPacks(config,packs,inputs,actual){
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

function salesSourceIndex(sources){
 const byId=new Map(sources.map(source=>[source.sourceId,source]));
 const byGoods=new Map(),byGoodsAll=new Map();
 for(const source of sources){
  if(skuCode(source.goodsId)&&str(source.name)&&!byGoods.has(source.goodsId))byGoods.set(source.goodsId,source);
  if(source.goodsId){
   const list=byGoodsAll.get(source.goodsId)??[];
   list.push(source);
   byGoodsAll.set(source.goodsId,list);
  }
 }
 return {byId,byGoods,byGoodsAll,hardware:createSourceIndex(sources),packs:addonPackInputs(sources,[])};
}

export function projectShop(shop,rows,sources,packs,checked=false,index=salesSourceIndex(sources),observe=null){
 // 实际销售投影读取的来源与候选集合同时进入链接复核，缺项也留下观察记录。
 const track=(map,kind)=>observe?{get(id){if(id)observe[kind].add(id);return map.get(id);}}:map;
 const byId=track(index.byId,'sources'),byGoods=track(index.byGoods,'goods'),byGoodsAll=track(index.byGoodsAll,'goods');
 const hardware=observe?{byGoodsId(shop,id){if(id)observe.goods.add(id);return index.hardware.byGoodsId(shop,id);}}:index.hardware;
 const getFallback=fallbackCatalog(shop,sources,hardware);
 const packInputs={...index.packs,sources:track(index.packs.sources,'sources')};
 function project(row){
  const d=row.document,spu=str(row.spu??d.spu);
  if(!spu||d.isTemplate===true||d.productCategory==='主机模板'||d.emptyLinkDraft===true||d.productDraft===true)return [];
  if(observe)for(const part of [...d.parts??[],...d.actualParts??[]]){
   if(part.goodsId)observe.goods.add(part.goodsId);
   if(part.sourceFollow?.sourceId)observe.sources.add(part.sourceFollow.sourceId);
  }
  const config={...d,id:row.configuration_id,shopId:shop,parts:syncPartHardware(d.parts,byId,byGoodsAll),
   ...(d.actualParts?{actualParts:syncPartHardware(d.actualParts,byId,byGoodsAll)}:{})};
  config.addons=effectiveNasAddons(d.addons??[],byId,config.parts).filter(value=>value.available).map(value=>value.addon);
  attachAddonHardware(config,sources,hardware);
  const actual=publicParts(config,byId,shop),price=cents(row.workbench_price_cents);
  return [{
   shop_id:shop,shop_name:salesShops[shop],product_id:str(d.productId),product_name:str(d.product),
   product_url:/^https?:\/\//i.test(str(d.productUrl))?str(d.productUrl):'',product_category:str(d.productCategory),
   // 历史加购配置有时只维护简称；销售端需要非空名称才能载入整包。
   configuration_id:row.configuration_id,spu,sku_id:str(d.skuId)||null,name:str(d.name)||str(d.shortName),
   short_name:str(d.shortName),version_label:str(d.version),arrival_price_cents:price,
   price_status:price===null?'pending':'available',installment:productInstallment([config])??0,
   workspace_order:Number(row.workspace_order),version:String(row.version),
   actual_parts:actual.map(({raw,...part})=>part),...salesAddons(config,actual,byGoods,byId,getFallback,d.addons??[]),
   addon_packs:publicPacks(config,packs,packInputs,actual),
  }];
 }
 return rows.flatMap(row=>{
  if(!checked)return project(row);
  try{
   const result=project(row);
   validateSalesConfiguration(result[0],shop,row.configuration_id);
   return result;
  }catch(error){
   if(error instanceof Fault)throw error;
   throw new Fault('SALES_PROJECTION_INVALID',409,{configuration_id:row.configuration_id,field:'document'});
  }
 });
}

const eligibleAfterThaw="btrim(c.spu) <> '' "+
 "AND c.fields->>'productCategory' IS DISTINCT FROM '主机模板' AND c.fields->'isTemplate' IS DISTINCT FROM 'true'::jsonb "+
 "AND c.fields->'emptyLinkDraft' IS DISTINCT FROM 'true'::jsonb";
const activeConfigurations="c.shop_id=$1 AND c.archived_at IS NULL AND "+eligibleAfterThaw+
 " AND c.fields->'productDraft' IS DISTINCT FROM 'true'::jsonb";
const activeSources="(owner_shop=$1 OR owner_shop='shared' OR shared) AND attrs->>'deletedAt' IS NULL";
const shopSettings="FROM intel_live.shops s LEFT JOIN intel_live.intel_settings_overrides o USING(shop_id) WHERE s.shop_id=$1";
const sourceDigestSql="(SELECT md5(COALESCE(string_agg(jsonb_build_array(source_id,version)::text, ',' ORDER BY source_id),'')) "+
 "FROM intel_live.sources WHERE "+activeSources+")";
const liveColumns="c.configuration_id,c.spu,c.workspace_order,c.version::text AS version,c.workbench_price_cents,d.document";
const eligibleRows=" FROM intel_live.configurations c LEFT JOIN intel_live.configuration_documents d "+
 "ON d.configuration_id=c.configuration_id AND d.shop_id=c.shop_id WHERE "+activeConfigurations;
const liveOnly=" AND NOT EXISTS (SELECT FROM intel_live.sales_link_freezes f WHERE f.shop_id=c.shop_id AND f.product_id=c.product_id)";

export async function salesFreezeInstalled(db){
 const {rows:[row]}=await db.query("SELECT to_regclass('intel_live.sales_link_freezes') IS NOT NULL AS installed");
 return row.installed;
}

export async function salesPendingImageInstalled(db){
 const {rows:[row]}=await db.query(`SELECT EXISTS(SELECT FROM pg_attribute
  WHERE attrelid=to_regclass('intel_live.sales_link_freezes') AND attname='freeze_kind'
  AND attnum>0 AND NOT attisdropped) AS installed`);
 return row?.installed===true;
}

export async function readSalesReview(db,shop){
 const {rows:[row]}=await db.query('SELECT o.version::text AS version,'+sourceDigestSql+' AS sources '+shopSettings,[shop]);
 requireValue(row,'SERVICE_UNAVAILABLE',503);
 return {settingsVersion:row.version,sourceDigest:row.sources};
}

const linkDigestPrefix='link-v1:';
export const isLinkSalesReview=value=>typeof value==='string'&&value.startsWith(linkDigestPrefix);
const reviewOrder=value=>Array.isArray(value)?value.map(reviewOrder):value&&typeof value==='object'?
 Object.fromEntries(Object.keys(value).sort().map(key=>[key,reviewOrder(value[key])])):value;

// 对一组链接共用来源、候选与加购索引。草稿移回使用预计恢复的实时正文，冻结正文仍原样读出。
export async function readLinkSalesReviews(db,shop,products,catalogSources=null,reviewProducts=products){
 if(!products.length)return {reviews:new Map()};
 const {rows:[settings]}=await db.query("SELECT COALESCE(o.settings,s.settings)->'addonPacks' AS packs "+shopSettings,[shop]);
 requireValue(settings,'SERVICE_UNAVAILABLE',503);
 const sourceRows=catalogSources??(await db.query(`SELECT source_id,goodsid,version::text,
  attrs||jsonb_build_object('sourceId',source_id,'shopId',$1::text,'goodsId',goodsid,'name',name) AS document
  FROM intel_live.sources WHERE owner_shop=$1 OR owner_shop='shared' OR shared ORDER BY source_id`,[shop])).rows;
 const {rows}=await db.query('SELECT c.product_id,'+liveColumns+','+eligibleAfterThaw+` AS eligible FROM intel_live.configurations c
  LEFT JOIN intel_live.configuration_documents d ON d.configuration_id=c.configuration_id AND d.shop_id=c.shop_id
  WHERE c.shop_id=$1 AND c.archived_at IS NULL AND c.product_id=ANY($2::text[]) ORDER BY c.workspace_order,c.configuration_id`,[shop,products]);
 const sources=sourceRows.filter(row=>row.document.deletedAt==null).map(row=>row.document),index=salesSourceIndex(sources);
 const byId=new Map(sourceRows.map(row=>[row.source_id,[row.version,row.document.deletedAt!=null]]));
 const byGoods=Map.groupBy(sourceRows,row=>row.goodsid);
 const byProduct=Map.groupBy(rows,row=>row.product_id);
 const packs=Map.groupBy(Array.isArray(settings.packs)?settings.packs.filter(Boolean):[],pack=>pack.productId);
 const reviews=new Map(reviewProducts.map(product=>{
  const localPacks=packs.get(product)??[],observe={sources:new Set(),goods:new Set()};
  const projection=(byProduct.get(product)??[]).filter(row=>row.eligible).flatMap(row=>{
   try{return projectShop(shop,[{...row,document:{...row.document,productDraft:false}}],sources,localPacks,false,index,observe);}
   catch{return [{invalid:row.configuration_id}];}
  });
  const refs=[...observe.sources].sort().map(id=>[id,byId.get(id)??null]);
  const candidates=[...observe.goods].sort().map(id=>[id,(byGoods.get(id)??[]).map(row=>[row.source_id,...byId.get(row.source_id)])]);
  // 时间戳和操作者不参与销售语义；本链接的规则、价格、文案以及实际投影一起核对。
  const semanticPacks=localPacks.map(({id,productId,mode,name,priceCents,rules,copyMode,customCopy,preset,presetEdits})=>
   ({id,productId,mode,name,priceCents,rules,copyMode,customCopy,preset,presetEdits}));
  return [product,linkDigestPrefix+sha(JSON.stringify(reviewOrder([refs,candidates,semanticPacks,projection])))];
 }));
 return {reviews,validatePublished(product){
  // 发布仍走正式投影校验，但各链接复用上面批量读取的配置、来源与加购索引。
  const live=(byProduct.get(product)??[]).filter(row=>row.eligible);
  if(!live.length)throw new Fault('SALES_PROJECTION_EMPTY',409,{product_id:product});
  return projectShop(shop,live,sources,packs.get(product)??[],true,index);
 }};
}

async function readSources(db,shop){
 const {rows}=await db.query(
  "SELECT attrs||jsonb_build_object('sourceId',source_id,'shopId',$1::text,'goodsId',goodsid,'name',name) AS document "+
  "FROM intel_live.sources WHERE "+activeSources+" ORDER BY source_id",[shop]);
 return rows.map(row=>row.document);
}

async function checkedProduct(db,shop,productId){
 // 资格按配置主表独立判定，左连接让缺文档的一套也会报错，避免确认后只剩部分 SKU。
 const {rows}=await db.query('SELECT '+liveColumns+eligibleRows+' AND c.product_id=$2 ORDER BY c.workspace_order,c.configuration_id',[shop,productId]);
 if(!rows.length)return {rows,configs:[]};
 const {rows:[settings]}=await db.query("SELECT COALESCE(o.settings,s.settings)->'addonPacks' AS packs "+shopSettings,[shop]);
 requireValue(settings,'SERVICE_UNAVAILABLE',503);
 const sources=await readSources(db,shop),packs=Array.isArray(settings.packs)?settings.packs:[];
 const configs=projectShop(shop,rows,sources,packs,true);
 return {rows,configs};
}

export async function freezeProduct(db,shop,productId,operationId){
 const {rows}=await db.query('SELECT 1 FROM intel_live.sales_link_freezes WHERE shop_id=$1 AND product_id=$2',[shop,productId]);
 if(rows.length)return;
 const checked=await checkedProduct(db,shop,productId);
 if(checked.configs.length)
  await insertFreeze(db,shop,productId,operationId,checked,await salesPendingImageInstalled(db)?{kind:'draft_link',meta:{}}:null);
}

export async function isPendingImageFreeze(db,shop,productId){
 const {rows}=await db.query(`SELECT 1 FROM intel_live.sales_link_freezes
  WHERE shop_id=$1 AND product_id=$2 AND freeze_kind='pending_image'`,[shop,productId]);
 return rows.length>0;
}

function frozenConfigsForProduct(rows){
 return rows.map(({document,version})=>({
  ...Object.fromEntries(Object.entries(document).filter(([key])=>!designKeys.includes(key))),nasVersion:version,
 }));
}

const savedVersions=rows=>rows.map(row=>[row.id,row.version]).sort(([a],[b])=>a<b?-1:a>b?1:0);
const sameVersions=(a,b)=>JSON.stringify(savedVersions(a))===JSON.stringify(savedVersions(b));
export const salesTaskId=(meta,operationId)=>meta.confirmed_batch_operation_ids?.at(-1)??operationId;

// 准备和收尾读取同一销售投影。准备不改冻结正文或 SKU 占用。
export function reviewFrozenProduct(review,productId,current){
 const configs=review.validatePublished(productId);
 const members=configs.map(row=>({id:row.configuration_id,version:row.version}));
 if(!members.length||!sameVersions(members,current))throw new Fault('SALES_PROJECTION_EMPTY',409,{product_id:productId});
 return {digest:sha(JSON.stringify([review.reviews.get(productId),configs])),members,
  addons:configs.map(({configuration_id,addons,addon_packs})=>({id:configuration_id,addons,addon_packs}))};
}

async function insertFreeze(db,shop,productId,operationId,{configs,rows},extra){
 // 原始公开 JSON 保留嵌套键序。排序键单独保留 PostgreSQL numeric 原精度。
 const content=JSON.stringify(configs),sortKeys=Object.fromEntries(rows.map(row=>[row.configuration_id,String(row.workspace_order)]));
 const columns=extra?',freeze_kind,frozen_meta,frozen_configs':'',params=extra?',$7,$8,$9':'';
 await db.query('INSERT INTO intel_live.sales_link_freezes(shop_id,product_id,operation_id,content_text,content_sha256,sort_keys'+columns+') '+
  'VALUES ($1,$2,$3,$4,$5,$6'+params+')',[shop,productId,operationId,content,sha(content),JSON.stringify(sortKeys),
   ...(extra?[extra.kind,JSON.stringify(extra.meta),JSON.stringify(frozenConfigsForProduct(rows))]:[])]);
 const pairs=configs.filter(c=>c.sku_id!==null).map(c=>({spu:c.spu,sku_id:c.sku_id}));
 if(!pairs.length)return;
 try{
  await db.query('INSERT INTO intel_live.sales_frozen_skus(shop_id,product_id,spu,sku_id) '+
   'SELECT $1,$2,p.spu,p.sku_id FROM jsonb_to_recordset($3::jsonb) p(spu text,sku_id text)',[shop,productId,JSON.stringify(pairs)]);
 }catch(error){
  if(error.code==='23505')throw new Fault('SKU_ALREADY_USED',409,{product_id:productId});
  throw error;
 }
}

const union=(...lists)=>[...new Set(lists.flat())];
function mergePendingMeta(previous,operationId,{batch_id,source,batch_label,summary,plan_id,config_short_names=[],config_ids=[],batch_operation_ids=[]}){
 const updated_at=new Date().toISOString();
 const batch={batch_id:batch_id??plan_id??operationId,source,batch_label,summary,plan_id};
 const batches=[...(previous.batches??[])];
 const index=batches.findIndex(row=>row.batch_id===batch.batch_id&&row.plan_id===plan_id);
 if(index===-1)batches.push({...batch,first_seen_at:updated_at});
 const first=Object.fromEntries(Object.entries(batch).filter(([,value])=>value!==undefined));
 return {...first,...previous,...(summary===undefined?{}:{summary}),...(batch_label===undefined?{}:{batch_label}),
  config_short_names:union(previous.config_short_names??[],config_short_names),
  config_ids:union(previous.config_ids??[],config_ids),
  batches,sources:union(previous.sources??[],source?[source]:[]),
  batch_operation_ids:union(previous.batch_operation_ids??[],batch_operation_ids.map(id=>id.toLowerCase()),[operationId]),
  // 与该批配置写入同事务提交，换窗口或换运营账号也能确认这批已经落库。
  confirmed_batch_operation_ids:union(previous.confirmed_batch_operation_ids??[],[operationId]),updated_at};
}

export async function holdPendingImageProduct(db,shop,productId,operationId,metaPatch){
 const {rows:[freeze]}=await db.query('SELECT freeze_kind,frozen_meta FROM intel_live.sales_link_freezes WHERE shop_id=$1 AND product_id=$2',
  [shop,productId]);
 if(freeze){
  if(freeze.freeze_kind!=='pending_image')return {skipped:true};
  const meta=mergePendingMeta(freeze.frozen_meta,operationId,metaPatch);
  await db.query('UPDATE intel_live.sales_link_freezes SET frozen_meta=$3 WHERE shop_id=$1 AND product_id=$2',
   [shop,productId,JSON.stringify(meta)]);
  return {skipped:false};
 }
 const checked=await checkedProduct(db,shop,productId);
 if(!checked.configs.length)return {skipped:true};
 await insertFreeze(db,shop,productId,operationId,checked,{kind:'pending_image',meta:mergePendingMeta({},operationId,metaPatch)});
 return {skipped:false};
}

export async function readPendingImageFreezes(db,shop,review,{summary=false}={}){
 // 清单只需两个兜底标签，不将历史配件、图片和加购全文传到应用层。
 const payload=summary?'':',frozen_configs,content_text';
 const {rows:freezes}=await db.query(`SELECT product_id,frozen_at,operation_id,frozen_meta${payload}
  FROM intel_live.sales_link_freezes WHERE shop_id=$1 AND freeze_kind='pending_image' ORDER BY frozen_at,product_id`,[shop]);
 if(!freezes.length)return [];
 const {rows}=await db.query(`SELECT c.product_id,c.configuration_id AS id,c.name,c.spu,c.fields->>'product' AS product,
  c.fields->>'shortName' AS "shortName",c.sku AS "skuId",c.workbench_price_cents/100.0 AS price,
  c.version::text,c.workspace_order AS "workspaceOrder",c.fields->'productDraft'='true'::jsonb AS draft
  FROM intel_live.configurations c JOIN intel_live.sales_link_freezes f USING(shop_id,product_id)
  WHERE c.shop_id=$1 AND f.freeze_kind='pending_image' AND c.archived_at IS NULL ORDER BY c.workspace_order,c.configuration_id`,[shop]);
 const byProduct=new Map();
 for(const row of rows){
  if(!byProduct.has(row.product_id))byProduct.set(row.product_id,[]);
  byProduct.get(row.product_id).push(row);
 }
 if(summary){
  // 活跃链接已有标签时完全不解压冻结正文。回收站或缺标签时保持旧版逐行回退顺序。
  const missing=freezes.filter(row=>['spu','product'].some(key=>!byProduct.get(row.product_id)?.some(c=>str(c[key]))));
  if(missing.length){
   const {rows:labels}=await db.query(`SELECT product_id,
    (SELECT jsonb_agg(jsonb_build_object('spu',e->'spu','product',e->'product') ORDER BY n)
     FROM jsonb_array_elements(frozen_configs) WITH ORDINALITY AS x(e,n)) AS labels
    FROM intel_live.sales_link_freezes WHERE shop_id=$1 AND freeze_kind='pending_image' AND product_id=ANY($2::text[])`,[shop,missing.map(row=>row.product_id)]);
   const fallback=new Map(labels.map(row=>[row.product_id,row.labels]));
   for(const row of missing)row.frozen_configs=fallback.get(row.product_id)??[];
  }
 }
 return freezes.map(({product_id:productId,frozen_at,operation_id:operationId,frozen_meta:frozenMeta,frozen_configs:frozenConfigs,content_text})=>{
  const current=byProduct.get(productId)??[];
  const taskId=salesTaskId(frozenMeta,operationId);
  const label=key=>current.find(row=>str(row[key]))?.[key]??frozenConfigs.find(row=>str(row[key]))?.[key]??'';
  return {productId,spu:label('spu'),productName:label('product'),inDraft:current.some(row=>row.draft===true),
   frozenAt:new Date(frozen_at).toISOString(),operationId,taskId,frozenMeta,...review,...(summary?{}:{frozenConfigs,
   // 已发布快照的加购保持当时生效的文案、商品和组合包，不能按当前输出源重新展开。
   frozenAddons:JSON.parse(content_text).map(({configuration_id,addons,addon_packs})=>({id:configuration_id,addons,addon_packs}))}),
   members:current.map(({id,name,shortName,spu,skuId,price,version,workspaceOrder})=>({
    id,name,shortName:shortName??'',spu,skuId,price:price===null?null:Number(price),version,workspaceOrder:Number(workspaceOrder),
   }))};
 });
}

export async function validateThaw(db,shop,productId){
 const {configs}=await checkedProduct(db,shop,productId);
 if(!configs.length){
  const {rows}=await db.query('SELECT 1 FROM intel_live.sales_link_freezes WHERE shop_id=$1 AND product_id=$2',[shop,productId]);
  if(rows.length)throw new Fault('SALES_PROJECTION_EMPTY',409,{product_id:productId});
 }
}

export async function clearFreeze(db,shop,productId){
 // 同一事务内外键级联释放冻结 SKU；已被归档的原配置也能正确释放占用。
 await db.query('DELETE FROM intel_live.sales_link_freezes WHERE shop_id=$1 AND product_id=$2',[shop,productId]);
}

async function readShop(db,shop,previous){
 // 旧库保留实时读能力。迁移后冻结摘要纳入同一只读快照的指纹。
 const installed=await salesFreezeInstalled(db);
 const frozenDigest=installed?"(SELECT md5(string_agg(jsonb_build_array(product_id,content_sha256)::text, ',' ORDER BY product_id)) "+
  "FROM intel_live.sales_link_freezes WHERE shop_id=$1)":"NULL::text";
 const {rows:[state]}=await db.query(
  "SELECT COALESCE(o.settings,s.settings)->'addonPacks' AS packs,"+
  "(SELECT md5(COALESCE(string_agg(jsonb_build_array(c.configuration_id,c.version,c.workspace_order)::text, ',' ORDER BY c.configuration_id),'')) "+
  "FROM intel_live.configurations c WHERE "+activeConfigurations+(installed?liveOnly:'')+") AS configurations,"+
  sourceDigestSql+" AS sources,"+frozenDigest+" AS freezes "+shopSettings,[shop]);
 requireValue(state,'SERVICE_UNAVAILABLE',503);
 const fingerprint=JSON.stringify(state);
 if(previous?.fingerprint===fingerprint)return previous;
 const liveQuery="SELECT "+liveColumns+",NULL::text AS frozen"+eligibleRows+" AND d.document IS NOT NULL";
 // 在数据库中按原 numeric 和本库排序规则合并。json（不是 jsonb）保留冻结字段顺序。
 const frozenQuery=" UNION ALL SELECT item->>'configuration_id',NULL,(f.sort_keys->>(item->>'configuration_id'))::numeric,"+
  "NULL,NULL,NULL,item::text FROM intel_live.sales_link_freezes f CROSS JOIN LATERAL json_array_elements(f.content_text::json) item WHERE f.shop_id=$1";
 const {rows}=await db.query(liveQuery+(state.freezes?liveOnly+frozenQuery:'')+" ORDER BY workspace_order,configuration_id",[shop]);
 const live=projectShop(shop,rows.filter(row=>row.frozen===null),await readSources(db,shop),Array.isArray(state.packs)?state.packs:[]);
 if(!state.freezes)return {fingerprint,configurations:live};
 const byId=new Map(live.map(config=>[config.configuration_id,config]));
 const configurations=rows.map(row=>row.frozen===null?byId.get(row.configuration_id):JSON.parse(row.frozen)).filter(Boolean);
 requireValue(new Set(configurations.map(config=>config.configuration_id)).size===configurations.length,'SALES_PROJECTION_CONFLICT',409);
 return {fingerprint,configurations};
}

export function createLanSalesSnapshot(databases,options){
 let previous=new Map();
 return salesPackageCache(async()=>{
  const snapshots=await readSalesShops(databases,(db,shop)=>readShop(db,shop,previous.get(shop)));
  const shops=Object.entries(salesShops).map(([shop_id,shop_name],i)=>({shop_id,shop_name,count:snapshots[i].configurations.length}));
  previous=new Map(shops.map(({shop_id},i)=>[shop_id,snapshots[i]]));
  return {shops,configurations:snapshots.flatMap(shop=>shop.configurations)};
 },options);
}
