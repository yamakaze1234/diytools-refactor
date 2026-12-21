import {liteConfigVersion,liteProductKey} from './lite-maintenance-workbook.js';
import {parseArrival} from './price-profit-model.js';
import {readOverviewFeeRate} from './overview-table-model.js';
import {INSTALLMENT_TERMS} from './pricing.js';
import {buildNasOperationPlan} from './nas-operation-plan.js';
import {isLegacyTemplateConfig} from './template-library.js';

const title='轻量维护表调价';
const staleCodes=new Set(['VERSION_CONFLICT','DEPENDENCY_CONFLICT','NOT_FOUND','INVALID_CONFIGURATION_STATE']);
const refusal={
 SKU_ALREADY_USED:'同一店铺已有其他配置使用此 SKU',
 QUOTATION_REVIEW_REQUIRED:'该配置命中报价单复核保护，请先在工作台复核后再修改 SPU/SKU',
 PRODUCT_MEMBERS_CHANGED:'链接成员发生变化，已跳过整链 SPU，请重新读取',
};

// 在保存边界再次核对字段名和单位。提交正文始终从持久化原文复制，避免写入价格页的派生值。
function checkedFields(fields){
 const checked={};
 for(const [key,value] of Object.entries(fields)){
  if(key==='price'&&(value===null||typeof value==='number')&&parseArrival(value)===value)checked.price=value;
  else if(key==='overviewFeeRate'&&typeof value==='number'&&readOverviewFeeRate(value)===value)checked.overviewFeeRate=value;
  else if(key==='installment'&&INSTALLMENT_TERMS.includes(value))checked.installment=value;
  else if((key==='skuId'||key==='spu')&&typeof value==='string'&&(value===''||/^[0-9]{1,30}$/.test(value)))checked[key]=value;
  else throw Error('维护表调价字段或数值无效：'+key);
 }
 if(!Object.keys(checked).length)throw Error('请选择要写回的字段。');
 return checked;
}

