/** 配置简称与海报标题联动：维护自动简称，同时尊重手工文案。 */
import {suggestedName} from './legacy-names.js';
import {resolveConfigMemory} from './memory-consistency.js';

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
