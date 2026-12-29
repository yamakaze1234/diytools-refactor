/** 配置简称与海报标题联动：维护自动简称、黑色标题栏同步与画布覆盖保护。 */
import {suggestedName} from './legacy-names.js';
import {resolveConfigMemory} from './memory-consistency.js';

/** 预设版本名称白名单，与黄色区版本下拉选项保持一致。 */
export const VERSION_PRESETS=['标准版','进阶版','豪华版','旗舰版','高级版'];

const CONTROL_CHAR_PATTERN=/[\x00-\x1f\x7f]|\p{Cc}/u;
const TAIL_ILLEGAL_CHAR_PATTERN=/[\s+：:丨|/\x00-\x1f\x7f]|\p{Cc}/u;
const TAIL_CAPACITY_OR_METRIC_PATTERN=/^\d+(?:\.\d+)?(?:G|GB|T|TB|M|MB|W|Hz|MHz|mm|寸|核|线程)?$/i;
const TAIL_PURE_ASCII_PATTERN=/^[A-Za-z0-9._\-]+$/;
const TAIL_HARDWARE_MODEL_PATTERN=/(?:RTX|GTX|RX|ARC|Ti|Super|XT|XTX|GRE|X3D|KF|KS|HX)/i;
const TAIL_HARDWARE_BLOCKLIST=new Set(['无卡','核显','独显','主机','水冷','风冷','黑','白']);
const TAIL_CHINESE_EDITION_PATTERN=/^[\u4e00-\u9fa5]{1,12}版$/;

/** 计算海报顶部标题栏（header.version）的默认拼接串，与 poster.js 保持同口径。 */
export function defaultPosterHeaderVersion(config,name=config?.name,version=config?.version){
 return [
  config?.posterFields?.name===false?'':String(name??''),
  config?.posterFields?.version===false?'':String(version??''),
 ].filter(Boolean).join(' · ');
}

/**
 * 名称或版本变化后，若画布 header.version.text 仅保存了改前默认拼接串，则清除文字覆盖以恢复自动跟随；
 * 保留字体/颜色/坐标等样式，且绝不覆盖用户自由编辑的自定义画布标题（如「年终特惠」）。
 */
export function syncPosterHeaderVersion(config,oldName,oldVersion){
 if(!config)return false;
 const prevName=String(oldName??''),prevVersion=String(oldVersion??'');
 const nextName=String(config.name??''),nextVersion=String(config.version??'');
 if(nextName===prevName&&nextVersion===prevVersion)return false;
 const prevDefault=defaultPosterHeaderVersion(config,prevName,prevVersion);
 let cleared=false;
 for(const styles of [config.textStyles,config.skuTextStyles]){
  const headerVersion=styles?.['header.version'];
  if(headerVersion&&typeof headerVersion.text==='string'&&headerVersion.text===prevDefault){
   delete headerVersion.text;
   cleared=true;
  }
 }
 return cleared;
}

/**
 * 解析黑色标题/简称栏输入中的开头编号与末尾版本：
 * - 开头编号：仅在存在首个全角/半角冒号且冒号前合法（非空、1..64、无控制字符与竖线）并与旧名不同时同步；
 * - 末尾版本：须同时满足结构边界、硬件词/非法字符硬拦截、版本正向白名单三重必要条件。
 */
