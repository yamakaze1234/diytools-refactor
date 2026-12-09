/** Agent 与界面共享的定点变更计划：纯预览、完整基线核验，不保存或导图。 */
import {markSourceFieldManual,setReplacementDisplayName} from './source-follow.js';
import {ensureActualParts,syncActualParts} from './actual-parts.js';
import {replaceSourcePart,preferredSourceRows} from './source.js';
import {selectableComponents} from './component-policy.js';
import {withSpecialPresets} from './special-components.js';
import {suggestedName} from './legacy-names.js';
import {syncPosterShortName} from './short-name-poster.js';

const copy=value=>structuredClone(value);
// 原生任务经 JSON 传递，预览时先移除对象中的 undefined；null 和实际字段值仍严格比较。
function transportPlan(value){
 if(Array.isArray(value))return value.map(transportPlan);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).map(([k,v])=>[k,transportPlan(v)]));
 return value;
}
const fail=message=>{throw Error(message);};
function object(value,allowed,label){
 if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))fail(`${label}必须为对象`);
 if(Object.keys(value).some(key=>!allowed.includes(key)))fail(`${label}包含未知字段`);
}
function text(value,label,{empty=false,max=4096}={}){
 if(typeof value!=='string'||(!empty&&!value.trim())||value.length>max)fail(`${label}必须为${empty?'':'非空'}字符串，最多 ${max} 个字符`);
 return value;
}
function qty(value){if(!Number.isSafeInteger(value)||value<1)fail('数量必须是可精确表示的正整数');return value;}
// 递归比较完整业务对象，区分缺失字段和显式 undefined，不依赖对象键的插入顺序。
function same(a,b){
 if(Object.is(a,b))return true;
 if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
 const x=Object.keys(a).sort(),y=Object.keys(b).sort();
 return x.length===y.length&&x.every((key,i)=>key===y[i]&&same(a[key],b[key]));
}
function requestFields(request){
 object(request,['shopId','targets','action','holdSales','batchLabel'],'请求');text(request.shopId,'shopId');
 if(Object.hasOwn(request,'holdSales')&&typeof request.holdSales!=='boolean')fail('holdSales 必须为布尔值');
 if(Object.hasOwn(request,'batchLabel')){
  text(request.batchLabel,'batchLabel',{max:200});
  if(request.batchLabel.includes('\u0000'))fail('batchLabel 包含无效字符');
 }
}
// 预览摘要保留用户的显式选择，NAS 模式的默认值由 NAS 工作流补齐。
const salesSummary=({holdSales,batchLabel})=>({holdSales,batchLabel});
function requestInput(request){
 requestFields(request);
 if(!Array.isArray(request.targets)||request.targets.length<1||request.targets.length>64)fail('每次必须选择 1 至 64 个目标');
 const seen=new Set();
 for(const target of request.targets){
  object(target,['configId','partIndex','expectedGoodsId','expectedSourceId'],'目标');text(target.configId,'configId');
  if(!Number.isSafeInteger(target.partIndex)||target.partIndex<0)fail('partIndex 必须为非负整数');
  const key=JSON.stringify([target.configId,target.partIndex]);if(seen.has(key))fail('目标配件位置重复');seen.add(key);
  for(const key of ['expectedGoodsId','expectedSourceId'])if(Object.hasOwn(target,key))text(target[key],key,{empty:true});
 }
 const action=request.action;
 object(action,['type','value','sourceId','quantity','displayName'],'操作');
 const allowed={displayName:['type','value'],upgrade:['type','value'],replace:['type','sourceId','quantity','displayName'],quantity:['type','quantity']}[action.type];
 if(!allowed||Object.keys(action).some(key=>!allowed.includes(key)))fail('操作类型或字段无效');
 if(action.type==='displayName')text(action.value,'展示名称',{empty:true,max:200});
 if(action.type==='upgrade')text(action.value,'升级描述',{empty:true,max:10000});
 if(action.type==='replace'){
  text(action.sourceId,'sourceId');
  if(Object.hasOwn(action,'displayName'))text(action.displayName,'展示名称',{empty:true,max:200});
 }
 if(action.type==='quantity'||Object.hasOwn(action,'quantity'))qty(action.quantity);
}
function replacement(state,request){
 const shopId=request.shopId,sourceId=request.action.sourceId;
 // 与店铺输出源选择器相同：特殊预设、成本合并及星号禁用规则都由现有模块处理。
 const rows=withSpecialPresets((state.sourceCatalog||[]).filter(row=>(row.shopId||'intel')===shopId),shopId,state.shopSettings?.[shopId]?.purgedSourcePresets);
 const selected=rows.filter(row=>row.sourceId===sourceId);
 if(selected.length!==1)fail('替换输出源不存在、跨店铺或不唯一');
 const raw=selected[0];
 const effective=preferredSourceRows(selectableComponents(selected,state.costSource||[]),state.costSource||[])[0];
 if(!effective||effective.deletedAt||!effective.name)fail('替换输出源不可选用');
 return {effective:copy(effective),baseline:{row:copy(raw),costs:copy((state.costSource||[]).filter(row=>row.goodsId===raw.goodsId))}};
}

