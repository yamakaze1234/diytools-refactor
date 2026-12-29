/** 根据持久化顺序恢复列表，兼容旧配置缺少排序字段的情况。 */
/** 配置持久顺序规则：恢复 workspaceOrder，并在复制配置时插入相邻位置。 */
import {syncPosterHeaderVersion} from './short-name-poster.js';

export function restoreConfigOrder(configs){
 const groups=new Map();for(const c of configs){const key=JSON.stringify([c.shopId,c.productId||c.product||c.spu]);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(c);}
 for(const group of groups.values()){
  if(group.every(c=>Number.isFinite(c.workspaceOrder))&&new Set(group.map(c=>c.workspaceOrder)).size===group.length){group.sort((a,b)=>a.workspaceOrder-b.workspaceOrder);continue;}
  const line=c=>c.wpsImport?.lineStart,num=c=>/^配置\s*(\d+)$/.exec(c.name||'')?.[1];
  if(group.every(c=>Number.isFinite(line(c)))&&new Set(group.map(line)).size===group.length)group.sort((a,b)=>line(a)-line(b));
  else if(group.every(c=>num(c))&&new Set(group.map(num)).size===group.length)group.sort((a,b)=>Number(num(a))-Number(num(b)));
 }
 return [...groups.values()].flat();
}

// Persist insertion beside its source, without renumbering other links.
/** 将副本插入来源配置之后，保持其他配置相对次序。 */
export function insertConfigAfter(configs,sourceId,duplicate){
 const index=configs.findIndex(c=>c.id===sourceId),source=configs[index];
 const group=c=>JSON.stringify([c.shopId,c.productId||c.product||c.spu]);
 if(!source||source.deletedAt)throw Error('原配置已删除或不存在');
 if(!duplicate?.id||configs.some(c=>c.id===duplicate.id)||group(source)!==group(duplicate))throw Error('复制配置的 ID 或链接无效');
 const siblings=configs.filter(c=>group(c)===group(source));
 let ordered=configs,position=siblings.indexOf(source);
 const rank=rows=>position+1<rows.length?(rows[position].workspaceOrder+rows[position+1].workspaceOrder)/2:rows[position].workspaceOrder+1;
 const usable=siblings.every((c,i)=>Number.isFinite(c.workspaceOrder)&&(!i||c.workspaceOrder>siblings[i-1].workspaceOrder));
 let value=usable?rank(siblings):NaN;
 if(!Number.isFinite(value)||value<=source.workspaceOrder||(position+1<siblings.length&&value>=siblings[position+1].workspaceOrder)){
  // Legacy/duplicate ranks or exhausted floating-point gaps: repair this link only.
  const start=configs.indexOf(siblings[0]),ranks=new Map(siblings.map((c,i)=>[c.id,start+i*2]));
  ordered=configs.map(c=>ranks.has(c.id)?{...c,workspaceOrder:ranks.get(c.id)}:c);
  value=ranks.get(sourceId)+1;
 }
 const result=[...ordered];result.splice(index+1,0,{...duplicate,workspaceOrder:value});return result;
}

