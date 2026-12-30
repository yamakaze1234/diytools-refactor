import {releaseArchivedMap} from './detail-maps.mjs';
// 独立运行区持久层。版本、配置明细、审计和回执由同一个事务提交。
import {createHash} from 'node:crypto';
import {Fault,requireValue} from './config.mjs';
import {Store,authorize} from './store.mjs';
import {CatalogStore} from './catalog-store.mjs';
import {listSharedSources} from './shared-sources.mjs';
import {applyLatestSalesBatch,applyLinkZone,applySalesPublish,assertSkuAvailable,currentProductDraft,guardFrozenConfigurationIds,guardFrozenArchives,legacyLinkZone,lockProduct} from './link-zone.mjs';
import {designKeys,holdPendingImageProduct,readLinkSalesReviews,readPendingImageFreezes,readSalesReview,salesFreezeInstalled,salesPendingImageInstalled} from './lan-sales-snapshot.mjs';
import {liveScopes,shopLock} from './shop-scope.mjs';
import {lockGalleryAsset,sharedGalleryRows} from './shared-gallery.mjs';
import {runNasProfit} from './profit-store.mjs';
import {priceHistoryAction,priceHistorySnapshot,priceHistoryCurrent} from './price-history.mjs';
import {validateGlobalTax,applyGlobalTax} from './global-tax.mjs';
import {applyCostSync,costSyncSnapshot,crossShopCostAction,validateCostSync,validErpCategory} from './cost-sync.mjs';
import {addonItems,choiceAddon,effectiveNasAddons} from '../../../apps/desktop/public/workbench/addon-data.js';
import {DEFAULT_PRICING_RULE,moneyCents,normalizePricingRule,normalizeProfitAlert,normalizeProfitAlerts,productInstallment,sameTaxCents} from '../../../apps/desktop/public/workbench/pricing.js';
import {applyNameFormatPlan,nameFormatPlan} from '../../../apps/desktop/public/workbench/name-format-batch.js';
import {renumberProduct} from './config-renumber.mjs';
import {configurationNumber,numberedBaseAction,isUpgradePage,nextConfigurationNames,configInsertionOrders} from '../../../apps/desktop/public/workbench/config-order.js';
import {retentionQuery} from './retention.mjs';
import {buildConfigurationChangeEntry,hasActorActivity,listActorDirectory,queryConfigurationChanges,readConfigurationChangeWatermark,readConfigurationPartsMap,recordConfigurationChanges,resolveChangeSource,syncActorDirectory,validateChangeSourceFields} from './config-change-log.mjs';
import {validAddonPack} from '../../../apps/desktop/public/workbench/link-addon-packs.js';
import {normalizeErpDefaultExtras} from '../../../apps/desktop/public/workbench/erp-default-extras.js';
import {PNG} from 'pngjs';
import {normalizePosterShopName,normalizeShopPosterTemplate} from '../../../apps/desktop/public/workbench/shop-poster-template.js';
import {DEFAULT_SERVICE_TEXT,LEGACY_SERVICE_TEXT} from '../../../apps/desktop/public/workbench/service-promises.js';
import {posterModules} from '../../../apps/desktop/public/workbench/core.js';

