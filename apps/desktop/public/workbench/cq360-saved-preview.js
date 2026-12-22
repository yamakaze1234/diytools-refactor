import {NasApiError,nasOperationsCapability,nasShopIds,nasWorkbenchCapability} from './nas-api-client.js';
import {generateCompanyShipmentSku,shipmentDocumentIssue,sourceLookup,validCode} from './cq360-sku-detail.js';
import {isLegacyTemplateConfig} from './template-library.js';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const key=value=>typeof value==='string'&&value.length>0;
const version=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
const empty=value=>value==null||typeof value==='string'&&!value.trim();
const ignored=row=>isLegacyTemplateConfig(row)||row.productDraft===true||row.emptyLinkDraft===true;
const issue=(message,location='保存依据')=>({location,message,blocking:true});
const fail=(code,status)=>{throw new NasApiError(code,status);};
const stamp=value=>JSON.stringify(value,(_,entry)=>object(entry)
 ?Object.fromEntries(Object.keys(entry).sort().map(id=>[id,entry[id]])):entry);

// 按部署、工作区、店铺和完整 SPU 共享本机回执。只存摘要，不存明文商品或登录信息。
export async function shipmentReceipt(namespace,product,storage){
 const id=product.SPU编码;
 if(!id||!namespace)return null;
 try{
  storage??=globalThis.localStorage;
  if(!storage||!globalThis.crypto?.subtle)return null;
  const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
   new TextEncoder().encode(stamp(value)))),n=>n.toString(16).padStart(2,'0')).join('');
  const key='diy-shipment-v1:'+await hash([namespace,product.店铺名称,id]);
  const signature=await hash(product);
  const previous=storage.getItem(key);
  if(previous===signature)return {skipped:id};
  // 先废弃旧确认，防止提交结果未知后改回旧内容被错误跳过。
  if(previous!==null)storage.removeItem(key);
  return {changed:previous!==null,confirm(result){
   if(result?.verified===id&&!result.pilot){
    try{storage.setItem(key,signature);}catch{/* 空间不足时下次正常查重。 */}
   }
  }};
 }catch{return null;}
}

