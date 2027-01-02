import {isLegacyTemplateConfig} from './template-library.js';
import {suggestedName} from './legacy-names.js';
import {configurationHardwareSummary} from './configuration-summary.js';

// 只比较字符串。不得把工作台内部链接键或配置序号当成平台编号。
const digits=s=>typeof s==='string'&&/^\d{1,40}$/.test(s);
const requireValue=(ok,message)=>{if(!ok)throw Error(message);};
const versionOf=c=>c.version?.trim()||'未分版';
// URL 统一归一化协议和域名。买家页无绑定依据，编辑页的非法参数则必须拦截。
export function editorLink(value){
 const ignored={id:'',conflict:false};
 if(typeof value!=='string')return ignored;
 let u;
 try{u=new URL(value.trim());}catch{return ignored;}
 if(u.protocol!=='https:'||u.hostname!=='fxg.jinritemai.com'||!/^\/ffa\/g\/create\/?$/.test(u.pathname))return ignored;
 const ids=u.searchParams.getAll('product_id');
 if(!ids.length)return ignored;
 if(u.username||u.password||u.port||u.host!=='fxg.jinritemai.com'||ids.length!==1||!digits(ids[0]))return {id:'',conflict:true};
 return {id:ids[0],conflict:false};
}
export function externalId(value){
 const text=typeof value==='string'?value.trim():'';
 return digits(text)?text:editorLink(text).id;
}
// 仅导航可回退到实际 SPU。上市时间和主备身份仍以采集结果独立校验。
export function targetId(p,saved=p.record){
 return [saved?.productId,p.relation?.productId,p.doudianProductId,p.spu].find(digits)||'';
}
// 定位只记录配置身份与图位。抖店规格图按有效详情图顺序填入，采集的 SKU 数据独立留存。
export function bindingConfigs(p){
 return p.configs.map(({id})=>({id}));
}
const recordText=v=>typeof v==='string'?v.trim():Number.isSafeInteger(v)?String(v):'';
/** 换图比对专用素材键：与 cleanUrl/ImageKeyCs 严格同口径（仅 https、无凭据端口、去 query/hash），同域把 p*-aio.ecombdimg.com 统一归一为 ecombdimg.com。 */
export function replaceImageKey(url){
 let s=recordText(url);
 if(!s)return '';
 if(s.startsWith('//'))s='https:'+s;
 if(!/^https:\/\//i.test(s))return '';
 try{
  const u=new URL(s);
  if(u.protocol!=='https:'||u.username||u.password||u.port||u.pathname==='/')return '';
  const cleaned=u.origin+u.pathname;
  const base=imageKey(cleaned);
  if(!base)return '';
  const bu=new URL(base);
  const host=bu.hostname.toLowerCase();
  if(/^p\d+-aio\.ecombdimg\.com$/i.test(host)&&bu.pathname.startsWith('/ecom-shop-material/')){
   return 'https://ecombdimg.com'+bu.pathname;
  }
  return base;
 }catch{return '';}
}

/** 稳定 JSON 摘要，用于三节点冻结与 CAS 版本比对，避免键顺序差异引起误报。 */
export function stableDigest(value){
 const encode=v=>{
  if(v===null||typeof v!=='object')return JSON.stringify(v);
  if(Array.isArray(v))return '['+v.map(encode).join(',')+']';
  const keys=Object.keys(v).sort();
  return '{'+keys.map(k=>JSON.stringify(k)+':'+encode(v[k])).join(',')+'}';
 };
 return encode(value);
}

/** 复合定位记录版本指纹（覆盖时间戳与全部结构内容，解决真实记录缺少 version/updatedAt 导致 CAS 恒 'v0' 绕过的问题）。 */
export function computeRecordVersion(record){
 if(!record||typeof record!=='object')return '';
 return stableDigest({
  version:recordText(record.version),
  confirmedAt:recordText(record.confirmedAt),
  updatedAt:recordText(record.updatedAt),
  doudianProductId:recordText(record.doudianProductId||record.productId),
  start:record.start??null,
  counts:Array.isArray(record.counts)?record.counts:null,
  ...(Array.isArray(record.layoutBands)&&record.layoutBands.length?{layoutBands:record.layoutBands}:{}),
  skippedConfigIds:Array.isArray(record.skippedConfigIds)?[...record.skippedConfigIds]:[],
  ...(Array.isArray(record.manualBindings)&&record.manualBindings.length?{manualBindings:record.manualBindings}:{}),
  detailKeys:Array.isArray(record.detail)?record.detail.map(x=>x?.url?replaceImageKey(x.url):''):[]
 });
}

// 定位选区和逐张归属由同一几何计算，不能拆开拼接两个并发选区。
const relocateBindingFields=['start','counts','layoutBands','skippedConfigIds','manualBindings','bindingConfigs','mappedConfigs','detail','loaded','pending'];
const relocateSkuFields=['skus','specs','shared','skuImagesEnabled','skuImageSwitchConflict'];
const relocateIdentityFields=['shopId','workbenchProductId','productId','doudianProductId','shop','spu','actualSpu','linkedOriginalSpu'];
export function mergeRelocationChanges(base,draft,current){
 const same=(a,b)=>stableDigest(a)===stableDigest(b);
 const pick=(obj,keys)=>keys.map(k=>obj[k]??null);
 if(!base||!draft||!current||!same(pick(base,relocateIdentityFields),pick(current,relocateIdentityFields))){
  throw Error('商品身份或原定位已变化，请重新核对');
 }
 const meta=new Set(['nasVersion','version','updatedByName','updatedAt','confirmedAt','previousSnapshot','reviewedDifferences']);
 const grouped=new Set([...relocateBindingFields,...relocateSkuFields,...relocateIdentityFields]);
 const merges=[relocateBindingFields,relocateSkuFields,
  ...[...new Set([...Object.keys(base),...Object.keys(draft),...Object.keys(current)])]
   .filter(k=>!meta.has(k)&&!grouped.has(k)).map(k=>[k])];
 const out={...current};
 for(const keys of merges){
  const b=pick(base,keys),d=pick(draft,keys),c=pick(current,keys);
  if(same(b,d))continue;
  if(!same(b,c)&&!same(d,c)){
   throw Error(keys===relocateBindingFields?'详情图或图位已被并发修改，请重新核对该链接':
    keys===relocateSkuFields?'规格图已被并发修改，请重新核对该链接':`定位字段 ${keys[0]} 已被并发修改，请重新核对该链接`);
  }
  for(const k of keys){
   if(Object.hasOwn(draft,k))out[k]=draft[k];
   else delete out[k];
  }
 }
 out.confirmedAt=draft.confirmedAt;
 out.reviewedDifferences=true;
 out.version=draft.version;
 out.updatedAt=draft.updatedAt;
 return out;
}

// 早期定位将归属单独放在 mappedConfigs，图位本身可能只存角色和编号。
// 只合并同一记录、同一位置的明确证据。未证实、重复或冲突时原样退回，由原校验阻断整行。
export function restoreSlotOwners(record,link=null){
 const rows=record?.detail;
 const slot=r=>r?.role==='v1'||r?.role==='v2';
 if(!Array.isArray(rows)||!rows.some(r=>slot(r)&&!r.configId))return record;
 const mapped=record.mappedConfigs??[],manual=record.manualBindings??[],skips=record.skippedConfigIds??[];
 if(!Array.isArray(mapped)||!Array.isArray(manual)||!Array.isArray(skips)||record.associationConflict||
    record.doudianProductId&&record.productId!==record.doudianProductId)return record;
 const owners=new Map(),positions=new Map(),keys=new Set(),skipped=new Set(skips);
 const bind=(pos,id)=>{
  const r=rows[pos-1];
  if(!Number.isSafeInteger(pos)||!slot(r)||r.protected||r.pending||r.conflict||
     (r.manualBinding&&r.manualBinding!=='config')||typeof id!=='string'||!id.trim()||skipped.has(id)||
     (owners.has(pos)&&owners.get(pos)!==id)||(positions.has(id)&&positions.get(id)!==pos))return false;
  owners.set(pos,id);
  positions.set(id,pos);
  return true;
 };
 for(const [i,row] of rows.entries()){
  const key=replaceImageKey(row?.url);
  if(!key||row.position!==i+1||row.configId&&!bind(i+1,row.configId))return record;
  if(slot(row)){
   if(keys.has(key))return record;
   keys.add(key);
  }
 }
 const seen=new Set();
 for(const m of mapped){
  if(!m||seen.has(m.position)||!bind(m.position,m.id))return record;
  const row=rows[m.position-1];
  if(m.number!=null&&m.number!==row.number||m.role&&m.role!==row.role)return record;
  seen.add(m.position);
 }
 const byPosition=new Map();
 for(const m of manual){
  const row=rows[m?.position-1];
  if(!row||byPosition.has(m.position)||row.manualBinding!==m.mode||
     (m.mode==='config'?!bind(m.position,m.configId):slot(row)))return record;
  byPosition.set(m.position,m);
 }
 // 冻结图位只可用于同版本、同店同链且整套素材完全一致的原任务。配置列表及当前排序都不是图位证据。
 const b=link?.frozenBasis;
 if(b&&link.recordVersion===computeRecordVersion(record)&&b.recordVersion===link.recordVersion&&
    link.frozenDigest===stableDigest(b)&&b.shopId===record.shopId&&b.workbenchProductId===record.workbenchProductId&&
    b.doudianProductId===record.productId&&link.doudianProductId===b.doudianProductId&&
    b.shopId===link.shopId&&b.workbenchProductId===link.workbenchProductId&&
    Array.isArray(b.bindingOwners)&&b.bindingOwners.length===rows.length&&b.recordDetailKeys?.length===rows.length&&
    rows.every((r,i)=>replaceImageKey(r.url)===b.recordDetailKeys[i])){
  for(const [i,id] of b.bindingOwners.entries())if(id!=null&&!bind(i+1,id))return record;
 }
 // 无手绑的完整历史配置名单仅剩一项、有效图位也仅剩一张时，可按排除法唯一还原。多缺一律不推断。
 const missing=rows.filter(r=>slot(r)&&!owners.has(r.position));
 if(missing.length===1&&!manual.length&&Array.isArray(record.bindingConfigs)){
  const ids=record.bindingConfigs.map(c=>c?.id);
  const left=ids.filter(id=>!positions.has(id)&&!skipped.has(id));
  if(ids.length===new Set(ids).size&&ids.length===owners.size+skipped.size+1&&left.length===1&&
     [...positions.keys(),...skipped].every(id=>ids.includes(id)))bind(missing[0].position,left[0]);
 }
 if(rows.some(r=>slot(r)&&(!owners.has(r.position)||r.manualBinding==='config'&&!byPosition.has(r.position))))return record;
 return {...record,detail:rows.map(r=>slot(r)&&!r.configId?{...r,configId:owners.get(r.position)}:r)};
}

export function bindingDiff(p,saved,next=null){
 saved=restoreSlotOwners(saved);
 const issues=[],added=[],removed=[],positions=[];
 if(!saved)return {issues,added,removed,positions};
 const old=saved.bindingConfigs??saved.mappedConfigs??[];
 const prior=new Set(old.map(c=>c.id));
 const current=new Map(p.configs.map(c=>[c.id,c]));
 const skipped=new Set(saved.skippedConfigIds||[]);
 const previousIds=new Set([...prior.keys(),...skipped,...saved.detail.map(x=>x.configId).filter(Boolean)]);
 if(!previousIds.size)issues.push('旧定位缺少配置 ID，请重新核对全部图位');
 if(prior.size!==old.length||current.size!==p.configs.length)issues.push('配置 ID 重复');
 for(const id of previousIds){
  const c=current.get(id);
  if(!c){
   removed.push(id);
   const pos=saved.detail.find(x=>x.configId===id)?.position;
   issues.push('已删除 '+id+(pos?'（原第 '+pos+' 张）':''));
  }
 }
 for(const c of p.configs)if(previousIds.size&&!previousIds.has(c.id)){
  added.push(c.id);
  issues.push('新增 '+(c.name||c.id)+'（'+c.id+'），请手工绑定或跳过');
 }
 // 旧版有些记录仅在详情图上保存了配置 ID；缺少图位身份时仍须核对，不用配置序号填补。
 const owners=saved.detail.filter(r=>r.configId).map(r=>r.configId);
 if(new Set(owners).size!==owners.length)issues.push('同一配置被绑定到多张详情图');
 if(saved.detail.some(r=>['v1','v2'].includes(r.role)&&!r.configId)){
  const mapped=saved.mappedConfigs||[];
  const positions=new Set(mapped.map(c=>c.position));
  issues.push(positions.size!==mapped.length?'旧定位多套争用同一图位，请人工核对':
   '旧定位缺少图位配置 ID，请重新核对');
 }else if(saved.mappedConfigs?.some(c=>{
  const slot=saved.detail[c.position-1];
  return !slot||slot.configId!==c.id||c.number!=null&&slot.number!==c.number||c.role&&c.role!==slot.role;
 }))issues.push('旧定位图位归属与配置映射冲突，请人工核对');
 if(next){
  const len=Math.max(saved.detail.length,next.detail.length);
  for(let i=0;i<len;i++){
   const a=saved.detail[i],b=next.detail[i];
   if(!a?.url||!b?.url||imageKey(a.url)!==imageKey(b.url))positions.push(i+1);
   if((a?.configId||null)!==(b?.configId||null)||!!a?.protected!==!!b?.protected)
    issues.push('第 '+(i+1)+' 张归属 '+(a?.configId||'未绑定')+' → '+(b?.configId||'未绑定'));
  }
  if(positions.length)issues.unshift('素材变化第 '+positions.join('、')+' 张（原 '+saved.detail.length+' 张，现 '+next.detail.length+' 张）');
 }
 return {issues,added,removed,positions};
}
// 按位置比对整个图集，转码等价不算改图，模拟与真实记录互换必须确认。
export function detailChanged(saved,m){
 return !!saved&&(!!saved.simulated!==!!m.simulated||saved.detail.length!==m.detail.length||
  m.detail.some((row,i)=>!row.url||!saved.detail[i].url||imageKey(row.url)!==imageKey(saved.detail[i].url)));
}
function canonicalManualBindingsKey(list){
 if(!Array.isArray(list)||!list.length)return '[]';
 return JSON.stringify(list.map(b=>({
  position:b?.position??null,
  mode:b?.mode??'',
  configId:b?.mode==='config'?(b?.configId??''):null
 })).sort((a,b)=>(a.position||0)-(b.position||0)));
}
export function requiresReview(p,m,saved,verifiedBridge=false){
 const skipped=m.skippedConfigIds??[],previous=saved?.skippedConfigIds??[];
 const manualBindingsChanged=canonicalManualBindingsKey(m.manualBindings)!==canonicalManualBindingsKey(saved?.manualBindings);
 return (!saved&&!verifiedBridge)||bindingDiff(p,saved,m).issues.length>0||detailChanged(saved,m)||!!m.manual||!!m.differences.length||manualBindingsChanged||
  skipped.length!==previous.length||skipped.some(id=>!previous.includes(id));
}
// 上新回传无预设 ID，绑定选择不得覆盖其他链接的已存身份。
export function ownerOf(rows,item,id){
 // 已有唯一有效占主优先。旧链恢复时残留的 URL 和 SPU 不能冒充有效定位。
 const owners=rows.filter(x=>x.shopId===item.shopId&&id&&[x.record?.productId,x.record?.doudianProductId].includes(id));
 if(owners.length)return owners.find(x=>x!==item);
 return rows.find(x=>x!==item&&x.shopId===item.shopId&&id&&
  [x.record?.productId,x.relation?.productId,x.doudianProductId,x.spu].includes(id));
}
export function products(rows,shop,relations=[]){
 const groups=new Map();
 for(const row of rows){
  // 脚本匹配与人工定位共用模板库的类型判断，未绑定普通链接仍可进入上新定位。
  if(row.shopId!==shop.id||row.deletedAt||row.productDraft||row.emptyLinkDraft||isLegacyTemplateConfig(row))continue;
  const list=groups.get(row.productId)||[];list.push(row);groups.set(row.productId,list);
 }
 return [...groups].map(([key,items])=>{
  const unique=fn=>[...new Set(items.map(fn))];
  const spus=unique(c=>typeof c.spu==='string'?c.spu.trim():'');
  // 只从后台编辑地址提取 ID，买家页与空地址不作为导航目标。
  const links=unique(c=>c.productUrl).map(editorLink);
  const urls=[...new Set(links.map(link=>link.id).filter(Boolean))];
  const ambiguous=links.some(link=>link.conflict);
  const versions=unique(versionOf);
  const versionCounts=versions.map(v=>items.filter(c=>versionOf(c)===v).length);
  const counts=versionCounts.length===1?[versionCounts[0],0]:versionCounts.length===2?[...versionCounts]:[items.length,0];
  const skuIds=items.map(c=>c.skuId);
  // 保留工作台原顺序与完整规格简称（零额外请求，直接复用内存索引的 shortName 与 parts）。
  const configs=items.map((c,idx)=>{
   const name=c.name??'',version=c.version??'';
   const rawShort=typeof c.shortName==='string'?c.shortName.trim():'';
   const hasParts=Array.isArray(c.parts)&&c.parts.length>0;
   let shortName=rawShort,hardwareSummary='';
   if(hasParts){
    try{
     if(!shortName)shortName=suggestedName(c,c.nameFormat||'compact');
     hardwareSummary=configurationHardwareSummary(c);
    }catch{}
   }
   const workspaceOrder=Number.isFinite(Number(c.workspaceOrder))?Number(c.workspaceOrder):idx;
   const normalizedParts=hasParts?c.parts.map(pt=>({slot:pt?.slot??'',name:pt?.name??'',qty:pt?.qty??1,goodsId:pt?.goodsId??''})):undefined;
   return {id:c.id,name,shortName,hardwareSummary,version,workspaceOrder,skuId:c.skuId??'',
    ...(c.price!==undefined?{price:c.price}:{}),
    ...(c.nasVersion!==undefined?{nasVersion:c.nasVersion}:{}),
    ...(normalizedParts?{parts:normalizedParts}:{}),
    suggestedSkip:!c.skuId||/颜值|升级包/.test(name)||/颜值|升级包/.test(shortName)};
  });
  // 主备关系来自本机已核对清单，采集 JSON 不可声明关系。两端内部键与原值均须吻合。
  const relation=relations.find(r=>r.shopId===shop.id&&r.backupKey===key&&digits(r.productId)&&digits(r.originalSpu)&&
   spus.length===1&&spus[0]===r.productId&&r.originalKey!==key&&groups.get(r.originalKey)?.every(c=>c.spu===r.originalSpu));
  return {relation,shop:shop.name,shopId:shop.id,workbenchProductId:key,name:items[0].product,skuIds,versions,versionCounts,counts,configs,
   spu:spus.length===1?spus[0]:'',doudianProductId:urls[0]||'',urlConflict:urls.length>1||ambiguous||!!(relation&&urls.length&&urls[0]!==relation.productId),
   hasProductUrl:items.some(c=>typeof c.productUrl==='string'&&!!c.productUrl.trim()),
   simulatedOnly:items.some(c=>/^(【模拟】|模拟情形)/.test(c.product)),
   basis:items.map(c=>[String(c.id??''),String(c.skuId??'').trim(),String(c.spu??'').trim(),String(c.productUrl??'').trim()])};
 });
}
function checkedSkips(p,ids=[]){
 requireValue(Array.isArray(ids)&&[...ids].every(id=>typeof id==='string'&&id.trim())&&new Set(ids).size===ids.length,
  '跳过配置必须是非空且不重复的配置标识');
 if(!ids.length)return [];
 const known=new Set(p.configs?.map(c=>c.id));
 requireValue(ids.every(id=>known.has(id)),'跳过配置不属于当前商品');
 requireValue(ids.length<known.size,'至少保留一套参与配置');
 const skipped=new Set(ids);
 return [...known].filter(id=>skipped.has(id));
}
export function autoSkippedConfigIds(p){
 // 仅默认跳过明确命名且无 SKU 的升级项，至少保留一套参与定位。
 const ids=p.configs.filter(c=>!c.skuId&&/颜值|升级包/.test((c.name||'')+' '+(c.shortName||''))).map(c=>c.id);
 return ids.length<p.configs.length?ids:[];
}
export function activeConfigs(p,skippedConfigIds){
 const skipped=new Set(checkedSkips(p,skippedConfigIds));
 return p.configs.filter(c=>!skipped.has(c.id));
}
export function activeVersionCounts(p,skippedConfigIds){
 const configs=activeConfigs(p,skippedConfigIds);
 // 即使某版全部跳过也保留原来的版本槽位，支持 1/2/3/4+ 个版本。
 return p.versions.map(v=>configs.filter(c=>versionOf(c)===v).length);
}
/**
 * 严格按工作台原顺序计算连续同版本段（Run-Length），绝不按版本名重排配置顺序。
 */
export function activeVersionRuns(p,skippedConfigIds=[]){
 const configs=activeConfigs(p,skippedConfigIds);
 const runs=[];
 for(const c of configs){
  const name=versionOf(c);
  if(runs.length&&runs[runs.length-1].name===name){
   runs[runs.length-1].count++;
  }else{
   runs.push({name,count:1});
  }
 }
 return runs;
}
/**
 * 判断连续版本段是否存在非连续穿插（同一版本名出现多段，即连续段数 > 唯一版本数）。
 */
export function hasInterleavedVersionRuns(runs){
 if(!Array.isArray(runs)||runs.length<=1)return false;
 return runs.length>new Set(runs.map(r=>r.name)).size;
}
/**
 * 按「总张数 + 相对首图的间隔图偏移列表」推导规范化纯几何 layoutBands（支持任意多处间隔与连续多张间隔）。
 */
export function layoutBandsFromGapOffsets(totalCount,gapOffsets=[]){
 requireValue(Number.isSafeInteger(totalCount)&&totalCount>0,'配置图张数必须为正整数');
 const gapSet=new Set((Array.isArray(gapOffsets)?gapOffsets:[]).filter(o=>Number.isSafeInteger(o)&&o>0));
 const bands=[];
 let placed=0,curCount=0,curGap=0,offset=0;
 while(placed<totalCount){
  if(offset>0&&gapSet.has(offset)){
   if(curCount>0)curGap++;
  }else{
   if(curGap>0){
    bands.push({count:curCount,gapAfter:curGap});
    curCount=0;curGap=0;
   }
   curCount++;
   placed++;
  }
  offset++;
 }
 if(curCount>0)bands.push({count:curCount,gapAfter:0});
 return normalizeLayoutBands(bands);
}
/**
 * 从纯几何 layoutBands 反推相对首图的间隔图偏移数组（与 layoutBandsFromGapOffsets 互逆）。
 */
export function gapOffsetsFromLayoutBands(bands){
 if(!Array.isArray(bands)||!bands.length)return [];
 const norm=normalizeLayoutBands(bands);
 const offsets=[];
 let cursor=0;
 for(let i=0;i<norm.length;i++){
  cursor+=norm[i].count;
  if(i<norm.length-1){
   for(let g=0;g<norm[i].gapAfter;g++){
    offsets.push(cursor);
    cursor++;
   }
  }
 }
 return offsets;
}
export function activeCounts(p,skippedConfigIds){
 const vCounts=activeVersionCounts(p,skippedConfigIds);
 if(vCounts.length===1)return [vCounts[0],0];
 if(vCounts.length===2)return vCounts;
 return [vCounts.reduce((s,n)=>s+n,0),0];
}
export function isLayoutBandsInput(value){
 return Array.isArray(value)&&value.length>0&&typeof value[0]==='object'&&value[0]!==null;
}
/**
 * 校验并规范化纯几何分段布局（不含版本名称，合并相邻无间隔段，末尾段 gapAfter 归零）。
 */
export function normalizeLayoutBands(bands){
 requireValue(Array.isArray(bands)&&bands.length>0,'分段布局格式无效');
 const out=[];
 for(let i=0;i<bands.length;i++){
  const item=bands[i];
  requireValue(item&&typeof item==='object'&&!Array.isArray(item),'分段布局项格式无效');
  const count=item.count;
  const gapAfter=i===bands.length-1?0:(item.gapAfter??0);
  requireValue(Number.isSafeInteger(count)&&count>0,'每段配置图张数必须为正整数');
  requireValue(Number.isSafeInteger(gapAfter)&&gapAfter>=0,'段间间隔张数必须为非负整数');
  if(out.length&&out[out.length-1].gapAfter===0){
   out[out.length-1].count+=count;
   out[out.length-1].gapAfter=gapAfter;
  }else{
   out.push({count,gapAfter});
  }
 }
 if(out.length)out[out.length-1].gapAfter=0;
 return out;
}
export function bandsTotal(bands){
 return (Array.isArray(bands)?bands:[]).reduce((sum,b)=>sum+(Number.isSafeInteger(b?.count)?b.count:0),0);
}
export function bandsSpan(bands){
 if(!Array.isArray(bands)||!bands.length)return 0;
 return bands.reduce((sum,b,i)=>sum+(Number.isSafeInteger(b?.count)?b.count:0)+(i<bands.length-1&&Number.isSafeInteger(b?.gapAfter)?b.gapAfter:0),0);
}
export function bandsFromCounts(counts){
 checkCounts(counts);
 const [a,b]=counts;
 return b>0?[{count:a,gapAfter:1},{count:b,gapAfter:0}]:[{count:a,gapAfter:0}];
}
export function defaultLayoutBands(p,skippedConfigIds=[],options={}){
 const runs=activeVersionRuns(p,skippedConfigIds);
 if(!runs.length)return [];
 // 最极简默认：新商品默认连续无间隔（gapAfter = 0），有分隔图时直接点击缩略图跳过并自动顺移。
 const gap=Number.isSafeInteger(options?.defaultGap)?options.defaultGap:0;
 return normalizeLayoutBands(runs.map((run,i)=>({count:run.count,gapAfter:i<runs.length-1?gap:0})));
}
/**
 * 从已存记录、预设或旧 2 元 counts 推导规范化纯几何 layoutBands（兼容旧记录与多段多间隔记录）。
 */
export function layoutBandsOf(record){
 if(!record||typeof record!=='object')return [];
 if(Array.isArray(record.layoutBands)&&record.layoutBands.length){
  try{return normalizeLayoutBands(record.layoutBands);}catch{}
 }
 if(Array.isArray(record.detail)&&record.detail.length&&!(record.manualBindings?.length)){
  const detail=record.detail;
  const first=detail.findIndex(r=>r&&(r.role==='v1'||r.role==='v2'));
  const last=detail.findLastIndex(r=>r&&(r.role==='v1'||r.role==='v2'));
  if(first>=0&&last>=first){
   const bands=[];
   let curCount=0,curGap=0;
   for(let i=first;i<=last;i++){
    const role=detail[i]?.role;
    if(role==='v1'||role==='v2'){
     if(curGap>0){
      bands.push({count:curCount,gapAfter:curGap});
      curCount=0;curGap=0;
     }
     curCount++;
    }else if(role==='gap'){
     curGap++;
    }
   }
   if(curCount>0)bands.push({count:curCount,gapAfter:0});
   if(bands.length){
    try{return normalizeLayoutBands(bands);}catch{}
   }
  }
 }
 if(Array.isArray(record.counts)&&record.counts.length===2&&
    Number.isSafeInteger(record.counts[0])&&record.counts[0]>0&&
    Number.isSafeInteger(record.counts[1])&&record.counts[1]>=0){
  return bandsFromCounts(record.counts);
 }
 return [];
}
export function imageUrl(s){
 requireValue(typeof s==='string'&&s.length<=2048&&/^https:\/\//i.test(s),'图片链接为空或不是 HTTPS');
 const u=new URL(s);
 requireValue(u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&u.pathname!=='/'&&
  !/(^|\.)(localhost|local)$|^[\d.]+$|:/i.test(u.hostname),'图片地址无效');
 return u.origin+u.pathname;
}
// 与外部脚本一致，只归并同域同素材的转码后缀，保留不同素材和重复位置。
export function imageKey(url){
 const u=new URL(url);
 if(!/(^|\.)ecombdimg\.com$/.test(u.hostname))return url;
 const path=u.pathname.replace(/^\/obj\/ecom-shop-material\//,'/ecom-shop-material/');
 return path.startsWith('/ecom-shop-material/')?u.origin+path.replace(/~tplv-[^/]+$/,''):url;
}
function checkCounts(counts){
 requireValue(Array.isArray(counts)&&counts.length===2&&[...counts].every(Number.isSafeInteger)&&counts[0]>0&&counts[1]>=0,'版本数量无效');
}
function checkActiveTotal(p,counts,active,layoutBands=null){
 if(layoutBands){
  const bands=normalizeLayoutBands(layoutBands);
  requireValue(bandsTotal(bands)===active.length,'配置图合计与参与配置数量不一致');
  checkCounts(counts);
  requireValue(counts[0]+counts[1]===active.length,'配置图合计与参与配置数量不一致');
  return;
 }
 checkCounts(counts);
 requireValue(counts[0]+counts[1]===active.length,'配置图合计与参与配置数量不一致');
}
export function validatePreset(p,preset){
 requireValue(preset&&typeof preset==='object'&&!Array.isArray(preset)&&
  Object.keys(preset).every(key=>key==='counts'||key==='skippedConfigIds'||key==='layoutBands'),'版本预设格式无效');
 const skippedConfigIds=checkedSkips(p,preset.skippedConfigIds);
 const active=activeConfigs(p,skippedConfigIds);
 if(preset.layoutBands!==undefined){
  const layoutBands=normalizeLayoutBands(preset.layoutBands);
  const counts=preset.counts??[bandsTotal(layoutBands),0];
  checkActiveTotal(p,counts,active,layoutBands);
  return {counts:[bandsTotal(layoutBands),0],layoutBands,skippedConfigIds};
 }
 checkActiveTotal(p,preset.counts,active);
 return {counts:[...preset.counts],skippedConfigIds};
}
export function plan(detail,start,countsOrBands){
 if(isLayoutBandsInput(countsOrBands)){
  const bands=normalizeLayoutBands(countsOrBands);
  const span=bandsSpan(bands);
  requireValue(Number.isSafeInteger(start)&&start>0,'请点选第一张配置图');
  requireValue(start+span-1<=detail.length,'配置图越界，请核对图序与数量');
  // 新版纯几何分段：所有配置图槽位统一标记 role: 'v1'（保存不区分版本），段间留空标记 'gap'。
  const seq=[];
  let num=0;
  for(let bIdx=0;bIdx<bands.length;bIdx++){
   const band=bands[bIdx];
   for(let k=0;k<band.count;k++)seq.push({role:'v1',number:++num});
   if(bIdx<bands.length-1){
    for(let g=0;g<band.gapAfter;g++)seq.push({role:'gap',number:null});
   }
  }
  return detail.map(({url},i)=>{
   const offset=i+1-start;
   const hit=offset>=0&&offset<seq.length?seq[offset]:null;
   return {position:i+1,url,role:hit?hit.role:'original',number:hit?hit.number:null};
  });
 }
 checkCounts(countsOrBands);
 const [a,b]=countsOrBands;
 requireValue(Number.isSafeInteger(start)&&start>0,'请点选第一张配置图');
 requireValue(start+a+b+(b?1:0)-1<=detail.length,'配置图越界，请核对图序与数量');
 return detail.map(({url},i)=>{
  const n=i+1-start,role=n<0?'original':n<a?'v1':!b||n>a+b?'original':n===a?'gap':'v2';
  return {position:i+1,url,role,number:role==='v1'?n+1:role==='v2'?n:null};
 });
}
export function orderedActiveConfigs(p,skippedConfigIds=[]){
 // 严格保持工作台原顺序，绝不按版本名重排（避免穿插版本如「标准版主播推荐」错位）。
 return activeConfigs(p,skippedConfigIds);
}
/**
 * 校验并规范化手工指定绑定列表：禁止越界、禁止指向已跳过/不存在配置、禁止同一配置绑定两张详情图。
 */
export function normalizeManualBindings(p,detailLength,manualBindings,skippedConfigIds=[]){
 if(manualBindings==null)return [];
 requireValue(Array.isArray(manualBindings),'手工绑定列表格式无效');
 if(!manualBindings.length)return [];
 const ordered=orderedActiveConfigs(p,skippedConfigIds);
 const byConfigId=new Map(ordered.map((c,idx)=>[c.id,{config:c,number:idx+1}]));
 const seenPos=new Set();
 const seenConfigId=new Map();
 const normalized=[];
 for(const item of manualBindings){
  requireValue(item&&typeof item==='object'&&!Array.isArray(item),'手工绑定项格式无效');
  const pos=item.position;
  requireValue(Number.isSafeInteger(pos)&&pos>=1&&pos<=detailLength,`手工绑定位置 #${pos} 超出详情图范围（1–${detailLength}）`);
  requireValue(!seenPos.has(pos),`第 #${pos} 张详情图存在重复手工绑定`);
  seenPos.add(pos);
  const mode=item.mode;
  requireValue(mode==='config'||mode==='protect'||mode==='unassigned',`第 #${pos} 张手工绑定类型无效`);
  if(mode==='config'){
   const cid=typeof item.configId==='string'?item.configId.trim():'';
   const hit=byConfigId.get(cid);
   requireValue(!!hit,`第 #${pos} 张手工绑定的配置不存在或已被跳过`);
   requireValue(!seenConfigId.has(cid),`配置「${hit.config.name||('配置 '+hit.number)}」不能同时绑定到第 #${seenConfigId.get(cid)} 张和第 #${pos} 张详情图`);
   seenConfigId.set(cid,pos);
   normalized.push({position:pos,mode:'config',configId:cid,number:hit.number});
  }else{
   normalized.push({position:pos,mode});
  }
 }
 normalized.sort((a,b)=>a.position-b.position);
 return normalized;
}
/**
 * 结合自动顺位与手工绑定生成确定性详情图槽位结果；手工改绑某配置到新位置时自动清除原顺位归属。
 */
export function applyManualBindings(p,detail,start,countsOrBands,skippedConfigIds=[],manualBindings=[]){
 const ordered=orderedActiveConfigs(p,skippedConfigIds);
 const normalized=normalizeManualBindings(p,detail.length,manualBindings,skippedConfigIds);
 if(!normalized.length){
  return {detail:plan(detail,start,countsOrBands),manualBindings:[],mappedConfigs:null};
 }
 // 保存不区分版本：所有已映射配置图槽位统一使用 role: 'v1'。
 const byConfigId=new Map(ordered.map((c,idx)=>[c.id,{config:c,number:idx+1,role:'v1'}]));
 const bindingByPos=new Map(normalized.map(b=>[b.position,b]));
 const manuallyAssignedConfigIds=new Set(normalized.filter(b=>b.mode==='config').map(b=>b.configId));
 let baseSlots=null;
 if(Number.isSafeInteger(start)&&start>0){
  baseSlots=plan(detail,start,countsOrBands);
 }
 const outDetail=detail.map((item,i)=>{
  const position=i+1;
  const url=item.url;
  const mb=bindingByPos.get(position);
  if(mb){
   if(mb.mode==='config'){
    const hit=byConfigId.get(mb.configId);
    return {position,url,role:hit.role,number:hit.number,configId:mb.configId,manualBinding:'config',protected:false};
   }
   if(mb.mode==='protect'){
    return {position,url,role:'protected',number:null,configId:null,manualBinding:'protect',protected:true};
   }
   return {position,url,role:'original',number:null,configId:null,manualBinding:'unassigned',protected:false};
  }
  const base=baseSlots?.[i];
  if(base&&(base.role==='v1'||base.role==='v2')&&base.number!=null){
   const baseCfg=ordered[base.number-1];
   if(!baseCfg||manuallyAssignedConfigIds.has(baseCfg.id)){
    return {position,url,role:'original',number:null,configId:null,manualBinding:null,protected:false};
   }
   return {position,url,role:'v1',number:base.number,configId:baseCfg.id,manualBinding:null,protected:false};
  }
  return {position,url,role:base?.role||'original',number:null,configId:null,manualBinding:null,protected:false};
 });
 // 最终硬不变量：任一 configId 绝不可出现在两个槽位上。
 const finalSeen=new Set();
 const mappedConfigs=[];
 for(const slot of outDetail){
  if(slot.configId){
   requireValue(!finalSeen.has(slot.configId),'存在重复绑定的配置，请核对详情图定位');
   finalSeen.add(slot.configId);
   const hit=byConfigId.get(slot.configId);
   if(hit)mappedConfigs.push({...hit.config,position:slot.position,role:slot.role,number:slot.number});
  }
 }
 return {detail:outDetail,manualBindings:normalized,mappedConfigs};
}
// 同一素材在旧、新图集中各出现一次才保留。相同位置不能消除重复图片的歧义。
function traceBindings(saved,detail,bindings,active){
 const index=rows=>{
  const hits=new Map();
  for(const [i,r] of rows.entries()){
   const key=!r?.pending&&!r?.conflict&&replaceImageKey(r?.url);
   if(!key)continue;
   if(!hits.has(key))hits.set(key,[]);
   hits.get(key).push(i+1);
  }
  return hits;
 };
 const before=index(saved.detail),after=index(detail);
 const matched=[],unmatched=[],used=new Set(),owners=new Set();
 for(const b of bindings){
  const oldPosition=b.position,key=replaceImageKey(saved.detail[oldPosition-1]?.url);
  const hits=after.get(key)||[],position=hits[0];
  const config=b.mode==='config';
  const reason=!key||!hits.length?'未找到原图':
   before.get(key)?.length!==1||hits.length!==1?'命中多个相同图，存在歧义':
   used.has(position)||config&&owners.has(b.configId)?'绑定位置或归属冲突':
   config&&!active.has(b.configId)?'配置已删除或跳过':'';
  if(reason){
   unmatched.push({...b,oldPosition,reason:'原第 '+oldPosition+' 张'+reason});
   continue;
  }
  used.add(position);
  if(config)owners.add(b.configId);
  matched.push({position,oldPosition,mode:b.mode,...(config?{configId:b.configId,number:active.get(b.configId)}:{})});
 }
 return {matched,unmatched};
}
export function retainManualBindings(saved,nextDetail,p,skips=[]){
 if(!saved?.manualBindings?.length||!nextDetail?.length)return {bindings:[],retainedCount:0};
 const active=new Map(activeConfigs(p,skips).map((c,i)=>[c.id,i+1]));
 const {matched}=traceBindings(saved,nextDetail,saved.manualBindings,active);
 const bindings=matched.map(({oldPosition,...b})=>b).sort((a,b)=>a.position-b.position);
 return {bindings,retainedCount:bindings.length};
}
// 翻新后同一编号可能已换配置。新 ID 只能由用户指定图片或明确跳过。
export function rebindRequired(p,saved,next){
 const {added}=bindingDiff(p,saved);
 return added.filter(id=>!next.skippedConfigIds?.includes(id)&&
  !next.manualBindings?.some(b=>b.mode==='config'&&b.configId===id))
  .map(id=>p.configs.find(c=>c.id===id)?.name||id);
}
// 同时追踪普通槽、手绑和保护图。只有原自动段无法表达的新位置才需显式锁定。
export function retainedCaptureBindings(p,saved,detail,skips=[],start=saved?.start){
 saved=restoreSlotOwners(saved);
 if(!saved)return {bindings:[],retainedCount:0,matched:[],unmatched:[]};
 const active=new Map(activeConfigs(p,skips).map((c,i)=>[c.id,i+1]));
 const manual=saved.manualBindings||[],explicit=new Set(manual.map(b=>b.position));
 const ordinary=saved.detail.filter(r=>r.configId&&!explicit.has(r.position))
  .map(r=>({position:r.position,mode:'config',configId:r.configId}));
 const {matched,unmatched}=traceBindings(saved,detail,[...manual,...ordinary],active);
 const diff=bindingDiff(p,saved),shift=start-saved.start;
 const bindings=matched.filter(b=>explicit.has(b.oldPosition)||diff.added.length||diff.removed.length||
  b.position!==b.oldPosition+shift||b.number!==saved.detail[b.oldPosition-1].number)
  .map(({oldPosition,...b})=>b).sort((a,b)=>a.position-b.position);
 return {bindings,retainedCount:bindings.length,matched,unmatched};
}

// 用旧布局重放归属，并逐图核实整个受管跨度。净增减不能用来推算位移。
export function inspectDetailShift(p,saved,capture,skips=[],draft=null){
 const uncertain={pure:false,summary:'图序或归属证据不足，请人工核对',details:[]};
 try{
  // 旧格式允许从有明确图位的映射补回 ID，绝不从配置顺序推断。
  saved=restoreSlotOwners(saved);
  const complete=m=>m?.detail?.length&&m.loaded===m.detail.length&&!m.pending&&!m.conflict&&!m.associationConflict&&
   m.detail.every((r,i)=>r?.position===i+1&&!r.pending&&!r.conflict&&!r.sourceConflict&&
    replaceImageKey(r.url)&&(!Object.hasOwn(r,'key')||replaceImageKey(r.key)===replaceImageKey(r.url)));
  const sameSkips=ids=>stableDigest([...(saved.skippedConfigIds||[])].sort())===stableDigest([...ids].sort());
  if(!complete(saved)||!complete(capture)||!p.shopId||!p.workbenchProductId||
     saved.shopId!==p.shopId||saved.workbenchProductId!==p.workbenchProductId||
     capture.manual||capture.warnings?.some(w=>/占位|图序冲突|视图图序不一致|未加载/.test(w))||
     capture.productId!==saved.productId||capture.detected?.productId!==saved.productId||
     capture.shop!==p.shop||capture.detected.shop!==p.shop||!!capture.simulated!==!!saved.simulated||
     capture.shopId&&capture.shopId!==p.shopId||capture.workbenchProductId&&capture.workbenchProductId!==p.workbenchProductId||
     capture.doudianProductId&&capture.doudianProductId!==saved.productId||
     [saved.actualSpu,capture.actualSpu].some(id=>id&&id!==p.spu)||
     !saved.start||bindingDiff(p,saved).issues.length||
     !sameSkips(skips)||capture.skippedConfigIds&&!sameSkips(capture.skippedConfigIds)||
     draft&&(!sameSkips(draft.skippedConfigIds||[])||draft.productId!==saved.productId||
       draft.shopId!==p.shopId||draft.workbenchProductId!==p.workbenchProductId))return uncertain;
  const active=activeConfigs(p,skips),manual=saved.manualBindings||[];
  const bands=saved.layoutBands?.length?normalizeLayoutBands(saved.layoutBands):bandsFromCounts(saved.counts);
  const oldIds=saved.bindingConfigs?.map(c=>c.id)??[...saved.detail.map(r=>r.configId).filter(Boolean),...skips];
  if(!active.length||bandsTotal(bands)>active.length||!saved.detail.some(r=>r.configId)||
     saved.layoutBands?.at(-1)?.gapAfter||oldIds.length!==p.configs.length||
     !p.configs.every(c=>c.id&&oldIds.includes(c.id)))return uncertain;
  // 禁用历史同位顺序回退，避免按今天的配置顺序错配旧图。
  const replay=validate(p,saved,null,false,true);
  if(replay.associationConflict)return uncertain;
  const expected=applyManualBindings(p,saved.detail,saved.start,bands,skips,manual).detail;
  const signature=r=>stableDigest([r.configId||null,r.number??null,r.role==='v2'?'v1':r.role,!!r.protected,r.manualBinding||null]);
  if(expected.some((r,i)=>signature({...r,configId:r.configId??active[r.number-1]?.id})!==signature(saved.detail[i])))return uncertain;
  const first=Math.min(saved.start,...manual.map(b=>b.position));
  const last=Math.max(saved.start+bandsSpan(bands)-1,...manual.map(b=>b.position));
  const index=rows=>{
   const map=new Map();
   for(const r of rows){
    const k=replaceImageKey(r.url);
    map.set(k,map.has(k)?0:r.position);
   }
   return map;
  };
  const old=index(saved.detail),live=index(capture.detail);
  const draftMatches=(nextStart,nextBindings,nextShift)=>!draft||(
   draft.start===nextStart&&
   stableDigest(layoutBandsOf(draft))===stableDigest(bands)&&
   !draft.associationConflict&&
   canonicalManualBindingsKey(nextBindings)===canonicalManualBindingsKey(draft.manualBindings)&&
   draft.detail.length===capture.detail.length&&
   draft.detail.every((r,i)=>{
    const prior=saved.detail[i-nextShift];
    return replaceImageKey(r.url)===replaceImageKey(capture.detail[i].url)&&
     (prior?signature(prior)===signature(r):!(r.configId||r.protected||r.manualBinding||r.role!=='original'));
   })
  );
  // 零位移非配置原位换新判定：整段等长、全部配置与保护槽原位同键无歧义、变化严格仅在非配置位且无已知图换位/复用/重复。
  const inspectNonConfigInPlace=()=>{
   if(capture.detail.length!==saved.detail.length)return null;
   const savedKeys=saved.detail.map(r=>replaceImageKey(r.url));
   const liveKeys=capture.detail.map(r=>replaceImageKey(r.url));
   const savedKeySet=new Set(savedKeys);
   const changedNonConfig=[];
   let configCount=0,nonConfigUnsafe=false;
   for(let i=0;i<saved.detail.length;i++){
    const row=saved.detail[i],sk=savedKeys[i],lk=liveKeys[i];
    if(!sk||!lk)return null;
    const isConfig=Boolean(row.configId||row.role==='v1'||row.role==='v2');
    const isProtected=Boolean(row.protected||row.role==='protected'||row.manualBinding==='protect');
    if(isConfig){
     // 全部配置槽（含未选配置与手工绑定）必须原位同键且在新旧图集中唯一，缺一即拦截。
     if(!row.configId||isProtected||sk!==lk||old.get(sk)!==i+1||live.get(lk)!==i+1)return null;
     configCount++;
     continue;
    }
    if(isProtected){
     // 固定/共用保护图不允许借非配置原位换新静默改写，必须原位同键且唯一。
     if(sk!==lk||old.get(sk)!==i+1||live.get(lk)!==i+1)return null;
     continue;
    }
    if(row.role!=='original'&&row.role!=='gap')return null;
    if(sk!==lk){
     if(savedKeySet.has(lk)||live.get(lk)!==i+1)nonConfigUnsafe=true;
     changedNonConfig.push({position:i+1,row});
    }
   }
   if(!configCount||!changedNonConfig.length)return null;
   if(nonConfigUnsafe)return {matched:false,reason:'非配置图存在已知图片换位、复用或重复，请人工核对'};
   const nextBindings=manual.map(b=>({...b}));
   if(!draftMatches(saved.start,nextBindings,0))return {matched:false,reason:uncertain.summary};
   const labelOf=({position,row})=>row.role==='gap'?'间隔图':(position<saved.start?'头图':'非配置/尾图');
   const posList=changedNonConfig.slice(0,5).map(x=>'#'+x.position).join('、')+
    (changedNonConfig.length>5?' 等 '+changedNonConfig.length+' 张':'');
   const inPlaceDetails=[
    ...changedNonConfig.map(x=>'#'+x.position+' '+labelOf(x)+'原位换新'),
    ...saved.detail.filter(r=>r.configId||r.protected).map(r=>
     '#'+r.position+' → #'+r.position+' '+(r.protected?'保护':'配置 '+r.number)+(r.manualBinding?'（手工指定）':''))
   ];
   return {
    matched:true,
    result:{
     pure:true,
     kind:'nonconfig_inplace',
     summary:'已核实非配置图原位换新（'+posList+'）· 首图 #'+saved.start+' 不变 · 共 '+saved.detail.length+' 张（全部配置图原位未变）',
     details:inPlaceDetails,
     start:saved.start,
     bands,
     bindings:nextBindings,
     shift:0,
     changedNonConfigPositions:changedNonConfig.map(x=>x.position)
    }
   };
  };
  const inPlace=inspectNonConfigInPlace();
  if(inPlace)return inPlace.matched?inPlace.result:{...uncertain,summary:inPlace.reason};
  const details=[],breaks=[];
  let shift,previous;
  for(let pos=first;pos<=last;pos++){
   const row=saved.detail[pos-1],key=replaceImageKey(row.url),to=live.get(key);
   if(!old.get(key)||to===0)return {...uncertain,summary:'原第 '+pos+' 张存在重复图，请人工核对'};
   if(!to){breaks.push('原第 '+pos+' 张未找到原图');continue;}
   if(previous&&to<=previous)return uncertain;
   previous=to;
   if(shift!==undefined&&to-pos!==shift)breaks.push('原第 '+pos+' 张起位移改变（现第 '+to+' 张）');
   shift=to-pos;
   details.push('#'+pos+' → #'+to+' '+(row.protected?'保护':row.configId?'配置 '+row.number:row.role==='gap'?'间隔':'原图')+(row.manualBinding?'（手工指定）':''));
  }
  if(breaks.length)return details.length>=2?{pure:false,summary:'需人工核对 · '+breaks.join(' · '),details}:uncertain;
  const start=saved.start+shift;
  if(!shift)return {pure:false,stationary:true,summary:'受管图位置未变，请人工核对其他素材',details};
  if(first+shift<1||last+shift>capture.detail.length)return uncertain;
  const bindings=manual.map(b=>({...b,position:b.position+shift}));
  // 微调后的草稿必须再次核对，禁止复用采集时的快捷确认资格。
  if(!draftMatches(start,bindings,shift))return uncertain;
  const delta=capture.detail.length-saved.detail.length;
  const summary='已核实整段'+(shift>0?'后移':'前移')+Math.abs(shift)+' 张 · 首图 #'+saved.start+' → #'+start+
   ' · 共 '+saved.detail.length+' → '+capture.detail.length+' 张（'+(delta?(delta>0?'净增':'净减')+Math.abs(delta)+' 张':'总数不变')+'）';
  return {pure:true,summary,details,start,bands,bindings,shift};
 }catch{return uncertain;}
}
// 导入、配对、浏览器、队列和数据库回读共用；截图编号只表示图序，不反推 SKU。
export function validate(p,m,saved,raw=false,previewOnly=false,confirmedIngest=false){
 saved=restoreSlotOwners(saved);
 requireValue(m?.schema==='doudian.detail-map.v1','不支持的定位格式');
 requireValue(!p.urlConflict,'工作台商品链接无效或包含多个抖店 ID，可能已翻新');
 requireValue(typeof m.shop==='string'&&(m.shop.trim()===p.shop||previewOnly&&!m.shop.trim())&&(!m.shopId||m.shopId===p.shopId),'店铺不符，工作台为 '+p.shop+'，采集为 '+String(m.shop||'空').slice(0,80));
 requireValue(!m.workbenchProductId||m.workbenchProductId===p.workbenchProductId,'内部链接不符');
 requireValue(digits(m.productId)&&(!m.doudianProductId||m.doudianProductId===m.productId),'抖店商品 ID 必须为数字字符串');
 requireValue([p.doudianProductId,p.relation?.productId,saved?.productId].every(id=>!id||id===m.productId),'抖店商品 ID 与链接或原绑定不符，可能已翻新');
 const spu=typeof m.spu==='string'?m.spu.trim():null;
 requireValue(spu===''||digits(spu),'SPU 应为数字字符串或空值');
 const d=m.detected;
 // 旧快照缺少上市时间字段时按空值核对，仍保留原始识别快照。
 const detectedSpu=d&&!Object.hasOwn(d,'spu')?'':d?.spu;
 requireValue(d&&d.productId===m.productId&&typeof d.shop==='string'&&typeof detectedSpu==='string'&&
  (!d.shop.trim()||d.shop.trim()===p.shop)&&(!detectedSpu.trim()||digits(detectedSpu.trim())),'页面识别的店铺、商品或 SPU 格式冲突');
 const originalSpu=detectedSpu.trim();
 const skipped=checkedSkips(p,m.skippedConfigIds),skippedSet=new Set(skipped);
 // 已跳过的空 SKU 不再占校验名额，有 SKU 的配置仍须参与完整核对。
 const expectedSkuCount=skipped.length?p.configs.filter(c=>!skippedSet.has(c.id)||!!c.skuId).length:p.skuIds.length;
 requireValue(Array.isArray(m.skus)&&m.skus.every(r=>r&&(r.skuId===''||digits(r.skuId))),'SKU 必须是字符串');
 const wb=p.skuIds.filter(Boolean),live=m.skus.map(r=>r.skuId).filter(Boolean);
 requireValue(wb.every(digits)&&new Set(wb).size===wb.length&&new Set(live).size===live.length,'SKU 非数字或重复');
 const left=wb.filter(id=>!live.includes(id)),right=live.filter(id=>!wb.includes(id));
 // 只允许空位可解释的差异。采集行数不足时不把少读子集当成串货。
 const wbBlank=expectedSkuCount-wb.length,liveBlank=m.skus.length-live.length;
 const conflict=right.length>wbBlank||
  (m.skus.length>=expectedSkuCount&&left.length>liveBlank)||
  (left.length>0&&right.length>0&&left.length===wb.length);
 const differences=[];
 const confirmedBackup=!!(p.relation&&m.productId===p.spu&&spu===p.relation.originalSpu&&spu===originalSpu&&
  !left.length&&!right.length&&wb.length===p.skuIds.length&&wb.length===m.skus.length&&d.shop.trim()===p.shop);
 // 核心身份核对严格按链接本身商品 ID（m.productId）与工作台 p.spu；页面「上市时间」仅作温和提示，绝不写入 differences 阻断。
 const hasWorkbenchSpu=digits(p.spu);
 const linkMatches=!hasWorkbenchSpu||m.productId===p.spu;
 const manualSpuOverride=Boolean(spu&&spu!==originalSpu&&spu!==m.productId&&(!hasWorkbenchSpu||spu!==p.spu));
 const resolvedSpu=confirmedBackup
  ? spu
  : (!manualSpuOverride&&linkMatches?(p.spu||m.productId):(spu||m.productId));
 if(!confirmedBackup&&hasWorkbenchSpu){
  if(m.productId!==p.spu){
   differences.push('链接商品 ID 与工作台 SPU 不同 · 工作台 '+p.spu+' / 抖店链接 '+m.productId);
  }else if(manualSpuOverride&&resolvedSpu!==p.spu){
   differences.push('人工核对 SPU 与工作台不同 · 工作台 '+p.spu+' / 手填 '+resolvedSpu);
  }
 }
 if(left.length||right.length||wb.length!==expectedSkuCount||live.length!==m.skus.length||m.skus.length!==expectedSkuCount)
  differences.push((conflict?'SKU 关联冲突，禁止保存':'SKU 缺项')+' · 工作台 '+wb.length+'/'+expectedSkuCount+'，仅工作台 '+(left.join('、')||'无')+' / 采集 '+live.length+'/'+m.skus.length+'，仅抖店 '+(right.join('、')||'无'));
 if(!d.shop.trim())differences.push('未识别店名，请人工核对 '+p.shop);
 requireValue(previewOnly||!conflict,'SKU 关联冲突，可能已翻新或选错链接，禁止绑定');
 // 只允许浏览器原始结果保留缺图位置。保存及普通导入必须具备完整链接。
 const partial=raw&&previewOnly&&m.pending===true;
 requireValue(Array.isArray(m.detail)&&m.detail.length>0&&m.detail.length<=500&&!m.conflict&&(!m.pending||partial),'图序为空、冲突或超过 500 张');
 requireValue(partial||m.loaded==null||m.loaded===m.detail.length,"详情图未全部核验");
 const detail=m.detail.map((x,i)=>{
  requireValue(x?.position===i+1&&(!x.pending||partial)&&!x.conflict,'第 '+(i+1)+' 张存在占位、冲突或位置不连续');
  return {...x,url:x.pending?'':imageUrl(x.url)};
 });
 requireValue(Array.isArray(m.specs)&&Array.isArray(m.shared)&&Array.isArray(m.warnings)&&m.warnings.every(w=>typeof w==='string'),'规格或警告字段无效');
 requireValue(m.shared.every(x=>Array.isArray(x.skuIds)&&x.skuIds.every(id=>live.includes(id)))&&
  m.skus.every(x=>Array.isArray(x.images)&&Array.isArray(x.names)),'共用图或规格 SKU 归属不符');
 requireValue(!m.warnings.some(w=>/占位|图序冲突|视图图序不一致|未加载/.test(w)),'存在占位或图序冲突，请重新采集');
 let mappedConfigs;
 let normalizedManualBindings;
 let normalizedLayoutBands;
 const hasBands=Array.isArray(m.layoutBands)&&m.layoutBands.length>0;
 if(!raw){
  // 纯重排时，原图位和配置 ID 均未改变。仅在完整身份一致时用已确认顺序验证回写，
  // 避免换图成功后按工作台的新顺序重算手工、保护或普通槽位。
  if(!confirmedIngest&&saved&&canonicalSlotSignature(saved)===canonicalSlotSignature(m)&&
     canonicalManualBindingsKey(saved.manualBindings)===canonicalManualBindingsKey(m.manualBindings)&&
     !bindingDiff(p,saved).issues.length){
   // 归属来自已核准图位，编号仅用于重放旧版自动段。名单不决定图位，跳过项不占编号。
   const byId=new Map(p.configs.map(c=>[c.id,c]));
   const active=activeConfigs(p,skipped),prior=Array(active.length).fill(null);
   for(const row of saved.detail){
    if(!row.configId)continue;
    requireValue(byId.has(row.configId)&&!skippedSet.has(row.configId)&&Number.isSafeInteger(row.number)&&
     row.number>=1&&row.number<=prior.length&&!prior[row.number-1],'旧图位配置编号或归属冲突，请人工核对');
    prior[row.number-1]=row.configId;
   }
   // 手绑保护或留空时，只有完整旧名单可说明空位对应的未出图配置，不能拿当前顺序补。
   if(saved.manualBindings?.length&&Array.isArray(saved.bindingConfigs)){
    const original=saved.bindingConfigs.filter(c=>!skippedSet.has(c.id));
    for(const [i,id] of prior.entries())if(!id)prior[i]=original[i]?.id;
   }
   const ids=new Set(prior);
   if(ids.size===active.length&&active.every(c=>ids.has(c.id)))
    p={...p,configs:[...prior.map(id=>byId.get(id)),...p.configs.filter(c=>skippedSet.has(c.id))]};
  }
  const active=activeConfigs(p,skipped);
  const ordered=orderedActiveConfigs(p,skipped);
  const hasManual=Array.isArray(m.manualBindings)&&m.manualBindings.length>0;
  if(hasBands)normalizedLayoutBands=normalizeLayoutBands(m.layoutBands);
  if(hasManual){
   normalizedManualBindings=normalizeManualBindings(p,detail.length,m.manualBindings,skipped);
   const hasStart=Number.isSafeInteger(m.start)&&m.start>0;
   if(hasStart){
    checkCounts(m.counts);
    if(normalizedLayoutBands){
     requireValue(bandsTotal(normalizedLayoutBands)<=active.length,'配置图合计不能超过参与配置数量');
    }
    requireValue(m.counts[0]+m.counts[1]<=active.length,'配置图合计不能超过参与配置数量');
   }else{
    requireValue(m.start===0||m.start===null||m.start===undefined,'手工绑定模式下首图位置无效');
    if(m.counts!==undefined){
     checkCounts(m.counts);
     requireValue(m.counts[0]+m.counts[1]<=active.length,'配置图合计不能超过参与配置数量');
    }
   }
   const applied=applyManualBindings(p,detail,hasStart?m.start:0,normalizedLayoutBands||m.counts,skipped,normalizedManualBindings);
   requireValue(applied.detail.every((r,i)=>{
    const roleOk=r.role===detail[i].role||(r.role==='v1'&&detail[i].role==='v2');
    return roleOk&&r.number===detail[i].number&&
     (detail[i].configId??null)===r.configId&&
     (detail[i].manualBinding??null)===r.manualBinding&&
     Boolean(detail[i].protected)===r.protected;
   }),'手工绑定角色、配置归属或保护标记不一致');
   mappedConfigs=applied.mappedConfigs;
  }else{
   const canonical=plan(detail,m.start,normalizedLayoutBands||m.counts);
   checkActiveTotal(p,m.counts,active,normalizedLayoutBands);
   requireValue(canonical.every((r,i)=>{
    const roleOk=r.role===detail[i].role||(!hasBands&&((r.role==='v2'&&detail[i].role==='v1')||(r.role==='v1'&&detail[i].role==='v2')));
    if(!roleOk||r.number!==detail[i].number)return false;
    if(Object.hasOwn(detail[i],'configId')){
     const expectedCid=r.number!==null?(ordered[r.number-1]?.id??null):null;
     if((detail[i].configId??null)!==expectedCid)return false;
    }
    return true;
   }),'角色、固定间隔或配置编号不一致');
   if(Object.hasOwn(m,'skippedConfigIds')){
    // 首次配图沿用工作台顺序。位置生效后，规格图顺序仅取实际已绑定图位。
    mappedConfigs=canonical.filter(r=>r.number!==null).map(({position,number})=>
     ({...ordered[number-1],position,role:detail[position-1].role,number}));
   }
  }
 }
 const warnings=new Set(m.warnings);
 // 清除先前生成的上市时间提示，按本次识别结果重新计算，避免重复堆积。
 for(const w of [...warnings]){
  if(/^提示：页面上市时间/.test(w))warnings.delete(w);
 }
 if(!d.shop.trim())warnings.add('页面识别缺项，包含人工核对的身份');
 const referenceSpu=hasWorkbenchSpu?p.spu:m.productId;
 if(!confirmedBackup){
  if(originalSpu&&originalSpu!==referenceSpu){
   warnings.add(`提示：页面上市时间（${originalSpu}）与链接 SPU 不同，已按链接商品 ID 核对`);
  }else if(!originalSpu){
   warnings.add('提示：页面上市时间为空，已按链接商品 ID 核对');
  }
 }
 if(!partial&&new Set(detail.map(r=>imageKey(r.url))).size!==detail.length)warnings.add('有重复图片，请逐张核对');
 const simulated=!!m.simulated||detail.some(r=>r.url&&new URL(r.url).hostname==='fixture.invalid');
 if(m.manual)warnings.add('图序已人工校正');
 const result={...m,shop:m.shop.trim(),spu:resolvedSpu,actualSpu:p.spu,linkedOriginalSpu:confirmedBackup?spu:null,detail,simulated,differences,associationConflict:conflict,warnings:[...warnings],shopId:p.shopId,workbenchProductId:p.workbenchProductId,doudianProductId:m.productId};
 // 旧输入维持原回传形状，映射始终由当前配置重新计算。
 delete result.mappedConfigs;
 if(Object.hasOwn(m,'skippedConfigIds'))result.skippedConfigIds=skipped;
 if(normalizedManualBindings?.length)result.manualBindings=normalizedManualBindings;
 else delete result.manualBindings;
 if(normalizedLayoutBands?.length)result.layoutBands=normalizedLayoutBands;
 else delete result.layoutBands;
 if(mappedConfigs)result.mappedConfigs=mappedConfigs.map(({skuId,...entry})=>entry);
 // 只在形成新定位时采信工作台身份，不能把重读旧记录伪装成已核对的新记录。
 if(!raw&&!previewOnly){
  const missing=rebindRequired(p,saved,result);
  requireValue(confirmedIngest||!missing.length,'请手工绑定或跳过新增配置：'+missing.join('、'));
  result.bindingConfigs=bindingConfigs(p);
  // 首次确认旧格式脚本的选区时，将实际绑定落盘，后续不再依赖编号反推。
  if(!normalizedManualBindings?.length){
   const ordered=orderedActiveConfigs(p,skipped);
   result.detail=detail.map(r=>({...r,configId:r.number?ordered[r.number-1].id:null}));
  }
 }
 return result;
}

function formatPendingTime(date){
 const d=date instanceof Date&&!Number.isNaN(date.getTime())?date:new Date();
 return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
}
function inferPayloadSetCount(payload,fallback=0){
 if(Array.isArray(payload?.layoutBands)&&payload.layoutBands.length){
  const total=bandsTotal(payload.layoutBands);
  if(Number.isFinite(total)&&total>0)return total;
 }
 if(Array.isArray(payload?.counts)&&payload.counts.length===2){
  const total=Number(payload.counts[0]||0)+Number(payload.counts[1]||0);
  if(Number.isFinite(total)&&total>0)return total;
 }
 if(Array.isArray(payload?.skus)&&payload.skus.length>0)return payload.skus.length;
 return Number(fallback||0);
}
/**
 * 前端脚本待核对队列状态管理：严格按「登录账号 + 店铺」隔离，
 * 支持按条直选、忽略删除（不改已存定位）及保存回读成功后移除。
 */
export function createPendingReviewStore(visible=()=>true){
 const scopes=new Map();
 let seq=0;
 const scopeKey=(accountUid,shopId)=>JSON.stringify([String(accountUid||''),String(shopId||'')]);
 const ensureScope=(accountUid,shopId)=>{
  const k=scopeKey(accountUid,shopId);
  let bucket=scopes.get(k);
  if(!bucket){bucket={items:[],dismissed:new Set(),autoSavedCount:0};scopes.set(k,bucket);}
  return bucket;
 };
 const buildItem=(accountUid,shopId,raw,now)=>{
  const payload=raw.payload&&typeof raw.payload==='object'?structuredClone(raw.payload):null;
  const productId=String(payload?.productId||raw.productId||'').trim();
  const workbenchProductId=raw.status==='unmatched'?'':String(raw.workbenchProductId||raw.id||'').trim();
  const key=productId||workbenchProductId||('pending-'+(++seq));
  // 补拉仍显示原回传时间；旧工作台无时间戳时沿用首次接收时间。
  const when=Number.isSafeInteger(raw.receivedAtMs)&&raw.receivedAtMs>0&&raw.receivedAtMs<=8640000000000000
   ?new Date(raw.receivedAtMs):now instanceof Date?now:new Date();
  const imageCount=Number(payload?.detail?.length??raw.imageCount??0);
  const configCount=Number(raw.configCount??0);
  const setCount=inferPayloadSetCount(payload,configCount);
  const status=raw.status==='unmatched'?'unmatched':'pending_review';
  const defaultReason=status==='unmatched'?'工作台未找到该抖店 ID，可手动指定对应商品':'脚本回传存在未说明差异，请人工核对后保存';
  const reason=typeof raw.reason==='string'&&raw.reason.trim()?raw.reason.trim():defaultReason;
  return {
   key,status,
   accountUid:String(accountUid||''),
   shopId:String(shopId||''),
   shopName:String(raw.shopName||payload?.shop||''),
   workbenchProductId,
   boundWorkbenchProductId:'',
   matchedProductName:String(raw.matchedProductName||''),
   productId,
   spu:String(payload?.spu||payload?.detected?.spu||'').trim(),
   reason,
   conflict:raw.conflict&&typeof raw.conflict==='object'?structuredClone(raw.conflict):null,
   payload,
   imageCount,
   setCount,
   configCount,
   receivedAt:when.toISOString(),
   receivedTimeText:formatPendingTime(when),
   scriptVersion:String(raw.scriptVersion||raw.bridgeMeta?.scriptVersion||''),
   workbenchVersion:String(raw.workbenchVersion||''),
   accountDisplayName:String(raw.accountDisplayName||'')
  };
 };
 const removeFromBucket=(bucket,predicate)=>{
  // 隐藏模板待核项，不删除回传。跳转和计数也只针对当前可见项。
  const items=bucket.items.filter(visible);
  const idx=items.findIndex(predicate);
  if(idx<0)return {removed:false,nextKey:items[0]?.key??null,remaining:items.length};
  const [removed]=items.splice(idx,1);
  bucket.items.splice(bucket.items.indexOf(removed),1);
  const next=items[idx]||items[idx-1]||null;
  return {removed:true,item:removed,nextKey:next?.key??null,remaining:items.length};
 };
 return {
  recordResult(accountUid,result,now=new Date()){
   const local=result?.local&&typeof result.local==='object'?result.local:{};
   const shopId=String(local.shopId||result?.shopId||'').trim();
   if(!shopId)return {changed:false,count:0};
   const bucket=ensureScope(accountUid,shopId);
   const status=result?.status;
   if(status==='saved'){
    const pid=String(local.payload?.productId||local.map?.productId||result?.productId||'').trim();
    const wbId=String(local.id||local.map?.workbenchProductId||'').trim();
    const res=removeFromBucket(bucket,it=>(pid&&it.productId===pid)||(wbId&&it.workbenchProductId===wbId));
    bucket.autoSavedCount+=1;
    return {changed:true,status:'saved',shopId,removed:res.removed,nextKey:res.nextKey,count:bucket.items.length};
   }
   if(status==='pending_review'||status==='unmatched'){
    const item=buildItem(accountUid,shopId,{
     status,
     id:local.id,
     payload:local.payload,
     reason:result.reason,
     conflict:result.conflict||local.conflict||null,
     matchedProductName:result.matchedProductName,
     shopName:result.shopName,
     configCount:result.configCount,
     imageCount:result.imageCount,
     receivedAtMs:result.receivedAtMs,
     scriptVersion:result.scriptVersion||result.bridgeMeta?.scriptVersion,
     workbenchVersion:result.workbenchVersion,
     accountDisplayName:result.accountDisplayName
    },now);
    bucket.dismissed.delete(item.key);
    const existingIdx=bucket.items.findIndex(it=>it.key===item.key);
    if(existingIdx>=0)bucket.items[existingIdx]=item;
    else{
     if(bucket.items.length>=32)bucket.items.shift();
     bucket.items.push(item);
    }
    return {changed:true,status,shopId,item,count:bucket.items.length};
   }
   return {changed:false,shopId,count:bucket.items.length};
  },
  upsertLegacyPending(accountUid,shopId,legacyItem,now=new Date()){
   if(!legacyItem||typeof legacyItem!=='object'||!shopId)return {added:false,key:''};
   const bucket=ensureScope(accountUid,shopId);
   const pid=String(legacyItem.payload?.productId||'').trim();
   const wbId=String(legacyItem.id||'').trim();
   const key=pid||wbId;
   if(!key)return {added:false,key:''};
   if(bucket.dismissed.has(key))return {added:false,key,dismissed:true};
   if(bucket.items.some(it=>it.key===key))return {added:false,key,existing:true};
   const item=buildItem(accountUid,shopId,{
    status:wbId?'pending_review':'unmatched',
    id:wbId,
    payload:legacyItem.payload,
    receivedAtMs:legacyItem.receivedAtMs,scriptVersion:legacyItem.scriptVersion,
    workbenchVersion:legacyItem.workbenchVersion,configCount:legacyItem.configCount,
    reason:legacyItem.reason,
    conflict:legacyItem.conflict||null,
    matchedProductName:legacyItem.matchedProductName||'',
    shopName:legacyItem.payload?.shop||''
   },now);
   if(bucket.items.length>=32)bucket.items.shift();
   bucket.items.push(item);
   return {added:true,key,item,count:bucket.items.length};
  },
  list(accountUid,shopId){
   if(!shopId)return [];
   const bucket=scopes.get(scopeKey(accountUid,shopId));
   return bucket?bucket.items.filter(visible):[];
  },
  count(accountUid,shopId){
   if(!shopId)return 0;
   return scopes.get(scopeKey(accountUid,shopId))?.items.filter(visible).length??0;
  },
  autoSavedCount(accountUid,shopId){
   if(!shopId)return 0;
   return scopes.get(scopeKey(accountUid,shopId))?.autoSavedCount??0;
  },
  get(accountUid,shopId,key){
   if(!shopId||!key)return null;
   return scopes.get(scopeKey(accountUid,shopId))?.items.find(it=>it.key===key&&visible(it))||null;
  },
  setBoundProduct(accountUid,shopId,key,workbenchProductId){
   const item=scopes.get(scopeKey(accountUid,shopId))?.items.find(it=>it.key===key);
   if(item)item.boundWorkbenchProductId=String(workbenchProductId||'').trim();
   return item||null;
  },
  dismiss(accountUid,shopId,key){
   if(!shopId||!key)return {removed:false,nextKey:null,remaining:0};
   const bucket=ensureScope(accountUid,shopId);
   bucket.dismissed.add(String(key));
   return removeFromBucket(bucket,it=>it.key===key);
  },
  resolveSaved(accountUid,shopId,{key='',productId='',workbenchProductId=''}={}){
   if(!shopId)return {removed:false,nextKey:null,remaining:0};
   const bucket=scopes.get(scopeKey(accountUid,shopId));
   if(!bucket)return {removed:false,nextKey:null,remaining:0};
   return removeFromBucket(bucket,it=>
    (key&&it.key===key)||
    (productId&&it.productId===productId)||
    (workbenchProductId&&it.status==='pending_review'&&it.workbenchProductId===workbenchProductId)
   );
  }
 };
}

// 一次只处理已核验店铺的索引。返回建议，最终落盘和回执由原生层负责。
// 只返回同店唯一且身份一致的配置摘要，不向网页传递 SKU 或旧图地址。
function activeOwners(rows,records,id,spu,uncertain){
 const entries=Object.entries(records).filter(([,r])=>id?[r.productId,r.doudianProductId].includes(id):spu&&r.spu===spu);
 if(!entries.length)return uncertain.some(c=>typeof c==='object'&&c&&
  (id&&(c.external===id||c.spu===id)||spu&&c.spu===spu))?[]:null;
 const hits=rows.filter(r=>entries.some(([key])=>key===r.workbenchProductId));
 // 已有占用但配置不可见（草稿、冻结、部分归档或未知）不能降级走同号候选。
 if(hits.length!==entries.length||entries.some(([k])=>uncertain.includes(k)))return [];
 return hits;
}
// 只用本店明确模板的抖店编辑链接或 SPU 判断。回传的“上市时间”、名称和空值都不是归属证据。
// 已有普通商品、草稿或其他类型行占用同号时保留原匹配和冲突处理，不吞掉普通商品。
function templateOnlyProduct(summaries,shopId,id,records,uncertain){
 if(!digits(id))return false;
 // 已有定位时，只能排除能从当前配置证实为纯模板的占用，缺行和混合归属继续待核。
 const owners=new Set(Object.entries(records).filter(([,r])=>[r.productId,r.doudianProductId].includes(id)).map(([key])=>key));
 if(uncertain.some(row=>typeof row==='string'?owners.has(row):row?.external===id||row?.spu===id))return false;
 const typed=new Set();
 let found=false;
 for(const row of summaries){
  if(row.shopId!==shopId||row.deletedAt)continue;
  const url=editorLink(row.productUrl);
  const spu=typeof row.spu==='string'?row.spu.trim():'';
  if(!isLegacyTemplateConfig(row)){
   if(url.id===id||spu===id||row.productId===id||owners.has(row.productId))return false;
  }else{
   if(owners.has(row.productId))typed.add(row.productId);
   if(!url.conflict&&(url.id||spu)===id)found=true;
  }
 }
 return owners.size?typed.size===owners.size:found;
}
// 原生桥仅透传既有状态和原因，不把内部键交给脚本。普通未匹配仍走手工绑定流程。
export const TEMPLATE_ONLY_REASON='主机模板不参与详情图定位';
export function bridgeLookup({shopId,payload:m,records={},presets={},uncertain=[]},summaries){
 const none={status:'unmatched'},many={status:'ambiguous'};
 const {productId:id='',spu=''}=m;
 if(!shopId||!m.shop||(m.shopId&&m.shopId!==shopId)||(!id&&!spu)||
    (id!==''&&!digits(id))||(spu!==''&&!digits(spu)))return none;
 const rows=products(summaries,{id:shopId,name:m.shop});
 for(const p of rows)p.record=Object.hasOwn(records,p.workbenchProductId)?records[p.workbenchProductId]:null;
 // 优先按抖店链接商品 ID（m.productId）精确匹配本店商品；仅当 id 为空或未命中时才回退按 m.spu 匹配。
 const idHits=id?rows.filter(p=>[p.doudianProductId,p.record?.productId,p.workbenchProductId,p.spu].includes(id)):[];
 const owners=activeOwners(rows,records,id,spu,uncertain);
 if(!idHits.length&&templateOnlyProduct(summaries,shopId,id,records,uncertain))return none;
 if(owners&&!owners.length)return many;
 const hits=owners??(idHits.length?idHits:(spu?rows.filter(p=>p.spu===spu):[]));
 if(hits.length!==1)return hits.length?many:none;
 const p=hits[0],saved=p.record,key=p.workbenchProductId;
 const ids=[p.doudianProductId,saved?.productId,saved?.doudianProductId,digits(key)?key:''].filter(Boolean);
 // 核心身份严格按链接商品 ID 核对，不再因页面「上市时间」或历史 saved.spu 差异拒收。
 if(p.urlConflict||!digits(p.spu)||
    new Set(ids).size>1||id&&(ids.length?ids[0]!==id:id!==p.spu)||
    Object.entries(records).some(([k,v])=>k!==key&&[v.productId,v.doudianProductId].includes(id||ids[0]||p.spu)))return many;
 const preset=!saved&&Object.hasOwn(presets,key)?validatePreset(p,presets[key]):null;
 const auto=autoSkippedConfigIds(p);
 const kept=(saved?.skippedConfigIds??[]).filter(id=>p.configs.some(c=>c.id===id));
 const skipped=saved?(kept.length<p.configs.length?kept:[]):preset?.skippedConfigIds??auto;
 // configs 严格按工作台原顺序返回（number 1..N 对应工作台顺序），绝不按版本名重排。
 const activeCount=p.configs.length-skipped.length;
 // 脚本会优先恢复旧分段。配置删减后不能把已失效的总数下发成新的选区。
 const oldTotal=saved?bandsTotal(layoutBandsOf(saved)):0;
 const resetBands=saved&&(oldTotal>activeCount||(!saved.manualBindings?.length&&oldTotal!==activeCount));
 const configs=orderedActiveConfigs(p).map((c,i)=>{
  const version=versionOf(c);
  const name=c.name||c.shortName||'配置 '+(i+1);
  const shortName=c.shortName||(c.version?`${name} · ${c.version}`:name);
  return {id:c.id,number:i+1,name,shortName,hardwareSummary:c.hardwareSummary||'',version,
   versionIndex:p.versions.indexOf(version),workspaceOrder:c.workspaceOrder,hasSku:!!c.skuId};
 });
 return {status:'unique',productName:p.name,spu:p.spu,versions:[...p.versions],versionCounts:activeVersionCounts(p,skipped),
  versionRuns:activeVersionRuns(p,skipped),configs,autoSkippedConfigIds:auto,counts:activeCounts(p,skipped),preset,
  savedMap:{exists:!!saved,counts:resetBands?[activeCount,0]:saved?.counts??[],layoutBands:resetBands?[{count:activeCount,gapAfter:0}]:saved?layoutBandsOf(saved):[],start:saved?.start??0,skippedConfigIds:saved?skipped:[],
   manualBindings:(saved?.manualBindings??[]).filter(b=>b.mode!=='config'||p.configs.some(c=>c.id===b.configId))}};
}
function formatBandsDiffExpr(rec){
 const b=layoutBandsOf(rec);
 if(!b.length)return '空';
 if(b.length>2||b.some(x=>x.gapAfter>1)){
  return b.map((x,i)=>i<b.length-1?`${x.count}(隔${x.gapAfter})`:String(x.count)).join('+');
 }
 if(b.length===2&&b[0].gapAfter===1)return `${b[0].count}+${b[1].count}`;
 return `${b[0].count}+0`;
}
function canonicalSlotSignature(rec){
 if(!Array.isArray(rec?.detail))return '';
 return JSON.stringify(rec.detail.map((r,i)=>({
  pos:i+1,
  kind:(r?.role==='v1'||r?.role==='v2')?'cfg':(r?.role||'original'),
  num:r?.number??null,
  cid:r?.configId??null,
  prot:Boolean(r?.protected)
 })));
}
// 仅限主动发送且全套旧归属明确的原位换图。逐槽证明当前有效配置顺序、位置与旧记录相同，
// 才允许原位置使用新的素材。移动、重复、手绑或缺证据时仍必须逐图唯一匹配。
function confirmedInPlaceSelection(p,saved,next){
 if(saved.manualBindings?.length||next.manualBindings?.length||saved.associationConflict||
    saved.start!==next.start||saved.detail.length!==next.detail.length||
    JSON.stringify(layoutBandsOf(saved))!==JSON.stringify(layoutBandsOf(next)))return false;
 const active=activeConfigs(p,next.skippedConfigIds);
 const oldKeys=saved.detail.map(r=>replaceImageKey(r.url));
 const newKeys=next.detail.map(r=>replaceImageKey(r.url));
 if(!oldKeys.every(Boolean)||!newKeys.every(Boolean)||
    new Set(oldKeys).size!==oldKeys.length||new Set(newKeys).size!==newKeys.length)return false;
 let count=0;
 for(const [i,row] of saved.detail.entries()){
  const slot=next.detail[i];
  if(row.position!==i+1||slot.position!==row.position||row.pending||row.conflict||
     row.protected||row.manualBinding||slot.protected||slot.manualBinding||
     (row.configId||null)!==(slot.configId||null))return false;
  if(!row.configId)continue;
  if(row.configId!==active[count]?.id||row.number!==count+1||slot.number!==row.number)return false;
  if(oldKeys[i]!==newKeys[i]&&(oldKeys.includes(newKeys[i])||newKeys.includes(oldKeys[i])))return false;
  count++;
 }
 return count>0&&count===active.length;
}

export function bridgeDecision({shopId,payload:m,records,presets={},uncertain=[],lookup},summaries){
 // lookup 由原生桥根据已鉴权路由生成，不采信网页 payload 自报的确认标志。
 // 只有主动发送的 ingest 获取免二次确认权限，查询和后台采集都不会进入此分支。
 if(lookup===true)return {status:'pending_review',reason:'只读查询不能保存定位'};
 const ingest=lookup===false;
 const rows=products(summaries,{id:shopId,name:m.shop});
 for(const p of rows)p.record=Object.hasOwn(records,p.workbenchProductId)?records[p.workbenchProductId]:null;
 // 优先按链接商品 ID（m.productId）精确匹配本店商品；仅当 productId 未命中时才回退 m.spu。
 const idHits=digits(m.productId)?rows.filter(p=>[p.doudianProductId,p.record?.productId,p.workbenchProductId,p.spu].includes(m.productId)):[];
 const owners=activeOwners(rows,records,m.productId,m.spu,uncertain);
 // 先核对外部编号，再允许按上市时间回退，避免将模板回传写入同号普通商品。
 if(!idHits.length&&templateOnlyProduct(summaries,shopId,m.productId,records,uncertain))
  return {status:'unmatched',reason:TEMPLATE_ONLY_REASON};
 if(owners&&!owners.length)return {status:'pending_review',reason:'同店定位归属或配置状态未核清，请人工核对'};
 const hits=owners??(idHits.length?idHits:(digits(m.spu)?rows.filter(p=>p.spu===m.spu):[]));
 if(!hits.length)return {status:'unmatched',reason:'工作台未找到该抖店 ID，可手动指定对应商品'};
 const p=hits[0],saved=restoreSlotOwners(p.record);
 const base={id:p.workbenchProductId,matchedProductName:hits.map(x=>x.name).join('、'),configCount:p.configs.length};
 const review=reason=>({...base,status:'pending_review',reason});
 if(hits.length!==1)return review('匹配到多个本店商品（'+hits.map(x=>x.name).join('、')+'），请人工确认对应商品');
 if(ownerOf(rows,p,m.productId)||Object.entries(records).some(([id,r])=>id!==base.id&&[r.productId,r.doudianProductId].includes(m.productId)))return review('同店该抖店 ID 已有其他商品归属，请人工核对');
 try{
  if(!digits(m.productId))return review('脚本未读到有效抖店商品 ID，请人工核对链接身份与首图位置');
  const hasManual=Array.isArray(m.manualBindings)&&m.manualBindings.length>0;
  if(!hasManual&&(!Number.isSafeInteger(m.start)||m.start<1))return review('脚本未指定首张配置图，请在缩略图中点选首图');
  for(const key of ['skippedConfigIds','manualBindings'])if(Object.hasOwn(m,key)&&!Array.isArray(m[key]))return review('跳过配置或手工绑定格式无效');
  if(Object.hasOwn(m,'layoutBands')&&m.layoutBands!=null&&!Array.isArray(m.layoutBands))return review('分段布局格式无效');

  // 后台直传复用无 SKU 颜值升级包自动跳过：当总套数刚好等于跳过升级包后的参与套数时自动采用。
  const autoSkips=autoSkippedConfigIds(p);
  const hasPayloadBands=Array.isArray(m.layoutBands)&&m.layoutBands.length>0;
  const normalizedIncomingBands=hasPayloadBands?normalizeLayoutBands(m.layoutBands):null;
  const hasValidCounts=Array.isArray(m.counts)&&m.counts.length===2&&
   Number.isSafeInteger(m.counts[0])&&m.counts[0]>0&&
   Number.isSafeInteger(m.counts[1])&&m.counts[1]>=0;
  const payloadTotal=normalizedIncomingBands
   ? bandsTotal(normalizedIncomingBands)
   : (hasValidCounts?m.counts[0]+m.counts[1]:-1);
  const useAutoSkip=autoSkips.length>0&&payloadTotal!==p.configs.length&&payloadTotal===p.configs.length-autoSkips.length;
  // 显式空数组代表主动清空。旧脚本缺省时沿用原定位或已核对的预设。
  const preset=!saved&&Object.hasOwn(presets,base.id)?validatePreset(p,presets[base.id]):null;
  const previousSkips=(saved?.skippedConfigIds??[]).filter(id=>p.configs.some(c=>c.id===id));
  const previousManual=(saved?.manualBindings??[]).filter(b=>b.mode!=='config'||p.configs.some(c=>c.id===b.configId));
  const effectiveSkips=m.skippedConfigIds??(saved?previousSkips:preset?.skippedConfigIds??(useAutoSkip?autoSkips:[]));
  if(preset){
   const presetBands=preset.layoutBands?normalizeLayoutBands(preset.layoutBands):bandsFromCounts(preset.counts);
   const incomingBands=normalizedIncomingBands||(hasValidCounts?bandsFromCounts(m.counts):[]);
   if(JSON.stringify(presetBands)!==JSON.stringify(incomingBands)||
      effectiveSkips.length!==preset.skippedConfigIds.length||
      effectiveSkips.some(id=>!preset.skippedConfigIds.includes(id))){
    return review('版本张数或跳过配置与工作台预设不一致，请人工核对');
   }
  }
  if(saved&&canonicalManualBindingsKey(previousManual)!==canonicalManualBindingsKey(m.manualBindings))
   return review('已有旧定位包含手工绑定变更，请人工核对后再覆盖');
  if(saved&&((m.skippedConfigIds==null&&useAutoSkip&&effectiveSkips.length!==autoSkips.length)||
   effectiveSkips.length!==previousSkips.length||effectiveSkips.some(id=>!previousSkips.includes(id))))
   return review('已有旧定位包含跳过配置变更，请人工核对后再覆盖');

  // 无论新脚本 v0.3.8（携带 layoutBands）还是旧脚本 v0.3.7（仅携带 counts 2 元组），
  // 合法顺位回传均统一规范化补齐纯几何 layoutBands、版本无关 counts:[N,0]、role:'v1' 及全部 configId，
  // 防止旧脚本原样回传冲掉已存定位中的 layoutBands 与 configId，同时 100% 满足线上 NAS 2 元组契约。
  let candidatePayload={...m,skippedConfigIds:effectiveSkips,confirmedAt:new Date().toISOString()};
  const effectiveBands=normalizedIncomingBands||(hasValidCounts?bandsFromCounts(m.counts):null);
  if(effectiveBands){
   const ordered=orderedActiveConfigs(p,effectiveSkips);
   if(!hasManual){
    candidatePayload.layoutBands=effectiveBands;
    candidatePayload.counts=[bandsTotal(effectiveBands),0];
    if(Array.isArray(candidatePayload.detail)){
     candidatePayload.detail=candidatePayload.detail.map(slot=>{
      if(!slot||typeof slot!=='object')return slot;
      if(slot.role==='v1'||slot.role==='v2'){
       const cfg=Number.isSafeInteger(slot.number)?ordered[slot.number-1]:null;
       return {...slot,role:'v1',configId:slot.configId??(cfg?.id??null)};
      }
      return {...slot,configId:slot.configId??null};
     });
    }
   }else{
    if(normalizedIncomingBands)candidatePayload.layoutBands=normalizedIncomingBands;
    else if(Number.isSafeInteger(m.start)&&m.start>0)candidatePayload.layoutBands=effectiveBands;
    if(Array.isArray(candidatePayload.detail)){
     candidatePayload.detail=candidatePayload.detail.map(slot=>{
      if(!slot||typeof slot!=='object')return slot;
      return slot.role==='v2'?{...slot,role:'v1'}:slot;
     });
    }
    if(!hasValidCounts){
     const mappedCnt=Array.isArray(candidatePayload.detail)?candidatePayload.detail.filter(r=>r&&(r.role==='v1'||r.role==='v2')).length:0;
     if(mappedCnt>0)candidatePayload.counts=[mappedCnt,0];
    }else if(m.counts[1]>0){
     candidatePayload.counts=[m.counts[0]+m.counts[1],0];
    }
   }
  }
  const identity=bindingDiff(p,saved);
  if(!ingest&&identity.issues.length){
   const changed=bindingDiff(p,saved,candidatePayload);
   return review('已有旧定位，'+changed.issues.join('；')+'，请人工核对');
  }
  if(ingest&&saved){
   if(!Array.isArray(m.detail))return review('脚本未返回详情图列表');
   // 翻新时只接受本次脚本明确返回的新配置归属。旧脚本只报序号时，不能猜测新增配置在哪一张。
   const unbound=identity.added.filter(id=>!effectiveSkips.includes(id)&&!m.detail?.some(r=>r.configId===id));
   if(unbound.length)return review('本次采集缺少新增配置 ID：'+unbound.join('、')+'，请刷新脚本配置后重新发送');
  }
  // 旧脚本只报图号时，先核对旧归属与本次实际选区。调序后按唯一图键锁定，不能借用当前序号。
  if(ingest&&saved&&m.detail.some(r=>['v1','v2'].includes(r.role)&&!r.configId)&&
     (identity.issues.length||!confirmedInPlaceSelection(p,saved,candidatePayload))){
   if(identity.issues.length)return review('旧图位归属证据不足或配置变化，请人工核对');
   const retained=retainedCaptureBindings(p,saved,m.detail,effectiveSkips,m.start);
   const owners=new Map(retained.matched.filter(b=>b.mode==='config').map(b=>[b.position,b.configId]));
   if(retained.unmatched.length||!owners.size||m.detail.some(r=>{
    const id=owners.get(r.position);
    return Boolean(id)!==['v1','v2'].includes(r.role)||r.configId&&id!==r.configId;
   }))return review('旧选区与本次图片无法唯一对应，请核对图位');
   if(retained.bindings.length){
    const applied=applyManualBindings(p,m.detail,m.start,effectiveBands,effectiveSkips,retained.bindings);
    candidatePayload.detail=applied.detail;
    candidatePayload.manualBindings=applied.manualBindings;
   }
   if(candidatePayload.detail.some(r=>(r.configId||null)!==(owners.get(r.position)||null)))
    return review('脚本图位与原归属不同，请人工核对');
  }
  const map=validate(p,candidatePayload,saved,false,false,ingest);

  // 逐项给出大白话中文拦截原因，彻底消除笼统兜底文案。
  if(map.simulated)return review('当前为模拟测试数据，请人工核对后再保存');
  if(map.manual&&!ingest)return review('脚本经过人工校正或补录图片链接，请人工核对顺序后保存');
  if(map.differences.length)return review(map.differences.join('；'));

  if(ingest){
   // 新定位只使用本次完整选区。旧记录仅提供归属校验和并发版本，不补用旧位置。
   const keys=new Set(),owners=new Set();
   for(const r of map.detail){
    if(!r.configId)continue;
    const key=imageKey(r.url);
    if(owners.has(r.configId)||keys.has(key))return review('配置或配置图片重复，请检查第 '+r.position+' 张归属');
    owners.add(r.configId);
    keys.add(key);
   }
   if(!owners.size)return review('本次采集没有有效配置图，请重新选择配置图');
   // 脚本同步时会带回上次的手工绑定。原图明确移到了别处时，不能把旧位置误当作本次指定。
   for(const b of previousManual){
    const old=saved.detail[b.position-1];
    if(!old?.url)continue;
    const key=imageKey(old.url);
    if(imageKey(map.detail[b.position-1].url)!==key&&map.detail.some(r=>imageKey(r.url)===key))
     return review('原第 '+b.position+' 张手工绑定或保护图已移位，请核对其新位置');
   }
   map.reviewedDifferences=true;
  }else if(saved){
   const changes=[];
   if(saved.productId&&saved.productId!==map.productId)changes.push('抖店商品 ID 由 '+saved.productId+' 变为 '+map.productId);
   if(saved.start!==map.start)changes.push('首图位置由 #'+saved.start+' 变为 #'+map.start);
   const savedBands=layoutBandsOf(saved);
   const mapBands=layoutBandsOf(map);
   if(JSON.stringify(savedBands)!==JSON.stringify(mapBands)){
    changes.push('新传版本张数（'+formatBandsDiffExpr(map)+'）与原定位（'+formatBandsDiffExpr(saved)+'）不一致');
   }
   if(changes.length)return review('已有旧定位，'+changes.join('，')+'，请人工核对');
   const diff=bindingDiff(p,saved,map);
   if(diff.issues.length)return review('已有旧定位，'+diff.issues.join('；')+'，请人工核对');
   if(detailChanged(saved,map)||canonicalSlotSignature(saved)!==canonicalSlotSignature(map))
    return review('已有旧定位，配置图槽位归属或来源已变化，请人工核对');
  }

  // 首次新增无冲突时按脚本看图选定的分段与槽位直接自动保存；已有旧定位且完全一致则幂等放行。
  return {...base,configCount:p.configs.length-effectiveSkips.length,status:'saved',map};
 }catch(e){
  const hasPayloadBands=Array.isArray(m.layoutBands)&&m.layoutBands.length>0;
  let total=null,countExpr='';
  if(hasPayloadBands){
   try{
    const nb=normalizeLayoutBands(m.layoutBands);
    total=bandsTotal(nb);
    countExpr=nb.length>1?`${nb.map(b=>b.count).join('+')}=${total}`:String(total);
   }catch{}
  }else if(Array.isArray(m.counts)&&m.counts.length===2&&Number.isSafeInteger(m.counts[0])&&Number.isSafeInteger(m.counts[1])){
   total=m.counts[0]+m.counts[1];
   countExpr=m.counts[1]>0?`${m.counts[0]}+${m.counts[1]}=${total}`:String(total);
  }
  if(total!==null){
   const autoSkips=autoSkippedConfigIds(p);
   if(total!==p.configs.length&&!m.manualBindings?.length&&!m.skippedConfigIds?.length){
    const upgradeCount=p.configs.filter(c=>c.suggestedSkip).length;
    const startPart=Number.isSafeInteger(m.start)&&m.start>0?`第 ${m.start} 张起，`:'';
    const imgPart=Array.isArray(m.detail)?`共 ${m.detail.length} 张`:'';
    const scopePart=(startPart||imgPart)?`（${startPart}${imgPart}）`:'';
    const upgradePart=autoSkips.length
     ? `（工作台自动跳过 ${autoSkips.length} 套无 SKU 升级包后为 ${p.configs.length-autoSkips.length} 套，仍与脚本传入不符）`
     : upgradeCount?`（含 ${upgradeCount} 套未跳过升级包）`:'';
    return review(`脚本传入 ${countExpr} 套配置图${scopePart}，工作台当前 ${p.configs.length} 套${upgradePart}`);
   }
  }
  return review(e.message);
 }
}

// ==================== NAS 统一存库元信息、409/503 错误解析、外链与旧目录导入预检 ====================

export const NAS_META_KEYS=['nasVersion','version','updatedByName','updatedAt','previousSnapshot'];

/** 剥离 NAS 服务端平铺的元信息字段，保留纯业务正文供校验或对比。 */
export function stripNasMeta(record){
 if(!record||typeof record!=='object'||Array.isArray(record))return record;
 const copy={...record};
 for(const key of NAS_META_KEYS)delete copy[key];
 return copy;
}

/** 提取记录的 NAS 乐观锁版本号；无版本号（新建或纯本机旧记录）返回 null。 */
export function extractNasVersion(record){
 if(!record||typeof record!=='object')return null;
 const raw=record.nasVersion;
 if(typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>=0)return String(raw);
 if(typeof raw==='string'&&raw.trim()!=='')return raw.trim();
 return null;
}

/** 格式化 ISO 时间为 YYYY-MM-DD HH:mm（本地时区）；无效值返回空串。 */
export function formatNasDateTime(iso){
 const text=typeof iso==='string'?iso.trim():'';
 if(!text)return '';
 const d=new Date(text);
 if(Number.isNaN(d.getTime()))return text;
 const pad=n=>String(n).padStart(2,'0');
 return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 格式化记录的最后更新人与时间摘要。 */
export function formatUpdatedMeta(record){
 if(!record||typeof record!=='object')return '';
 const who=typeof record.updatedByName==='string'?record.updatedByName.trim():'';
 const when=formatNasDateTime(record.updatedAt);
 if(who&&when)return `${who} · ${when}`;
 return who||when;
}

/** 解析 Tauri detail_lab 拒绝错误（兼容 JSON 字符串、Error 包装或结构化对象）。 */
export function parseDetailLabError(err){
 if(!err)return null;
 let obj=null;
 let rawMessage='';
 if(typeof err==='string'){
  rawMessage=err.trim();
  if(rawMessage.startsWith('{')){
   try{obj=JSON.parse(rawMessage);}catch{}
  }
 }else if(typeof err==='object'){
  rawMessage=typeof err.message==='string'?err.message.trim().replace(/^Error:\s*/,''):'';
  if(typeof err.code==='string'||typeof err.status==='number'){
   obj=err;
  }else if(rawMessage.startsWith('{')){
   try{obj=JSON.parse(rawMessage);}catch{}
  }
 }
 if(!obj||typeof obj!=='object')return null;
 const code=typeof obj.code==='string'?obj.code.trim():'';
 const status=typeof obj.status==='number'?obj.status:null;
 if(!code&&status==null)return null;
 const details=obj.details&&typeof obj.details==='object'?obj.details:null;
 const current=obj.current??details?.current??null;
 const internalId=obj.internalId??details?.internal_id??null;
 return {status,code,details,current,internalId,rawMessage};
}

/** 将 NAS 409/503 结构化错误转为清晰中文说明，绝不暴露裸 JSON 或英文错误码。 */
export function formatDetailLabError(err,fallback=null){
 const parsed=parseDetailLabError(err);
 if(parsed){
  if(parsed.code==='VERSION_CONFLICT'){
   const cur=parsed.current&&typeof parsed.current==='object'?parsed.current:null;
   const who=String(cur?.updated_by_name||cur?.updatedByName||'').trim();
   const when=formatNasDateTime(cur?.updated_at||cur?.updatedAt||'');
   if(who&&when)return `该商品定位刚被 ${who} 于 ${when} 更新，为防覆盖已拦截本次保存`;
   if(who)return `该商品定位刚被 ${who} 更新，为防覆盖已拦截本次保存`;
   if(when)return `该商品定位刚于 ${when} 被更新，为防覆盖已拦截本次保存`;
   return '该商品定位版本已变化或已被删除，为防覆盖已拦截本次保存';
  }
  if(parsed.code==='EXTERNAL_ID_CONFLICT'){
   const owner=parsed.details?.product_name||parsed.internalId;
   if(parsed.details?.pending_review)return '本店链接归属尚待核对'+(owner?'（'+owner+'）':'')+'，已拦截保存';
   return '该抖店商品编号已被本店另一条链接占用'+(owner?'（'+owner+'）':'')+'，请核对后再试';
  }
  if(parsed.code==='DETAIL_REVIEW_CHANGED'||parsed.code==='DETAIL_REVIEW_REQUIRED')return '确认已过期或归属、配置、选区发生变化，请重新核对';
  if(parsed.code==='FORBIDDEN')return '当前账号无本店详情图定位操作权限，请核对账号和店铺';
  if(parsed.code==='EXTERNAL_ID_MISMATCH'){
   return '当前链接已绑定原有抖店商品编号，不可直接跨商品编号覆盖';
  }
  if(parsed.code==='NAS_DETAIL_MAPS_NOT_INSTALLED'||(parsed.status===503&&parsed.code==='NAS_DETAIL_MAPS_NOT_INSTALLED')){
   return '部门 NAS 服务端尚未安装详情图定位表，请先完成服务端迁移后再保存';
  }
 }
 if(typeof fallback==='function')return fallback(err);
 if(typeof err==='string')return err.trim()||'操作未完成，请稍后重试。';
 return err?.message||String(err||'操作未完成，请稍后重试。');
}

/** 构造受信任的抖店商品编辑页外链，仅接受纯数字商品编号。 */
export function buildDoudianEditUrl(productId){
 const id=typeof productId==='string'?productId.trim():'';
 if(!digits(id))return '';
 return `https://fxg.jinritemai.com/ffa/g/create?product_id=${id}`;
}

function normalizeSkippedForCompare(ids,product){
 const list=Array.isArray(ids)?ids.filter(id=>typeof id==='string'&&id.trim()):[];
 if(!list.length)return [];
 if(product?.configs?.length){
  const set=new Set(list);
  return product.configs.filter(c=>set.has(c.id)).map(c=>c.id);
 }
 return [...new Set(list)].sort();
}

/** 按归一化图指纹、首图、分段布局、跳过项、手工绑定与抖店 ID 判断本地定位与 NAS 现有记录是否完全一致。 */
export function isMapEquivalentToNas(localBody,nasRecord,product=null){
 if(!localBody||!nasRecord)return false;
 const localPid=String(localBody.doudianProductId||localBody.productId||'').trim();
 const nasPid=String(nasRecord.doudianProductId||nasRecord.productId||'').trim();
 if(localPid!==nasPid)return false;
 if(Number(localBody.start||0)!==Number(nasRecord.start||0))return false;
 const localBands=layoutBandsOf(localBody);
 const nasBands=layoutBandsOf(nasRecord);
 if(localBands.length||nasBands.length){
  if(JSON.stringify(localBands)!==JSON.stringify(nasBands))return false;
 }else{
  const localCounts=Array.isArray(localBody.counts)?localBody.counts:[];
  const nasCounts=Array.isArray(nasRecord.counts)?nasRecord.counts:[];
  if(localCounts.length!==nasCounts.length||localCounts.some((v,i)=>Number(v)!==Number(nasCounts[i])))return false;
 }
 const localDetail=Array.isArray(localBody.detail)?localBody.detail:[];
 const nasDetail=Array.isArray(nasRecord.detail)?nasRecord.detail:[];
 if(localDetail.length!==nasDetail.length)return false;
 for(let i=0;i<localDetail.length;i++){
  try{
   if(imageKey(imageUrl(localDetail[i]?.url))!==imageKey(imageUrl(nasDetail[i]?.url)))return false;
  }catch{return false;}
 }
 const localSkipped=normalizeSkippedForCompare(localBody.skippedConfigIds,product);
 const nasSkipped=normalizeSkippedForCompare(nasRecord.skippedConfigIds,product);
 if(localSkipped.length!==nasSkipped.length||localSkipped.some((id,i)=>id!==nasSkipped[i]))return false;
 if(canonicalManualBindingsKey(localBody.manualBindings)!==canonicalManualBindingsKey(nasRecord.manualBindings))return false;
 return true;
}

function fileBasename(filePath){
 const s=String(filePath||'');
 const idx=Math.max(s.lastIndexOf('\\'),s.lastIndexOf('/'));
 return idx>=0?s.slice(idx+1):s;
}

function summarizeMapBrief(rec){
 const counts=Array.isArray(rec?.counts)&&rec.counts.length===2?rec.counts:[0,0];
 const bands=layoutBandsOf(rec);
 const detailCount=Array.isArray(rec?.detail)?rec.detail.length:0;
 const start=Number.isSafeInteger(rec?.start)?rec.start:0;
 const manualCount=Array.isArray(rec?.manualBindings)?rec.manualBindings.length:0;
 const skippedCount=Array.isArray(rec?.skippedConfigIds)?rec.skippedConfigIds.length:0;
 const countsText=bands.length>1
  ? bands.map(b=>b.count).join('+')
  : (counts[1]>0?`${counts[0]}+${counts[1]}`:String(counts[0]));
 return {
  start,
  counts:[Number(counts[0]||0),Number(counts[1]||0)],
  countsText,
  detailCount,
  productId:String(rec?.doudianProductId||rec?.productId||'').trim(),
  spu:String(rec?.spu||'').trim(),
  manualCount,
  skippedCount,
  nasVersion:extractNasVersion(rec),
  updatedByName:typeof rec?.updatedByName==='string'?rec.updatedByName.trim():'',
  updatedAt:typeof rec?.updatedAt==='string'?rec.updatedAt.trim():'',
  updatedText:formatUpdatedMeta(rec)
 };
}

/**
 * 纯前端只读预检：严格以 workbenchProductId 为主键分类扫描出的旧定位与预设（绝不按 SPU 去重或覆盖），
 * 输出 4 类结果：直接新增 / 完全一致 / 存在差异（含外部 ID 冲突标红拦截）/ 已归档未匹配或无效文件。
 */
export function analyzeLocalImportScan({shopId,scanResult,productsList=[],nasRecords={},nasPresets={}}){
 const productById=new Map(productsList.map(item=>[item.workbenchProductId,item]));
 const nasMapById=nasRecords instanceof Map?nasRecords:new Map(Object.entries(nasRecords||{}).filter(([,v])=>Boolean(v)));
 const nasPresetById=nasPresets instanceof Map?nasPresets:new Map(Object.entries(nasPresets||{}).filter(([,v])=>Boolean(v)));

 // 构建同店 NAS 已有抖店商品 ID 的归属反查表，用于识别跨链接占用冲突。
 const nasOwnerByDoudianId=new Map();
 for(const [wbId,rec] of nasMapById.entries()){
  for(const pid of [rec?.doudianProductId,rec?.productId]){
   const clean=typeof pid==='string'?pid.trim():'';
   if(digits(clean)&&!nasOwnerByDoudianId.has(clean))nasOwnerByDoudianId.set(clean,wbId);
  }
 }

 const mapsCreate=[];
 const mapsSame=[];
 const mapsDiff=[];
 const presetsCreate=[];
 const presetsSame=[];
 const presetsDiff=[];
 const unmatchedOrInvalid=[];

 for(const inv of Array.isArray(scanResult?.invalidFiles)?scanResult.invalidFiles:[]){
  unmatchedOrInvalid.push({
   kind:'invalid',
   path:String(inv?.path||''),
   fileName:fileBasename(inv?.path||''),
   workbenchProductId:'',
   productName:'',
   reason:String(inv?.reason||'文件无效')
  });
 }

 // 检测同一批次扫描中重复出现同一 workbenchProductId 或不同链接共用同一抖店商品编号。
 const rawMaps=Array.isArray(scanResult?.maps)?scanResult.maps:[];
 const seenMapWbIds=new Set();
 const localDoudianCounts=new Map();
 for(const entry of rawMaps){
  const wbId=String(entry?.workbenchProductId||'').trim();
  const pid=String(entry?.body?.doudianProductId||entry?.body?.productId||'').trim();
  if(wbId&&digits(pid)&&productById.has(wbId)){
   const list=localDoudianCounts.get(pid)||[];
   if(!list.includes(wbId))list.push(wbId);
   localDoudianCounts.set(pid,list);
  }
 }

 for(const entry of rawMaps){
  const filePath=String(entry?.path||'');
  const fileName=fileBasename(filePath);
  const wbId=String(entry?.workbenchProductId||'').trim();
  const entryShop=String(entry?.shopId||'').trim();
  if(entryShop&&entryShop!==shopId){
   unmatchedOrInvalid.push({kind:'map',path:filePath,fileName,workbenchProductId:wbId,productName:'',reason:`文件所属店铺（${entryShop}）与当前店铺（${shopId}）不一致`});
   continue;
  }
  const prod=productById.get(wbId);
  if(!prod){
   unmatchedOrInvalid.push({kind:'map',path:filePath,fileName,workbenchProductId:wbId,productName:'',reason:'当前店铺未匹配到该工作台链接（可能已归档或已删除）'});
   continue;
  }
  if(seenMapWbIds.has(wbId)){
   unmatchedOrInvalid.push({kind:'map',path:filePath,fileName,workbenchProductId:wbId,productName:prod.name,reason:'扫描目录中存在重复的同链接定位文件，已跳过防覆盖'});
   continue;
  }
  seenMapWbIds.add(wbId);

  const rawBody=entry?.body;
  const cleanBody=stripNasMeta(rawBody);
  const localPid=String(cleanBody?.doudianProductId||cleanBody?.productId||'').trim();
  let structureError='';
  if(!cleanBody||typeof cleanBody!=='object'||Array.isArray(cleanBody))structureError='定位正文格式无效';
  else if(cleanBody.schema!=='doudian.detail-map.v1')structureError='不支持的定位格式版本';
  else if(!digits(localPid))structureError='缺少有效的纯数字抖店商品编号';
  else if(!Array.isArray(cleanBody.detail)||!cleanBody.detail.length)structureError='详情图列表为空';
  else if(!Array.isArray(cleanBody.counts)||cleanBody.counts.length!==2||!cleanBody.counts.every(Number.isSafeInteger))structureError='版本张数格式无效';
  else{
   for(const slot of cleanBody.detail){
    try{imageUrl(slot?.url);}catch{structureError='详情图包含无效图片地址';break;}
   }
  }
  if(structureError){
   unmatchedOrInvalid.push({kind:'map',path:filePath,fileName,workbenchProductId:wbId,productName:prod.name,reason:structureError});
   continue;
  }

  const normalizedBody={
   ...cleanBody,
   shopId:prod.shopId,
   workbenchProductId:prod.workbenchProductId,
   productId:localPid,
   doudianProductId:localPid
  };
  const nasRec=nasMapById.get(wbId)||null;
  const localSummary=summarizeMapBrief(normalizedBody);
  const nasSummary=nasRec?summarizeMapBrief(nasRec):null;
  const nasOwnerId=nasOwnerByDoudianId.get(localPid)||'';
  const externalOwnerId=nasOwnerId&&nasOwnerId!==wbId?nasOwnerId:'';
  const dupLocalOwners=(localDoudianCounts.get(localPid)||[]).filter(id=>id!==wbId);
  const nasBoundPid=nasRec?String(nasRec.doudianProductId||nasRec.productId||'').trim():'';
  const externalMismatch=Boolean(nasBoundPid&&nasBoundPid!==localPid);

  if(nasRec&&!externalOwnerId&&!externalMismatch&&isMapEquivalentToNas(normalizedBody,nasRec,prod)){
   mapsSame.push({
    key:`map:${wbId}`,
    kind:'map',
    category:'same',
    path:filePath,
    fileName,
    workbenchProductId:wbId,
    productName:prod.name,
    spu:prod.spu,
    doudianProductId:localPid,
    body:normalizedBody,
    localSummary,
    nasSummary,
    nasVersion:extractNasVersion(nasRec),
    selectable:false,
    selected:false,
    blocked:false,
    blockReason:'',
    decision:'skip'
   });
   continue;
  }

  if(!nasRec&&!externalOwnerId&&!dupLocalOwners.length){
   mapsCreate.push({
    key:`map:${wbId}`,
    kind:'map',
    category:'create',
    path:filePath,
    fileName,
    workbenchProductId:wbId,
    productName:prod.name,
    spu:prod.spu,
    doudianProductId:localPid,
    body:normalizedBody,
    localSummary,
    nasSummary:null,
    nasVersion:null,
    selectable:true,
    selected:true,
    blocked:false,
    blockReason:'',
    decision:'create'
   });
   continue;
  }

  let blocked=false;
  let blockCode='';
  let blockReason='';
  if(externalOwnerId){
   const ownerName=productById.get(externalOwnerId)?.name||externalOwnerId;
   blocked=true;
   blockCode='EXTERNAL_ID_CONFLICT';
   blockReason=`抖店编号 ${localPid} 已被本店另一条链接「${ownerName}」占用，不可导入`;
  }else if(externalMismatch){
   blocked=true;
   blockCode='EXTERNAL_ID_MISMATCH';
   blockReason=`当前链接已绑定抖店编号 ${nasBoundPid}，不可跨编号覆盖为 ${localPid}`;
  }else if(dupLocalOwners.length){
   const dupNames=dupLocalOwners.map(id=>productById.get(id)?.name||id).join('、');
   blocked=true;
   blockCode='EXTERNAL_ID_CONFLICT';
   blockReason=`扫描目录中另一条链接（${dupNames}）也使用了抖店编号 ${localPid}，请先人工核对`;
  }

  mapsDiff.push({
   key:`map:${wbId}`,
   kind:'map',
   category:'diff',
   path:filePath,
   fileName,
   workbenchProductId:wbId,
   productName:prod.name,
   spu:prod.spu,
   doudianProductId:localPid,
   body:normalizedBody,
   localSummary,
   nasSummary,
   nasVersion:nasRec?extractNasVersion(nasRec):null,
   selectable:!blocked,
   selected:false,
   blocked,
   blockCode,
   blockReason,
   decision:blocked?'blocked':'keep_nas'
  });
 }

 const rawPresets=Array.isArray(scanResult?.presets)?scanResult.presets:[];
 const seenPresetWbIds=new Set();
 for(const entry of rawPresets){
  const filePath=String(entry?.path||'');
  const fileName=fileBasename(filePath);
  const wbId=String(entry?.workbenchProductId||'').trim();
  const entryShop=String(entry?.shopId||'').trim();
  if(entryShop&&entryShop!==shopId){
   unmatchedOrInvalid.push({kind:'preset',path:filePath,fileName,workbenchProductId:wbId,productName:'',reason:`预设所属店铺（${entryShop}）与当前店铺（${shopId}）不一致`});
   continue;
  }
  const prod=productById.get(wbId);
  if(!prod){
   unmatchedOrInvalid.push({kind:'preset',path:filePath,fileName,workbenchProductId:wbId,productName:'',reason:'预设未匹配到当前店铺工作台链接（可能已归档或已删除）'});
   continue;
  }
  if(seenPresetWbIds.has(wbId)){
   unmatchedOrInvalid.push({kind:'preset',path:filePath,fileName,workbenchProductId:wbId,productName:prod.name,reason:'扫描目录中存在重复的同链接预设文件，已跳过'});
   continue;
  }
  seenPresetWbIds.add(wbId);

  let validPreset;
  try{
   const stripped=stripNasMeta(entry?.body);
   validPreset=validatePreset(prod,{
    counts:stripped?.counts,
    skippedConfigIds:stripped?.skippedConfigIds??[],
    ...(stripped?.layoutBands!==undefined?{layoutBands:stripped.layoutBands}:{})
   });
  }catch(err){
   unmatchedOrInvalid.push({kind:'preset',path:filePath,fileName,workbenchProductId:wbId,productName:prod.name,reason:'预设校验未通过：'+(err?.message||String(err))});
   continue;
  }

  const nasPreset=nasPresetById.get(wbId)||null;
  const nasPresetClean=nasPreset?stripNasMeta(nasPreset):null;
  const fmtPresetText=pr=>{
   if(!pr)return '';
   const bands=layoutBandsOf(pr);
   const countStr=bands.length>1?bands.map(b=>b.count).join('+'):(pr.counts||[]).join('+');
   return `${countStr} 张${(pr.skippedConfigIds||[]).length?' · 跳过 '+pr.skippedConfigIds.length+' 项':''}`;
  };
  const localPresetText=fmtPresetText(validPreset);
  const nasPresetText=fmtPresetText(nasPresetClean);

  if(!nasPreset){
   presetsCreate.push({
    key:`preset:${wbId}`,
    kind:'preset',
    category:'create',
    path:filePath,
    fileName,
    workbenchProductId:wbId,
    productName:prod.name,
    spu:prod.spu,
    preset:validPreset,
    localText:localPresetText,
    nasText:'',
    nasVersion:null,
    updatedText:'',
    selectable:true,
    selected:true,
    blocked:false,
    decision:'create'
   });
   continue;
  }

  const samePreset=JSON.stringify(layoutBandsOf(validPreset))===JSON.stringify(layoutBandsOf(nasPresetClean))&&
   JSON.stringify(validPreset.skippedConfigIds)===JSON.stringify(nasPresetClean?.skippedConfigIds||[]);
  if(samePreset){
   presetsSame.push({
    key:`preset:${wbId}`,
    kind:'preset',
    category:'same',
    path:filePath,
    fileName,
    workbenchProductId:wbId,
    productName:prod.name,
    spu:prod.spu,
    preset:validPreset,
    localText:localPresetText,
    nasText:nasPresetText,
    nasVersion:extractNasVersion(nasPreset),
    updatedText:formatUpdatedMeta(nasPreset),
    selectable:false,
    selected:false,
    blocked:false,
    decision:'skip'
   });
  }else{
   presetsDiff.push({
    key:`preset:${wbId}`,
    kind:'preset',
    category:'diff',
    path:filePath,
    fileName,
    workbenchProductId:wbId,
    productName:prod.name,
    spu:prod.spu,
    preset:validPreset,
    localText:localPresetText,
    nasText:nasPresetText,
    nasVersion:extractNasVersion(nasPreset),
    updatedText:formatUpdatedMeta(nasPreset),
    selectable:true,
    selected:false,
    blocked:false,
    decision:'keep_nas'
   });
  }
 }

 return {
  rootDir:String(scanResult?.rootDir||''),
  maps:{create:mapsCreate,same:mapsSame,diff:mapsDiff},
  presets:{create:presetsCreate,same:presetsSame,diff:presetsDiff},
  unmatchedOrInvalid,
  summary:{
   mapCreateCount:mapsCreate.length,
   mapSameCount:mapsSame.length,
   mapDiffCount:mapsDiff.length,
   presetCreateCount:presetsCreate.length,
   presetSameCount:presetsSame.length,
   presetDiffCount:presetsDiff.length,
   unmatchedOrInvalidCount:unmatchedOrInvalid.length
  }
 };
}
