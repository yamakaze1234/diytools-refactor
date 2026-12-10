import {totals} from './core.js';
import {pricing} from './pricing.js';
import {overviewTableTotals} from './overview-table-model.js';

export function snap99(value){
 const amount=Math.round(Number(value)),hundred=Math.floor(amount/100),tens=Math.floor(amount/10)%10;
 return tens>=5?hundred*100+99:Math.max(99,(hundred-1)*100+99);
}

// 核算利润扣分期费，ERP 利润固定扣 2%。预览、现算和草稿复核共用公式。
export function targetArrival(config,raw,quote,kind,target){
 const tax=kind==='tax';
 const base=tax?overviewTableTotals(config,raw,quote,{price:0}).fee:raw.erp;
 const installmentRate=quote.term===24?10:quote.percent||0;
 const keep=tax?1-installmentRate/100:1-0.02;
 if(tax&&quote.term==null||base==null||!(keep>0))return null;
 const price=Math.round((target+Number(base))/keep);
 return price>=0&&config.overviewPrice99?snap99(price):price;
}

export function priceForTarget(config,settings,kind,target){
 const quote=pricing(config,settings);
 return targetArrival(config,totals(config,settings,quote),quote,kind,target);
}