function actorBasis(me){
 if(!key(me?.uid)||!key(me.workspace_id)||!key(me.deployment_id))fail('INVALID_API_RESPONSE',502);
 return [me.deployment_id,me.workspace_id,me.uid,me.sample_scope??null];
}
function permissionBasis(me,shop){
 const capability=nasWorkbenchCapability(me,shop);
 return capability?[me.shops.filter(row=>row?.shop_id===shop).map(row=>row.role).sort(),capability]:null;
}
function memberBasis(me){
 return stamp([actorBasis(me),...nasShopIds.map(shop=>permissionBasis(me,shop))]);
}
function scope(me,shop){
 const actor=actorBasis(me),permission=permissionBasis(me,shop);
 if(!permission)fail('FORBIDDEN',403);
 return stamp([actor,permission]);
}
function indexBasis(head,shop){
 if(!key(head?.revision)||!Array.isArray(head.summaries)||
    head.summaries.some(row=>row?.shopId!==shop||!key(row.id)||!key(row.productId))||
    new Set(head.summaries.map(row=>row.id)).size!==head.summaries.length)
  fail('CQ360_INDEX_INCOMPLETE',409);
 return stamp([head.revision,head.summaries.map(row=>[row.id,row.productId,row.spu,row.skuId,row.nasVersion,ignored(row)])]);
}
function catalogBasis(catalog,shop){
 const settings=catalog?.shopSettings?.[shop];
 if(catalog?.shops?.length!==1||catalog.shops[0]?.id!==shop||!object(settings)||
    !Object.hasOwn(catalog,'settingsVersion')||catalog.settingsVersion!==null&&!version(catalog.settingsVersion)||
    !object(catalog.sourceVersions)||!object(catalog.sourceArchives)||
    !Array.isArray(catalog.sourceCatalog)||
    catalog.sourceCatalog.some(row=>!key(row?.sourceId)||!Object.hasOwn(catalog.sourceVersions,row.sourceId)||
      !version(catalog.sourceVersions[row.sourceId])||catalog.sourceArchives[row.sourceId]===true)||
    new Set(catalog.sourceCatalog.map(row=>row.sourceId)).size!==catalog.sourceCatalog.length)
  fail('CQ360_CATALOG_INCOMPLETE',409);
 const {addonPacks,...shipmentSettings}=settings;
 return stamp([catalog.settingsVersion,shipmentSettings,catalog.sourceCatalog,catalog.sourceVersions,catalog.sourceArchives]);
}
function savedIssue(detail,row,shop,catalog){
 const doc=detail?.document;
 if(!object(doc)||detail.archived!==false||doc.id!==row.id||doc.shopId!==shop||doc.productId!==row.productId||
    doc.spu!==row.spu||doc.skuId!==row.skuId)return '保存正文与同店配置 ID、链接或 SPU/SKU 不一致。';
 if(!version(row.nasVersion)||row.nasVersion!==detail.version)return '保存版本与批次索引不一致。';
 if(ignored(doc)!==ignored(row))return '保存正文与索引的模板或草稿状态不一致。';
 const invalidDocument=shipmentDocumentIssue(doc);
 if(invalidDocument)return invalidDocument;
 const observed=detail.dependencies?.sources,archives=detail.source_archives;
 if(!object(observed)||!object(archives))return '该配置的来源版本或归档状态缺失。';
 // 详情还可能返回加购依赖，此处只校验实际与展示行引用的同版来源。
 const refs=new Set([...doc.parts,...doc.actualParts].map(part=>part.sourceId).filter(Boolean));
 if([...refs].some(id=>!Object.hasOwn(observed,id)||!Object.hasOwn(archives,id)||!version(observed[id])||
    observed[id]!==catalog.sourceVersions[id]||archives[id]!==Boolean(catalog.sourceArchives[id])))
  return '该配置的输出源缺失，或来源版本与本店目录不一致。';
 return null;
}

function groupIndex(head){
 const byProduct=new Map(),bySpu=new Map();
 for(const row of head.summaries){
  if(!byProduct.has(row.productId))byProduct.set(row.productId,[]);
  byProduct.get(row.productId).push(row);
  if(!empty(row.spu)){
   if(!bySpu.has(row.spu))bySpu.set(row.spu,new Set());
   bySpu.get(row.spu).add(row.productId);
  }
 }
 return {byProduct,bySpu};
}
function select({byProduct,bySpu},productId){
 const rows=byProduct.get(productId)??[];
 const bound=rows.filter(row=>!ignored(row)&&!empty(row.spu)&&!empty(row.skuId));
 const links=rows.filter(row=>!ignored(row)&&!empty(row.spu));
 const spus=new Set(links.map(row=>row.spu)),[spu]=spus;
 const warnings=[];
 if(!rows.length)warnings.push({...issue('找不到本店已保存链接。'),code:'LINK_NOT_FOUND'});
 if(spus.size>1||links.some(row=>!validCode(row.spu)))
  warnings.push({...issue('同链接的 SPU 绑定不一致或无效。'),code:'SPU_BINDING_INVALID'});
 if(links.some(row=>bySpu.get(row.spu).size>1))
  warnings.push({...issue('本店有多条链接使用同一 SPU。'),code:'DUPLICATE_SPU'});
 const occupied=rows.filter(row=>row.spu===spu&&!empty(row.skuId));
 const counts=new Map();
 for(const row of occupied)counts.set(row.skuId,(counts.get(row.skuId)??0)+1);
 if(occupied.some(row=>counts.get(row.skuId)>1))
  warnings.push({...issue('同一 SPU 的已保存 SKU 绑定重复。'),code:'DUPLICATE_SKU'});
 if(bound.length>500)warnings.push(issue('整条 SPU 超过 500 个已绑定 SKU，无法完整预览。'));
 return {spu:validCode(spu)&&spus.size===1?spu:null,knownSpus:[...spus].filter(validCode),rows,bound,warnings};
}

