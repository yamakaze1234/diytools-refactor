/** 侧栏匹配只依赖当前店铺的配置、草稿与已保存摘要。 */
import {actualParts} from './actual-parts.js';
import {isSpecialComponent} from './special-components.js';

export const isSearchGoodsId=value=>typeof value==='string'&&/^\d{1,20}$/.test(value)&&!/^0+$/.test(value);

export function collectActualGoodsIds(config){
 // 仅旧文档缺字段时沿用原配件语义，显式空数组遮盖所有下层值。
 const parts=Object.hasOwn(config,'actualParts')?(Array.isArray(config.actualParts)?config.actualParts:[]):actualParts(config);
 const ids=new Set();
 for(const part of parts){
  if(isSpecialComponent(part))continue;
  const goodsId=part?.goodsId;
  const id=typeof goodsId==='string'?goodsId.trim():Number.isSafeInteger(goodsId)?String(goodsId):'';
  if(isSearchGoodsId(id))ids.add(id);
 }
 return [...ids].sort();
}

// 精确匹配成功后压过整链网址和 SPU 的文本包含。只有摘要时绝不把展示件当实际件。
export function matchSidebarSearch(groups,input,{documents=new Map(),drafts=new Map(),extraIds=new Set()}={}){
 const query=input.trim().toLowerCase();
 const make=(goodsId,groups)=>({query,goodsId,groups,configs:groups.flatMap(group=>group.configs)});
 const filter=match=>groups.flatMap(group=>{
  const configs=match(group);
  return configs.length?[{...group,configs,total:group.configs.length}]:[];
 });
 if(!query)return make(null,groups.map(group=>({...group,total:group.configs.length})));
 if(isSearchGoodsId(query)&&!extraIds.has(query)){
  const matches=filter(group=>group.configs.filter(row=>{
   const document=documents.get(row.id),draft=drafts.get(row.id);
   const ids=document?collectActualGoodsIds(document):Array.isArray(draft?.actualGoodsIds)?draft.actualGoodsIds:row.actualGoodsIds;
   return Array.isArray(ids)&&ids.includes(query);
  }));
  if(matches.length)return make(query,matches);
 }
 return make(null,filter(group=>[group.name,group.url,group.spu].join(' ').toLowerCase().includes(query)?group.configs:
  group.configs.filter(row=>[row.product,row.productUrl,row.spu,row.name,row.version,row.shortName,row.skuId,...(row.parts??[]).map(part=>part.name)]
   .join(' ').toLowerCase().includes(query))));
}