const CONFIG_NUMBER_PREFIX=/^配置\s*([0-9]+|[一二三四五六七八九十百零〇两]+)(?=$|[\s：:·\-—_（(丨|])/;

/** 数量调整与连续编号共用前缀边界，兼容历史中文编号。 */
export function configurationNumber(name){
 const token=CONFIG_NUMBER_PREFIX.exec(String(name??''))?.[1];
 if(!token)return null;
 if(/^\d+$/.test(token))return BigInt(token);
 const digits='零一二三四五六七八九',read=char=>char==='〇'?0:char==='两'?2:digits.indexOf(char);
 if(!/[十百]/.test(token))return BigInt([...token].map(read).join(''));
 let total=0n,part=0n;
 for(const char of token){
  if(char==='十'||char==='百'){total+=(part||1n)*(char==='十'?10n:100n);part=0n;}
  else part=part*10n+BigInt(read(char));
 }
 return total+part;
}
const numberedActions=new Map([['create_numbered','create'],['append_numbered','create'],['archive_numbered','archive'],['restore_numbered','restore']]);
/** 编号操作复用原配置动作的权限、正文校验与审计。 */
export const numberedBaseAction=action=>numberedActions.get(action);
/** 升级展示页有海报模块，但没有可见的配件清单。 */
export const isUpgradePage=config=>Array.isArray(config?.modules)&&config.modules.length>0&&!config.modules.some(m=>m?.type==='parts'&&m.visible!==false);
export function numberedConfigurations(configs){return configs.filter(c=>configurationNumber(c.name)!==null);}
export function nextConfigurationNames(configs,count){
 const max=configs.reduce((value,c)=>{const order=configurationNumber(c.name);return order!==null&&order>value?order:value;},0n);
 return Array.from({length:count},(_,i)=>'配置'+(max+BigInt(i+1)));
}

/** 在同一排序区间中为整批配置预留可持久化、严格递增的位置。 */
export function configInsertionOrders(before,after,count){
 const orders=Array.from({length:count},(_,i)=>after===undefined?before+100*(i+1):before+(after-before)*(i+1)/(count+1));
 if(orders.some((order,i)=>!Number.isFinite(order)||Math.abs(order)>Number.MAX_SAFE_INTEGER||order<=(orders[i-1]??before)||after!==undefined&&order>=after))
  throw Error('配置排序间隔不足，请先调整配置顺序');
 return orders;
}

/** 按新序号替换文本开头的“配置N”编号，保留其余文案；无编号前缀时原样返回。 */
export function renumberConfigPrefix(text,ordinal){
 const raw=String(text??'');
 if(!Number.isInteger(ordinal)||ordinal<1)return raw;
 const match=CONFIG_NUMBER_PREFIX.exec(raw);
 return match?`配置${ordinal}${raw.slice(match[0].length)}`:raw;
}

/**
 * 复制或插入配置都按位置编号：副本插在原配置后面，整条链接按排列顺序从配置1连续编号（和删除、恢复时服务器的规则一致）。
 * siblings 是同一链接仍在用的配置（按排列顺序，不含副本）；返回需要改名的行（含副本），每行可交给 applyConfigRenumber。
 * 插入空白配置传 copySuffix:false。特殊名称（不以「配置N」开头）的副本加「 · 副本」，不参与编号；只改编号变了的配置，不顺手修别处的简称。
 */
export function planCopyNumbering(siblings,sourceId,copy,{copySuffix=true}={}){
 const live=siblings.filter(c=>!c.deletedAt&&c.id!==copy.id),index=live.findIndex(c=>c.id===sourceId);
 if(index<0)throw Error('原配置已删除或不存在');
 const before=String(copy.name||'');
 if(copySuffix&&!CONFIG_NUMBER_PREFIX.test(before))copy.name=before+' · 副本';
 const plan=planConfigRenumber([...live.slice(0,index+1),copy,...live.slice(index+1)]);
 return plan.filter(row=>row.id===copy.id?!row.skipped:row.before!==row.after);
}

/** 按链接现有顺序连续编号；只替换明确的配置编号，保留容量、型号及特殊名称。 */
export function planConfigRenumber(configs){
 let ordinal=0;
 return configs.filter(c=>!c.deletedAt).map(c=>{
  const before=String(c.name||'');
  const match=CONFIG_NUMBER_PREFIX.exec(before);
  const nextOrdinal=match?++ordinal:null;
  const after=match?`配置${nextOrdinal}${before.slice(match[0].length)}`:before;
  const shortNameBefore=String(c.shortName||'');
  const shortNameAfter=nextOrdinal?renumberConfigPrefix(shortNameBefore,nextOrdinal):shortNameBefore;
  return {id:c.id,ordinal:nextOrdinal,before,after,shortNameBefore,shortNameAfter,shortNameChanged:shortNameBefore!==shortNameAfter,skipped:!match};
 });
}

/** 应用重新编号到单套完整配置，同步更新简称及海报副标题中的配置编号。 */
export function applyConfigRenumber(config,row,autoShortName=null){
 if(!config||!row)return config;
 const oldShortName=config.shortName;
 config.name=row.after;
 if(!Number.isInteger(row.ordinal)||row.ordinal<1)return config;
 if(config.shortNameAuto===true&&typeof autoShortName==='function'){
  config.shortName=autoShortName(config,config.nameFormat||'compact');
 }else if(typeof config.shortName==='string'&&config.shortName){
  config.shortName=renumberConfigPrefix(config.shortName,row.ordinal);
 }
 const shortNameUpdated=config.shortName!==oldShortName;
 if(typeof config.posterSubtitle==='string'){
  if(shortNameUpdated&&config.posterSubtitle===oldShortName)delete config.posterSubtitle;
  else config.posterSubtitle=renumberConfigPrefix(config.posterSubtitle,row.ordinal);
 }
 for(const styles of [config.textStyles,config.skuTextStyles]){
  if(typeof styles?.['header.subtitle']?.text==='string'){
   if(shortNameUpdated&&styles['header.subtitle'].text===oldShortName)delete styles['header.subtitle'].text;
   else styles['header.subtitle'].text=renumberConfigPrefix(styles['header.subtitle'].text,row.ordinal);
  }
 }
 return config;
}

const RESTORE_PREFIX_SEPARATORS=new Set(['：',':',' ','·','丨','|']);

/**
 * 恢复自动编号时的前缀替换：
 * 仅当文本开头精确匹配「原配置名 + 分隔符（：/:/ /·/丨/|）」或「配置N」前缀时替换为「配置{ordinal}」，
 * 完整保留中间手写正文；纯无前缀手写文案原样保留。
 */
function replaceLeadingConfigPrefix(text,oldName,ordinal){
 const raw=String(text??'');
 if(!raw||!Number.isInteger(ordinal)||ordinal<1)return raw;
 const prev=String(oldName??'').trim();
 if(prev&&raw.startsWith(prev)&&RESTORE_PREFIX_SEPARATORS.has(raw[prev.length])){
  return `配置${ordinal}${raw.slice(prev.length)}`;
 }
 return renumberConfigPrefix(raw,ordinal);
}

/**
 * 规划「恢复自动编号」：按当前链接现有顺序（workspaceOrder，不受勾选和搜索影响），
 * 跳过升级展示页（isUpgradePage），将其余全部未删除配置（含手改名与非连续编号）从配置1起连续恢复为配置1..N。
 */
export function planConfigRestoreAutoNumber(configs){
 let ordinal=0;
 return configs.filter(c=>!c.deletedAt).map(c=>{
  const before=String(c.name||'');
  const skipped=isUpgradePage(c);
  const nextOrdinal=skipped?null:++ordinal;
  const after=nextOrdinal?`配置${nextOrdinal}`:before;
  const shortNameBefore=String(c.shortName||'');
  const shortNameAfter=nextOrdinal?replaceLeadingConfigPrefix(shortNameBefore,before,nextOrdinal):shortNameBefore;
  return {
   id:c.id,
   ordinal:nextOrdinal,
   before,
   after,
   shortNameBefore,
   shortNameAfter,
   shortNameChanged:shortNameBefore!==shortNameAfter,
   skipped,
  };
 });
}

/**
 * 应用「恢复自动编号」到单套完整配置：
 * - 自动简称（shortNameAuto === true）按新编号重算；
 * - 手写/历史简称仅在开头匹配原配置名+分隔符或配置N前缀时替换开头编号，保留手写正文；
 * - 同步清理旧默认 header.version.text 及匹配旧简称的 posterSubtitle/header.subtitle.text，保护自定义画布标题与样式。
 */
export function applyConfigRestoreAutoNumber(config,row,autoShortName=null){
 if(!config||!row||row.skipped||!Number.isInteger(row.ordinal)||row.ordinal<1)return config;
 const oldName=String(config.name??'');
 const oldVersion=String(config.version??'');
 const oldShortName=config.shortName;
 config.name=row.after;

 if(config.shortNameAuto===true&&typeof autoShortName==='function'){
  config.shortName=autoShortName(config,config.nameFormat||'compact');
 }else if(typeof config.shortName==='string'&&config.shortName){
  config.shortName=replaceLeadingConfigPrefix(config.shortName,oldName,row.ordinal);
 }

 const shortNameUpdated=config.shortName!==oldShortName;
 // 仅当画布顶部标题保存的是改前默认拼接串时清除覆盖，自由编辑自定义标题原样保护
 syncPosterHeaderVersion(config,oldName,oldVersion);

 if(typeof config.posterSubtitle==='string'){
  if(shortNameUpdated&&config.posterSubtitle===oldShortName)delete config.posterSubtitle;
  else config.posterSubtitle=replaceLeadingConfigPrefix(config.posterSubtitle,oldName,row.ordinal);
 }
 for(const styles of [config.textStyles,config.skuTextStyles]){
  if(typeof styles?.['header.subtitle']?.text==='string'){
   if(shortNameUpdated&&styles['header.subtitle'].text===oldShortName)delete styles['header.subtitle'].text;
   else styles['header.subtitle'].text=replaceLeadingConfigPrefix(styles['header.subtitle'].text,oldName,row.ordinal);
  }
 }
 return config;
}

const numberingKeys=['name','shortName','shortNameAuto','posterSubtitle'];
const subtitleKeys=['textStyles','skuTextStyles'];
export function captureConfigNumbering(config){
 const fields=Object.fromEntries(numberingKeys.filter(key=>Object.hasOwn(config,key)).map(key=>[key,config[key]]));
 for(const key of subtitleKeys){const subtitle=config[key]?.['header.subtitle'];if(subtitle&&Object.hasOwn(subtitle,'text'))fields[key]=subtitle.text;}
 return fields;
}
/** 精确恢复存在或缺失的编号字段，仅修改副标题文字，保留样式和相邻节点。 */
export function restoreConfigNumbering(config,fields){
 for(const key of numberingKeys){if(Object.hasOwn(fields,key))config[key]=fields[key];else delete config[key];}
 for(const key of subtitleKeys){
  if(Object.hasOwn(fields,key)){const styles=config[key]??={};(styles['header.subtitle']??={}).text=fields[key];}
  else if(config[key]?.['header.subtitle'])delete config[key]['header.subtitle'].text;
 }
 return config;
}

/** 删除后接续本链接下一套或上一套；整链移除时才转到相邻链接。 */
export function configAfterRemoval(configs,activeId,removedIds){
 const removed=new Set(removedIds),rows=configs.filter(c=>!c.deletedAt),active=rows.find(c=>c.id===activeId);
 if(active&&!removed.has(activeId))return activeId;
 if(!active)return rows.find(c=>!removed.has(c.id))?.id??null;
 const siblings=rows.filter(c=>c.shopId===active.shopId&&c.productId===active.productId),index=siblings.indexOf(active);
 return siblings.slice(index+1).find(c=>!removed.has(c.id))?.id??siblings.slice(0,index).reverse().find(c=>!removed.has(c.id))?.id??
  rows.slice(rows.indexOf(active)+1).find(c=>!removed.has(c.id))?.id??rows.slice(0,rows.indexOf(active)).reverse().find(c=>!removed.has(c.id))?.id??null;
}