async function readSku(client,row,shop,catalog,lookup,signal,lookupName){
 const meta={id:row.id,sku:row.skuId,version:row.nasVersion};
 if(!validCode(row.skuId))return {...meta,issues:[issue('已保存的 SKU 编码无效。','绑定')]};
 if(!version(row.nasVersion))return {...meta,issues:[issue('索引缺少可核对的配置保存版本。')]};
 try{
  const detail=await client.detail(row.id,{signal});
  const mismatch=savedIssue(detail,row,shop,catalog);
  if(mismatch)return {...meta,issues:[issue(mismatch)]};
  let {value,issues}=generateCompanyShipmentSku(detail.document,lookup);
  if(!value&&lookupName){
   for(const item of issues){
    if(item.code!=='ERP_NAME_MISSING'||item.reason==='conflict'||!validCode(item.goodsId))continue;
    const name=await lookupName(shop,item.goodsId);
    if(key(name)&&name.trim())lookup.inventoryNames.set(item.goodsId,{status:'verified',name});
   }
   ({value,issues}=generateCompanyShipmentSku(detail.document,lookup));
  }
  return {...meta,issues,value,...(lookupName?{product:detail.document.product}:{})};
 }catch(error){
  if(error.status===404)return {...meta,issues:[issue('读取时未找到该版本的完整配置。')]};
  throw error;
 }
}

async function verifiedShop(shop,read){
 try{return await read();}
 catch(error){
  if(error instanceof NasApiError)error.details={...error.details,shop};
  throw error;
 }
}

async function readBasis(client,shop,signal){
 signal?.throwIfAborted();
 const [head,catalog]=await Promise.all([client.workspaceIndex({signal}),client.workspaceCatalog({signal})]);
 const initialIndex=indexBasis(head,shop),initialCatalog=catalogBasis(catalog,shop);
 const lookup=sourceLookup(catalog.sourceCatalog.map(row=>({...row,shopId:shop})),shop);
 return {client,shop,head,catalog,initialIndex,initialCatalog,lookup,index:groupIndex(head)};
}

async function verifyBasis({client,shop,initialIndex,initialCatalog},signal){
 signal?.throwIfAborted();
 const [lastHead,lastCatalog]=await Promise.all([client.workspaceIndex({signal}),client.workspaceCatalog({signal})]);
 if(initialIndex!==indexBasis(lastHead,shop)||initialCatalog!==catalogBasis(lastCatalog,shop))
  throw new NasApiError('CQ360_SNAPSHOT_CHANGED',409,{shop});
}

async function checkProduct({client,shop,head,catalog,lookup,index},productId,signal,{summaryOnly=false,lookupName}={}){
 const selection=select(index,productId);
 const {spu,rows,bound,warnings}=selection;
 const skus=[];
 if(!warnings.length)for(let start=0;start<bound.length;start+=6){
  signal?.throwIfAborted();
  const batch=await Promise.all(bound.slice(start,start+6).map(row=>readSku(client,row,shop,catalog,lookup,signal,lookupName)));
  skus.push(...(summaryOnly?batch.map(({value,issues})=>({valid:!!value,issues:issues.filter(item=>item.blocking)})):batch));
 }
 const blocked=warnings.length>0||skus.some(row=>summaryOnly?!row.valid:!row.value);
 const status=blocked?'blocked':skus.length?'ready':'skipped';
 const basic={productId,status,warnings,skus};
 if(summaryOnly)return {selection,preview:basic};
 return {shop,productId,spu,scope:'actual-shipment',revision:head.revision,settingsVersion:catalog.settingsVersion,status,warnings,
  skus:blocked?skus.map(({value,...row})=>row):skus,
  skipped:rows.filter(row=>!bound.includes(row)).map(row=>({
   id:row.id,sku:row.skuId??null,reason:ignored(row)?'草稿、模板或占位配置':'未绑定 SPU 或 SKU'
  }))};
}