const sha=value=>createHash('sha256').update(value).digest('hex');
const plain=o=>o!==null&&typeof o==='object'&&!Array.isArray(o);
const own=(o,k)=>Object.hasOwn(o,k);
// 配置导出只投影已保存的业务字段，避免将设计、成本或运行时元数据带入快照。
const configExportFields=['id','shopId','productId','product','productUrl','spu','productCategory','name','version','shortName','skuId','price','installment','productDraft','emptyLinkDraft'];
const partExportFields=['slot','name','goodsId','sourceId','qty'];
const exportConfig=({document,version})=>{
 const result={...pick(document,configExportFields),nasVersion:version};
 result.parts=(document.parts??[]).map(part=>pick(part,partExportFields));
 // 明确的空实际 BOM 保持为空，历史上缺失的实际 BOM 沿用展示配件。
 result.actualParts=(document.actualParts??document.parts??[]).map(part=>pick(part,partExportFields));
 return result;
};
const goodText=(v,max=256)=>typeof v==='string'&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);
const identity=v=>goodText(v)&&v.length>0&&v!=='.'&&v!=='..';
export const operationId=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
const version=v=>typeof v==='string'&&/^[1-9]\d{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n;
const failure=(condition,field)=>{if(!condition)throw new Fault('VALIDATION_FAILED',400,{field});};
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':plain(value)?
 '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}':JSON.stringify(value);
const safeValue=(v,depth=0)=>depth<=24&&(
 v===null||typeof v==='boolean'||(typeof v==='number'&&Number.isFinite(v))||
 (typeof v==='string'&&v.length<=262144&&!v.includes('\u0000'))||
 (Array.isArray(v)&&v.length<=5000&&v.every(x=>safeValue(x,depth+1)))||
 (plain(v)&&Object.keys(v).length<=300&&Object.entries(v).every(([k,x])=>!['__proto__','prototype','constructor'].includes(k)&&goodText(k)&&safeValue(x,depth+1)))
);
// 只在通用检查的副本中略过两个品牌 PNG 字符串。原值随后必须通过模板严格校验和 PNG 解码。
// 保留全部键及嵌套层级，其他字段（包括同名 png）仍受原有通用限制。
function safeSettings(fields){
 const template=fields.posterTemplate;
 if(!plain(template)||!plain(template.brands))return safeValue(fields);
 const brands={...template.brands};
 for(const side of ['light','dark']){
  const brand=brands[side];
  if(plain(brand)&&typeof brand.png==='string')brands[side]={...brand,png:''};
 }
 return safeValue({...fields,posterTemplate:{...template,brands}});
}
const salesReviewValid=(settingsVersion,sourceDigest)=>(settingsVersion===null||version(settingsVersion))&&
 typeof sourceDigest==='string'&&/^(?:[0-9a-f]{32}|link-v1:[0-9a-f]{64})$/i.test(sourceDigest);
const holdText=(value,max)=>typeof value==='string'&&value.length<=max&&!value.includes('\u0000');
function validateSalesHold(hold){
 const arrayOf=(value,valid)=>Array.isArray(value)&&value.length<=5000&&value.every(valid);
 const validFields=(value,fields)=>plain(value)&&Object.entries(value).every(([key,val])=>own(fields,key)&&fields[key](val));
 const operations=value=>arrayOf(value,operationId);
 const summary=value=>holdText(value,1000);
 failure(validFields(hold,{batch_id:identity,source:value=>goodText(value,80),batch_label:value=>holdText(value,200),
  summary,plan_id:identity,batch_operation_ids:operations,products:Array.isArray})&&
  Array.isArray(hold.products)&&hold.products.length>0&&hold.products.length<=500,'hold_sales_products');
 for(const item of hold.products)failure(validFields(item,{product_id:identity,summary,
  config_short_names:value=>arrayOf(value,name=>holdText(name,256)),config_ids:value=>arrayOf(value,identity),
  batch_operation_ids:operations})&&identity(item.product_id),'hold_sales_products.products');
 failure(new Set(hold.products.map(row=>row.product_id)).size===hold.products.length,'hold_sales_products.product_id');
}
const priceAmount=overlay=>overlay?'coalesce(o.amount_cents,q.amount_cents)':'q.amount_cents';
const summarySelect=overlay=>"c.configuration_id,c.shop_id,c.name,NULLIF(c.sku,'') AS sku_id,NULLIF(c.spu,'') AS spu,c.version::text,c.archived_at,c.fields->>'product' AS product_name,c.fields->>'version' AS config_label,coalesce(p.published,false) AS published,("+priceAmount(overlay)+")::text AS final_price_cents,CASE WHEN "+priceAmount(overlay)+" IS NOT NULL THEN 'available' WHEN q.configuration_id IS NULL THEN 'not_selected' ELSE 'unavailable' END AS quotation_status,CASE WHEN a.sha256 IS NOT NULL THEN '/images/'||a.sha256||'.'||a.extension END AS image_url";
const summaryJoins=overlay=>"FROM intel_live.configurations c LEFT JOIN intel_live.quotations q USING(configuration_id) LEFT JOIN intel_live.publications p USING(configuration_id) LEFT JOIN intel_live.assets a ON a.legacy_uri=c.design->>'caseImage'"+
 (overlay?" LEFT JOIN intel_live.intel_quotation_overrides o ON o.configuration_id=c.configuration_id AND o.sku=c.sku AND o.spu=c.spu":"");
// 回收站需要真实归档时间和商品链接名；这些字段不增加到销售目录。
const summary=(row,sales)=>{const {published,archived_at,product_name,config_label,...rest}=row;return sales?rest:{...rest,published,archived:!!archived_at,...(archived_at?{archived_at,product_name,config_label}:{})};};
const quantity=v=>Number.isSafeInteger(v)&&v>0&&v<=2147483647;
const price=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER/100&&Math.abs(v*100-Math.round(v*100))<0.00001;
const partKeys=['lineId','slot','goodsId','name','qty','sourceId'];
const pricingRuleOk=value=>value===null||plain(value)&&Object.keys(value).every(k=>own(DEFAULT_PRICING_RULE,k))&&normalizePricingRule(value)!==null;
const profitAlertOk=value=>value===null||plain(value)&&normalizeProfitAlerts(value)!==null&&
 Object.keys(value).every(k=>['bases','mode','loss','target','erpProfit','taxProfit'].includes(k))&&
 (!own(value,'bases')||Array.isArray(value.bases)&&value.bases.length>0&&value.bases.every(k=>['erp','tax'].includes(k)))&&
 ['erpProfit','taxProfit'].every(k=>!own(value,k)||normalizeProfitAlert(value[k])!==null);

function validatePart(p,field){
 failure(plain(p)&&identity(p.lineId)&&goodText(p.slot)&&goodText(p.goodsId)&&goodText(p.name,2048)&&quantity(p.qty),field);
 if(own(p,'sourceId')&&p.sourceId!==null)failure(p.sourceId===''||identity(p.sourceId),field+'.sourceId');
}
function validateDocument(document,{id,shop}){
 failure(plain(document)&&safeValue(document),'document');
 failure(document.id===id&&document.shopId===shop,'document.id/shopId');
 failure(identity(document.productId)&&goodText(document.name,2048)&&document.name.trim().length,'document.productId/name');
 failure(goodText(document.skuId)&&goodText(document.spu),'document.skuId/spu');
 failure(typeof document.workspaceOrder==='number'&&Number.isFinite(document.workspaceOrder)&&Math.abs(document.workspaceOrder)<=Number.MAX_SAFE_INTEGER,'document.workspaceOrder');
 failure(document.price===null||price(document.price),'document.price');
 if(own(document,'pricingRule'))failure(pricingRuleOk(document.pricingRule),'document.pricingRule');
 // 导航分区、整链价格偏好和空配件可见数属于正式配置文档，显式 false 也必须保留。
 for(const key of ['productDraft','overviewPrice99'])if(own(document,key))failure(typeof document[key]==='boolean','document.'+key);
 if(own(document,'overviewAccessoryLimit'))failure(Number.isInteger(document.overviewAccessoryLimit)&&document.overviewAccessoryLimit>=0&&document.overviewAccessoryLimit<=5,'document.overviewAccessoryLimit');
 for(const key of ['parts','actualParts']){
  failure(Array.isArray(document[key])&&document[key].length<=500,'document.'+key);
  const ids=new Set();
  document[key].forEach((p,i)=>{
   validatePart(p,'document.'+key+'.'+i);
   failure(!ids.has(p.lineId),'document.'+key+'.'+i+'.lineId');
   ids.add(p.lineId);
  });
 }
 failure(Array.isArray(document.addons)&&document.addons.length<=500,'document.addons');
 const validateAddon=(a,f,top=false)=>{
  failure(plain(a)&&(!top&&!own(a,'items')||Array.isArray(a.items)&&a.items.length<=500),f);
  if(own(a,'followPolicy'))failure(['snapshot','follow'].includes(a.followPolicy)&&(a.followPolicy!=='follow'||identity(a.sourceId)),f+'.followPolicy');
  if(own(a,'followAll'))failure(a.followAll===true&&a.followPolicy==='follow'&&identity(a.sourceId),f+'.followAll');
  if(own(a,'priceCents'))failure(a.priceCents===null||(Number.isSafeInteger(a.priceCents)&&a.priceCents>=0),f+'.priceCents');
  if(own(a,'goodsId'))failure(goodText(a.goodsId),f+'.goodsId');
  for(const k of ['qty','originalQty'])if(own(a,k))failure(quantity(a[k]),f+'.'+k);
  for(const [j,item] of (a.items||[]).entries())failure(plain(item)&&goodText(item.goodsId)&&quantity(item.qty),f+'.items.'+j);
  if(own(a,'choices'))failure(Array.isArray(a.choices)&&a.choices.length<=100&&a.choices.every(plain),f+'.choices');
  if(own(a,'variants')){
   failure(Array.isArray(a.variants)&&a.variants.length<=100,f+'.variants');
   a.variants.forEach((v,j)=>validateAddon(v,f+'.variants.'+j));
  }
 };
 document.addons.forEach((a,i)=>validateAddon(a,'document.addons.'+i,true));
 for(const key of ['priceBasis','final_price_cents','published','archived_at','deletedAt','quotation','shop_id','configuration_id'])
  failure(!own(document,key),'document.'+key);
}
const observationVersions=(value,test)=>plain(value)&&Object.entries(value).every(([id,v])=>identity(id)&&test(v));
function validateObservation(value){
 const optionalVersion=v=>v===null||version(v);
 failure(plain(value)&&Object.keys(value).every(k=>['sources','costs','candidates','configurations','settings','slots'].includes(k))&&
  ['sources','costs','configurations'].every(k=>!own(value,k)||observationVersions(value[k],optionalVersion))&&
  (!own(value,'candidates')||observationVersions(value.candidates,v=>observationVersions(v,version)))&&
  (!own(value,'slots')||observationVersions(value.slots,v=>Array.isArray(v)&&v.length<=32&&v.every(identity)))&&
  (!own(value,'settings')||optionalVersion(value.settings)),'observed');
}
function validateCostCoverage(value){
 failure(plain(value)&&Object.keys(value).every(k=>['mode','product_id','part_key','matched_ids','selected_ids'].includes(k))&&
  ['shop','link','selected'].includes(value.mode)&&identity(value.part_key)&&/^(id|name):/.test(value.part_key)&&
  (value.mode==='link'?identity(value.product_id):!own(value,'product_id'))&&
  (value.mode==='selected'?Array.isArray(value.selected_ids):!own(value,'selected_ids'))&&
  [value.matched_ids,value.selected_ids??[]].every(ids=>Array.isArray(ids)&&ids.length<=5000&&ids.every(identity)&&new Set(ids).size===ids.length),'coverage');
}
async function checkCostCoverage(db,shop,{mode,product_id,part_key,matched_ids,selected_ids}){
 const {rows}=await db.query(`SELECT DISTINCT c.configuration_id FROM intel_live.configurations c
  JOIN intel_live.parts p USING(configuration_id) WHERE c.shop_id=$1 AND c.archived_at IS NULL
  AND c.fields->>'productCategory' IS DISTINCT FROM '主机模板' AND p.part_kind='actual'
  AND ($2::text IS NULL OR c.product_id=$2) AND ($3::text[] IS NULL OR c.configuration_id=ANY($3::text[]))
  AND p.attrs->'specialComponent' IS DISTINCT FROM 'true'::jsonb
  AND CASE WHEN coalesce(btrim(p.goodsid),'') NOT IN ('','0') THEN 'id:'||btrim(p.goodsid) ELSE 'name:'||p.name END=$4`,
  [shop,mode==='link'?product_id:null,mode==='selected'?selected_ids:null,part_key]);
 if(canonical(rows.map(row=>row.configuration_id).sort())!==canonical([...matched_ids].sort()))
  throw new Fault('VERSION_CONFLICT',409,{field:'coverage',...(product_id?{product_id}:{})});
}
function validateChange(shop,id,action,body,allowPurge=false){
  failure(plain(body)&&identity(id)&&(['create','replace','design','archive','restore'].includes(action)||allowPurge&&['purge','service'].includes(action)),'configuration_id/action');
  const keys=[...(action==='create'?[]:['expected_version']),...(action==='create'||action==='replace'?['document','dependencies','observed']:
   action==='design'?['design']:action==='service'?['service','previous_service']:[])];
  failure(Object.keys(body).every(k=>keys.includes(k)),'request');
  if(action!=='create')failure(version(body.expected_version),'expected_version');
  if(action==='replace'||action==='create'){
   validateDocument(body.document,{id,shop});
   failure(plain(body.dependencies)&&Object.keys(body.dependencies).every(k=>['sources','costs'].includes(k))&&['sources','costs'].every(k=>plain(body.dependencies[k])&&Object.entries(body.dependencies[k]).every(([id,value])=>identity(id)&&version(value))),'dependencies');
   if(own(body,'observed'))validateObservation(body.observed);
  }
  if(action==='service')failure([body.service,body.previous_service].every(v=>typeof v==='string'&&v.length<=1000&&safeValue(v)),'service');
  if(action==='design')failure(plain(body.design)&&safeValue(body.design)&&Object.keys(body.design).every(k=>designKeys.includes(k)),'design');
}
const pick=(obj,keys)=>Object.fromEntries(keys.filter(k=>own(obj,k)).map(k=>[k,obj[k]]));
const omit=(obj,keys)=>Object.fromEntries(Object.entries(obj).filter(([k])=>!keys.includes(k)));
const sourceIds=parts=>[...new Set(parts.map(p=>p.sourceId).filter(Boolean))].sort();
const costIds=parts=>[...new Set(parts.map(p=>p.goodsId).filter(Boolean))].sort();
/** 每家店维护各自的覆盖；已明确为未知的成本为 null，不从母档回填。 */
export const effectiveCosts=async(db,shop,ids,override)=>{
 const base=`SELECT goodsid,version,attrs||jsonb_build_object('goodsId',goodsid,'erp',erp,'tax',tax) AS document
  FROM intel_live.costs WHERE (owner_shop=$1 OR owner_shop='shared' OR shared) AND ($2::text[] IS NULL OR goodsid=ANY($2::text[]))`;
 const query=override?`SELECT coalesce(a.goodsid,b.goodsid) AS goodsid,coalesce(b.version,a.version)::text AS version,
  coalesce(b.document,a.document) AS document
  FROM (${base}) a FULL JOIN (SELECT * FROM intel_live.intel_cost_overrides WHERE ($2::text[] IS NULL OR goodsid=ANY($2::text[]))) b USING(goodsid)
  ORDER BY goodsid`:`SELECT goodsid,version::text,document FROM (${base}) a ORDER BY goodsid`;
 return (await db.query(query,[shop,ids])).rows;
};
// 配置加购是已保存的快照；其组合/选项可能引用额外商品，核算也需检查这些成本版本。
const withAddonCosts=document=>{
 const result=[...document.parts,...document.actualParts];
 const add=addon=>{
  for(const item of [addon,...(addon.items||[]),...(addon.choices||[])])if(typeof item?.goodsId==='string'&&item.goodsId)
   result.push({goodsId:item.goodsId});
  for(const variant of (addon.variants||[]))if(plain(variant))add(variant);
 };
 for(const addon of document.addons)add(addon);
 for(const addon of document.addons)if(addon.followPolicy==='follow')result.push({sourceId:addon.sourceId});
 return result;
};
const dependencies=async(db,shop,parts,{lock=false,addons=[],display=[],overrides=false}={})=>{
 const sources=sourceIds(parts);
 // 与以后修改依赖的事务共用有序事务锁；读取与核验后，直到提交前不得修改依赖。
 if(lock)for(const key of sources)await shopLock(db,shop,814519,'source:'+key);
 const sourceRows=(await db.query("SELECT source_id, version::text, attrs->>'deletedAt' AS deleted_at,owner_shop,shared,attrs||jsonb_build_object('sourceId',source_id,'goodsId',goodsid,'name',name) AS document FROM intel_live.sources WHERE source_id=ANY($1::text[]) AND (owner_shop=$2 OR owner_shop='shared' OR shared) ORDER BY source_id",[sources,shop])).rows;
 const byId=new Map(sourceRows.map(row=>[row.source_id,row.document]));
 const effective=effectiveNasAddons(addons,byId,display);
 const costs=costIds([...parts,...withAddonCosts({parts:[],actualParts:[],addons:effective.filter(x=>x.available).map(x=>x.addon)})]);
 if(lock)for(const key of costs)await shopLock(db,shop,814519,'cost:'+key);
 const costRows=await effectiveCosts(db,shop,costs,overrides);
 return {sources:Object.fromEntries(sourceRows.map(r=>[r.source_id,r.version])),costs:Object.fromEntries(costRows.map(r=>[r.goodsid,r.version])),sourceRows,effective};
};
const validateAssets=async(db,shop,design,sharedGallery)=>{
 const paths=[];
 if(own(design,'caseImage')){
  failure(typeof design.caseImage==='string','design.caseImage');
  if(design.caseImage)paths.push(design.caseImage);
 }
 if(own(design,'posterImages')){
  failure(Array.isArray(design.posterImages)&&design.posterImages.length<=200,'design.posterImages');
  for(const image of design.posterImages){
   failure(plain(image)&&typeof image.url==='string'&&image.url,'design.posterImages.url');
   paths.push(image.url);
  }
 }
 const distinct=[...new Set(paths)];
 if(!distinct.length)return;
 for(const path of distinct.sort())await (sharedGallery?lockGalleryAsset(db,path):shopLock(db,shop,814519,'asset:'+path));
 const {rows:[{count}]}=await db.query('SELECT count(*)::int AS count FROM intel_live.assets WHERE legacy_uri=ANY($1::text[])',[distinct]);
 failure(count===distinct.length,'design.images');
};
const checkDependencies=(given,current,oldPartSet,newParts)=>{
 for(const kind of ['sources','costs'])for(const [key,value] of Object.entries(current[kind])){
  if(given[kind]?.[key]!==value)throw new Fault('DEPENDENCY_CONFLICT',409,{field:kind,resource_id:key});
 }
 const used=new Map(current.sourceRows.map(r=>[r.source_id,r]));
 for(const [kind,part] of newParts)if(part.sourceId){
  const info=used.get(part.sourceId);
  if(!info||(info.deleted_at&&!oldPartSet.has(JSON.stringify([kind,part.lineId,part.sourceId]))))
   throw new Fault('INVALID_DEPENDENCY',400,{field:kind+'.sourceId'});
 }
};
// 普通写入已持有本店锁，共享来源写入持有全部店铺锁。统一批量读取预览读集，
// 然后在同一事务写入；候选集合和显式缺项一并比较。
async function checkObservations(db,shop,items,overrides){
 const watched=items.filter(item=>item.doc.observed);
 if(!watched.length)return;
 const keys=kind=>[...new Set(watched.flatMap(({doc})=>Object.keys(doc.observed[kind]??{})))];
 const sourceIds=keys('sources'),goods=keys('candidates'),configs=keys('configurations'),costs=keys('costs');
 const sourceRows=sourceIds.length||goods.length?(await db.query(`SELECT source_id,goodsid,version::text
  FROM intel_live.sources WHERE (owner_shop=$1 OR owner_shop='shared' OR shared) AND (source_id=ANY($2::text[]) OR goodsid=ANY($3::text[]))`,
  [shop,sourceIds,goods])).rows:[];
 const current={sources:new Map(),costs:new Map(),candidates:new Map(),configurations:new Map(),slots:new Map()};
 for(const row of sourceRows){
  current.sources.set(row.source_id,row.version);
  if(!current.candidates.has(row.goodsid))current.candidates.set(row.goodsid,{});
  Object.defineProperty(current.candidates.get(row.goodsid),row.source_id,{value:row.version,enumerable:true});
 }
 if(costs.length)for(const row of await effectiveCosts(db,shop,costs,overrides))current.costs.set(row.goodsid,row.version);
 if(configs.length)for(const row of (await db.query(`SELECT configuration_id,version::text FROM intel_live.configurations
  WHERE shop_id=$1 AND configuration_id=ANY($2::text[]) AND archived_at IS NULL`,[shop,configs])).rows)
  current.configurations.set(row.configuration_id,row.version);
 const slotGoods=keys('slots');
 if(slotGoods.length){
  const {rows}=await db.query(`SELECT DISTINCT p.goodsid,p.slot FROM intel_live.parts p
   JOIN intel_live.configurations c USING(configuration_id) WHERE c.shop_id=$1 AND c.archived_at IS NULL
   AND p.part_kind='actual' AND p.goodsid=ANY($2::text[])`,[shop,slotGoods]);
  for(const [id,list] of Map.groupBy(rows,row=>row.goodsid))current.slots.set(id,list.map(row=>row.slot).sort());
 }
 const settings=watched.some(({doc})=>own(doc.observed,'settings'))?
  (await db.query('SELECT version::text FROM intel_live.intel_settings_overrides WHERE shop_id=$1',[shop])).rows[0]?.version??null:null;
 for(const {id,doc:{observed}} of watched){
  for(const [kind,versions] of Object.entries(current))for(const [key,expected] of Object.entries(observed[kind]??{})){
   const actual=versions.get(key)??(kind==='candidates'?{}:kind==='slots'?[]:null);
   if(canonical(actual)!==canonical(expected))throw new Fault(kind==='configurations'?'VERSION_CONFLICT':'DEPENDENCY_CONFLICT',409,
    {field:kind,configuration_id:id,resource_id:key});
  }
  if(own(observed,'settings')&&observed.settings!==settings)throw new Fault('DEPENDENCY_CONFLICT',409,{field:'settings',configuration_id:id});
 }
}
const setParts=async(db,id,document)=>{
 await db.query('DELETE FROM intel_live.parts WHERE configuration_id=$1',[id]);
 const groups=[['display',document.parts],['actual',document.actualParts]];
 const data=groups.flatMap(([kind,list])=>list.map((p,i)=>({
  part_kind:kind,position:i+1,line_id:p.lineId,slot:p.slot,goodsid:p.goodsId,name:p.name,qty:p.qty,
  source_id:p.sourceId||null,attrs:omit(p,p.sourceId?partKeys:partKeys.slice(0,-1))
 })));
 await db.query("INSERT INTO intel_live.parts(configuration_id,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs) SELECT $1,part_kind,position,line_id,slot,goodsid,name,qty,source_id,attrs FROM jsonb_to_recordset($2::jsonb) AS p(part_kind text,position int,line_id text,slot text,goodsid text,name text,qty int,source_id text,attrs jsonb)",[id,JSON.stringify(data)]);
 await db.query('DELETE FROM intel_live.addons WHERE configuration_id=$1',[id]);
 await db.query("INSERT INTO intel_live.addons(configuration_id,position,fields,items) SELECT $1,ord,addon-'items',addon->'items' FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY a(addon,ord)",[id,JSON.stringify(document.addons)]);
};

export class LiveStore extends Store{
 constructor(pool,{shopId='intel',writable=false,catalogWritable=false,workspaceWritable=false,writeImage=null,sharedGallery=false,sharedSources=false,onCostCommitted=null,projectAccess=null,beforeShared=null,beforeCommit=null}={}){
  if(!Object.hasOwn(liveScopes,shopId))throw Error('unsupported live store');
  super(pool);this.writable=writable;
  this.workspaceWritable=workspaceWritable;this.shopId=shopId;this.dataSource=liveScopes[shopId].dataSchema;
  this.sharedGallery=sharedGallery;this.sharedSources=sharedSources;this.onCostCommitted=onCostCommitted;
  this.projectAccess=projectAccess;
  this.beforeShared=beforeShared;this.beforeCommit=beforeCommit;
  this.catalog=new CatalogStore(pool,{shopId,tx:(mode,task)=>this.tx(mode,task),writable:catalogWritable,workspaceWritable,writeImage,sharedGallery,sharedSources,
   applyTemplate:(db,document,body,meta)=>this.applyTemplate(db,document,body,meta),onCostCommitted:()=>this.notifyCostCommitted()});
 }
 notifyCostCommitted(){
  if(this.onCostCommitted)
   void Promise.resolve().then(()=>this.onCostCommitted()).catch(()=>console.error('成本提交后的自定义价格触发失败'));
 }
 async applyTemplate(db,template,body,{member=null,operationId:op=null,requestId=null}={}){
  requireValue(this.writable,'WRITES_DISABLED',405);
  const product=body.target_product_id,shop=this.shopId;
  await shopLock(db,shop,814519,'product:'+product);
  const ids=body.selection.map(entry=>entry.id.toLowerCase());
  for(const id of [...ids].sort())await shopLock(db,shop,814518,id);
  // 锁住要引用的现有链接行：其他配置保存或归档不能在核验后悄悄改变目标。
  const {rows:targets}=await db.query(`SELECT configuration_id,spu,fields,design,workspace_order::text,version::text FROM intel_live.configurations
   WHERE product_id=$1 AND shop_id=$2 AND archived_at IS NULL ORDER BY configuration_id FOR SHARE`,[product,shop]);
  const target=targets.find(row=>row.configuration_id===body.target_configuration_id);
  requireValue(target,'NOT_FOUND',404);
  if(target.version!==body.expected_target_version)throw new Fault('VERSION_CONFLICT',409,{current_version:target.version});
  const countOffset=target.fields.emptyLinkDraft===true?1:0;
  if(body.archive_empty_target){
   const {rows:[row]}=await db.query('SELECT document FROM intel_live.configuration_documents WHERE configuration_id=$1 AND shop_id=$2',[target.configuration_id,shop]);
   const c=row?.document;
   // 只在最终模板批次入库时移入回收站；有配件、售价或 SKU 的原配置不符合清理条件。
   if(!c?.emptyLinkDraft||c.skuId||(c.price!=null&&c.price!==0)||c.parts.some(p=>p.name||p.goodsId)||
    c.actualParts.some(p=>p.name||p.goodsId)||c.addons.length||c.benefits?.length)throw new Fault('VERSION_CONFLICT',409,{configuration_id:target.configuration_id});
  }
  const currentSpus=new Set(targets.map(row=>row.spu).filter(Boolean)),terms=new Set(targets.map(row=>row.fields.installment??0));
  if(currentSpus.size>1||terms.size>1)throw new Fault('VALIDATION_FAILED',400,{field:'target_product.identity'});
  if((await db.query('SELECT 1 FROM intel_live.configurations WHERE configuration_id=ANY($1::text[])',[ids])).rows.length)
   throw new Fault('CONFIGURATION_EXISTS',409);
  const available=new Map(template.configs.map(c=>[c.id,c]));
  const max=Math.max(0,...targets.map(row=>Number(row.workspace_order)));
  const documents=body.selection.map(({source_id},i)=>{
   const previous=available.get(source_id);
   failure(previous&&previous.shopId===shop,'selection.source_id');
   // 只重建目标链接身份；不借模板复制历史 SKU、报价、删除状态或后台标记。
   const document={...previous,id:ids[i],shopId:shop,productId:product,
    product:target.fields.product??'',productCategory:target.fields.productCategory??'',productUrl:target.fields.productUrl??'',
    productCardColor:target.design.productCardColor??'',spu:[...currentSpus][0]||'',skuId:'',
    installment:[...terms][0],pricingRule:target.fields.pricingRule??null,name:'配置'+(targets.length-countOffset+i+1),
    workspaceOrder:max+i+1,updatedAt:null};
   for(const k of ['sampleNote','emptyLinkDraft','deletedAt','deletionSessionId','isTemplate','templateId','productTheme'])delete document[k];
   // 模板的原分区不属于目标商品，新增成员须继承目标链接区域。
   if(target.fields.productDraft===true)document.productDraft=true;else delete document.productDraft;
   if(['light','dark'].includes(target.design.productTheme))document.productTheme=target.design.productTheme;
   validateDocument(document,{id:ids[i],shop});
   return document;
  });
  await guardFrozenConfigurationIds(db,shop,product,ids);
  if(body.name_format)applyNameFormatPlan(nameFormatPlan(documents,{format:body.name_format,replaceManual:body.replace_manual_names??false,shopId:shop}),documents);
  const allParts=documents.flatMap(withAddonCosts),addons=documents.flatMap(c=>c.addons);
  const deps=await dependencies(db,shop,allParts,{lock:true,addons,overrides:this.workspaceWritable});
  checkDependencies({sources:deps.sources,costs:deps.costs},deps,new Set(),documents.flatMap(c=>[
   ...c.parts.map(p=>['display',p]),...c.actualParts.map(p=>['actual',p])]));
  if(deps.effective.some(a=>!a.available))throw new Fault('INVALID_DEPENDENCY',400,{field:'addons.sourceId'});
  const urls=[...new Set(documents.flatMap(c=>[c.caseImage,...(c.posterImages||[]).map(image=>image.url)]).filter(Boolean))];
  await validateAssets(db,shop,{posterImages:urls.map(url=>({url}))},this.sharedGallery);
  const changeLogs=[];
  for(const document of documents){
   const columns=[document.id,shop,product,document.name,document.skuId,document.spu,document.workspaceOrder,document.price===null?null:Math.round(document.price*100),
    JSON.stringify(omit(document,['id','shopId','productId','name','skuId','spu','workspaceOrder','price','parts','actualParts','addons',...designKeys])),
    JSON.stringify(pick(document,designKeys))];
   await db.query('INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',columns);
   await setParts(db,document.id,document);
   changeLogs.push(buildConfigurationChangeEntry({
    configurationId:document.id,productId:product,configurationName:document.name,
    productName:document.product??'',spu:document.spu??'',sku:document.skuId??'',
    action:'template_apply',changeSource:'template_apply',beforeVersion:null,afterVersion:'1',
    beforeActualParts:[],afterActualParts:document.actualParts,
    beforeDisplayParts:[],afterDisplayParts:document.parts,
   }));
  }
  if(body.archive_empty_target){
   const archivedTarget=await this.configurationChange(db,shop,target.configuration_id,'archive',{expected_version:target.version},op??body.operation_id,member,
    {changeSource:'template_apply',changeSourceLabel:'套用配置模板（归档空占位）'});
   if(archivedTarget.changeLog)changeLogs.push(archivedTarget.changeLog);
  }
  if(member&&op&&requestId&&changeLogs.length)
   await recordConfigurationChanges(db,{member,operationId:op,requestId,entries:changeLogs});
  return {configuration_ids:ids,target_product_id:product,...(body.archive_empty_target?{archived_placeholder_id:target.configuration_id}:{})};
 }
 async tx(write,use){
  // 跨店写入先核准范围，提交前仍逐店复核，不能借失败回执推断其他店的版本。
  if(write==='shared')await this.beforeShared?.();
  const connection=await this.pool.connect();
  try{
   await connection.query(write?'BEGIN':'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
   // 同一店的配置和目录写入共用一个短事务门，各店锁号独立。
   if(write==='shared'){
    for(const scope of Object.values(liveScopes))await connection.query('SELECT pg_advisory_xact_lock(814518,$1::integer)',[scope.writeLock]);
   }else if(write===true)await connection.query('SELECT pg_advisory_xact_lock(814518,$1::integer)',[liveScopes[this.shopId].writeLock]);
   const result=await use(connection);
   if(write&&this.beforeCommit)await this.beforeCommit({shop:this.shopId,mode:write,db:connection});
   await connection.query('COMMIT');return result;
  }catch(error){
   try{await connection.query('ROLLBACK');}catch{}
   // 新写入的模板或加购若引用了刚被清理的来源，事务已回滚，可明确提示重新选件。
   if(error.code==='P0001'&&error.message==='INVALID_DEPENDENCY')throw new Fault('INVALID_DEPENDENCY',400,{field:'sourceId'});
   throw error;
  }
  finally{connection.release();}
 }
 async purgeExpiredRetention(workspaceId){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  // SQL 尝试取得本店巡检锁，绕过已锁的待清理行；这里不额外取得阻塞式写锁。
  return this.tx('retention',async db=>{
   await db.query("SELECT set_config('intel_live.catalog_workspace',$1,true)",[workspaceId]);
   return (await retentionQuery(db,'SELECT intel_live.purge_expired_retention($1,7,30) AS stats',[this.shopId])).rows[0].stats;
  });
 }
 async purgeExpiredActivity(workspaceId){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  try{
   return await this.tx('retention',async db=>{
    await db.query("SELECT set_config('intel_live.catalog_workspace',$1,true)",[workspaceId]);
    return (await db.query('SELECT intel_live.purge_expired_activity($1,30) AS stats',[this.shopId])).rows[0].stats;
   });
  }catch(error){
   if(error.code==='42883')return null;
   throw error;
  }
 }
 async purgeExpiredConfigurationChanges(workspaceId,{days=30,batchLimit=2000,maxBatches=10,now=null}={}){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  let totalPurged=0,hasMore=false,cutoff=null,purgedThroughSeq='0';
  for(let round=0;round<maxBatches;round++){
   let stats;
   try{
    stats=await this.tx('retention',async db=>{
     await db.query("SELECT set_config('intel_live.catalog_workspace',$1,true)",[workspaceId]);
     const sql=now===null
      ?'SELECT intel_live.purge_expired_configuration_changes($1,$2,$3) AS stats'
      :'SELECT intel_live.purge_expired_configuration_changes($1,$2,$3,$4::timestamptz) AS stats';
     const params=now===null?[this.shopId,days,batchLimit]:[this.shopId,days,batchLimit,now];
     return (await db.query(sql,params)).rows[0].stats;
    });
   }catch(error){
    if(error.code==='42883')return null;
    throw error;
   }
   totalPurged+=Number(stats?.purged_changes??0);
   hasMore=stats?.has_more===true;
   cutoff=stats?.cutoff??cutoff;
   if(stats?.purged_through_seq!==undefined&&stats?.purged_through_seq!==null)
    purgedThroughSeq=String(stats.purged_through_seq);
   if(!hasMore||!stats?.purged_changes)break;
  }
  return {purged_changes:totalPurged,has_more:hasMore,purged_through_seq:purgedThroughSeq,retention_days:days,cutoff};
 }
 async hasActorActivity(workspaceId,actorUid){
  return hasActorActivity(this.pool,this.shopId,workspaceId,actorUid);
 }
 async syncActorDirectory(member){
  return syncActorDirectory(this.pool,member);
 }
 async listActorDirectory(workspaceId,actorUids=null){
  return listActorDirectory(this.pool,workspaceId,actorUids);
 }
 async queryConfigurationChanges(workspaceId,options={}){
  return queryConfigurationChanges(this.pool,this.shopId,{workspaceId,...options});
 }
 async configurationChangeWatermark(options={}){
  return readConfigurationChangeWatermark(this.pool,this.shopId,options);
 }
 async configurations(shop,{id=null,sales=false,limit=50,offset=0,search='',archived=false,db=this.pool}={}){
  const order=archived?'c.archived_at,c.configuration_id':'c.workspace_order,c.configuration_id';
  const {rows}=await db.query('SELECT '+summarySelect(this.workspaceWritable)+' '+summaryJoins(this.workspaceWritable)+
   " WHERE c.shop_id=$1 AND ($2::text IS NULL OR c.configuration_id=$2) AND (c.archived_at IS NOT NULL)=$3 AND (NOT $4::boolean OR p.published) AND ($5='' OR strpos(lower(c.name),lower($5))>0 OR strpos(c.spu,$5)>0 OR strpos(c.sku,$5)>0) ORDER BY "+order+" LIMIT $6 OFFSET $7",[shop,id,archived,sales,search,limit,offset]);
  return rows.map(row=>summary(row,sales));
 }
 async detail(shop,id,sales,{archived=false}={}){
  return this.tx(false,async db=>{
   const [row]=await this.configurations(shop,{id,sales,archived,db});
   if(!row)throw new Fault('NOT_FOUND',404);
   if(sales){
    const {rows:parts}=await db.query("SELECT slot,name,qty FROM intel_live.parts WHERE configuration_id=$1 AND part_kind='display' AND attrs->>'posterVisible' IS DISTINCT FROM 'false' AND name<>'' ORDER BY position",[id]);
    return {...row,parts};
   }
   const {rows:[{document}]}=await db.query('SELECT document FROM intel_live.configuration_documents WHERE shop_id=$1 AND configuration_id=$2',[shop,id]);
   const {sources,costs,effective,sourceRows}=await dependencies(db,shop,withAddonCosts(document),
    {addons:document.addons,display:document.parts,overrides:this.workspaceWritable});
   const sourceArchives=Object.fromEntries(sourceRows.map(row=>[row.source_id,row.deleted_at!==null]));
   return {...row,document,dependencies:{sources,costs},source_archives:sourceArchives,effective_addons:effective};
  });
 }
 async addons(shop,id,sales){
  return this.tx(false,async db=>{
   if(!(await this.configurations(shop,{id,sales,db})).length)throw new Fault('NOT_FOUND',404);
   const {rows}=await db.query("SELECT fields,items FROM intel_live.addons WHERE configuration_id=$1 ORDER BY position",[id]);
   const addons=rows.map(r=>({...r.fields,items:r.items}));
   const {effective}=await dependencies(db,shop,withAddonCosts({parts:[],actualParts:[],addons}),{addons,overrides:this.workspaceWritable});
   if(!sales)return effective.map(({addon,available})=>({...addon,follow_available:available}));
   // 销售只投影选中且可报价的选项，绝不发送来源原文、备注或成本。
   const offers=effective.filter(r=>r.available).flatMap(({addon})=>Array.isArray(addon.choices)?
    addon.choices.filter(c=>c.enabled===true).map(c=>({...choiceAddon(c),mode:addon.mode})):addon).map(a=>({...a,items:addonItems(a)}));
   return offers.filter(r=>Number.isSafeInteger(r.priceCents)&&r.priceCents>=0&&r.items.length&&r.items.every(i=>identity(i.goodsId)&&quantity(i.qty)))
    .map(r=>({additional_price_cents:String(r.priceCents),quotation_status:'available',
     description:typeof r.text==='string'?r.text:'',
     original_qty:quantity(r.originalQty)?r.originalQty:null,
     ...(['add','replace'].includes(r.mode)?{mode:r.mode}:{}),
     items:r.items.map(i=>({goodsid:i.goodsId,qty:i.qty,...(['add','replace'].includes(i.mode)?{mode:i.mode}:{}),
      ...(quantity(i.originalQty)?{original_qty:i.originalQty}:{})}))}));
  });
 }
 async resource(shop,kind,id){
  if(kind==='gallery'&&this.sharedGallery){
   const [row]=await sharedGalleryRows(this.pool,shop,id);
   if(!row)throw new Fault('NOT_FOUND',404);
   return {id:row.id,version:row.version,document:{...row.document,url:'/images/'+row.sha256+'.'+row.extension}};
  }
  if(kind==='costs'){
   const [row]=await effectiveCosts(this.pool,shop,[id],this.workspaceWritable);
   if(!row)throw new Fault('NOT_FOUND',404);
   return {id:row.goodsid,version:row.version,document:row.document};
  }
  const resources={
   sources:"SELECT source_id AS id,version::text,attrs||jsonb_build_object('sourceId',source_id,'goodsId',goodsid,'name',name) AS document FROM intel_live.sources WHERE (owner_shop=$1 OR owner_shop='shared' OR shared) AND attrs->>'deletedAt' IS NULL",
   templates:"SELECT template_id AS id,version::text,attrs||jsonb_build_object('id',template_id,'shopId',shop_id,'name',name,'configs',configurations) AS document FROM intel_live.templates WHERE shop_id=$1 AND attrs->>'deletedAt' IS NULL",
   gallery:"SELECT g.gallery_id AS id,g.version::text,g.attrs||jsonb_build_object('id',g.gallery_id,'brand',g.brand,'model',g.model,'color',g.color,'edition',g.edition,'url','/images/'||a.sha256||'.'||a.extension) AS document FROM intel_live.gallery g JOIN intel_live.assets a USING(legacy_uri) WHERE (g.owner_shop=$1 OR g.owner_shop='shared' OR g.shared) AND g.attrs->>'deletedAt' IS NULL"
  };
  requireValue(own(resources,kind),'NOT_FOUND',404);
  const {rows:[row]}=await this.pool.query('SELECT * FROM ('+resources[kind]+') v WHERE v.id=$2',[shop,id]);
  if(!row)throw new Fault('NOT_FOUND',404);
  return row;
 }
 async lookupReceipt(member,shop,op){
  const query=db=>db.query('SELECT result FROM intel_live.save_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3 AND shop_id=$4',[member.workspaceId,member.uid,op,shop]);
  const {rows:[row]}=await (this.shopId==='intel'?query(this.pool):this.tx(false,async db=>{
   await this.catalog.bind(db,member);
   return query(db);
  }));
  if(!row)throw new Fault('RECEIPT_NOT_FOUND',404);
  return row.result;
 }
 async savedShopSettings(db,shop){
  const {rows:[row]}=await db.query('SELECT settings FROM intel_live.shops WHERE shop_id=$1',[shop]);
  requireValue(row,'NOT_FOUND',404);
  const override=this.workspaceWritable?(await db.query('SELECT settings FROM intel_live.intel_settings_overrides WHERE shop_id=$1',[shop])).rows[0]:null;
  return override?.settings??row.settings;
 }
 async exportCoupon(db,shop){
  const cents=moneyCents((await this.savedShopSettings(db,shop))?.coupon??0);
  return cents===null?null:cents/100;
 }
 async sourceReferences(db,shop){
  // 只返回引用身份和部位，按配置顺序及展示/实际行顺序保留分类推断的优先级。
  const {rows}=await db.query(`SELECT c.configuration_id AS id,c.version::text AS version,
    coalesce(jsonb_agg(jsonb_build_array(p.goodsid,p.source_id,p.slot)
      ORDER BY p.part_kind='actual',p.position)
      FILTER (WHERE nullif(p.goodsid,'') IS NOT NULL OR nullif(p.source_id,'') IS NOT NULL),'[]'::jsonb) AS refs
    FROM intel_live.configurations c LEFT JOIN intel_live.parts p USING(configuration_id)
    WHERE c.shop_id=$1 AND c.archived_at IS NULL
    GROUP BY c.configuration_id,c.version,c.workspace_order ORDER BY c.workspace_order,c.configuration_id`,[shop]);
  return {revision:sha(JSON.stringify(rows.map(row=>[row.id,row.version]))),references:rows.map(row=>{
   const seen=new Set();
   return row.refs.filter(part=>{const key=JSON.stringify(part);if(seen.has(key))return false;seen.add(key);return true;});
  })};
 }
 async workspaceSourceReferences(shop){
  return this.tx(false,db=>this.sourceReferences(db,shop));
 }
 async companyPreviewSnapshot(shop,productIds){
  return this.tx(false,async db=>{
   // 与维护表使用相同的已保存正文、可见配件目录和生效店铺设置。
   // 左连接保留缺失正文的状态，避免整份候选悄悄漏掉配置。
   const {rows}=await db.query(`SELECT d.document,c.configuration_id AS id,c.product_id AS product,c.spu,c.sku,c.version::text AS version
    FROM intel_live.configurations c LEFT JOIN intel_live.configuration_documents d
     ON d.configuration_id=c.configuration_id AND d.shop_id=c.shop_id
    WHERE c.shop_id=$1 AND c.archived_at IS NULL
     AND (c.product_id=ANY($2::text[]) OR c.spu IN (
      SELECT s.spu FROM intel_live.configurations s WHERE s.shop_id=$1 AND s.archived_at IS NULL
       AND s.product_id=ANY($2::text[]) AND s.spu<>''))
    ORDER BY c.workspace_order,c.configuration_id`,[shop,productIds]);
   // 加购与轻量维护表复用同一份已保存正文和可见配件目录。
   // 正文仅供只读生成器在服务端投影，不直接作为预览字段返回。
   const configs=rows.map(({document,id,product,spu,sku,version})=>{
    const same=document?.id===id&&document.shopId===shop&&document.productId===product&&document.spu===spu&&document.skuId===sku;
    return {...document,id,shopId:shop,productId:product,spu,skuId:sku,nasVersion:version,
     ...(same?{}:{savedInputError:document?'正文店铺或 SPU/SKU 与当前保存记录不符。':'缺少当前版本的完整保存正文。'})};
   });
   const sources=(await this.workspaceCatalogSources(db,shop)).filter(row=>!row.archived)
     .map(({document})=>({...document,shopId:shop}));
   const settings=await this.savedShopSettings(db,shop);
   return {configs,sources,settings,erpShopId:settings?.erpShopId,
    complete:rows.every(row=>row.document!==null)&&Boolean(settings),
    revision:sha(canonical({configs,sources,settings}))};
  });
 }
 async workspaceExportSnapshot(member,shop,{include,includeDeleted,readShared=true}){
  return this.tx(false,async db=>{
   const snapshot={shopId:shop,shopCoupon:await this.exportCoupon(db,shop)};
   if(include.includes('configs')){
    const {rows}=await db.query(`SELECT d.document,c.version::text AS version
      FROM intel_live.configurations c JOIN intel_live.configuration_documents d USING(configuration_id)
      WHERE c.shop_id=$1 AND d.shop_id=$1 AND c.archived_at IS NULL
      ORDER BY c.workspace_order,c.configuration_id`,[shop]);
    snapshot.configs=rows.map(exportConfig);
   }
   if(include.includes('sources')){
    const resources=(await this.catalog.read(db,'sources')).filter(row=>includeDeleted||row.document.deletedAt==null);
    const costs=await effectiveCosts(db,shop,null,this.workspaceWritable);
    // 只读成员可导出本店镜像目录，共用管理接口仍执行其原有数据库门禁。
    const shared=this.sharedSources&&readShared?await listSharedSources(db,member,shop,null):[];
    Object.assign(snapshot,{sourceResources:resources,costSource:costs.map(row=>row.document),
     costVersions:Object.fromEntries(costs.map(row=>[row.goodsid,row.version])),
     sharedSources:shared,references:await this.sourceReferences(db,shop)});
   }
   // 全部查询使用同一个 REPEATABLE READ 快照，版本覆盖实际导出依赖。
   return {...snapshot,revision:sha(canonical(snapshot))};
  });
 }
 // 写表前的第二次核对只需有序的配置编号和版本，与全量索引使用同一摘要。
 async workspaceRevision(shop){
  return this.tx(false,async db=>{
   const {rows}=await db.query(`SELECT configuration_id,version::text AS server_version
    FROM intel_live.configurations WHERE shop_id=$1 AND archived_at IS NULL
    ORDER BY workspace_order,configuration_id`,[shop]);
   return {revision:sha(JSON.stringify(rows.map(r=>[r.configuration_id,r.server_version])))};
  });
 }
 async workspaceIndex(shop,{includeActualGoodsIds=false,shipment=false}={}){
  return this.tx(false,async db=>{
   const {rows:[info]}=await db.query('SELECT loaded_at, shop_id FROM intel_live.bootstrap WHERE shop_id=$1',[shop]);
   if(!info)throw new Fault('NOT_FOUND',404);
   // 左侧目录只带定位和搜索字段；完整编辑文档始终另取，不能拿摘要保存。
   // 旧索引调用保持原有投影与体积。只有显式协商分页的调用才读取实际货号。
   const actualGoods=includeActualGoodsIds?`'actualGoodsIds',coalesce((SELECT json_agg(ids.goods_id ORDER BY ids.goods_id COLLATE "C") FROM (
      SELECT DISTINCT btrim(p.goodsid) AS goods_id FROM intel_live.parts p
      WHERE p.configuration_id=c.configuration_id AND p.part_kind='actual'
      AND p.attrs->'specialComponent' IS DISTINCT FROM 'true'::jsonb
      AND btrim(p.goodsid) ~ '^[0-9]{1,20}$' AND btrim(p.goodsid) !~ '^0+$'
    ) ids),'[]'::json),`:'';
   // 只在传输层生成 JSON，不需要 JSONB 的二次归一化。公司核对仍读取全店绑定和版本，配件另按详情取。
   const projection=shipment?`'id',c.configuration_id,'shopId',c.shop_id,'productId',c.product_id,'name',c.name,
    'skuId',c.sku,'spu',c.spu,'productCategory',c.fields->'productCategory','productDraft',c.fields->'productDraft',
    'emptyLinkDraft',c.fields->'emptyLinkDraft'`:`
    'id',c.configuration_id,'shopId',c.shop_id,'productId',c.product_id,'name',c.name,'skuId',c.sku,'spu',c.spu,
    'workspaceOrder',c.workspace_order,'price',c.workbench_price_cents/100.0,
    'product',c.fields->'product','productCategory',c.fields->'productCategory','productUrl',c.fields->'productUrl',
    -- 旧模板可能只有布尔标记；仅传递类型，不改变主工作区的行集。
    'isTemplate',c.fields->'isTemplate',
    'productCardColor',c.design->'productCardColor','version',c.fields->'version','shortName',c.fields->'shortName',
    'installment',c.fields->'installment','pricingRule',c.fields->'pricingRule','emptyLinkDraft',c.fields->'emptyLinkDraft',
    'productDraft',c.fields->'productDraft','overviewPrice99',c.fields->'overviewPrice99','overviewAccessoryLimit',c.fields->'overviewAccessoryLimit',
    ${actualGoods}
    'parts',coalesce((SELECT json_agg(json_build_object('slot',p.slot,'name',p.name,'qty',p.qty,'goodsId',p.goodsid) ORDER BY p.position)
      FROM intel_live.parts p WHERE p.configuration_id=c.configuration_id AND p.part_kind='display'),'[]'::json)
   `;
   const {rows}=await db.query(`SELECT c.version::text AS server_version,json_build_object(${projection}) AS summary
    FROM (
     -- 先排配置列，再构造含配件的 JSON，避免宽行排序写入临时文件。
     -- OFFSET 0 保留子查询边界，外层重复声明顺序以保证分页和版本摘要稳定。
     SELECT configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design,version
     FROM intel_live.configurations WHERE shop_id=$1 AND archived_at IS NULL
     ORDER BY workspace_order,configuration_id OFFSET 0
    ) c ORDER BY c.workspace_order,c.configuration_id`,[shop]);
   return {revision:sha(JSON.stringify(rows.map(r=>[r.summary.id,r.server_version]))),updatedAt:info.loaded_at,
    shopCoupon:await this.exportCoupon(db,shop),
    preservesExplicitNumbering:this.workspaceWritable,
    summaries:rows.map(r=>this.workspaceWritable?{...r.summary,nasVersion:r.server_version}:r.summary)};
  });
 }
 async workspaceCatalogSources(db,shop){
  return (await db.query(`SELECT source_id,goodsid,version::text,attrs->>'deletedAt' IS NOT NULL AS archived,
    attrs||jsonb_build_object('sourceId',source_id,'goodsId',goodsid,'name',name) AS document
    FROM intel_live.sources WHERE owner_shop=$1 OR owner_shop='shared' OR shared ORDER BY source_id`,[shop])).rows;
 }
 async workspaceCatalog(shop,{view='full'}={}){
  return this.tx(false,async db=>{
   const {rows:[entry]}=await db.query('SELECT profile,settings FROM intel_live.shops WHERE shop_id=$1',[shop]);
   if(!entry)throw new Fault('NOT_FOUND',404);
   // 目录同时返回不可见的归档来源版本，旧正文可能仍持有这些引用。
   const sources=await this.workspaceCatalogSources(db,shop);
   const sourceCatalog=sources.filter(row=>!row.archived).map(row=>row.document);

   const [shopOverride]=this.workspaceWritable?(await db.query('SELECT settings,version::text FROM intel_live.intel_settings_overrides WHERE shop_id=$1',[shop])).rows:[];
   // 公司同步只读取出货所依赖的设置和来源，完整维护表仍使用原始目录。
   const sourceBasis={sourceVersions:Object.fromEntries(sources.map(row=>[row.source_id,row.version])),
    sourceArchives:Object.fromEntries(sources.filter(row=>row.archived).map(row=>[row.source_id,true])),
    settingsVersion:shopOverride?.version??null};
   if(view==='shipment'&&this.workspaceWritable)return {shops:[entry.profile],shopSettings:{[shop]:shopOverride?.settings??entry.settings},sourceCatalog,...sourceBasis};
   const costs=await effectiveCosts(db,shop,null,this.workspaceWritable),costSource=costs.map(row=>row.document);
   // 摘要与展示的目录在同一只读事务中取得，组长移回时据此核对来源与组合包。
   const review=this.workspaceWritable&&await salesFreezeInstalled(db)?await readSalesReview(db,shop):{};
   const imageInstalled=this.workspaceWritable&&await salesPendingImageInstalled(db);
   const salesBatchVersion=imageInstalled&&await this.salesRecoveryInstalled(db)?3:0;
   const pendingImageFreezes=imageInstalled?await readPendingImageFreezes(db,shop,review,{summary:view==='summary'}):[];
   const draftProducts=review.sourceDigest?(await db.query(`SELECT DISTINCT product_id FROM intel_live.configurations
    WHERE shop_id=$1 AND archived_at IS NULL AND fields->'productDraft'='true'::jsonb`,[shop])).rows.map(row=>row.product_id):[];
   const {reviews:linkReviews}=await readLinkSalesReviews(db,shop,[...new Set([...draftProducts,...pendingImageFreezes.map(row=>row.productId)])],
    sources.map(row=>({...row,document:{...row.document,shopId:shop}})));
   for(const row of pendingImageFreezes)row.linkSourceDigest=linkReviews.get(row.productId);
   // 原主编辑器选图仍保存登记的 /uploads 引用，实际内容由摘要路由单独读取。
   const galleryRows=this.sharedGallery?await sharedGalleryRows(db,shop):(await db.query(`SELECT g.attrs||jsonb_build_object('id',g.gallery_id,'brand',g.brand,'model',g.model,
    'color',g.color,'edition',g.edition,'url',g.legacy_uri) AS document FROM intel_live.gallery g
    JOIN intel_live.assets a USING(legacy_uri) WHERE (g.owner_shop=$1 OR g.owner_shop='shared' OR g.shared)
    AND g.attrs->>'deletedAt' IS NULL ORDER BY g.gallery_id`,[shop])).rows;
   const caseGallery=galleryRows.map(row=>row.document);
   return {dataVersion:3,shops:[entry.profile],shopSettings:{[shop]:shopOverride?.settings??entry.settings},sourceCatalog,costSource,caseGallery,templates:[],logs:[],
    ...(this.workspaceWritable?{costVersions:Object.fromEntries(costs.map(row=>[row.goodsid,row.version])),
     ...sourceBasis,
     sourceGoods:Object.fromEntries(sources.map(row=>[row.source_id,row.document.goodsId])),
     ...review,linkReviews:Object.fromEntries(linkReviews),pendingImageFreezes,
     salesBatchVersion,addonPacksSupported:true}:{})};
  });
 }
 async configurationChange(db,shop,id,action,body,op,member,{beforeParts=null,changeSource=null,changeSourceLabel='',deferRelease=false}={}){
   // 所有业务写入已取得店铺锁，先锁链接再锁成员，归档和成员新增不能与切区交错。
   const {rows:[existing]}=await db.query('SELECT product_id FROM intel_live.configurations WHERE shop_id=$1 AND configuration_id=$2',[shop,id]);
   const product=existing?.product_id??body.document?.productId;
   if(product)await lockProduct(db,shop,product);
   await shopLock(db,shop,814518,id);
   const {rows:[old]}=await db.query("SELECT product_id,name,fields->>'product' AS product_name,workbench_price_cents,version::text,archived_at,spu,sku,design->'modules' AS modules,fields->'productDraft' AS draft FROM intel_live.configurations WHERE shop_id=$1 AND configuration_id=$2 FOR UPDATE",[shop,id]);
   if(action==='create'){
    if(old)throw new Fault('CONFIGURATION_EXISTS',409);
   }else{
    if(!old)throw new Fault('NOT_FOUND',404);
    if(old.version!==body.expected_version)throw new Fault('VERSION_CONFLICT',409,{configuration_id:id,current_version:old.version});
    if(!!old.archived_at!==(action==='restore'||action==='purge'))throw new Fault('INVALID_CONFIGURATION_STATE',409);
   }
   const resolvedSource=resolveChangeSource(null,{action,fallbackSource:changeSource,fallbackLabel:changeSourceLabel});
   // 仅 replace 会修改已有配件；纯生命周期动作（archive/restore/purge）不改配件，不预取亦不伪造增删差异。
   const needsPriorParts=old&&action==='replace';
   const priorParts=needsPriorParts?(beforeParts??(await readConfigurationPartsMap(db,[id])).get(id)):{display:[],actual:[]};
   let next,savedDoc=null;
   if(action==='create'||action==='replace'){
    let document={...body.document};
    if(this.projectAccess?.protectCosts(member,shop)){
     // 在原事务及版本锁内取回隐去的值，浏览器端无需持有成本。
     const previous=old?(await db.query('SELECT document FROM intel_live.configuration_documents WHERE shop_id=$1 AND configuration_id=$2',[shop,id])).rows[0]?.document:null;
     const ids=[...new Set([...document.parts,...document.actualParts].map(part=>part.goodsId).filter(Boolean))];
     const costs=new Map((await effectiveCosts(db,shop,ids,this.workspaceWritable)).map(row=>[row.goodsid,row.document]));
     document=this.projectAccess.restoreCosts(document,previous,costs);
    }
    if(old&&(document.productId!==product||(document.productDraft===true)!==(old.draft===true)))
     throw new Fault('LINK_ZONE_REQUIRED',409,{configuration_id:id});
    if(!old){
     await guardFrozenConfigurationIds(db,shop,product,[id]);
     const draft=await currentProductDraft(db,shop,product);
     if(draft!==undefined&&draft!==(document.productDraft===true))document.productDraft=draft;
    }
    if(!old||old.sku!==document.skuId||old.spu!==document.spu)
     await assertSkuAvailable(db,shop,product,id,document.spu,document.skuId);
    if(old&&(old.spu!==document.spu||old.sku!==document.skuId)){
     // 旧库继续执行原报价保护。先探测函数，避免在事务中用不存在的函数触发回滚。
     const {rows:[feature]}=await db.query("SELECT to_regprocedure('workbench_sources.invalidate_quotation_identity(text,text,text,text,bigint,text,text)') IS NOT NULL AS installed");
     if(feature.installed){
      await db.query('SELECT workbench_sources.invalidate_quotation_identity($1,$2,$3,$4,$5,$6,$7)',
       [shop,member.workspaceId,member.uid,id,old.version,document.spu,document.skuId]);
     }else{
      const {rows}=await db.query("SELECT 1 FROM intel_live.quotations WHERE configuration_id=$1 AND status='matched'",[id]);
      if(rows.length)throw new Fault('QUOTATION_REVIEW_REQUIRED',409,{field:'document.skuId/spu'});
      await db.query('SELECT intel_live.withdraw_publication($1)',[id]);
     }
    }
    const oldSet=new Set([
     ...priorParts.display.filter(p=>p.source_id).map(p=>JSON.stringify(['display',p.line_id,p.source_id])),
     ...priorParts.actual.filter(p=>p.source_id).map(p=>JSON.stringify(['actual',p.line_id,p.source_id])),
    ]);
    const parts=withAddonCosts(document);
    const deps=await dependencies(db,shop,parts,{lock:true,addons:document.addons,display:document.parts,overrides:this.workspaceWritable});
    try{checkDependencies(body.dependencies,deps,oldSet,[...document.parts.map(p=>['display',p]),...document.actualParts.map(p=>['actual',p])]);}
    catch(error){if(error instanceof Fault)error.details={...error.details,configuration_id:id};throw error;}
    const missing=deps.effective.filter(item=>!item.available);
    if(missing.length){
     // 归档的历史跟随项可以保留，其缺失状态已受版本签名保护。新增或编辑无效引用仍明确拒绝。
     const previous=old?(await db.query('SELECT document FROM intel_live.configuration_documents WHERE shop_id=$1 AND configuration_id=$2',[shop,id])).rows[0]?.document:null;
     const sameFollow=id=>{
      const inputs=value=>[value?.addons.filter(addon=>addon.sourceId===id)??[],
       value?.parts.filter(part=>part.sourceId===id).map(part=>[part.lineId,part.sourceFollow?.upgrade])??[]];
      return !!previous&&canonical(inputs(previous))===canonical(inputs(document));
     };
     if(missing.some(({addon})=>!sameFollow(addon.sourceId)))
      throw new Fault('INVALID_DEPENDENCY',400,{field:'addons.sourceId',configuration_id:id});
    }
    await validateAssets(db,shop,document,this.sharedGallery);
    const columns=[id,shop,document.productId,document.name,document.skuId,document.spu,document.workspaceOrder,document.price===null?null:Math.round(document.price*100),
     JSON.stringify(omit(document,['id','shopId','productId','name','skuId','spu','workspaceOrder','price','parts','actualParts','addons',...designKeys])),
     JSON.stringify(pick(document,designKeys))];
    await db.query('INSERT INTO intel_live.products(shop_id,product_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[shop,document.productId]);
    const query=action==='create'?
     'INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING version::text':
     'UPDATE intel_live.configurations SET product_id=$3,name=$4,sku=$5,spu=$6,workspace_order=$7,workbench_price_cents=$8,fields=$9,design=$10,version=version+1 WHERE configuration_id=$1 AND shop_id=$2 RETURNING version::text';
    next=(await db.query(query,columns)).rows[0].version;
    await setParts(db,id,document);
    savedDoc=document;
   }else if(action==='service'){
    // 默认承诺批处理只改仍使用原承诺的配置，避免绕经 BOM 与图片重写。
    const previous=new Set([body.previous_service]);
    if(body.previous_service===DEFAULT_SERVICE_TEXT)previous.add(LEGACY_SERVICE_TEXT);
    let matched=false;
    const visible=Array.isArray(old.modules)&&old.modules.some(module=>module?.type==='service')?old.modules:
     posterModules((await db.query('SELECT document FROM intel_live.configuration_documents WHERE shop_id=$1 AND configuration_id=$2',[shop,id])).rows[0].document);
    const modules=visible.map(module=>{
     if(module?.type!=='service'||!previous.has(module.text)||module.text===body.service)return module;
     matched=true;return {...module,text:body.service};
    });
    if(!matched)throw new Fault('VERSION_CONFLICT',409,{configuration_id:id,field:'service'});
    next=(await db.query(`UPDATE intel_live.configurations SET design=jsonb_set(design,'{modules}',$3::jsonb),
     version=version+1 WHERE shop_id=$1 AND configuration_id=$2 RETURNING version::text`,[shop,id,JSON.stringify(modules)])).rows[0].version;
   }else if(action==='purge'){
    // 终态版本只进入回执与审计，任何后续请求都不能据此改写已删除行。
    const {rows:[purge]}=await retentionQuery(db,'SELECT intel_live.purge_archived_configuration($1,$2,$3) AS result',[shop,id,old.version]);
    next=purge.result.version;
   }else if(action==='design'){
    await validateAssets(db,shop,body.design,this.sharedGallery);
    next=(await db.query('UPDATE intel_live.configurations SET design=$3,version=version+1 WHERE configuration_id=$1 AND shop_id=$2 RETURNING version::text',[id,shop,JSON.stringify(body.design)])).rows[0].version;
   }else{
    let restoredDraft=null;
    if(action==='restore'){
     // 旧版本遗留的未标记定位只能在恢复前核实归档，避免随草稿重新生效。
     if(!deferRelease)await releaseArchivedMap(db,shop,old.product_id);
     // 已删整链从回收站恢复时先回草稿；同一链接的后续恢复继承第一套的分区。
     restoredDraft=await currentProductDraft(db,shop,product)??true;
     await assertSkuAvailable(db,shop,product,id,old.spu,old.sku);
    }
    next=(await db.query(`UPDATE intel_live.configurations SET archived_at=CASE WHEN $3::boolean THEN now() ELSE NULL END,
     fields=CASE WHEN $4::boolean IS NULL THEN fields ELSE fields||jsonb_build_object('productDraft',$4::boolean) END,
     version=version+1 WHERE configuration_id=$1 AND shop_id=$2 RETURNING version::text`,[id,shop,action==='archive',restoredDraft])).rows[0].version;
    if(action==='archive')await db.query('SELECT intel_live.withdraw_publication($1)',[id]);
    if(action==='archive'&&!deferRelease)await releaseArchivedMap(db,shop,old.product_id);
   }
   // 纯生命周期动作（archive/restore/purge）与 design/service 不涉及配件换件，两侧保持空数组以避免误标 actual_remove/actual_add。
   const isPartsEdit=action==='create'||action==='replace';
   const beforeActual=action==='replace'?priorParts.actual:[];
   const afterActual=isPartsEdit&&savedDoc?savedDoc.actualParts:[];
   const beforeDisplay=action==='replace'?priorParts.display:[];
   const afterDisplay=isPartsEdit&&savedDoc?savedDoc.parts:[];
   const beforePriceCents=old?.workbench_price_cents===null||old?.workbench_price_cents===undefined?null:Number(old.workbench_price_cents);
   const afterPriceCents=savedDoc?(savedDoc.price===null?null:Math.round(savedDoc.price*100)):beforePriceCents;
   const changeLog=buildConfigurationChangeEntry({
    configurationId:id,
    productId:savedDoc?.productId??old?.product_id??product??'',
    configurationName:savedDoc?.name??old?.name??'',
    productName:savedDoc?.product??old?.product_name??'',
    spu:savedDoc?.spu??old?.spu??'',
    sku:savedDoc?.skuId??old?.sku??'',
    action,
    changeSource:resolvedSource.changeSource,
    changeSourceLabel:resolvedSource.changeSourceLabel,
    beforeVersion:old?.version||null,
    afterVersion:next,
    beforePriceCents,
    afterPriceCents,
    beforeActualParts:beforeActual,
    afterActualParts:afterActual,
    beforeDisplayParts:beforeDisplay,
    afterDisplayParts:afterDisplay,
   });
   const result={configuration_id:id,shop_id:shop,operation_id:op,version:next,archived:action==='archive',...(action==='purge'?{purged:true}:{})};
   return {result,previousVersion:old?.version||null,changeLog};
 }
 async save(member,shop,id,action,body,requestId){
  requireValue(shop===this.shopId,'FORBIDDEN',403);
  requireValue(this.writable,'WRITES_DISABLED',405);
  failure(plain(body)&&operationId(body.operation_id),'operation_id');
  validateChangeSourceFields(body);
  const op=body.operation_id.toLowerCase();
  const item=omit(body,['operation_id','queue_shipment','change_source','change_source_label']);
  validateChange(shop,id,action,item);
  const source=resolveChangeSource(body,{action});
  if(own(body,'queue_shipment'))failure(body.queue_shipment===true&&action==='replace'&&
   identity(item.document.productId)&&identity(item.document.spu)&&identity(item.document.skuId)&&
   item.document.spu.trim()&&item.document.skuId.trim()&&
   !item.document.productDraft&&!item.document.emptyLinkDraft&&!item.document.isTemplate&&
   item.document.productCategory!=='主机模板','queue_shipment');
  const hash=sha(canonical({shop,id,action,...body,operation_id:op}));
  return this.tx(true,async db=>{
   // 同一员工的相同请求串行校验。唯一约束同时兜底，写回执之前不提前提交。
   await shopLock(db,shop,814517,JSON.stringify([member.workspaceId,member.uid,op]));
   const {rows:roles}=await db.query("SELECT r.shop_id,r.role FROM nas_business.members m JOIN nas_business.shop_roles r USING(workspace_id,uid) WHERE m.workspace_id=$1 AND m.uid=$2 AND m.enabled",[member.workspaceId,member.uid]);
   authorize(roles,shop,false);
   if(this.workspaceWritable||shop!=='intel')await this.catalog.bind(db,member);
   const {rows:[receipt]}=await db.query('SELECT request_sha256,result FROM intel_live.save_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3',[member.workspaceId,member.uid,op]);
   if(receipt){
    if(receipt.request_sha256!==hash)throw new Fault('OPERATION_REUSED',409);
    return receipt.result;
   }
   if(this.catalog.writable&&(await db.query('SELECT 1 FROM intel_live.catalog_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3',[member.workspaceId,member.uid,op])).rows.length)
    throw new Fault('OPERATION_REUSED',409);
   if(this.workspaceWritable){
    if(await this.workspaceReceiptRow(db,[member.workspaceId,member.uid,op]))throw new Fault('OPERATION_REUSED',409);
   }
   if(item.observed)await checkObservations(db,shop,[{id,doc:item}],this.workspaceWritable);
   // 在同一事务保留销售端旧稿。按链接合并待办，版本冲突或撤权时一起回滚。
   if(body.queue_shipment){
    if(!this.workspaceWritable||!await salesPendingImageInstalled(db))throw new Fault('NAS_SALES_PENDING_IMAGE_NOT_INSTALLED',503);
    const product=item.document.productId;
    await lockProduct(db,shop,product);
    const current=await db.query('SELECT product_id FROM intel_live.configurations WHERE shop_id=$1 AND configuration_id=$2',[shop,id]);
    failure(current.rows[0]?.product_id===product,'productId');
    const held=await holdPendingImageProduct(db,shop,product,op,{source:'普通保存',batch_id:product,config_ids:[id]});
    if(held.skipped)throw new Fault('INVALID_CONFIGURATION_STATE',409);
   }
   const {result,previousVersion,changeLog}=await this.configurationChange(db,shop,id,action,item,op,member,source);
   if(action==='archive')await guardFrozenArchives(db,shop,[id]);
   await db.query('INSERT INTO intel_live.save_receipts(workspace_id,actor_uid,operation_id,shop_id,configuration_id,request_sha256,result) VALUES($1,$2,$3,$4,$5,$6,$7)',[member.workspaceId,member.uid,op,shop,id,hash,JSON.stringify(result)]);
   await db.query('INSERT INTO intel_live.audit_events(workspace_id,actor_uid,operation_id,shop_id,configuration_id,action,previous_version,next_version,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[member.workspaceId,member.uid,op,shop,id,action,previousVersion,result.version,requestId]);
   if(changeLog)await recordConfigurationChanges(db,{member,operationId:op,requestId,entries:[changeLog]});
   return result;
  });
 }
 async workspaceReceiptRow(db,actor){
  return (await db.query('SELECT kind,request_sha256,result FROM intel_live.workspace_receipts WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3',actor)).rows[0];
 }
 async workspaceReceipt(member,shop,id){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  return this.tx(false,async db=>{
   await this.catalog.bind(db,member);
   const receipt=await this.workspaceReceiptRow(db,[member.workspaceId,member.uid,id]);
   if(!receipt||receipt.result.detailTransfer||receipt.result.shop_id!==shop)throw new Fault('NOT_FOUND',404);
   return receipt.result;
  });
 }
 async workspaceOperation(member,shop,kind,body,requestId,apply,{shared=false,action=null,batchAudit=false}={}){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  failure(shop===this.shopId&&plain(body)&&operationId(body.operation_id),'operation_id');
  const op=body.operation_id.toLowerCase(),actor=[member.workspaceId,member.uid,op];
  const hash=sha(canonical({shop,kind,...body,operation_id:op,...(action?{action}:{})}));
  let changedCosts=false;
  const reply=await this.tx(shared?'shared':true,async db=>{
   await this.catalog.bind(db,member);
   await shopLock(db,shop,814517,JSON.stringify(actor));
   const prior=await this.workspaceReceiptRow(db,actor);
   if(prior){
    if(prior.request_sha256!==hash||prior.kind!==kind)throw new Fault('OPERATION_REUSED',409);
    return prior.result;
   }
   if(action==='sales_publish'){
    const recoveryInstalled=await this.salesRecoveryInstalled(db);
    if(body.protocol===3)requireValue(recoveryInstalled,'NAS_SALES_RECOVERY_NOT_INSTALLED',503);
    if(recoveryInstalled&&!(body.protocol===3&&body.mode==='finish')&&await this.salesRecoveryRow(db,actor))
     throw new Fault('OPERATION_REUSED',409);
   }
   for(const table of ['save_receipts','catalog_receipts'])
    if((await db.query('SELECT 1 FROM intel_live.'+table+' WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3',actor)).rows.length)
     throw new Fault('OPERATION_REUSED',409);
   const applied=await apply(db,op),changes=action?applied.changes:applied;
   const result={shop_id:shop,operation_id:op,kind,...(action?{action,results:applied.results}:{}),changes:changes.map(row=>row.result)};
   changedCosts=kind==='costs'&&changes.some(row=>!row.result.skipped);
   await db.query('INSERT INTO intel_live.workspace_receipts(workspace_id,actor_uid,operation_id,shop_id,kind,request_sha256,result) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [...actor,shop,kind,hash,JSON.stringify(result)]);
   if(batchAudit){
    // 回执先落库，按原输入顺序一次登记逐条审计，仍与业务覆盖共用同一事务。
    const audit=changes.map((row,index)=>({position:index+1,id:row.id,action:row.action,before:row.previousVersion,after:row.result.version}));
    await db.query(`INSERT INTO intel_live.workspace_audit(workspace_id,actor_uid,operation_id,position,resource_id,action,previous_version,next_version,request_id)
     SELECT $1,$2,$3,r.position,r.id,r.action,r.before,r.after,$5 FROM jsonb_to_recordset($4::jsonb)
     AS r(position integer,id text,action text,before bigint,after bigint)`,[...actor,JSON.stringify(audit),requestId]);
   }else for(const [index,row] of changes.entries())
    await db.query('INSERT INTO intel_live.workspace_audit(workspace_id,actor_uid,operation_id,position,resource_id,action,previous_version,next_version,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
     [...actor,index+1,row.id,row.action,row.previousVersion,row.result.version,requestId]);
   // 自动编号也属于同一操作，在父回执写入之后登记审计，保留外键与事务边界。
   const reordered=changes.flatMap(row=>row.result.reordered??[]);
   for(const [index,row] of reordered.entries())await db.query('INSERT INTO intel_live.workspace_audit(workspace_id,actor_uid,operation_id,position,resource_id,action,previous_version,next_version,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[...actor,changes.length+index+1,row.configuration_id,'replace',row.previous_version,row.version,requestId]);
   // 同事务单条批量落盘配置配件变更日志（含操作人姓名同步与关联）。
   if(kind==='configurations'){
    const changeLogs=[
     ...changes.map(row=>row.changeLog).filter(Boolean),
     ...changes.flatMap(row=>row.reorderedChangeLogs??[]),
    ];
    if(changeLogs.length)await recordConfigurationChanges(db,{member,operationId:op,requestId,entries:changeLogs});
   }
   return result;
  });
  // 必须在 COMMIT 完成后通知，回放回执和回滚不启动同步。
  if(changedCosts)this.notifyCostCommitted();
  return reply;
 }
 async linkZone(member,shop,body,requestId){
  failure(plain(body)&&Object.keys(body).every(k=>['operation_id','product_id','action','members','settingsVersion','sourceDigest'].includes(k))&&
   identity(body.product_id)&&['freeze','thaw','delete'].includes(body.action),'link-zone');
  const {members}=body;
  failure(Array.isArray(members)&&members.length>0&&members.length<=5000&&members.every(m=>
   plain(m)&&Object.keys(m).every(k=>['id','expected_version','workspaceOrder'].includes(k))&&identity(m.id)&&version(m.expected_version)&&
   (!own(m,'workspaceOrder')||(body.action!=='delete'&&Number.isFinite(m.workspaceOrder)&&Math.abs(m.workspaceOrder)<=Number.MAX_SAFE_INTEGER)))&&
   new Set(members.map(m=>m.id)).size===members.length,'members');
  failure(salesReviewValid(body.settingsVersion,body.sourceDigest),'salesReview');
  return this.workspaceOperation(member,shop,'configurations',body,requestId,(db,op)=>applyLinkZone(db,shop,body,op));
 }
 async salesPublish(member,shop,body,requestId){
  if(plain(body)&&own(body,'mode'))return this.latestSalesBatch(member,shop,body,requestId);
  failure(plain(body)&&Object.keys(body).every(k=>['operation_id','settingsVersion','sourceDigest','products'].includes(k))&&
   Array.isArray(body.products)&&body.products.length>0&&body.products.length<=500,'products');
  failure(salesReviewValid(body.settingsVersion,body.sourceDigest),'salesReview');
  const seen=new Set(),products=body.products.map(item=>{
   failure(plain(item)&&Object.keys(item).every(k=>['product_id','members','settingsVersion','sourceDigest'].includes(k))&&
    identity(item.product_id)&&!seen.has(item.product_id),'products.product_id');
   seen.add(item.product_id);
   const {members}=item;
   failure(Array.isArray(members)&&members.length>0&&members.length<=5000&&members.every(row=>
    plain(row)&&Object.keys(row).length===2&&identity(row.id)&&version(row.expected_version))&&
    new Set(members.map(row=>row.id)).size===members.length,'products.members');
   const settingsVersion=own(item,'settingsVersion')?item.settingsVersion:body.settingsVersion;
   const sourceDigest=own(item,'sourceDigest')?item.sourceDigest:body.sourceDigest;
   failure(salesReviewValid(settingsVersion,sourceDigest),'products.salesReview');
   return {...item,settingsVersion,sourceDigest:sourceDigest.toLowerCase()};
  });
  return this.workspaceOperation(member,shop,'configurations',body,requestId,
   (db,op)=>applySalesPublish(db,shop,products,op),{action:'sales_publish'});
 }
 async latestSalesBatch(member,shop,body,requestId){
  const {mode,products}=body;
  failure(body.protocol===3&&Object.keys(body).every(k=>['operation_id','protocol','mode','products'].includes(k))&&['stage','reserve','finish'].includes(mode)&&
   Array.isArray(products)&&products.length>0&&products.length<=500,'products');
  const seen=new Set();
  for(const item of products){
   failure(plain(item)&&Object.keys(item).length===(mode==='stage'?4:5)&&identity(item.product_id)&&!seen.has(item.product_id)&&
    operationId(item.freeze_id)&&operationId(item.task_id)&&(mode==='stage'?!own(item,'digest'):/^[a-f0-9]{64}$/.test(item.digest??''))&&
    Array.isArray(item.members)&&item.members.length>0&&item.members.length<=5000&&
    item.members.every(row=>plain(row)&&Object.keys(row).length===3&&identity(row.id)&&
     typeof row.spu==='string'&&row.spu.length<=128&&typeof row.sku==='string'&&row.sku.length<=128)&&
    new Set(item.members.map(row=>row.id)).size===item.members.length,'products.members');
   seen.add(item.product_id);
  }
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  failure(shop===this.shopId&&operationId(body.operation_id),'operation_id');
  // 共用来源写入按固定顺序获取所有店锁。本店短锁足以保护复核与解除冻结。
  if(mode==='stage')return this.workspaceOperation(member,shop,'configurations',body,requestId,
   (db,op)=>applyLatestSalesBatch(db,shop,products,op,mode),{action:'sales_publish'});
  const id=body.operation_id.toLowerCase(),actor=[member.workspaceId,member.uid,id];
  const hash=sha(canonical({shop,...body,mode:'finish',operation_id:id}));
  if(mode==='reserve')return this.tx('sales-recovery',async db=>{
   await this.catalog.bind(db,member);
   await this.lockSalesRecovery(db,shop,actor);
   requireValue(!await this.workspaceReceiptRow(db,actor),'OPERATION_REUSED',409);
   await db.query(`INSERT INTO intel_live.sales_batch_operations(workspace_id,actor_uid,operation_id,shop_id,request_sha256)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...actor,shop,hash]);
   const row=await this.salesRecoveryRow(db,actor);
   requireValue(row?.request_sha256===hash&&row.outcome==='prepared','OPERATION_REUSED',409);
   return {operation_id:id,shop_id:shop,outcome:row.outcome};
  });
  return this.workspaceOperation(member,shop,'configurations',body,requestId,async(db,op)=>{
   const row=await this.salesRecoveryRow(db,actor);
   requireValue(row?.request_sha256===hash,'SALES_OPERATION_NOT_RESERVED',409);
   requireValue(row.outcome==='prepared','SALES_OPERATION_RESOLVED',409);
   const applied=await applyLatestSalesBatch(db,shop,products,op,mode);
   const outcome=applied.results.every(row=>row.status==='complete')?'complete':'rejected';
   await this.updateSalesOutcome(db,actor,outcome);
   return applied;
  },{action:'sales_publish'});
 }
 async salesRecoveryInstalled(db){
  const {rows:[row]}=await db.query("SELECT to_regclass('intel_live.sales_batch_operations') IS NOT NULL AS installed");
  return row?.installed===true;
 }
 async lockSalesRecovery(db,shop,actor){
  requireValue(await this.salesRecoveryInstalled(db),'NAS_SALES_RECOVERY_NOT_INSTALLED',503);
  await shopLock(db,shop,814517,JSON.stringify(actor));
 }
 async salesRecoveryRow(db,actor){
  return (await db.query(`SELECT outcome,request_sha256 FROM intel_live.sales_batch_operations
   WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3`,actor)).rows[0];
 }
 async updateSalesOutcome(db,actor,outcome){
  const {rows}=await db.query(`UPDATE intel_live.sales_batch_operations SET outcome=$4
   WHERE workspace_id=$1 AND actor_uid=$2 AND operation_id=$3 AND outcome='prepared' RETURNING outcome`,[...actor,outcome]);
  requireValue(rows.length===1,'SALES_OPERATION_RESOLVED',409);
 }
 async salesRecovery(member,shop,id,{cancel=false}={}){
  requireValue(this.workspaceWritable&&shop===this.shopId,'FORBIDDEN',403);
  const actor=[member.workspaceId,member.uid,id];
  return this.tx(cancel?'sales-recovery':false,async db=>{
   // 撤权后只能查阅或撤销本人已登记的原操作。该路径不接触任何销售行。
   await this.catalog.bindIdentity(db,member);
   if(cancel)await this.lockSalesRecovery(db,shop,actor);
   else requireValue(await this.salesRecoveryInstalled(db),'NAS_SALES_RECOVERY_NOT_INSTALLED',503);
   const row=await this.salesRecoveryRow(db,actor);
   requireValue(row,'NOT_FOUND',404);
   if(cancel&&row.outcome==='prepared'){
    await this.updateSalesOutcome(db,actor,'canceled');
    row.outcome='canceled';
   }
   return {operation_id:id,shop_id:shop,outcome:row.outcome};
  });
 }
 async workspaceBatch(member,shop,body,requestId){
  failure(plain(body)&&Object.keys(body).every(k=>['operation_id','changes','group','hold_sales_products','coverage','change_source','change_source_label'].includes(k))&&Array.isArray(body.changes)&&
   body.changes.length>0&&body.changes.length<=100,'changes');
  validateChangeSourceFields(body);
  const hold=body.hold_sales_products;
  if(own(body,'coverage'))validateCostCoverage(body.coverage);
  if(own(body,'hold_sales_products'))validateSalesHold(hold);
  const group=body.group;
  const items=body.changes.map(item=>{
   failure(plain(item),'change');
   const {id,action:requested,...doc}=item;
   const numberedAction=numberedBaseAction(requested),action=numberedAction??requested;
   validateChange(shop,id,action,doc,true);
   if(action==='create')failure(doc.document.skuId===''||group?.configuration_ids?.length>0&&doc.document.productId===group.product_id&&
    /^\d{1,24}$/.test(doc.document.skuId)&&/^\d{1,24}$/.test(doc.document.spu),'document.skuId');
   return {id,action,doc,numbering:!!numberedAction,append:requested==='append_numbered'};
  });
  failure(new Set(items.map(item=>item.id)).size===items.length,'changes.id');
  if(group!==undefined)failure(plain(group)&&Object.keys(group).length===2&&identity(group.product_id)&&Array.isArray(group.configuration_ids)&&
   group.configuration_ids.length<=5000&&new Set(group.configuration_ids).size===group.configuration_ids.length&&group.configuration_ids.every(identity),'group');
  const numbered=items.filter(item=>item.numbering);
  if(numbered.length)failure(group&&numbered.every(item=>item.action!=='create'||item.doc.document.productId===group.product_id),'group');
  return this.workspaceOperation(member,shop,'configurations',body,requestId,async(db,op)=>{
   if(body.coverage)await checkCostCoverage(db,shop,body.coverage);
   await checkObservations(db,shop,items,this.workspaceWritable);
   if(hold){
    if(!await salesPendingImageInstalled(db))throw new Fault('NAS_SALES_PENDING_IMAGE_NOT_INSTALLED',503);
    const {products,...meta}=hold;
    // 冻结与保存共用回执和事务。先截取全部涉及链接的旧稿，再执行任一配置写入。
    for(const {product_id,summary,batch_operation_ids,...item} of [...products].sort((a,b)=>a.product_id<b.product_id?-1:1)){
     await lockProduct(db,shop,product_id);
     await holdPendingImageProduct(db,shop,product_id,op,{...meta,...item,summary:summary??meta.summary,
      batch_operation_ids:[...meta.batch_operation_ids??[],...batch_operation_ids??[]]});
    }
   }
   if(group){
    await lockProduct(db,shop,group.product_id);
    const {rows}=await db.query(`SELECT configuration_id,spu,name,fields->'productDraft' AS draft,workspace_order AS "workspaceOrder",design->'modules' AS modules,COALESCE(fields->'installment','0'::jsonb) AS installment
     FROM intel_live.configurations WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL ORDER BY configuration_id`+(numbered.length?' FOR UPDATE':''),[shop,group.product_id]);
    if(JSON.stringify(rows.map(r=>r.configuration_id).sort())!==JSON.stringify([...group.configuration_ids].sort()))
     throw new Fault('PRODUCT_MEMBERS_CHANGED',409);
    if(items.some(row=>row.action==='create'&&row.doc.document.skuId&&rows.some(target=>target.spu&&target.spu!==row.doc.document.spu)))
     throw new Fault('PRODUCT_MEMBERS_CHANGED',409);
    const zones=new Map(rows.map(row=>[row.configuration_id,row.draft===true]));
    if(items.some(item=>item.action==='replace'&&zones.has(item.id)&&zones.get(item.id)!==(item.doc.document.productDraft===true))){
     return legacyLinkZone(db,shop,group,items,op);
    }
    const appends=numbered.filter(item=>item.append);
    if(appends.length){
     // 事务内用锁住的最新副本重算最大号、插入位置与整链分期，拒绝同成员并发修改后的旧计划。
     const configs=[...rows].sort((a,b)=>a.workspaceOrder-b.workspaceOrder),names=nextConfigurationNames(configs,appends.length);
     const anchor=configs.findLastIndex(config=>!isUpgradePage(config)),index=anchor<0?configs.length-1:anchor;
     const term=productInstallment(configs);
     let orders;
     try{orders=configInsertionOrders(Number(configs[index]?.workspaceOrder),configs[index+1]?Number(configs[index+1].workspaceOrder):undefined,appends.length);}
     catch{throw new Fault('VERSION_CONFLICT',409);}
     const documents=appends.map(item=>item.doc.document).sort((a,b)=>a.workspaceOrder-b.workspaceOrder);
     if(documents.some((doc,i)=>doc.name!==names[i]||doc.workspaceOrder!==orders[i]||doc.installment!==term))throw new Fault('VERSION_CONFLICT',409);
    }
   }
   const ordered=[...items].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0),byId=new Map();
   const source=resolveChangeSource(body,{actions:items.map(item=>item.action)});
   // 批量写前单条 SQL 预取所有 replace 配置的原展示与实际配件，杜绝循环内 N+1 查询。
   const priorPartIds=ordered.filter(item=>item.action==='replace').map(item=>item.id);
   const priorPartsMap=await readConfigurationPartsMap(db,priorPartIds);
   // 删除、恢复及编号同事务完成；不压缩持久排序值，恢复仍回到原位置。
   const archival=items.filter(row=>row.action==='archive'||row.action==='restore');
   const products=new Set(),toArchive=new Set(),toRestore=new Set();
   if(archival.length){
    const {rows}=await db.query('SELECT configuration_id,product_id FROM intel_live.configurations WHERE shop_id=$1 AND configuration_id=ANY($2::text[])',
     [shop,archival.map(row=>row.id)]);
    const productsById=new Map(rows.map(row=>[row.configuration_id,row.product_id]));
    for(const item of archival){
     const product=productsById.get(item.id);
     if(product)(item.action==='archive'?toArchive:toRestore).add(product);
     // 精准回放只在声明的同一链接内生效。旧批次（包括模板的混合保存）照常重新编号。
     if(item.numbering)failure(product===group.product_id,'group');
     else if(product)products.add(product);
    }
    if(archival.some(item=>item.numbering)&&products.has(group.product_id))failure(false,'changes.action');
   }
   // 恢复前只按事务初态核实旧归档；不把同批中途零成员当作删链。
   for(const pid of [...toRestore].sort())await releaseArchivedMap(db,shop,pid);
   for(const {id,action,doc} of ordered){
    try{byId.set(id,{id,action,...await this.configurationChange(db,shop,id,action,doc,op,member,{beforeParts:priorPartsMap.get(id),deferRelease:true,...source})});}
    catch(error){if(error instanceof Fault)error.details={...error.details,configuration_id:id};throw error;}
   }
   // 涉及新编号的结果写入后再核对，避免读取之后被同链接的其它客户端抢先改号。
   const introduced=numbered.filter(item=>item.action==='create'||item.action==='restore');
   if(introduced.length){
    const {rows}=await db.query('SELECT configuration_id,name FROM intel_live.configurations WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL',[shop,group.product_id]);
    const counts=new Map();
    for(const {name} of rows){const n=configurationNumber(name);if(n!==null)counts.set(n,(counts.get(n)??0)+1);}
    const names=new Map(rows.map(row=>[row.configuration_id,row.name]));
    for(const item of introduced){const n=configurationNumber(names.get(item.id));if(n!==null&&counts.get(n)>1)throw new Fault('VERSION_CONFLICT',409,{configuration_id:item.id});}
   }
   await guardFrozenArchives(db,shop,archival.filter(item=>item.action==='archive').map(item=>item.id));
   const reordered=[],reorderedChangeLogs=[];
   for(const productId of [...products].sort()){
    for(const row of await renumberProduct(db,shop,productId)){
     reordered.push(row);
     reorderedChangeLogs.push(buildConfigurationChangeEntry({
      configurationId:row.configuration_id,productId,configurationName:row.name,
      action:'renumber',changeSource:'auto_renumber',
      beforeVersion:row.previous_version,afterVersion:row.version,
     }));
     if(byId.has(row.configuration_id))byId.get(row.configuration_id).result.version=row.version;
    }
   }
   if(reordered.length){
    byId.get(items[0].id).result.reordered=reordered;
    byId.get(items[0].id).reorderedChangeLogs=reorderedChangeLogs;
   }
   // 全批写入、冻结守卫和重排完成后，按最终在用成员决定是否退出归属。
   for(const pid of [...toArchive].sort())await releaseArchivedMap(db,shop,pid);
   return items.map(item=>byId.get(item.id));
  });
 }
 async workspaceImportPreview(body){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  failure(plain(body)&&Object.keys(body).length===1&&Array.isArray(body.images)&&body.images.length<=5000&&
   body.images.every(path=>typeof path==='string'&&/^\/uploads\/[a-f0-9]{64}\.(png|jpe?g)$/.test(path)),'images');
  const {rows}=await this.pool.query('SELECT legacy_uri FROM intel_live.assets WHERE legacy_uri=ANY($1::text[])',[body.images]);
  return {found:rows.map(row=>row.legacy_uri)};
 }
 async workspaceActivity(member,limit){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  return this.tx(false,async db=>{
   await this.catalog.bind(db,member);
   return (await db.query('SELECT kind,resource_id,action,next_version::text,created_at FROM intel_live.operations_activity($1)',[limit])).rows;
  });
 }
 async workspaceActivityPage(member,{from,to,page,size,actor=null,kind=null}){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  const read=(sql,params)=>this.tx(false,async db=>{
   await this.catalog.bind(db,member);
   return (await db.query(sql,params)).rows[0].data;
  });
  try{
   const data=await read('SELECT intel_live.operations_activity_query($1::date,$2::date,$3::integer,$4::integer,$5::text,$6::text) AS data',[from,to,page,size,actor,kind]);
   const unresolved=[...new Set([
    ...data.operators.filter(row=>row.name===row.uid).map(row=>row.uid),
    ...data.rows.filter(row=>row.operator===row.actor_uid).map(row=>row.actor_uid),
   ])];
   const directory=unresolved.length?new Map((await this.listActorDirectory(member.workspaceId,unresolved)).map(row=>[row.actor_uid,row.display_name])):new Map();
   return {...data,operators:data.operators.map(row=>row.name===row.uid?{...row,name:directory.get(row.uid)||(row.own&&member.name?member.name:row.name)}:row),
    rows:data.rows.map(({own_operation,...row})=>({...row,operator:row.operator===row.actor_uid?(directory.get(row.actor_uid)||(own_operation&&member.name?member.name:row.operator)):row.operator}))};
  }catch(error){
   if(error.code==='42501')throw new Fault('FORBIDDEN',403);
   if(error.code!=='42883')throw error;
   if(actor||kind)throw new Fault('NAS_ACTIVITY_NOT_INSTALLED',503);
  }
  // 缺少新函数会中止当前事务；用新读事务降级，保留旧接口字段。
  const data=await read('SELECT intel_live.operations_activity_page($1::date,$2::date,$3::integer,$4::integer) AS data',[from,to,page,size]);
  return {...data,rows:data.rows.map(({own_operation,...row})=>({...row,operator:own_operation?member.name||'':''}))};
 }
 async purgeWorkspaceActivity(member,shop,{from,to,actor,kind,dryRun}){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  try{
   return await this.tx(!dryRun,async db=>{
    await this.catalog.bind(db,member);
    return (await db.query('SELECT intel_live.purge_operations_activity($1,$2::date,$3::date,$4,$5,$6) AS data',
     [shop,from,to,actor,kind,dryRun])).rows[0].data;
   });
  }catch(error){
   if(error.code==='42883')throw new Fault('NAS_ACTIVITY_NOT_INSTALLED',503);
   if(error.code==='42501')throw new Fault('FORBIDDEN',403);
   throw error;
  }
 }
 async workspaceProfit(member,shop,action,input){
  const write=['start','reset'].includes(action);
  if(write)requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  return this.tx(write,async db=>{
   await this.catalog.bind(db,member);
   // 身份、已保存配置、实际 BOM、店铺规则和生效成本都从同一个工作区取。
   return runNasProfit(db,action,input,async(ids)=>{
    const {rows:documents}=await db.query(`SELECT d.document,c.version::text AS version FROM intel_live.configuration_documents d
     JOIN intel_live.configurations c USING(configuration_id) WHERE c.shop_id=$1 AND c.archived_at IS NULL AND c.configuration_id=ANY($2::text[])`,[shop,ids]);
    const goods=[...new Set(documents.flatMap(({document})=>(document.actualParts??document.parts??[]).map(p=>p.goodsId).filter(Boolean)))];
    const costs=new Map((await effectiveCosts(db,shop,goods,this.workspaceWritable)).map(row=>[row.goodsid,row.document]));
    const configs=documents.map(({document,version})=>({...document,nasVersion:version,actualParts:(document.actualParts??document.parts??[]).map(part=>{
     const cost=costs.get(part.goodsId);return cost?.nasTaxOverride&&own(cost,'tax')?{...part,tax:cost.tax}:part;
    })}));
    const grouped=[...new Set(configs.map(c=>c.productId))];
    const {rows:linkConfigs}=await db.query(`SELECT configuration_id AS id,shop_id AS "shopId",product_id AS "productId",fields->'installment' AS installment,fields?'installment' AS has_installment
     FROM intel_live.configurations WHERE shop_id=$1 AND archived_at IS NULL AND product_id=ANY($2::text[])`,[shop,grouped]);
    for(const entry of linkConfigs)if(!entry.has_installment)delete entry.installment;
    const {rows:[row]}=await db.query(`SELECT coalesce(o.settings,s.settings) AS settings FROM intel_live.shops s
     LEFT JOIN intel_live.intel_settings_overrides o USING(shop_id) WHERE s.shop_id=$1`,[shop]);
    return {configs,linkConfigs,settings:row?.settings};
   },shop);
  });
 }
 async workspaceSourceUsage(shop,input){
  failure(plain(input)&&Object.keys(input).every(key=>['sources','goods'].includes(key))&&
   ['sources','goods'].every(key=>Array.isArray(input[key])&&input[key].length<=5000&&input[key].every(identity)),'source_usage');
  // 原跟随预览按源引用和实际配件查找，不能仅从左侧列表的展示摘要推断。
  const {rows}=await this.pool.query(`SELECT c.configuration_id AS id FROM intel_live.configurations c
   WHERE c.shop_id=$1 AND c.archived_at IS NULL AND (
    EXISTS (SELECT FROM intel_live.parts p WHERE p.configuration_id=c.configuration_id AND (p.source_id=ANY($2) OR p.goodsid=ANY($3)))
    OR EXISTS (SELECT FROM intel_live.addons a WHERE a.configuration_id=c.configuration_id AND a.fields->>'sourceId'=ANY($2)))
   ORDER BY c.workspace_order,c.configuration_id`,[shop,input.sources,input.goods]);
  return rows.map(row=>row.id);
 }
 async workspacePriceHistory(member,action,input){
  const keys={list:['offset'],detail:['revision','offset'],day:[],handle:['revision','configId','handled']};
  failure(plain(input)&&own(keys,action)&&Object.keys(input).every(k=>keys[action].includes(k)),'price_history');
  if(action==='detail'||action==='handle')failure(Number.isSafeInteger(input.revision)&&input.revision>0,'revision');
  if(own(input,'offset'))failure(Number.isSafeInteger(input.offset)&&input.offset>=0&&input.offset<=(action==='detail'?5000:100000),'offset');
  if(action==='handle')failure(identity(input.configId)&&typeof input.handled==='boolean','handled');
  if(action==='handle')requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  return this.tx(action==='handle',async db=>{
   await this.catalog.bind(db,member);
   const result=await priceHistoryAction(db,action,input);
   if(action==='detail'){
    const {rows}=await db.query(`SELECT d.document FROM intel_live.configuration_documents d JOIN intel_live.configurations c USING(configuration_id)
     WHERE c.shop_id=$2 AND c.archived_at IS NULL AND c.configuration_id=ANY($1)`,[result.configs.map(row=>row.after.id),this.shopId]);
    result.current=priceHistoryCurrent(await this.priceHistoryInputs(db,this.shopId,rows.map(row=>row.document)));
   }
   return result;
  });
 }
 async priceHistoryInputs(db,shop,configs){
  const products=[...new Set(configs.map(row=>row.productId))];
  const allGoods=[...new Set(configs.flatMap(c=>(c.actualParts??c.parts).map(p=>p.goodsId).filter(Boolean)))];
  const costs=new Map((await effectiveCosts(db,shop,allGoods,true)).map(row=>[row.goodsid,row.document]));
  const {rows:linkConfigs}=await db.query(`SELECT product_id AS "productId",fields->'installment' AS installment,
   fields?'installment' AS has_installment FROM intel_live.configurations WHERE shop_id=$1 AND archived_at IS NULL AND product_id=ANY($2)`,[shop,products]);
  for(const row of linkConfigs)if(!row.has_installment)delete row.installment;
  const {rows:[{settings}]}=await db.query('SELECT coalesce(o.settings,s.settings) AS settings FROM intel_live.shops s LEFT JOIN intel_live.intel_settings_overrides o USING(shop_id) WHERE s.shop_id=$1',[shop]);
  return {configs,linkConfigs,settings,costs};
 }
 async recordPriceHistory(db,shop,op,changes,message){
  // 可先安装结构再切API；试验/旧数据库仍可运行原有成本维护，不补造此前历史。
  const {rows:[status]}=await db.query("SELECT to_regprocedure('intel_live.operations_price_history(text,jsonb)') IS NOT NULL AS installed");
  if(!status.installed)return;
  const goods=[...changes.keys()];
  const {rows:documents}=await db.query(`SELECT d.document FROM intel_live.configuration_documents d JOIN intel_live.configurations c USING(configuration_id)
   WHERE c.shop_id=$1 AND c.archived_at IS NULL AND c.fields->'emptyLinkDraft' IS DISTINCT FROM 'true'::jsonb AND c.fields->>'productCategory' IS DISTINCT FROM '主机模板'
   AND EXISTS (SELECT FROM intel_live.parts p WHERE p.configuration_id=c.configuration_id AND p.part_kind='actual' AND p.goodsid=ANY($2))
   ORDER BY c.configuration_id`,[shop,goods]);
  const snapshot=priceHistorySnapshot({...await this.priceHistoryInputs(db,shop,documents.map(row=>row.document)),changes});
  if(snapshot.items.length)await priceHistoryAction(db,'append',{operationId:op,message,...snapshot});
 }
 async workspaceQuotations(shop,id){
  requireValue(this.workspaceWritable,'WRITES_DISABLED',405);
  const {rows:[row]}=await this.pool.query(`SELECT c.configuration_id,c.shop_id,c.spu,c.sku AS sku_id,c.version::text,
   coalesce(o.amount_cents,q.amount_cents)::text AS amount_cents,
   coalesce(o.workbook_sha256,q.workbook_sha256) AS workbook_sha256,
   CASE WHEN o.workbook_row IS NOT NULL THEN jsonb_build_array(o.workbook_row) ELSE q.workbook_rows END AS workbook_rows,
   coalesce(p.published,false) AS published
   ${summaryJoins(true)} WHERE c.shop_id=$1 AND c.configuration_id=$2 AND c.archived_at IS NULL`,[shop,id]);
  if(!row)throw new Fault('NOT_FOUND',404);
  return row;
 }
 async workspaceCostSyncSnapshot(member,shop){
  requireValue(this.workspaceWritable&&this.sharedSources,'NAS_COST_SYNC_NOT_INSTALLED',503);
  await this.beforeShared?.();
  return this.tx(false,async db=>{
   await this.catalog.bind(db,member);
   return costSyncSnapshot(db,shop,member);
  });
 }
 async workspaceMaintain(member,shop,kind,body,requestId){
  const expectedVersion=v=>v===null||version(v);
  failure(plain(body)&&Object.keys(body).every(k=>['operation_id','changes'].includes(k))&&Array.isArray(body.changes)&&
   body.changes.length>0&&body.changes.length<=100&&body.changes.every(row=>plain(row)&&identity(row.id)&&
    expectedVersion(row.expected_version))&&new Set(body.changes.map(row=>row.id)).size===body.changes.length,'changes');
  const entries=body.changes;
  if(kind==='costs'&&entries.some(row=>crossShopCostAction(row.action))){
   requireValue(this.sharedSources,'NAS_COST_SYNC_NOT_INSTALLED',503);
   const hash=sha(canonical({shop,kind,...body,operation_id:body.operation_id?.toLowerCase()}));
   return this.workspaceOperation(member,shop,kind,body,requestId,(db,operationId)=>{
    // 旧组件的新请求会被拒绝；同编号成功回放仍返回已核验的历史回执。
    const action=validateCostSync(entries,shop);
    return applyCostSync(db,{member,shop,rows:entries,action,operationId,requestId,hash});
   },{shared:true,batchAudit:true});
  }
  // 全局改价是单项原子操作，仍使用 costs 队列和原回执，不能与单店动作混发。
  if(kind==='costs'&&entries.some(row=>row.action==='global_tax')){
   failure(entries.length===1,'changes.global_tax');
   const row=entries[0];validateGlobalTax(row,shop);
   requireValue(this.sharedSources,'NAS_GLOBAL_TAX_NOT_INSTALLED',503);
   const op=body.operation_id?.toLowerCase();
   const hash=sha(canonical({shop,kind,...body,operation_id:op}));
   return this.workspaceOperation(member,shop,kind,body,requestId,async(db,operationId)=>
    [await applyGlobalTax(db,{member,shop,row,operationId,requestId,hash})],{shared:true});
  }
  const validated=(row,keys)=>failure(Object.keys(row).every(k=>['id','action','expected_version',...keys].includes(k)),'changes');
  const cents=c=>typeof c==='string'&&/^(?:0|[1-9]\d{0,14})$/.test(c);
  for(const row of entries){
   if(kind==='costs'){
    validated(row,['fields']);
    const f=row.fields;
    failure(/^\d{1,20}$/.test(row.id)&&plain(f)&&safeValue(f)&&Object.keys(f).length&&['erp_snapshot','tax_edit','tax_file','tax_resume'].includes(row.action),'changes.costs');
    const erp=row.action==='erp_snapshot';
    failure(Object.keys(f).every(k=>(erp?['erp','stockAvailable','stockIncomingAvailable','erpCategory','name','sku','stockUpdatedAt',...(this.projectAccess?.localInventoryApply?['erpManualSyncedAt']:[])]:['tax','taxUpdatedAt']).includes(k))&&
     (erp?own(f,'erp')&&own(f,'stockAvailable'):own(f,'tax')),'changes.cost_fields');
    for(const k of ['erp','tax'])if(own(f,k))failure(f[k]===null||(typeof f[k]==='number'&&Number.isFinite(f[k])&&f[k]>=0&&f[k]<=Number.MAX_SAFE_INTEGER/100),'changes.'+k);
    if(row.action==='tax_resume')failure(f.tax!==null,'changes.tax');
    if(own(f,'erpCategory'))failure(validErpCategory(f.erpCategory),'changes.erpCategory');
    // 两种可销都可能为负，null 表示未取得该观察值。
    for(const key of ['stockAvailable','stockIncomingAvailable'])if(own(f,key))
     failure(f[key]===null||Number.isFinite(f[key])&&Math.abs(f[key])<=Number.MAX_SAFE_INTEGER,'changes.'+key);
    for(const k of ['name','sku','stockUpdatedAt','taxUpdatedAt','erpManualSyncedAt'])if(own(f,k))failure(goodText(f[k],512),'changes.'+k);
   }else if(kind==='settings'){
    validated(row,['fields']);
    const f=row.fields;
    failure(row.id===shop&&row.action==='replace'&&plain(f)&&safeSettings(f)&&Object.keys(f).length&&
     Object.keys(f).every(k=>['coupon','serviceText','erpShopId','erpShopName','erpDefaultExtras','pricingRule','profitAlert','posterView','posterShopName','posterTemplate','addonPackChange'].includes(k)),'changes.settings');
    if(own(f,'coupon'))failure(price(f.coupon),'changes.coupon');
    if(own(f,'serviceText'))failure(typeof f.serviceText==='string'&&f.serviceText.length<=1000,'changes.serviceText');
    if(own(f,'erpShopId'))failure(typeof f.erpShopId==='string'&&/^(?:|\d{1,20})$/.test(f.erpShopId),'changes.erpShopId');
    if(own(f,'erpShopName'))failure(goodText(f.erpShopName,200),'changes.erpShopName');
    if(own(f,'posterShopName')){
     try{f.posterShopName=normalizePosterShopName(f.posterShopName,{strict:true});}catch{failure(false,'changes.posterShopName');}
    }
    if(own(f,'posterTemplate')){
     try{
      const single=!own(f.posterTemplate??{},'themes');
      f.posterTemplate=normalizeShopPosterTemplate(shop,f.posterTemplate,{strict:true});
      // 尺寸校验后再解码，避免损坏素材入库导致其他设备出图失败。
      for(const brand of Object.values(f.posterTemplate.brands??{})){
       if(brand.png)PNG.sync.read(Buffer.from(brand.png.slice(22),'base64'));
      }
      // 保留旧请求的单套语义，等待在店铺锁内读取最新版本。
      if(single)delete f.posterTemplate.themes;
     }catch{failure(false,'changes.posterTemplate');}
    }
    if(own(f,'erpDefaultExtras')){
     try{f.erpDefaultExtras=normalizeErpDefaultExtras(f.erpDefaultExtras);}catch{failure(false,'changes.erpDefaultExtras');}
    }
    if(own(f,'pricingRule'))failure(pricingRuleOk(f.pricingRule),'changes.pricingRule');
    if(own(f,'profitAlert'))failure(profitAlertOk(f.profitAlert),'changes.profitAlert');
    if(own(f,'posterView'))failure(plain(f.posterView)&&Object.keys(f.posterView).length===2&&['long','square'].includes(f.posterView.layout)&&['padded','dedicated'].includes(f.posterView.skuMode),'changes.posterView');
    if(own(f,'addonPackChange')){
     const change=f.addonPackChange;
     // 与桌面共用规则校验，保存多原型号及空目标减配，不改变原规则结构。
     failure(Object.keys(f).length===1&&plain(change)&&identity(change.id)&&identity(change.productId)&&Object.keys(change).length===3&&
      (change.pack===null||validAddonPack(change.pack)&&change.pack.id===change.id&&change.pack.productId===change.productId),'changes.addonPackChange');
    }
   }else if(kind==='quotations'){
    validated(row,row.action==='select_workbook'?['spu','sku','amount_cents','workbook_sha256','workbook_row']:[]);
    failure(version(row.expected_version)&&['select_workbook','publish','withdraw'].includes(row.action),'changes.quotation');
    // 新迁店允许维护报价；销售发布须另授权，不能随运营迁移一并打开。
    requireValue(row.action!=='publish'||shop==='intel','SALES_PUBLICATION_DISABLED',403);
    if(row.action==='select_workbook')failure(/^\d{1,24}$/.test(row.spu||'')&&/^\d{1,24}$/.test(row.sku||'')&&cents(row.amount_cents)&&
     /^[a-f0-9]{64}$/.test(row.workbook_sha256||'')&&Number.isInteger(row.workbook_row)&&row.workbook_row>0&&row.workbook_row<=1048576,'changes.workbook');
   }else throw new Fault('NOT_FOUND',404);
  }
  const batchLocalErp=Boolean(this.projectAccess?.localInventoryApply&&kind==='costs'&&entries.every(row=>row.action==='erp_snapshot'));
  return this.workspaceOperation(member,shop,kind,body,requestId,async(db,op)=>{
   const rows=[],priceChanges=new Map();
   // 仅临时试用库的纯 ERP 批走集合读写；已持有同一店写锁，仍逐条检查预期版本。
   const priorCosts=batchLocalErp?new Map((await effectiveCosts(db,shop,entries.map(row=>row.id),true)).map(row=>[row.goodsid,row])):null;
   const erpOverrides=[];
   const followTaxFile=this.sharedSources&&kind==='costs'&&entries.some(row=>row.action==='tax_file')&&
    (await db.query("SELECT to_regprocedure('workbench_sources.note_tax(text,text,text,text,jsonb,boolean)') IS NOT NULL AS installed")).rows[0].installed;
   for(const row of entries){
    const {id,action,fields}=row;let previousVersion,updated,autoFollow=false;
    if(kind==='costs'){
     const old=priorCosts?priorCosts.get(id):(await effectiveCosts(db,shop,[id],true))[0];
     previousVersion=old?.version??null;
     // 成本表同分才解除手动保护。预览后新增或变动的手改仍受版本校验。
     if(action==='tax_file'&&old?.document.nasManualTax===true){
      if(this.projectAccess?.localInventoryApply){
       rows.push({id,action,previousVersion,result:{id,version:previousVersion,skipped:'manual_tax'}});
       continue;
      }
      autoFollow=sameTaxCents(old.document.tax,fields.tax);
      if(!autoFollow){
       rows.push({id,action:'tax_file_skipped',previousVersion,result:{id,version:previousVersion,skipped:'manual_tax'}});
       continue;
      }
      if(this.sharedSources&&!followTaxFile)throw new Fault('NAS_COST_SYNC_NOT_INSTALLED',503);
     }
     if(previousVersion!==row.expected_version)throw new Fault('VERSION_CONFLICT',409,{goods_id:id,current_version:previousVersion});
     if(action==='tax_resume'&&old?.document.nasManualTax!==true)throw new Fault('VERSION_CONFLICT',409,{goods_id:id,current_version:previousVersion});
     const document={...old?.document,...fields,goodsId:id};
     if(autoFollow)document.tax=old.document.tax;
     if(action==='erp_snapshot'){
      // 兼容只同步 ERP 单价与库存的旧客户端，仅在本次有名称观察时刷新原名。
      if(own(fields,'name'))document.erpName=fields.name;
      document.erpMissing=false;document.erpUnknown=fields.erp===null;document.stockMissing=false;document.nasErpOverride=true;
     }
     else{
      // 只有核算价维护会撤销价格标记；ERP 观察继续沿用原手改价及全局基线。
      delete document.globalTax;
      document.nasTaxOverride=true;
      document.nasManualTax=action==='tax_edit'&&fields.tax!==null;
      delete document.nasProvisionalTax;
     }
     if(document.tax!==old?.document.tax||document.erp!==old?.document.erp||document.erpUnknown!==old?.document.erpUnknown||document.erpMissing!==old?.document.erpMissing)
      priceChanges.set(id,{before:old?.document,after:document});
     updated=(BigInt(previousVersion||'0')+1n).toString();
     if(batchLocalErp)erpOverrides.push({goodsid:id,document,version:updated});
     else await db.query(`INSERT INTO intel_live.intel_cost_overrides(goodsid,document,version) VALUES($1,$2,$3)
      ON CONFLICT(goodsid) DO UPDATE SET document=excluded.document,version=excluded.version`,[id,JSON.stringify(document),updated]);
     if(this.sharedSources&&action!=='erp_snapshot'&&(action==='tax_resume'||autoFollow||document.tax!==old?.document.tax)){
      const args=[shop,member.workspaceId,member.uid,id,JSON.stringify(document.tax)];
      await db.query(action==='tax_file'&&followTaxFile?
       'SELECT workbench_sources.note_tax($1,$2,$3,$4,$5::jsonb,true)':
       'SELECT workbench_sources.note_tax($1,$2,$3,$4,$5::jsonb)',args);
     }
    }else if(kind==='settings'){
     // 设置行可能尚未创建。按店串行校验版本，避免同时保存不同加购包时覆盖另一笔。
     await shopLock(db,shop,814519,id);
     const {rows:[old]}=await db.query(`SELECT coalesce(o.settings,s.settings) AS settings,o.version::text FROM intel_live.shops s
      LEFT JOIN intel_live.intel_settings_overrides o USING(shop_id) WHERE s.shop_id=$1`,[shop]);
     previousVersion=old.version;
     if(previousVersion!==row.expected_version)throw new Fault('VERSION_CONFLICT',409,{current_version:previousVersion});
     updated=(BigInt(previousVersion||'0')+1n).toString();
     const {addonPackChange,...patch}=fields;
     // 单套和双配色旧端都可能省略品牌字段，按当前店铺锁内记录保留。
     if(patch.posterTemplate&&!patch.posterTemplate.brands&&old.settings.posterTemplate?.brands){
      patch.posterTemplate.brands=old.settings.posterTemplate.brands;
     }
     if(patch.posterTemplate&&!patch.posterTemplate.themes){
      // 旧客户端只能修改提交的主题，另一侧沿用库内值（含旧单套数据）。
      const {theme,palette,upgradeColor}=patch.posterTemplate;
      const {themes}=normalizeShopPosterTemplate(shop,old.settings.posterTemplate);
      themes[theme]={palette,upgradeColor};
      patch.posterTemplate={...patch.posterTemplate,themes};
     }
     if(addonPackChange){
      const {id:packId,productId,pack}=addonPackChange;
      const previous=old.settings.addonPacks??[],existing=previous.find(item=>item.id===packId);
      failure(!existing||existing.productId===productId,'changes.addonPackChange.productId');
      if(pack){
       const {rows:[link]}=await db.query('SELECT 1 FROM intel_live.configurations WHERE shop_id=$1 AND product_id=$2 AND archived_at IS NULL LIMIT 1',[shop,productId]);
       failure(Boolean(link)&&previous.length+Number(!existing)<=400,'changes.addonPackChange.link');
      }
      patch.addonPacks=existing?previous.flatMap(item=>item.id!==packId?[item]:pack?[pack]:[]):pack?[...previous,pack]:previous;
     }
     await db.query(`INSERT INTO intel_live.intel_settings_overrides(shop_id,settings,version) VALUES($1,$2,$3)
      ON CONFLICT(shop_id) DO UPDATE SET settings=excluded.settings,version=excluded.version`,[shop,JSON.stringify({...old.settings,...patch}),updated]);
    }else{
     const {rows:[old]}=await db.query('SELECT sku,spu,version::text FROM intel_live.configurations WHERE configuration_id=$1 AND shop_id=$2 AND archived_at IS NULL FOR UPDATE',[id,shop]);
     if(!old)throw new Fault('NOT_FOUND',404);
     previousVersion=old.version;
     if(previousVersion!==row.expected_version)throw new Fault('VERSION_CONFLICT',409,{configuration_id:id,current_version:previousVersion});
     updated=(BigInt(previousVersion)+1n).toString();
     if(action==='select_workbook'){
      if(old.sku!==row.sku||old.spu!==row.spu)throw new Fault('QUOTATION_IDENTITY_MISMATCH',409);
      await db.query(`INSERT INTO intel_live.intel_quotation_overrides(configuration_id,sku,spu,amount_cents,workbook_sha256,workbook_row,version)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(configuration_id) DO UPDATE SET sku=excluded.sku,spu=excluded.spu,
       amount_cents=excluded.amount_cents,workbook_sha256=excluded.workbook_sha256,workbook_row=excluded.workbook_row,version=excluded.version`,
       [id,row.sku,row.spu,row.amount_cents,row.workbook_sha256,row.workbook_row,updated]);
     }
     const {rows:[changed]}=await db.query('SELECT intel_live.set_quotation_publication($1,$2) AS ok',[id,action==='publish']);
     if(!changed.ok)throw new Fault('QUOTATION_NOT_AVAILABLE',409);
     await db.query('UPDATE intel_live.configurations SET version=$2 WHERE configuration_id=$1',[id,updated]);
    }
    rows.push({id,action:autoFollow?'tax_resume':action,previousVersion,result:{id,version:updated,...(autoFollow?{autoFollow:true}:{}),...(kind==='quotations'?{published:action==='publish'}:{})}});
   }
   if(batchLocalErp)await db.query(`INSERT INTO intel_live.intel_cost_overrides(goodsid,document,version)
    SELECT r.goodsid,r.document,r.version FROM jsonb_to_recordset($1::jsonb) AS r(goodsid text,document jsonb,version bigint)
    ON CONFLICT(goodsid) DO UPDATE SET document=excluded.document,version=excluded.version`,[JSON.stringify(erpOverrides)]);
   if(priceChanges.size)await this.recordPriceHistory(db,shop,op,priceChanges,entries.every(row=>row.action==='erp_snapshot')?'ERP 库存与成本同步':entries.every(row=>['tax_file','tax_resume'].includes(row.action))?'含税成本表更新':'成本价维护');
   return rows;
  },{batchAudit:batchLocalErp});
 }
}
