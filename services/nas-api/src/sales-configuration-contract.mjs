import {Fault} from './config.mjs';

const nonempty=value=>typeof value==='string'&&value.trim().length>0;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const goods=value=>typeof value==='string'&&/^\d+$/.test(value);

// 发布前逐套检查大象离线销售表的必需字段。错误带回原配置 ID，便于在草稿中修正。
export function validateSalesConfiguration(row,shop,id){
 const check=(ok,field)=>{
  if(!ok)throw new Fault('SALES_PROJECTION_INVALID',409,{configuration_id:id,field});
 };
 check(row?.configuration_id===id&&nonempty(id)&&row.shop_id===shop,'configuration_id');
 check(nonempty(row.spu)&&nonempty(row.name),'spu/name');
 check(row.sku_id===null||nonempty(row.sku_id),'sku_id');
 check(Number.isFinite(row.workspace_order),'workspace_order');
 check(row.price_status==='pending'&&row.arrival_price_cents===null||
  row.price_status==='available'&&positive(row.arrival_price_cents),'arrival_price_cents');
 check([0,6,12,24].includes(row.installment),'installment');

 const lines=new Map(),keys=new Set();
 check(Array.isArray(row.actual_parts)&&row.actual_parts.length<=500,'actual_parts');
 for(const part of row.actual_parts){
  check(nonempty(part.line_id)&&!lines.has(part.line_id)&&nonempty(part.slot)&&nonempty(part.name)&&positive(part.qty),'actual_parts');
  check(part.part_kind==='erp'&&goods(part.goods_id)||
   ['special','unmatched'].includes(part.part_kind)&&part.goods_id===null,'actual_parts.goods_id');
  lines.set(part.line_id,part);
 }
 function targets(refs,mode,used){
  check(Array.isArray(refs)&&(refs.length>0)===(mode==='replace'||mode==='remove'),'original_targets');
  for(const ref of refs){
   const part=lines.get(ref.line_id);
   check(part&&!used.has(ref.line_id)&&part.goods_id===ref.goods_id&&positive(ref.qty)&&ref.qty<=part.qty,'original_targets');
   used.add(ref.line_id);
  }
 }
 function option(key,price){
  check(nonempty(key)&&!keys.has(key),'addon_key/pack_id');
  check(Number.isSafeInteger(price),'additional_price_cents');
  keys.add(key);
 }
 check(Array.isArray(row.addons)&&Array.isArray(row.addon_packs),'addons');
 for(const addon of row.addons){
  option(addon.addon_key,addon.additional_price_cents);
  check(['add','replace'].includes(addon.mode),'addons.mode');
  targets(addon.original_targets,addon.mode,new Set());
  check(Array.isArray(addon.items)&&addon.items.length&&addon.items.every(item=>
   goods(item.goods_id)&&nonempty(item.name)&&positive(item.qty)),'addons.items');
 }
 for(const pack of row.addon_packs){
  option(pack.pack_id,pack.additional_price_cents);
  check(Array.isArray(pack.rules)&&pack.rules.length>0,'addon_packs.rules');
  const used=new Set();
  for(const rule of pack.rules){
   check(['add','replace','remove'].includes(rule.kind),'addon_packs.rules.kind');
   targets(rule.original_targets,rule.kind,used);
   const validTarget=rule.kind==='remove'?rule.target_goods_id===null&&rule.target_name===null&&rule.target_qty===0:
    goods(rule.target_goods_id)&&nonempty(rule.target_name)&&positive(rule.target_qty);
   check(validTarget,'addon_packs.rules.target');
  }
 }
 check(Array.isArray(row.display_parts)&&row.display_parts.every(part=>nonempty(part.display_name)&&positive(part.qty)&&
  Array.isArray(part.addon_keys)&&part.addon_keys.every(key=>keys.has(key))),'display_parts');
}