// 单链接和三店审计共用版本、来源及身份校验，原有操作入口保持独立。
export async function readSavedSkuPreview(client,{shop,productId,signal}){
 if(!key(productId))fail('INVALID_IDENTIFIER',400);
 const actor=scope(await client.me({signal}),shop);
 const basis=await readBasis(client,shop,signal);
 const result=await checkProduct(basis,productId,signal);
 await verifyBasis(basis,signal);
 if(actor!==scope(await client.me({signal}),shop))fail('MEMBER_CHANGED',403);
 signal?.throwIfAborted();
 return result;
}

// 商家结果只保留覆盖与失败定位，不累积数千条出货明细。
function shopSummary(result,products){
 const pairs=new Map(),spus=new Map(),reasons=new Map(),unidentified=[];
 let eligible=0,skipped=0,skippedLinks=0;
 const reasonFor=item=>{
  const code=item.code??item.message;
  if(!reasons.has(code))reasons.set(code,{code,message:item.message,spus:new Set(),unidentifiedLinks:0});
  return reasons.get(code);
 };
 for(const {selection,preview} of products){
  const {rows,bound}=selection,{productId,status,warnings,skus}=preview;
  eligible+=bound.length;skipped+=rows.length-bound.length;skippedLinks+=Number(status==='skipped');
  for(const row of bound){
   if(!validCode(row.spu)||!validCode(row.skuId))continue;
   if(!pairs.has(row.spu))pairs.set(row.spu,new Map());
   const sku=pairs.get(row.spu);
   sku.set(row.skuId,(sku.get(row.skuId)??0)+1);
  }
  const blockers=[...warnings,...skus.flatMap(row=>row.issues.filter(item=>item.blocking))];
  const linkReasons=[...new Set(blockers.map(reasonFor))];
  if(!selection.knownSpus.length&&status==='blocked'){
   for(const reason of linkReasons)reason.unidentifiedLinks++;
   unidentified.push({productId,reasonCodes:linkReasons.map(reason=>reason.code)});
  }
  for(const spu of selection.knownSpus){
   if(!spus.has(spu))spus.set(spu,{spu,status:'skipped',links:new Set(),reasons:new Set()});
   const entry=spus.get(spu);
   entry.links.add(productId);
   if(status==='blocked'||entry.status==='skipped')entry.status=status;
   for(const reason of linkReasons){entry.reasons.add(reason.code);reason.spus.add(spu);}
  }
 }
 const statuses={ready:0,blocked:0,skipped:0},skuCounts={ready:0,blocked:0,skipped:0},blocked=[];
 let uniquePairs=0,duplicateOccurrences=0;
 for(const [spu,record] of spus){
  const sku=pairs.get(spu);
  const count=sku?.size??0;
  uniquePairs+=count;
  duplicateOccurrences+=sku?Array.from(sku.values()).reduce((n,value)=>n+value-1,0):0;
  statuses[record.status]++;
  skuCounts[record.status]+=count;
  if(record.status==='blocked')
   blocked.push({spu,productIds:[...record.links],reasonCodes:[...record.reasons]});
 }
 return {shop:result.shop,status:'checked',revision:result.head.revision,settingsVersion:result.catalog.settingsVersion,
  coverage:{links:products.length,configurations:result.head.summaries.length,candidateConfigurations:eligible,
   uniqueSpus:spus.size,uniqueSpuSkuPairs:uniquePairs,duplicateSkuOccurrences:duplicateOccurrences,skippedConfigurations:skipped,skippedLinks},
  results:{readySpus:statuses.ready,blockedSpus:statuses.blocked,skippedSpus:statuses.skipped,
   readySkuPairs:skuCounts.ready,blockedSkuPairs:skuCounts.blocked,unidentifiedBlockedLinks:unidentified.length},
  reasons:Array.from(reasons.values(),({code,message,spus,unidentifiedLinks})=>({code,message,affectedSpus:spus.size,unidentifiedLinks})),
  blocked,unidentified};
}