/** 按完整配置生成可审查快照；不会修改 state、request 或输出源。 */
export function buildAgentPlan(state,request){
 if(request?.action?.type==='configFields')return buildConfigFieldsPlan(state,request);
 requestInput(request);
 if(!state||!Number.isSafeInteger(state.revision)||state.revision<0||!Array.isArray(state.configs))fail('工作区版本或配置无效');
 const action=request.action,groups=new Map();
 for(const target of request.targets){
  const matches=state.configs.filter(config=>config.id===target.configId);
  if(matches.length!==1)fail('目标配置不存在或不唯一');
  const before=matches[0];
  if(before.deletedAt||(before.shopId||'intel')!==request.shopId)fail('目标配置已删除或不属于指定店铺');
  if(!Array.isArray(before.parts)||!before.parts[target.partIndex]||typeof before.parts[target.partIndex]!=='object'||Array.isArray(before.parts[target.partIndex])||!Object.keys(before.parts[target.partIndex]).length)fail('目标配件不存在');
  if(before.__workbenchSummary)fail('目标配置尚未完整加载');
  const part=before.parts[target.partIndex];
  for(const [expected,field] of [['expectedGoodsId','goodsId'],['expectedSourceId','sourceId']]){
   if(Object.hasOwn(target,expected)&&String(part[field]??'')!==target[expected])fail('目标配件身份已变化');
  }
  if(!groups.has(before.id))groups.set(before.id,{before,targets:[]});
  groups.get(before.id).targets.push(target);
 }
 const source=action.type==='replace'?replacement(state,request):null;
 const changes=[],baselines=[];
 for(const {before,targets} of groups.values()){
  const after=copy(before);baselines.push({id:before.id,before:copy(before)});
  // 旧配置先冻结编辑前的实际 BOM，展示文案编辑不能通过 fallback 偷改核算内容。
  if(after.actualParts===null)delete after.actualParts;
  if(!Array.isArray(after.actualParts))ensureActualParts(after);
  for(const target of targets){
   const part=after.parts[target.partIndex];
   if(action.type==='displayName'){
    const value=action.value.trim();
    if(!value||value===part.name)delete part.displayName;else part.displayName=value;
    markSourceFieldManual(part,'name');
   }else if(action.type==='upgrade'){
    part.upgrade=action.value;markSourceFieldManual(part,'upgrade');
   }else if(action.type==='replace'){
    replaceSourcePart(after,target.partIndex,source.effective);
    if(Object.hasOwn(action,'quantity'))part.qty=action.quantity;
   }else part.qty=action.quantity;
  }
  if(action.type==='replace'||action.type==='quantity')syncActualParts(after,before.parts);
  // 先按真实来源同步实际 BOM，再写展示名，防止手工跟随状态进入实际配件。
  if(action.type==='replace'&&action.displayName){
   for(const target of targets)setReplacementDisplayName(after.parts[target.partIndex],action.displayName);
  }
  if(after.shortNameAuto){
   const name=suggestedName(after,after.nameFormat||'compact');
   if(after.shortName!==name){after.shortName=name;syncPosterShortName(after);}
  }
  if(!same(before,after))changes.push({id:before.id,productId:before.productId,name:before.name,product:before.product,before:copy(before),after,targets:copy(targets)});
 }
 return transportPlan({baseRevision:state.revision,shopId:request.shopId,request:copy(request),changes,sources:source?[copy(source.effective)]:[],sourceBaselines:source?[copy(source.baseline)]:[],baselines,summary:{action:action.type,targetCount:request.targets.length,configCount:groups.size,changedConfigCount:changes.length,...salesSummary(request)}});
}

