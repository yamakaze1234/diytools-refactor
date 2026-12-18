/** ERP 只读快照应用规则：更新成本与库存，保留本机手工成本和必要的旧绑定信息。 */
import {syncConfigCost} from './config-cost.js';
import {allConfigParts} from './actual-parts.js';
import {isSpecialComponent,normalizeSpecialComponent} from './special-components.js';
import {excludedComponent} from './component-policy.js';
import {clone} from './core.js';
import {sourceCatalog} from './source.js';

// 旧 worker 省略类别，只有明确提供的值才参与比较和写入；null 表示 ERP 已清空。
export function erpCategoryFields(row){
 const value=row.erpCategory;
 if(value===undefined)return {};
 if(value!==null&&(typeof value!=='string'||[...value].length>100||/\p{Cc}/u.test(value)))
  throw Error('ERP 商品类别无效。');
 return {erpCategory:value};
}

// 建源只携带当前货号的查询字段。展示名、核算价和硬件资料由目录单独保存。
export function creationErpFields(row,goodsId){
 if(!row||row.goodsId!==goodsId||row.erpMissing||row.erp===undefined&&row.stockAvailable===undefined&&row.stockIncomingAvailable===undefined)return {};
 return {erpObservation:{goodsId,erp:row.erpUnknown?null:row.erp??null,sku:row.sku??'',
  stockAvailable:row.stockAvailable??null,stockIncomingAvailable:row.stockIncomingAvailable??null}};
}

// 同步必须携带新版视图字段，明确的空值仍代表 ERP 未知。
export const outdatedErpMessage='当前本机 ERP 组件版本过旧，可能将无公司大库记录的商品覆盖为成本空与库存未知。请更新 ERP 组件后重新读取。';
export const isOutdatedErp=error=>error?.code==='ERP_WORKER_OUTDATED'||/\bERP_WORKER_OUTDATED\b/.test(error?.message??'');
export function requireErpSyncObservation(row){
 if(!row||!Object.hasOwn(row,'stockIncomingAvailable')||row.stockIncomingAvailable===undefined||
   !Object.hasOwn(row,'erpCategory')||row.erpCategory===undefined)
  throw Object.assign(Error(outdatedErpMessage),{code:'ERP_WORKER_OUTDATED'});
 if(row.stockIncomingAvailable!==null&&!Number.isFinite(row.stockIncomingAvailable))throw Error('ERP 待入可销库存字段无效');
 return erpCategoryFields(row);
}

export function costRows(catalog,saved=[]){const result=clone(saved.filter(r=>!excludedComponent(r))),seen=new Set(result.map(r=>r.goodsId));for(const r of catalog){if(isSpecialComponent(r)||!r.goodsId||seen.has(r.goodsId)||excludedComponent(r))continue;const same=catalog.filter(x=>x.goodsId===r.goodsId);const tax=new Set(same.map(x=>x.tax));result.push({...(r.erpCategory!==undefined?{erpCategory:r.erpCategory}:{}),goodsId:r.goodsId,name:r.originalName||r.name,erp:r.erp??null,erpMissing:r.erpMissing??false,erpUnknown:r.erpUnknown??(r.erp==null),tax:tax.size===1?r.tax??null:null,stockAvailable:r.stockAvailable??null,stockIncomingAvailable:r.stockIncomingAvailable??null,taxUpdatedAt:r.taxUpdatedAt||null,erpUpdatedAt:r.erpUpdatedAt||null});seen.add(r.goodsId);}return result;}
/** 检查 ERP 返回数据结构，未经校验的快照不进入工作区。 */
export function validateSnapshot(data){if(data.complete!==true||!Array.isArray(data.rows)||!data.rows.length||data.rows.length!==data.total||data.rows.length>100000)throw Error('ERP 分页不完整或返回空数据，已保留旧数据');const ids=new Set();for(const r of data.rows){if(!r||typeof r.goodsId!=='string'||!/^\d{1,20}$/.test(r.goodsId)||r.goodsId==='0'||ids.has(r.goodsId)||typeof r.name!=='string'||!r.name.trim())throw Error('ERP 商品 ID 缺失或重复');ids.add(r.goodsId);erpCategoryFields(r);if(r.stockAvailable!==null&&!Number.isFinite(r.stockAvailable)||r.stockIncomingAvailable!=null&&!Number.isFinite(r.stockIncomingAvailable))throw Error('ERP 可销库存字段无效');if(r.erp!==null&&(!Number.isFinite(r.erp)||r.erp<0))throw Error('ERP 成本字段无效');}return data.rows;}
/** 以读取时基线合并 ERP 行，处理并发本机编辑而非直接覆盖整个状态。 */
export function mergeErp(state,rows,base,at){const next=clone(state);next.sourceCatalog=sourceCatalog(next.sourceCatalog||base);next.costSource=costRows(next.sourceCatalog,next.costSource||[]);const costs=new Map(next.costSource.map(r=>[r.goodsId,r]));const map=new Map(rows.map(r=>[r.goodsId,r]));for(const row of rows){let old=costs.get(row.goodsId);if(!old){if(excludedComponent(row))continue;old={goodsId:row.goodsId,name:row.name,tax:null,taxUpdatedAt:null,erp:null};next.costSource.push(old);costs.set(row.goodsId,old);}old.name=row.name;}
 const update=record=>{if(isSpecialComponent(record)){Object.assign(record,normalizeSpecialComponent(record));return false;}const r=map.get(record.goodsId);if(!r){record.erpMissing=true;return false;}Object.assign(record,erpCategoryFields(r));record.erpName=r.name;record.erpMissing=false;record.stockAvailable=r.stockAvailable;record.stockIncomingAvailable=r.stockIncomingAvailable??null;record.stockUpdatedAt=at;record.erpUnknown=r.erp===null;if(r.erp!==null){record.erp=r.erp;record.erpUpdatedAt=at;}return true;};
 next.costSource.forEach(update);next.costSource=next.costSource.filter(r=>!excludedComponent(r));let matched=0;next.sourceCatalog.forEach(r=>{if(update(r))matched++;});const configIds=[];for(const c of next.configs){if(c.deletedAt)continue;let changed=false;for(const p of allConfigParts(c))if(p.goodsId&&update(p))changed=true;if(changed){c.erpImportedAt=at;configIds.push(c.id);}}return{next,matched,unmatched:next.sourceCatalog.length-matched,excluded:rows.filter(excludedComponent).length,configIds};}