export function parseShortNameHeaderSync(nextShortName,{name:oldName='',version:oldVersion='',shortName:oldShortName=''}={}){
 const raw=String(nextShortName??'');
 const prevName=String(oldName??''),prevVersion=String(oldVersion??''),prevShortName=String(oldShortName??'');

 // 1) 开头编号：取第一个全角「：」或半角「:」之前的内容
 const fullColon=raw.indexOf('：'),halfColon=raw.indexOf(':');
 const colonIndex=fullColon<0?halfColon:halfColon<0?fullColon:Math.min(fullColon,halfColon);
 let nextName=null;
 if(colonIndex>=0){
  const prefix=raw.slice(0,colonIndex).trim();
  if(prefix.length>=1&&prefix.length<=64&&!CONTROL_CHAR_PATTERN.test(prefix)&&!/[丨|]/.test(prefix)&&prefix!==prevName){
   nextName=prefix;
  }
 }

 // 2) 末尾版本：条件一（结构边界）
 const body=(colonIndex>=0?raw.slice(colonIndex+1):raw).trim();
 const barIndex=Math.max(body.lastIndexOf('丨'),body.lastIndexOf('|'));
 let tail='';
 if(barIndex>=0){
  // 存在竖线时仅检查最后一个竖线右侧片段，绝不向格式一空格回退
  const left=body.slice(0,barIndex).trim(),right=body.slice(barIndex+1).trim();
  if(left&&right)tail=right;
 }else if(prevVersion&&prevShortName.endsWith(' '+prevVersion)){
  // 无竖线且旧简称精确以「 旧版本」结尾时，才允许取最后一个空格后的片段
  const spaceIndex=body.lastIndexOf(' ');
  if(spaceIndex>0){
   const left=body.slice(0,spaceIndex).trim(),right=body.slice(spaceIndex+1).trim();
   if(left&&right)tail=right;
  }
 }

 // 条件二（硬件词与非法字符硬拦截，最高优先级）+ 条件三（版本正向白名单）
 let nextVersion=null;
 if(tail&&tail.length<=16&&
  !TAIL_ILLEGAL_CHAR_PATTERN.test(tail)&&
  !TAIL_CAPACITY_OR_METRIC_PATTERN.test(tail)&&
  !TAIL_PURE_ASCII_PATTERN.test(tail)&&
  !TAIL_HARDWARE_MODEL_PATTERN.test(tail)&&
  !TAIL_HARDWARE_BLOCKLIST.has(tail)&&
  (VERSION_PRESETS.includes(tail)||TAIL_CHINESE_EDITION_PATTERN.test(tail))&&
  tail!==prevVersion){
  nextVersion=tail;
 }

 return {nextName,nextVersion};
}

/**
 * 将黑色标题/简称栏的新文案应用到单套配置：
 * 同步更新 shortName / name / version，智能维持或解除 shortNameAuto，
 * 并清理旧海报副标题及未自定义的旧默认顶部标题，保护自由编辑内容与样式。
 */
export function applyShortNameEdit(config,nextShortName,{clearPosterOverride=true}={}){
 const oldName=String(config?.name??'');
 const oldVersion=String(config?.version??'');
 const oldShortName=String(config?.shortName??'');
 const wasAuto=config?.shortNameAuto===true;
 const next=String(nextShortName??'');

 const {nextName,nextVersion}=parseShortNameHeaderSync(next,{name:oldName,version:oldVersion,shortName:oldShortName});
 const headerChanged=nextName!==null||nextVersion!==null;
 if(next===oldShortName&&!headerChanged){
  return {changed:false,nameChanged:false,versionChanged:false,shortNameAuto:config?.shortNameAuto};
 }

 config.shortName=next;
 if(nextName!==null)config.name=nextName;
 if(nextVersion!==null)config.version=nextVersion;

 // 若原为自动简称且仅改了编号/版本（用新编号与版本重算后与输入完全一致），保持自动跟随，后续换件仍同步摘要
 if(wasAuto&&headerChanged&&suggestedName(config,config.nameFormat||'compact')===next){
  config.shortNameAuto=true;
 }else{
  config.shortNameAuto=false;
 }

 if(clearPosterOverride){
  syncPosterShortName(config);
  if(headerChanged)syncPosterHeaderVersion(config,oldName,oldVersion);
 }

 return {
  changed:true,
  nameChanged:nextName!==null,
  versionChanged:nextVersion!==null,
  shortNameAuto:config.shortNameAuto,
 };
}

