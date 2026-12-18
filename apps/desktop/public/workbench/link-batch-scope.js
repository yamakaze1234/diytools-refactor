import {replaceable} from './product-drafts.js';

// 弹窗固定打开时的店铺、链接与分区。先按原始勾选核对身份，不能过滤后只写剩余配置。
export function linkBatchScope(api,productId,{shopOnly=false}={}){
 const initial=api.getConfigs().filter(c=>c.productId===productId&&!c.deletedAt);
 const shop=api.shopId??initial[0]?.shopId;
 const draft=!shopOnly&&initial.some(c=>c.productDraft===true);
 const zone=draft?'草稿区':'链接区';
 // 仅 NAS 链接内的本地编辑可使用草稿范围，全店和直接提交仍使用正式过滤条件。
 const allowed=c=>c.shopId===shop&&(draft?api.draftFirst&&!c.deletedAt&&!c.emptyLinkDraft&&c.productDraft===true&&c.productId===productId:replaceable(c));
 const read=(scope, included)=>{
  const fail=error=>({rows:[],error,label:zone+' · '+error});
  const all=api.getConfigs();
  if(api.currentShopId&&api.currentShopId()!==shop)return fail('当前店铺已切换，请重新打开');
  if(!shopOnly&&!all.some(c=>c.productId===productId&&c.shopId===shop&&!c.deletedAt&&(c.productDraft===true)===draft))
   return fail('当前链接已移除或切换分区，请重新打开');
  if(!shopOnly&&api.currentProductId&&api.currentProductId()!==productId)return fail('当前链接已切换，请重新打开');
  const link=scope==='link';
  const ids=link?null:scope==='shop'?[...included]:api.getSelectedIds();
  const wanted=ids&&new Set(ids);
  const rows=all.filter(c=>link?c.productId===productId:wanted.has(c.id));
  if(ids&&(wanted.size!==ids.length||rows.length!==ids.length)||new Set(rows.map(c=>c.id)).size!==rows.length||
    rows.some(c=>c.shopId!==shop||c.deletedAt))return fail('勾选包含跨店、重复或已移除的配置，请重新选择');
  if(!rows.length)return fail(link?'当前链接没有可修改的配置':'尚未勾选配置，请先在左侧勾选');
  if(rows.some(c=>c.emptyLinkDraft))return fail('空链接不能批量修改，请先添加配件');
  if(rows.some(c=>(c.productDraft===true)!==draft))return fail('草稿区和链接区不能混选或跨区修改，请重新勾选');
  if(draft&&rows.some(c=>c.productId!==productId))return fail('草稿区仅支持当前链接，请取消其他链接的勾选');
  if(rows.some(c=>!allowed(c)))return fail('商品草稿暂不支持此操作');
  const label=zone+' · 范围内 '+rows.length+' 套配置 · '+new Set(rows.map(c=>c.productId)).size+' 个链接'+(draft?' · 仅应用到本机，确认后请手动保存到服务端':'');
  return {rows,label};
 };
 // 只保留身份，不把工作台对象和未保存的配件快照带进服务端请求。
 function capture(scopes,included){
  const keys=[...new Set(scopes)];
  const snapshot=()=>keys.map(scope=>{
   const {rows,error}=read(scope,included);
   if(error)throw Error(error);
   return rows.map(c=>JSON.stringify([c.shopId,c.productId,c.id])).sort();
  });
  const initial=snapshot(),ids=new Set(initial.flat());
  return changes=>{
   if(JSON.stringify(snapshot())!==JSON.stringify(initial)||changes.some(({id,before,after})=>
    [before,after].some(c=>!allowed(c)||c.id!==id||!ids.has(JSON.stringify([c.shopId,c.productId,id])))))
    throw Error('勾选范围或配置分区已变化，请重新预览');
  };
 }
 return {draft,zone,read,capture,allowed};
}