/** 将已确认的手工成本逐项应用，并记录更新时间。 */
export function applyManualCosts(state,entries,at=new Date().toISOString()){const map=new Map(state.costSource.map(r=>[r.goodsId,r]));const ids=new Set();for(const item of entries){if(ids.has(item.goodsId)||!map.has(item.goodsId)||item.tax!==null&&(!Number.isFinite(item.tax)||item.tax<0))throw Error('成本行重复、未匹配或单价无效');ids.add(item.goodsId);}for(const item of entries){
 const row=map.get(item.goodsId);
 Object.assign(row,{tax:item.tax,taxUpdatedAt:at});
 // 显式编辑或恢复会替换旧本机标志。成本表恢复后继续自动跟随。
 for(const key of ['manualTax','nasManualTax','globalTax','nasProvisionalTax'])delete row[key];
 if(!item.follow&&item.tax!==null)row.manualTax=true;
}for(const r of state.sourceCatalog)if(ids.has(r.goodsId)){
 Object.assign(r,{tax:map.get(r.goodsId).tax,taxUpdatedAt:at});
 for(const key of ['manualTax','nasManualTax','globalTax','nasProvisionalTax'])delete r[key];
}const changed=[];for(const c of state.configs){if(c.deletedAt)continue;let hit=false;for(const p of allConfigParts(c))if(ids.has(p.goodsId)){syncConfigCost(p,map.get(p.goodsId).tax);hit=true;}if(hit){c.taxUpdatedAt=at;changed.push(c.id);}}return changed;}

/** 提取浏览器 ERP 数据的作用域身份，供成本源归属检查。 */
export const browserErpScope=info=>info?.browserScope||(info?.scope?.startsWith('sql:')?null:info?.scope);
export class ErpJobs{
 constructor(getScope,getOrigin=()=>null){this.getScope=getScope;this.getOrigin=getOrigin;this.job=null;this.connection=null;}
 status(){if(this.job&&['waiting','running'].includes(this.job.status)&&Date.now()>this.job.expiresAt){this.job.status='failed';this.job.error='ERP 连接或采集超时，已保留旧数据';}return{job:this.job?{id:this.job.id,status:this.job.status,startedAt:this.job.startedAt,completedAt:this.job.completedAt,error:this.job.error,progress:this.job.progress,result:this.job.result}:null,connection:this.connection&&Date.now()-this.connection.seenAt<25000?{account:this.connection.account,warehouse:this.connection.warehouse,depotId:this.connection.depotId}:null};}
 start(){this.status();if(this.job&&['waiting','running'].includes(this.job.status))return this.status();this.job={id:crypto.randomUUID(),status:'waiting',startedAt:new Date().toISOString(),expiresAt:Date.now()+120000};return this.status();}
 identity(data){if(typeof data.clientId!=='string'||!data.clientId||data.clientId.length>100||typeof data.account!=='string'||!data.account.trim()||data.account.length>100||data.warehouse!=='公司大库'||!/^\d+$/.test(data.depotId))throw Error('请先核对 ERP 顶栏账号与公司大库');// 来源由宿主本机配置提供，浏览器上报字段不能自行替换服务身份。
 const origin=this.getOrigin();let parsed;try{parsed=new URL(origin);}catch{throw Error('本机尚未配置 ERP 服务');}if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.pathname!=='/')throw Error('本机 ERP 服务地址无效');const scope=`${parsed.origin}|${data.account}|${data.depotId}`;if(this.getScope()&&this.getScope()!==scope)throw Error('ERP 账号或仓库与上次同步不一致，已停止同步');return scope;}
 poll(data){const scope=this.identity(data);this.status();this.connection={...data,seenAt:Date.now()};const j=this.job;if(!j||!['waiting','running'].includes(j.status)||j.status==='running'&&j.clientId!==data.clientId)return{job:null};if(j.status==='waiting'){Object.assign(j,{status:'running',clientId:data.clientId,scope,token:crypto.randomUUID(),expiresAt:Date.now()+180000});}return{job:{id:j.id,token:j.token}};}
 verify(data){this.status();const j=this.job;const scope=this.identity(data);if(!j||j.status!=='running'||j.id!==data.jobId||j.token!==data.token||j.clientId!==data.clientId||j.scope!==scope)throw Error('同步任务已过期或不属于当前 ERP 页面');return j;}
 progress(data){const j=this.verify(data);j.expiresAt=Date.now()+180000;j.progress=String(data.progress||'正在读取').slice(0,100);return{ok:true};}
 fail(data){const j=this.verify(data);j.status='failed';j.error=String(data.error||'ERP 采集失败').slice(0,200);return{ok:true};}
}
