// 公司接口默认只提供汇总库存。旧 ERP 快照和工作台成本继续由原业务维护。
const PAGE_SIZE=1000;
const MAX_ROWS=100000;
const MAX_AGE=24*60*60*1000;
const MAX_RESULT_AGE=60*1000;
export const exactStockId=value=>typeof value==='string'&&/^\d{1,20}$/.test(value)&&/[1-9]/.test(value);
const quantity=value=>typeof value==='number'&&Number.isFinite(value)?value:null;
const amount=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const time=value=>typeof value==='string'?Date.parse(value.replace(' ','T')+(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)?'':'+08:00')):NaN;
// 区分权限拒绝与回读期间的网络、身份变化，避免误导用户申请额外权限。
const codes={ERP_OPERATOR_REQUIRED:'当前店铺需要工作台运营权限',ERP_STOCK_DENIED:'公司账号未开通库存读取权限',
 ERP_COST_DENIED:'公司账号缺少查看 ERP 单价的成本权限',ERP_STORE_DENIED:'公司账号未分配当前线上店铺',
 ERP_NAS_RECHECK_FAILED:'工作台运营身份复核失败，请检查 NAS 连接并刷新工作台',
 ERP_SESSION_CHANGED:'读取期间登录状态或店铺角色已变化，请刷新后重新预览',
 EMPLOYEE_PERMISSION_UNVERIFIED:'公司员工身份暂时无法核验，请刷新后重试',
 UNAUTHENTICATED:'登录已失效',FORBIDDEN:'无当前店铺库存权限',INVENTORY_GROUP_FORBIDDEN:'无该项目组库存权限',
 REQUEST_TIMEOUT:'库存查询超时',INVALID_API_RESPONSE:'库存响应无效',NETWORK_OR_RESPONSE_ERROR:'库存服务暂不可用'};
const replyError=(reply,body)=>codes[body?.error]??(reply.status===504?codes.REQUEST_TIMEOUT:'库存服务暂不可用');

const partial=()=>({error:'库存仅部分返回，请重试',retry:true});
const changed=()=>({error:'库存快照在读取期间刷新或同步时间不一致，请重试',retry:true});
const invalidId=()=>({error:'库存货号无效、重复或顺序异常，请重试',retry:true});

import {excludedComponent} from './component-policy.js';

// 公司无时区字段按北京时间解释。两行统一显示北京时间，不受电脑区域格式影响。
function displayTime(ms){
 const date=new Date(ms+8*3600000);
 return Number.isFinite(ms)&&Number.isFinite(date.getTime())?date.toISOString().slice(0,19).replace('T',' '):'暂无记录';
}

export const formatStockTime=value=>displayTime(time(value));

// 公司时间只存最近完整读取的源时间。工作台时间另从服务端的三店同步审计读取。
export function createCompanySyncTimes(storage,scope,now=Date.now){
 const key='diy-erp-sync:'+scope+':source';
 let unsaved;
 function save(value){
  // 存储受限时仍展示本次会话的公司时间，不影响读取和同步结果。
  try{storage.setItem(key,JSON.stringify(value));unsaved=undefined;}catch{unsaved=value;}
 }
 function load(){
  if(unsaved!==undefined)return unsaved;
  try{return JSON.parse(storage.getItem(key));}catch{return null;}
 }
 function recordSource(snapshot){
  if(snapshot.error||!snapshot.rows?.size)return;
  let first=Infinity,last=-Infinity;
  for(const row of snapshot.rows.values()){
   const stamp=time(row.updatedAt);
   if(!Number.isFinite(stamp)||stamp>now()+5*60*1000){save(null);return;}
   first=Math.min(first,stamp);last=Math.max(last,stamp);
  }
  save([first,last]);
 }
 function read(){
  const range=load(),first=range?.[0],last=range?.[1];
  const company=Number.isFinite(first)&&Number.isFinite(last)&&first<last?
   displayTime(first)+' 至 '+displayTime(last):displayTime(first);
  return {company};
 }
 return {recordSource,read};
}