/** 只有已确认整批回滚的版本冲突才拆分，未知回执保留原操作号。 */
export async function saveLiteChanges(shop,patches,snapshot,{request,operator,nas,submitNas,hasDrafts}){
 if(shop!==snapshot.shopId||new Set(patches.map(row=>row.id)).size!==patches.length)throw Error('店铺或配置身份已变化。');
 const applied=[],conflicts=[],rows=[];
 const conflict=(id,reason='已保存版本发生变化，请重新核对。')=>conflicts.push({id,reason});
 // 先校验整个计划；遇到不支持的字段不能留下已保存一半的操作。
 const checked=patches.map(row=>({...row,fields:checkedFields(row.fields)}));
 const active=[...snapshot.documents.values()].filter(c=>c.shopId===shop&&!c.deletedAt&&!c.archived&&!isLegacyTemplateConfig(c));
 const byId=new Map(checked.map(p=>[p.id,p])),links=new Map(),issues=new Map();
 // 保存入口独立核对最终编号，不信任弹窗传入的计划。成员与同号占用均取本次快照。
 const ids=checked.filter(p=>Object.hasOwn(p.fields,'spu')||Object.hasOwn(p.fields,'skuId'));
 for(const patch of ids){
  const raw=snapshot.documents.get(patch.id);if(!raw||isLegacyTemplateConfig(raw))continue;
  const key=liteProductKey(raw);
  if(Object.hasOwn(patch.fields,'spu')&&!links.has(key)){
   const members=active.filter(c=>liteProductKey(c)===key);
   links.set(key,members);
   if(members.some(c=>byId.get(c.id)?.fields.spu!==patch.fields.spu)){
    for(const c of members)issues.set(c.id,'缺少整链 SPU 或同链目标编号不一致');
   }
  }
  for(const field of ['skuId','spu']){
   const value=patch.fields[field];if(!value)continue;
   const other=active.find(c=>(field==='skuId'?c.id!==patch.id:liteProductKey(c)!==key)&&
    (c[field]===value||byId.get(c.id)?.fields[field]===value));
   if(other)issues.set(patch.id,field==='spu'?'同一店铺已有其他链接使用此 SPU':
    other.skuId===value&&Object.hasOwn(byId.get(other.id)?.fields??{},'skuId')?'暂不支持同批互换已有 SKU，请先清空其中一条或分两次同步':refusal.SKU_ALREADY_USED);
  }
 }
 for(let i=0;i<checked.length;i+=6){
  const group=await Promise.all(checked.slice(i,i+6).map(async ({id,fields,version})=>{
   const raw=snapshot.documents.get(id);
   if(isLegacyTemplateConfig(raw))return {id,conflict:true,reason:'主机模板不参与轻量维护表同步'};
   if(issues.has(id)||!raw||raw.deletedAt||raw.archived||raw.shopId!==shop||liteConfigVersion(raw,snapshot.mode)!==version)return {id,conflict:true};
   if(!nas)return {id,base:raw,after:{...raw,...fields}};
   let detail;
   try{detail=await nas.maintenanceDetail(id);}catch(error){if(error.code==='NOT_FOUND')return {id,conflict:true};throw error;}
   if(isLegacyTemplateConfig(detail.document))return {id,conflict:true,reason:'主机模板不参与轻量维护表同步'};
   if(detail.version!==version||detail.archived||detail.document?.id!==id||detail.document.shopId!==shop)return {id,conflict:true};
   return {id,action:'replace',expected_version:version,dependencies:detail.dependencies,document:{...detail.document,...fields}};
  }));
  for(const row of group){if(row.conflict)issues.set(row.id,issues.get(row.id)||row.reason||'已保存版本发生变化，请重新核对。');else rows.push(row);}
 }
 async function submit(items,group=null){
  if(await hasDrafts())throw Error('工作台存在未保存编辑或待确认的提交，请先处理。');
  try{
   if(nas){
    const changes=await submitNas(buildNasOperationPlan('configurations',items,{title,group}));
    applied.push(...changes.map(row=>({id:row.configuration_id,version:row.version})));
   }else{
    const operationId=crypto.randomUUID(),body=JSON.stringify({mode:'liteMaintenance',operationId,baseRevision:snapshot.revision,operator,message:title,changes:items});
    const send=()=>request('/api/configs/batch',{method:'POST',body});
    // 原生本机存储依操作号去重；传输中断时只按完全相同的正文重查一次。
    const receipt=await send().catch(error=>{if(error.status&&error.status<500)throw error;return send();});
    if(receipt.operationId!==operationId||receipt.configs?.length!==items.length||
       !receipt.configs.every((row,i)=>row.id===items[i].id))throw Error('本机保存回执不完整，请重新读取差异。');
    applied.push(...receipt.configs.map(row=>({id:row.id,version:liteConfigVersion(row,'local')})));
   }
  }catch(error){
   if(!(nas?staleCodes.has(error.code)||Object.hasOwn(refusal,error.code):error.status===409))throw error;
   if(group||items.length===1){for(const row of items)conflict(row.id,refusal[error.code]||error.message?.includes('SKU')&&error.message||undefined);return;}
   const half=Math.ceil(items.length/2);
   await submit(items.slice(0,half));await submit(items.slice(half));
  }
 }
 try{
  // NAS 按已有协议的字节数限额拆批，便于逐批恢复回执；本机按固定上限执行。
  const grouped=new Set(),prepared=new Map(rows.map(row=>[row.id,row]));
  for(const [link,members] of links){
   const memberIds=members.map(c=>c.id),group={product_id:link,configuration_ids:memberIds};
   for(const id of memberIds)grouped.add(id);
   let reason=memberIds.map(id=>issues.get(id)).find(Boolean);
   const items=memberIds.map(id=>prepared.get(id));
   if(!reason){
    if(nas){
     try{buildNasOperationPlan('configurations',items,{title,group});}
     catch(error){if(!['PLAN_ITEM_TOO_LARGE','GROUP_PLAN_TOO_LARGE'].includes(error.code))throw error;reason='整链 SPU 超出单次服务端请求上限（100 套或 1 MiB），未拆分提交';}
    }else if(items.length>1000)reason='整链 SPU 超出本机单次请求上限（1000 套），未拆分提交';
   }
   if(reason){for(const id of memberIds)if(byId.has(id))issues.set(id,reason);}
   else await submit(items,group);
  }
  for(const [id,reason] of issues)if(byId.has(id))conflict(id,reason);
  const remaining=rows.filter(row=>!grouped.has(row.id));
  const batches=nas&&remaining.length?buildNasOperationPlan('configurations',remaining,{title}).batches.map(b=>b.body.changes):null;
  if(batches){for(const batch of batches)await submit(batch);}
  else for(let i=0;i<remaining.length;i+=64)await submit(remaining.slice(i,i+64));
 }catch(error){
  if(applied.length)throw Error('已有 '+applied.length+' 套保存成功。请核对原表与保存回执后再同步。'+(error.message??error),{cause:error});
  throw error;
 }
 return {applied,conflicts};
}
