// 只认商品分区和空链接标记。未保存编辑、缺号、跨店或移除不能当作草稿放行。
export const isProductDraft=c=>c?.productDraft===true||c?.emptyLinkDraft===true;
export const replaceable=c=>!c.deletedAt&&!isProductDraft(c);
export function matchingScope(ids,configs,shopId){
 const byId=new Map(configs.filter(c=>!c.deletedAt&&c.shopId===shopId).map(c=>[c.id,c]));
 if(new Set(ids).size!==ids.length||ids.some(id=>!byId.has(id)))
  throw Error('记录中的配置已移除、重复或不属于当前店铺。');
 const valid=ids.filter(id=>!isProductDraft(byId.get(id)));
 return {ids:valid,skipped:ids.length-valid.length};
}