export function createCompanyInventory(readPage,now=Date.now,{preferFull=()=>false}={}){
 async function fetchRows(shop,group,goodsId,full,erpPreview,progress){
  const rows=new Map();
  let remaining=null,snapshot=null,after=null;
  while(rows.size<=MAX_ROWS){
   let reply,body;
   try{
    reply=await readPage({shop,after,goodsId,group,...(full?{full:true}:{}),...(erpPreview?{erpPreview:true}:{})});
    body=JSON.parse(reply.body);
   }catch{return {error:codes.NETWORK_OR_RESPONSE_ERROR,denied:[401,403].includes(reply?.status)};}
   if(reply.status!==200)return {error:replyError(reply,body),denied:[401,403].includes(reply.status)};
   const match=/^(?:0-(\d+)|\*)\/(\d+)$/.exec(body?.range??'');
   const page=body?.rows,count=Number(match?.[2]);
   // 全量请求返回可核验的完整首批时，沿用末货号继续分页，避免重复下载。
   const resume=full&&body.companyLive===true&&Array.isArray(page)&&page.length>=PAGE_SIZE&&page.length<count;
   const size=resume?page.length:full?count:goodsId?Math.min(1,count):Math.min(PAGE_SIZE,count);
   if(!match||!Array.isArray(page)||count>MAX_ROWS||(remaining!==null&&count!==remaining)||
      (goodsId&&count>1)||page.length!==size||Number(match[1]??-1)!==page.length-1)return partial();
   // 公司库存整批刷新时统一打时间戳。即使返回快照标识，也核对页内和跨页同步时间。
   const live=body.companyLive===true;
   const compact=body.projection==='erp-preview';
   const stampKey=compact?'t':'同步时间';
   const stamp=page[0]?.[stampKey]??null;
   const revision=body.revision??null;
   if(live&&page.length&&(!Number.isFinite(time(stamp))||page.some(record=>record?.[stampKey]!==stamp)))return changed();
   if(snapshot&&(snapshot.live!==live||snapshot.revision!==revision||
      ((live||revision===null)&&snapshot.stamp!==stamp)))return changed();
   snapshot={live,revision,stamp};
   for(const record of page){
    const id=compact?record?.i:record?.goods_id;
    // PostgreSQL bigint 只有安全整数能无损转为字符串。字符串货号保持原样。
    const key=Number.isSafeInteger(id)&&id>0?String(id):id;
    if(!exactStockId(key)||(goodsId&&goodsId!==key)||rows.has(key)||
       (live&&after!==null&&BigInt(key)<=BigInt(after)))return invalidId();
    // 两种传输表示归一为同一库存行，现有检查仍使用原字段和货号。
    rows.set(key,{
     goodsId:key,name:compact?record.n:record.商品名称,sku:compact?record.s:record.商品编码,
     category:compact?record.k:record.大分类,erp:amount(compact?record.c:record.单价成本),
     total:quantity(compact?record.o:record.总数量),sellable:quantity(compact?record.v:record.可销数),
     available:quantity(compact?record.a:record.最终可销),incoming:quantity(compact?record.q:record.待入可销),
     updatedAt:record[stampKey],
    });
    after=key;
   }
   if(resume){full=false;progress.resumed=true;}
   remaining=count-page.length;
   if(remaining===0)return {rows,checkedAt:now()};
  }
  return {error:'库存记录超出可核对范围'};
 }
 async function query(shop,group,goodsId=null,{erpPreview=false}={}){
  if(!goodsId&&preferFull()){
   const progress={};
   const full=await fetchRows(shop,group,null,true,erpPreview,progress);
   if(!full.error||full.denied)return full;
   // 续读失败丢弃整批，仍只从头补读一次。
   if(progress.resumed)return full.retry?fetchRows(shop,group,null,false,erpPreview):full;
  }
  const first=await fetchRows(shop,group,goodsId,false,erpPreview);
  // 丢弃整次半成品，最多从第一页重读一次。
  return first.retry?fetchRows(shop,group,goodsId,false,erpPreview):first;
 }
 const current=snapshot=>!!snapshot?.rows&&!snapshot.error&&now()-snapshot.checkedAt<=MAX_RESULT_AGE;
 function read(snapshot,goodsId,formalSync=false){
  if(!snapshot||snapshot.error)return {goodsId,reason:snapshot?.error??'尚未查询公司库存'};
  const row=snapshot.rows.get(goodsId);
  if(!row)return {goodsId,reason:snapshot.rows.size?'公司库存视图未找到此货号':'库存视图无可见记录'};
  const age=now()-time(row.updatedAt);
  // 只有正式 ERP 整批同步允许使用超过一天的公司数据。查货、建源、未来时间及本次查询有效期不变。
  if(!Number.isFinite(age)||(!formalSync&&age>MAX_AGE)||age< -5*60*1000)return {...row,available:null,incoming:null,reason:'库存同步时间异常或已过期'};
  if(!current(snapshot))return {...row,available:null,incoming:null,reason:'查询结果已过期，请重查'};
  return {...row,reason:row.available===null?'最终可销数量未返回':''};
 }
 function forErp(snapshot,ids,{strict=false,localApply=false,preserveCategory=false,existing=false,formalSync=false}={}){
  if(snapshot.error)throw Error(snapshot.error);
  if(!snapshot.rows.size&&strict)throw Error('库存视图无可见记录，已保留原库存和成本。');
  const wanted=new Set(ids);
  const rows=[],skus=new Set(),skuCounts=new Map();
  // 只在本机应用前检查完整快照的编码歧义，任何歧义货号都留在原样。
  if(localApply)for(const record of snapshot.rows.values())if(record.sku)skuCounts.set(record.sku,(skuCounts.get(record.sku)??0)+1);
  for(const id of wanted.size?wanted:snapshot.rows.keys()){
   const row=read(snapshot,id,formalSync);
   const complete=typeof row.name==='string'&&row.name.trim()&&typeof row.sku==='string'&&row.sku.trim()&&
    row.sku!=='0'&&row.erp!=null&&row.available!=null&&row.incoming!=null&&(preserveCategory||localApply||typeof row.category==='string');
   // 同步已有货号时，星号只限制新增候选，不影响既有库存。
   if(!existing&&(localApply||preserveCategory)&&excludedComponent(row))continue;
   if(localApply&&(!complete||skuCounts.get(row.sku)!==1))continue;
   if(strict&&(!complete||skus.has(row.sku)))throw Error('货号 '+id+' 缺完整名称、编码、可确认库存或单价成本，或存在重复编码，已保留原库存和成本。');
   if(!row.name?.trim()||!row.sku?.trim()||row.sku==='0')continue;
   skus.add(row.sku);
   rows.push({goodsId:id,name:row.name,sku:row.sku,erp:row.erp,...(localApply||preserveCategory?{}:{erpCategory:row.category}),
    stockAvailable:row.available??null,stockIncomingAvailable:row.incoming??null,stockUpdatedAt:row.updatedAt});
  }
  return {complete:true,total:rows.length,rows};
 }
 // 只读查询保留缺少名称、编码或成本的行，也保留真实零库存。数字查询只匹配完整货号。
 function search(snapshot,query,limit=12){
  if(snapshot.error)throw Error(snapshot.error);
  if(exactStockId(query))return snapshot.rows.has(query)?[read(snapshot,query)]:[];
  const terms=query.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean);
  if(terms.join('').length<2)return [];
  const results=[];
  for(const row of snapshot.rows.values()){
   const searchable=[row.name,row.sku].filter(Boolean).join(' ').normalize('NFKC').toLowerCase();
   if(excludedComponent(row)||!terms.every(term=>searchable.includes(term)))continue;
   results.push(read(snapshot,row.goodsId));
   if(results.length===limit)break;
  }
  return results;
 }
 // 正式预览沿用完整性和编码唯一校验。缺项保留旧值，不能把未知写成零。
 function forFormalErp(snapshot,ids){
  if(snapshot.error)throw Error(snapshot.error);
  if(!ids?.length||!snapshot.rows?.size)throw Error('没有可核对的公司库存，已保留原数据。');
  const result=forErp(snapshot,ids,{localApply:true,preserveCategory:true,existing:true,formalSync:true});
  if(!result.rows.length)throw Error('没有可用的库存和单价记录，请核对货号、库存、单价及权限。原数据已保留。');
  return {...result,companyErp:true};
 }
 // 点查命中与能否建源分开判断。已过期的数量仍由 read 置空，绝不当作零库存或新鲜观察。
 function sourceProduct(snapshot,id){
  if(snapshot.error)throw Error(snapshot.error);
  if(!snapshot.rows.has(id))return {row:null};
  const item=read(snapshot,id);
  const row={goodsId:id,name:item.name,sku:item.sku,erp:item.erp,erpCategory:item.category,
   stockAvailable:item.available,stockIncomingAvailable:item.incoming,stockUpdatedAt:item.updatedAt};
  let reason=item.reason;
  if(excludedComponent(row))reason='商品名称末尾有禁用星号';
  else if(typeof row.name!=='string'||!row.name.trim()||typeof row.sku!=='string'||!row.sku.trim()||row.sku==='0')
   reason='商品名称或编码不完整';
  else if(!reason&&(row.erp==null||row.stockIncomingAvailable==null))reason='ERP 单价或待入可销数量未返回';
  return {row,reason};
 }
 // 新建来源只接受完整且编码唯一的非星号商品，分类只用于新记录。
 function forSource(snapshot,ids=[]){
  const result=forErp(snapshot,ids,{localApply:true});
  for(const row of result.rows){
   const category=snapshot.rows.get(row.goodsId)?.category;
   if(typeof category==='string'&&category.trim())row.erpCategory=category;
  }
  return result;
 }
 return {query,read,forErp,forFormalErp,forSource,sourceProduct,current,search};
}

// 仅向显示及库存校验提供新数量。保留成本行及人工价格，并补齐有货号但缺少成本的配件。
export function companyStockRows(client,snapshot,costs,extraIds=[]){
 const existing=new Set(costs.map(row=>row.goodsId));
 const extras=[...new Set([...extraIds])].filter(id=>exactStockId(id)&&!existing.has(id));
 return [...costs,...extras.map(goodsId=>({goodsId}))].map(row=>{
  const result=client.read(snapshot,row.goodsId);
  return {...row,companyStock:true,stockAvailable:result.available??null,stockIncomingAvailable:result.incoming??null,
   stockUpdatedAt:result.updatedAt??null,stockReason:result.reason};
 });
}