// 各店先取一次基线，串行审计店铺。全店首尾复核通过后才交结果。
export async function readSavedSkuAudit({me,clientForShop},{signal,onProgress}={}){
 const first=await me({signal}),before=memberBasis(first),scopes=new Map(),results=new Map();
 const exportable=new Set();
 for(const shop of nasShopIds){
  const permission=nasWorkbenchCapability(first,shop);
  if(!permission){results.set(shop,{shop,status:'forbidden',reason:'当前账号无本店工作区读取权限。'});continue;}
  if(permission.export_allowed===true||permission.export_allowed===undefined&&nasOperationsCapability(first,shop))exportable.add(shop);
  const client=clientForShop(shop);
  scopes.set(shop,await verifiedShop(shop,()=>readBasis(client,shop,signal)));
 }
 for(const [shop,basis] of scopes){
  const products=[];
  for(const productId of basis.index.byProduct.keys()){
   signal?.throwIfAborted();
   const checked=await verifiedShop(shop,()=>checkProduct(basis,productId,signal,{summaryOnly:true}));
   products.push(checked);
   onProgress?.({shop,completed:products.length,total:basis.index.byProduct.size});
  }
  results.set(shop,shopSummary(basis,products));
 }
 for(const [shop,basis] of scopes)await verifiedShop(shop,()=>verifyBasis(basis,signal));
 if(before!==memberBasis(await me({signal})))fail('MEMBER_CHANGED',403);
 signal?.throwIfAborted();
 return {format:'diy-saved-sku-audit-v1',scope:'actual-shipment',
  shops:nasShopIds.map(shop=>({...results.get(shop),exportAllowed:exportable.has(shop)}))};
}


