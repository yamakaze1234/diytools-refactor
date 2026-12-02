/** 总表加购同步的纯数据规则：文案、商品、数量、替换数量、金额和选配项一起应用。 */
import {sourceAddon,sourceAddonFields,sourceAddonOptions,selectedSourceAddons,sourceAddonsForSync,validateAddon,addonSummary,choiceDescription} from './addon-data.js';
const copy=value=>structuredClone(value);
const shops=['intel','gigabyte','jonsbo'];
export function upgradeAddonDefinition(row){
 const addon=sourceAddon(row),text=selectedSourceAddons(row).map(value=>value.text.trim()).filter(Boolean).join('');
 // 只从维护字段取金额，不从用户手写的展示句子解析价格。
 validateAddon(addon,{required:!!text});
 return sourceAddonFields({...addon,text:addon.choices!==undefined?choiceDescription(addon.choices):addon.text});
}
export const upgradeAddonDescription=definition=>selectedSourceAddons(definition).map(a=>a.text.trim()).filter(Boolean).join('');
export const upgradeAddonSummary=definition=>sourceAddonOptions(definition).map(addonSummary).join('\n');
const upgradeText=value=>String(value??'').trim();
export const upgradeMatchesSource=(part,source)=>upgradeText(part.upgrade)===upgradeAddonDescription(source??{});

/** 先比对文案，再校验真正会使用的来源计价；独立快照须与当前展示文案匹配。 */
export function linkUpgradeIntent(config,part,source){
 const text=String(part.upgrade??''),normalized=upgradeText(text);
 if(part.sourceFollow?.upgrade?.mode!=='manual'&&normalized&&upgradeMatchesSource(part,source)){
  const definition=upgradeAddonDefinition(source);
  return {kind:'source',definition,summary:upgradeAddonSummary(definition)};
 }
 const candidates=(config.addons??[]).filter(addon=>part.sourceId&&addon.sourceId===part.sourceId&&addon.followPolicy!=='follow'&&addon.followAll!==true);
 const matching=candidates.filter(addon=>normalized&&upgradeText(addon.text)===normalized);
 const snapshots=normalized&&candidates.map(addon=>upgradeText(addon.text)).join('')===normalized?candidates:matching;
 return {kind:'current',text,snapshots:copy(snapshots),summary:snapshots.length?snapshots.map(addonSummary).join('\n'):text||'（空文案）'};
}

/** 手改文案只扩散到同来源行；退出整组跟随后保留目标原有的独立加购。 */
export function applyCurrentLinkUpgrade(document,reference,intent){
 const doc=copy(document),field=reference.sourceId?'sourceId':reference.goodsId?'goodsId':'name';
 const matched=doc.parts.filter(part=>String(part[field]??'')===String(reference[field]??''));
 const owners=new Set(matched.map(part=>part.sourceId).filter(Boolean));
 for(const part of matched){
  part.upgrade=intent.text;delete part.overviewAddonHidden;
  if(part.sourceFollow?.sourceId!==part.sourceId||!part.sourceFollow)part.sourceFollow={sourceId:part.sourceId??''};
  part.sourceFollow.upgrade={mode:'manual',value:intent.text};
 }
 if(!owners.size)return doc;
 const snapshot=addon=>{const row={...copy(addon),followPolicy:'snapshot'};delete row.followAll;return row;};
 if(intent.snapshots.length){
  const addons=doc.addons??[];
  // 就地替换各来源组，避免相同快照仅因数组位置改变而进入预览。
  const replaced=new Set();
  const replace=id=>{replaced.add(id);return intent.snapshots.map(addon=>({...snapshot(addon),sourceId:id}));};
  doc.addons=addons.flatMap(addon=>!owners.has(addon.sourceId)?[addon]:replaced.has(addon.sourceId)?[]:replace(addon.sourceId));
  for(const id of owners)if(!replaced.has(id))doc.addons.push(...replace(id));
 }else if(doc.addons){
  doc.addons=doc.addons.map(addon=>owners.has(addon.sourceId)&&addon.followAll===true?snapshot(addon):addon);
 }
 return doc;
}
export function structuredUpgradeSourceDocument(source,definition){
 return {id:source.document.id,addon_sync:true,edits:{shared:{values:{addon:copy(definition)},restore:[]},
  ...Object.fromEntries(shops.map(shop=>[shop,{values:{},restore:['addon']}]))}};
}
export function applyStructuredUpgrade(document,reference,definition,{scope='link',sources=[],follow=false}={}){
 const doc=copy(document),field=scope==='all'?'goodsId':reference.sourceId?'sourceId':reference.goodsId?'goodsId':'name';
 const matched=doc.parts.filter(part=>String(part[field]??'')===String(reference[field]??''));
 for(const part of matched){
  let source=sources.find(row=>row.sourceId===part.sourceId&&!row.deletedAt&&row.goodsId===part.goodsId);
  if(!part.sourceId){
   const candidates=sources.filter(row=>!row.deletedAt&&(part.goodsId?row.goodsId===part.goodsId:row.name===part.name)),exact=candidates.filter(row=>row.name===part.name);
   source=exact.length===1?exact[0]:candidates.length===1?candidates[0]:null;
   if(source)part.sourceId=source.sourceId;
  }
  const owner=part.sourceId;
  if(!owner)throw Error((doc.name||'配置')+' 的 '+part.slot+' 未绑定输出源，请先选择来源配件再同步加购');
  const tracks=follow&&!!source,row={...copy(definition),sourceId:owner};
  part.upgrade=upgradeAddonDescription(definition);delete part.overviewAddonHidden;
  if(!part.sourceFollow||part.sourceFollow.sourceId!==owner)part.sourceFollow={sourceId:owner};
  part.sourceFollow.upgrade={mode:tracks?'follow':'manual',value:part.upgrade,...(tracks?{sourceValue:part.upgrade,structured:true}:{})};
  if(!doc.addons)doc.addons=[];
  // 同来源出现在多行只存一组，独立加购及其它来源的快照完整保留。
  if(matched.find(row=>row.sourceId===owner)!==part)continue;
  doc.addons=doc.addons.filter(addon=>addon.sourceId!==owner);
  doc.addons.push(...sourceAddonsForSync(row,{follow:tracks,keepEmpty:tracks}));
 }
 return doc;
}
