/** 勾选配置只读取已保存实际配件；价格表不持久化或自动查询 ERP 匹配状态。 */
import {isSpecialComponent} from './special-components.js';
import {shopErpExtras} from './erp-default-extras.js';
import {actualParts} from './actual-parts.js';

const isBlankPart=part=>!isSpecialComponent(part)&&!String(part?.name??'').trim()&&!String(part?.goodsId??'').trim();
const valueText=value=>String(value??'').trim()?`「${String(value)}」`:'（当前为空）';
const partLabel=({slot,partName})=>slot?`槽位「${slot}」${partName?` 配件「${partName}」`:''} · `:'';

function checkSnapshot(config,settings,{version=null,costs=[]}={},indexes){
 const shopId=String(settings.erpShopId||{intel:'76',gigabyte:'32',jonsbo:'33'}[config.shopId]||'');
 const problems=[];
 if(!['76','32','33'].includes(shopId))problems.push({message:`ERP 店铺 ID${valueText(shopId)}无效（须为 76 / 32 / 33）。`});
 for(const [label,value] of [['SPU',config.spu],['SKU',config.skuId]]){
  if(!String(value??'').trim())problems.push({message:`缺少 ${label}（当前为空）。`});
  else if(!/^\d{1,24}$/.test(value)||(typeof value==='number'&&!Number.isSafeInteger(value)))
   problems.push({message:`${label}${valueText(value)}无效（须为 1–24 位数字）。`});
 }
 // 一批已保存配置通常共用同一份成本库，每次冻结只为同一数组建一次索引。
 if(!indexes.has(costs))indexes.set(costs,new Map(costs.map(row=>[String(row.goodsId),row])));
 const index=indexes.get(costs);
 let shipped=0;
 // 在冻结前移除空槽位。旧 ERP 组件接收的明细结构和出货规则保持兼容。
 const parts=actualParts(config).filter(part=>!isBlankPart(part)).map(part=>{
  const goodsId=String(part.goodsId??''),qty=Number(part.qty),name=part.name??'';
  const erpName=index.get(goodsId)?.name||part.erpName||name,special=isSpecialComponent(part);
  if(!special&&!erpName.includes('【写配置用/不会出货】')){
   shipped++;
   const reasons=[];
   if(!goodsId.trim())reasons.push('缺少有效 GoodID（当前为空；如不出货请设为特殊配件）');
   else if(!/^[1-9]\d{0,19}$/.test(goodsId)||(typeof part.goodsId==='number'&&!Number.isSafeInteger(part.goodsId)))
    reasons.push(`GoodID${valueText(goodsId)}无效（须为 1–20 位正整数）`);
   if(!['number','string'].includes(typeof part.qty)||!Number.isSafeInteger(qty)||qty<1)
    reasons.push(`数量${valueText(part.qty)}无效（须为正整数）`);
   else if(qty>1000000)reasons.push(`数量${valueText(part.qty)}无效（最多 1000000 件）`);
   if(reasons.length)problems.push({slot:part.slot||'未命名槽位',partName:name||erpName,message:reasons.join('；')});
  }
  return {goodsId,qty,name,erpName,special};
 });
 if(!shipped)problems.push({message:'排除特殊件、非出货件和空行后没有实际出货配件。'});
 if(problems.length)return {issue:{configId:config.id,shopId,product:config.product,name:config.name,
  shortName:config.shortName!==config.name?config.shortName:'',spu:String(config.spu??'').trim(),sku:String(config.skuId??'').trim(),problems}};
 return {snapshot:{configId:config.id,localShopId:config.shopId,shopId,spu:config.spu,sku:config.skuId,name:config.shortName||config.name,saved:true,savedVersion:version,
  actualParts:parts,extras:shopErpExtras(config.shopId,settings)}};
}

export function matchingSnapshots(entries,{allowIssues=false}={}){
 const items=[],issues=[],indexes=new Map();
 for(const {config,settings,options} of entries){
  const {snapshot,issue}=checkSnapshot(config,settings,options,indexes);
  if(!issue){items.push(snapshot);continue;}
  issues.push(issue);
  // 混合批次仅为异常行发送定位信息和原因，不构造可写的配件明细。
  if(allowIssues)items.push({configId:issue.configId,shopId:issue.shopId,spu:issue.spu,sku:issue.sku,
   name:issue.name||issue.configId,saved:true,validationIssue:Array.from(issue.problems.map(p=>partLabel(p)+p.message).join('；')).slice(0,200).join('')});
 }
 if(issues.length&&(!allowIssues||issues.length===entries.length)){
  const count=issues.reduce((total,issue)=>total+issue.problems.length,0),first=issues[0];
  const identity=[first.product,first.name||first.configId,first.shortName,first.spu&&`SPU ${first.spu}`,first.sku&&`SKU ${first.sku}`].filter(Boolean).join(' / ');
  const summary=`发现 ${issues.length} 套配置、共 ${count} 处校验问题，请修正并保存后重新预览。`;
  const details=(entries.length===1?first.problems:first.problems.slice(0,1)).map(problem=>partLabel(problem)+problem.message).join('；');
  throw Object.assign(Error(`${summary} ${identity} · ${details}`),{code:'MATCHING_VALIDATION',issues,summary});
 }
 return items;
}

export function matchingSnapshot(config,settings,options){
 return matchingSnapshots([{config,settings,options}])[0];
}
export const matchingStamp=items=>JSON.stringify(items);

let requestTail=Promise.resolve();
export function erpMatchingRequest(input){
 // 页面内共享同一原生 worker；排队覆盖完整请求周期，并将失败仅交给本次调用者。
 const result=requestTail.then(()=>sendErpRequest(input));
 requestTail=result.catch(()=>{});
 return result;
}

async function sendErpRequest(input){
 if(window.workbenchErpRequest){try{return await window.workbenchErpRequest(input);}catch(error){throw error instanceof Error?error:Error(typeof error==='string'?error:'本机 ERP 请求未完成。');}}
 // 浏览器验收使用同一协议的 mock 路由；正式客户端由上方原生桥接固定 worker。
 const response=await fetch('/api/erp-matching',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
 const result=await response.json();if(!response.ok||result.ok===false)throw Error(result.error?.message||result.error||'本机 ERP 请求未完成。');return result.result??result;
}