// 同步只使用已保存正文。缺少原名时按本店货号精确查一次，不把缺项替换成展示文案。
const companyStores={intel:'DY-英特尔官方旗舰店',gigabyte:'DY-技嘉旗舰店',jonsbo:'DY-乔思伯官旗'};
// 同一次写表或销售预约共用出货目录。只保留在本次调用链，不能跨店、跨人或跨批复用。
const shipmentBatches=new WeakMap();
// 两个入口共用三路调度。遇错立即停止取新商品，等所有在途回读完成再交还窗口。
const stoppedBatches=new WeakSet();
export async function runShipmentBatch(items,cache,run){
 let next=0;
 const errors=[];
 async function worker(){
  while(next<items.length&&!errors.length){
   const index=next++;
   try{await run(items[index],index);}
   catch(error){stoppedBatches.add(cache);errors.push(error?.message||String(error));}
  }
 }
 await Promise.all(Array.from({length:Math.min(items.length,3)},worker));
 if(errors.length)throw Error(errors.join('；')+' 未开始 '+(items.length-next)+' 件。');
}
// 首次或无记录时批量只读核对，一致项不再走单件提交。变动项保留写前复核与写后回读。
export async function compareShipmentGroup(group,invoke){
 const result=new Map(),unknown=[];
 for(const item of group){
  if(item.local?.skipped)result.set(item.key,item.local);
  else if(!item.local?.changed)unknown.push(item);
 }
 if(!unknown.length)return result;
 const ids=unknown.map(x=>x.product.SPU编码);
 const {verifiedIds}=await invoke({compare:unknown.map(x=>x.product)});
 if(!Array.isArray(verifiedIds)||verifiedIds.some(id=>!ids.includes(id))||new Set(verifiedIds).size!==verifiedIds.length)
  throw Error('公司商品批量核对结果不完整');
 for(const {key,product,local} of unknown){
  if(!verifiedIds.includes(product.SPU编码))continue;
  const receipt={verified:product.SPU编码};
  local?.confirm(receipt);result.set(key,receipt);
 }
 return result;
}
export function checkShipmentBatch(cache){
 if(stoppedBatches.has(cache))throw Error('同批其他商品异常，已暂停提交');
}
export async function prepareCompanyShipment(client,options){
 const {batch}=options;
 checkShipmentBatch(batch);
 try{return await prepareOne(client,options);}
 catch(error){if(batch)shipmentBatches.delete(batch);throw error;}
}
async function prepareOne(client,{shop,productId,members,lookupName,signal,batch,owner,savedDetails,deferBasisCheck}){
 const fast=batch&&owner&&typeof client.workspaceRevision==='function';
 let prior=fast&&shipmentBatches.get(batch);
 if(prior&&(prior.shop!==shop||prior.owner!==owner))fail('MEMBER_CHANGED',403);
 // 第一件发起后立即共享同一读取任务，防止三路分别拉整店或覆盖不同版本。
 if(!prior){
  const pending=(async()=>{
   const actor=scope(await client.me({signal}),shop);
   return {actor,basis:await readBasis(client,shop,signal)};
  })();
  prior={shop,owner,pending};
  if(fast)shipmentBatches.set(batch,prior);
 }
 const {actor,basis}=await prior.pending;
 const selection=select(basis.index,productId);
 const versions=new Map(members.map(m=>[m.id,String(m.version)]));
 if(!selection.rows.length||selection.rows.length!==members.length||versions.size!==members.length||
    selection.rows.some(r=>r.nasVersion!==versions.get(r.id)))fail('VERSION_CONFLICT',409);
 // 只使用同次维护表读取的已保存原文。依赖、版本或归档不符时重新向 NAS 读取。
 const reader=savedDetails?{...client,detail:(id,options)=>{
  const cached=savedDetails.get(id),row=selection.bound.find(item=>item.id===id);
  return cached&&row&&!savedIssue(cached,row,shop,basis.catalog)?cached:client.detail(id,options);
 }}:client;
 const preview=await checkProduct({...basis,client:reader},productId,signal,{lookupName});
 const names=new Set(preview.skus.map(r=>r.product));
 const [name]=names;

 // 同组只读准备共用快照，组尾统一复核；实际提交仍必须逐件核验。
 const product=preview.status==='ready'&&names.size===1&&key(name)&&name.trim()&&companyStores[shop]?
  {店铺名称:companyStores[shop],SPU编码:preview.spu,SPU名称:name,
   SKU信息:Object.fromEntries(preview.skus.map(row=>[row.sku,row.value]))}:null;
 if(fast&&product&&deferBasisCheck)return product;
 if(fast){
  // 版本摘要覆盖全店配置 ID 和保存版本。来源可独立修改，仍逐件核对目录及权限。
  signal?.throwIfAborted();
  const [latest,catalog,me]=await Promise.all([client.workspaceRevision(),client.workspaceCatalog({signal}),client.me({signal})]);
  if(actor!==scope(me,shop))fail('MEMBER_CHANGED',403);
  if(latest.revision!==basis.head.revision||catalogBasis(catalog,shop)!==basis.initialCatalog)
   throw new NasApiError('CQ360_SNAPSHOT_CHANGED',409,{shop});
 }else{
  await verifyBasis(basis,signal);
  if(actor!==scope(await client.me({signal}),shop))fail('MEMBER_CHANGED',403);
 }
 if(preview.status!=='ready'){
  const reason=preview.warnings[0]??preview.skus.flatMap(s=>s.issues).find(i=>i.blocking);
  throw Error((preview.spu||productId)+' '+(reason?.message||'没有可同步的已绑定配置'));
 }
 if(names.size!==1||!key(name)||!name.trim()||!companyStores[shop])throw Error('请核对已保存的商品名称与店铺。');
 checkShipmentBatch(batch);
 return product;
}
