import {moneyCents} from './pricing.js';

export const erpPriceFilters=[
 ['all','全部'],['up','上涨'],['down','下调'],['same','持平'],['unknown','无法比较'],
];

const normalize=value=>String(value??'').normalize('NFKC').toLowerCase().trim();

// 先按显示精度取分再相减。空值没有比较结果，零是有效单价。
export function erpPriceDelta(before,after){
 const from=moneyCents(before),to=moneyCents(after);
 const cents=from===null||to===null?null:to-from;
 return {from,to,cents,kind:cents===null?'unknown':cents>0?'up':cents<0?'down':'same'};
}

export function erpPreviewRows(rows,showPrices){
 return rows.map(row=>({
  row,search:[normalize(row.name),normalize(row.goodsId)],
  price:showPrices?erpPriceDelta(row.erpBefore,row.erpAfter):null,
 }));
}

export function filterErpPreview(entries,{query='',type='',price='all'}={}){
 const tokens=normalize(query).split(/\s+/).filter(Boolean);
 const candidates=entries.filter(({row,search})=>(!type||row.partType===type)&&
  tokens.every(token=>search.some(value=>value.includes(token))));
 const counts={all:candidates.length,up:0,down:0,same:0,unknown:0};
 for(const entry of candidates)if(entry.price)counts[entry.price.kind]++;
 return {counts,rows:price==='all'?candidates:candidates.filter(entry=>entry.price?.kind===price)};
}
