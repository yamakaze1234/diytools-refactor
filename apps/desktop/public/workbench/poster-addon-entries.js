import {displayedAddon} from './hardware-upgrade.js';
import {posterExtraRows} from './config-extras.js';

// 纯展示投影由配置图和销售接口共同使用。
export const hasText=value=>!!String(value??'').trim();
export const entryContent=entry=>typeof entry==='string'?hasText(entry):hasText(entry?.text)||hasText(entry?.note);
const comparableCopy=value=>String(value??'').normalize('NFKC').replace(/\s+/g,'');
/** 配置图使用方案 ID 定位链接文案。旧文案继续使用自己的行号与样式。 */
export function posterAddonEntries(config,moduleId){
 // 保留独立行的原始索引，配件来源加购仍由对应配件行负责展示。
 const legacy=posterExtraRows(config,'addons').map(({index,...row})=>({index,entry:displayedAddon(row,config)}))
  .filter(({entry})=>entryContent(entry));
 const packs=new Map();
 for(const {id,mode,text} of config.posterAddonPacks||[]){
  const index='pack:'+id,entry=displayedAddon({text},config),copy=comparableCopy(entry.text);
  if(!copy||config.textStyles?.[`${moduleId}.${index}.text`]?.hidden)continue;
  const current=packs.get(copy);
  if(!current||current.mode==='text'&&mode==='parts')packs.set(copy,{index,entry,mode});
 }
 if(!packs.size)return legacy;
 // 新旧内容相同只画一次，旧行及其排版仍原样保留在当前配置中。
 return [...legacy.filter(({index,entry})=>{
  const style=config.textStyles?.[`${moduleId}.${index}.text`],note=config.textStyles?.[`${moduleId}.${index}.note`];
  const copy=(style?.hidden?'':style?.text??entry.text??'')+(entry.note&&!note?.hidden?(note?.text??entry.note):'');
  return !packs.has(comparableCopy(copy));
 }),...packs.values()];
}