/** 定点维护到手价、SKU 和运营费率；保留其余配置字段。 */
function buildConfigFieldsPlan(state,request){
 requestFields(request);
 object(request.action,['type'],'操作');
 if(!Array.isArray(request.targets)||!request.targets.length||request.targets.length>64)fail('每次必须选择 1 至 64 个目标');
 if(!state||!Number.isSafeInteger(state.revision)||state.revision<0||!Array.isArray(state.configs))fail('工作区版本或配置无效');
 const seen=new Set(),changes=[],baselines=[],replacements=new Map();
 for(const target of request.targets){
  object(target,['configId','expected','changes'],'目标');text(target.configId,'configId');
  if(seen.has(target.configId))fail('目标配置重复');seen.add(target.configId);
  object(target.expected,['spu','shortName','price','skuId','overviewFeeRate'],'原值');
  for(const key of ['spu','shortName'])text(target.expected[key],key);
  object(target.changes,['price','skuId','overviewFeeRate'],'变更');
  if(!Object.keys(target.changes).length)fail('变更不能为空');
  const matches=state.configs.filter(c=>c.id===target.configId);
  if(matches.length!==1)fail('目标配置不存在或不唯一');
  const before=matches[0];
  if(before.deletedAt||(before.shopId||'intel')!==request.shopId||before.__workbenchSummary)fail('配置已删除、跨店铺或尚未完整加载');
  for(const key of Object.keys(target.changes)){
   if(!Object.hasOwn(target.expected,key))fail('缺少待修改字段原值');
   const value=target.changes[key];
   if(key==='price'&&(typeof value!=='number'||!Number.isFinite(value)||value<0||!Number.isSafeInteger(Math.round(value*100))||Math.abs(value*100-Math.round(value*100))>1e-7))fail('到手价必须是非负金额，最多两位小数');
   if(key==='skuId'&&(typeof value!=='string'||!/^\d{1,64}$/.test(value)))fail('SKU 必须是 1 至 64 位数字字符串');
   if(key==='overviewFeeRate'&&(!Number.isFinite(value)||value<0||value>30||Math.abs(value*10000-Math.round(value*10000))>1e-7))
    fail('运营费率须为 0–30 的数值，最多四位小数');
  }
  for(const [key,value] of Object.entries(target.expected))if(!same(before[key]??null,value))fail(`配置 ${key} 原值已变化，请重新读取`);
  const after={...copy(before),...copy(target.changes)};
  baselines.push({id:before.id,before:copy(before)});replacements.set(before.id,after);
  if(!same(before,after))changes.push({id:before.id,productId:before.productId,name:before.name,product:before.product,before:copy(before),after,targets:[copy(target)]});
 }
 // 只检查本批写入的 SKU，既有无关重复不阻止价格修改。
 for(const target of request.targets.filter(t=>Object.hasOwn(t.changes,'skuId'))){
  const after=replacements.get(target.configId);
  const matches=state.configs.map(c=>replacements.get(c.id)||c).filter(c=>!c.deletedAt&&(c.shopId||'intel')===request.shopId&&c.spu===after.spu&&c.skuId===after.skuId);
  if(matches.length!==1)fail('同店铺 SPU 下 SKU 重复');
 }
 return transportPlan({baseRevision:state.revision,shopId:request.shopId,request:copy(request),changes,sources:[],sourceBaselines:[],baselines,summary:{action:'configFields',targetCount:seen.size,configCount:seen.size,changedConfigCount:changes.length,...salesSummary(request)}});
}

/** 保存前拒绝版本、界面配置、输出源或预览计划本身的任何变化。 */
export function validateAgentPlan(state,plan){
 if(!plan||state?.revision!==plan.baseRevision)fail('工作区版本已变化，请重新预览');
 const current=buildAgentPlan(state,plan.request);
 if(!same(current,plan))fail('配置、输出源或变更计划已变化，请重新预览');
 return true;
}