/**
 * 黄色区版本下拉修改 version 时的全链路同步：
 * - 自动简称下沿用 syncAutoShortName（保持内存未知保护口径）；
 * - 手工简称下仅当末尾精确匹配旧版本段（丨/｜/空格 + 旧版本）时同步更新末尾版本并保留手写正文；
 * - 同步清理旧默认 header.version.text，保护自由编辑自定义标题。
 */
export function applyVersionEdit(config,nextVersion,{clearPosterOverride=true}={}){
 const oldVersion=String(config?.version??'');
 const next=String(nextVersion??'');
 if(next===oldVersion)return {changed:false,shortNameChanged:false};

 const oldShortName=String(config?.shortName??'');
 config.version=next;
 if(clearPosterOverride)syncPosterHeaderVersion(config,config.name,oldVersion);

 if(config.shortNameAuto===true){
  const auto=syncAutoShortName(config,{clearPosterOverride});
  return {changed:true,shortNameChanged:auto.changed};
 }

 // 手工简称仅在旧版本非空且末尾精确匹配「分隔符 + 旧版本」时精准同步，其余手工文案原样保留
 const prevTrimmed=oldVersion.trim(),nextTrimmed=next.trim();
 if(prevTrimmed&&typeof config.shortName==='string'&&config.shortName){
  for(const sep of ['丨','|',' ']){
   const suffix=sep+prevTrimmed;
   if(config.shortName.endsWith(suffix)){
    const head=config.shortName.slice(0,-suffix.length);
    if(head.trim()){
     config.shortName=nextTrimmed?`${head}${sep}${nextTrimmed}`:head;
     if(clearPosterOverride&&config.shortName!==oldShortName)syncPosterShortName(config);
    }
    break;
   }
  }
 }

 return {changed:true,shortNameChanged:config.shortName!==oldShortName};
}

/** 只有明确开启自动跟随且能确定规格时才重算。无关改动保留独立海报摘要。 */
export function syncAutoShortName(config,{clearPosterOverride=true}={}){
 const before=config?.shortName??'',unchanged={changed:false,before,after:before};
 if(config?.shortNameAuto!==true)return unchanged;
 const memory=resolveConfigMemory(config,{side:'display'});
 if(memory.status==='unknown')return unchanged;
 const after=suggestedName(config,config.nameFormat||'compact',memory);
 if(after===before)return unchanged;
 config.shortName=after;
 if(clearPosterOverride)syncPosterShortName(config);
 return {changed:true,before,after};
}

/** 批量预览说明使用计划快照，不改动原配置。 */
export function shortNameDiff({before,after}){
 if(before.shortName!==after.shortName)return '简称：'+(before.shortName||'空')+' → '+after.shortName;
 if(after.shortNameAuto!==true&&resolveConfigMemory(before).totalGb!==resolveConfigMemory(after).totalGb)
  return '内存容量已变化，'+(after.shortNameAuto===false?'手动':'历史')+'简称未自动修改';
 return '';
}

/** 计算当前配置用于海报的简称。 */
export function posterShortName(config){
 if(config.posterFields?.subtitle===false)return '';
 return config.posterSubtitle??config.shortName??suggestedName(config,config.nameFormat||'compact');
}

// Explicit name changes resume name following without resetting poster styling.
/** 明确修改简称后清除旧副标题文字覆盖，让海报重新跟随配置简称。 */
export function syncPosterShortName(config){
 delete config.posterSubtitle;
 for(const styles of [config.textStyles,config.skuTextStyles]){
  if(styles?.['header.subtitle'])delete styles['header.subtitle'].text;
 }
}

/** 自动简称按当前配置生成；手动填写的简称直接使用原值。 */
export function maintenanceShortName(config){
 if(config.shortNameAuto!==true)return config.shortName;
 const memory=resolveConfigMemory(config,{side:'display'});
 // 容量不明确时与自动联动保持一致，维护表复制也沿用受保护的已有简称。
 if(memory.status==='unknown'&&String(config.shortName??'').trim())return config.shortName;
 return suggestedName(config,config.nameFormat||'compact',memory);
}
