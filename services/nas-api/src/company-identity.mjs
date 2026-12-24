// 使用厂商公开的本人权限 RPC 核验短票；返回值只证明公司员工身份。
import {Fault,requireValue} from './config.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const meEndpoint='https://supabase.cq360.top:33333/rest/v1/rpc/me';
const limit=64*1024;
const staffId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const bearer=/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const publicKey=/^[A-Za-z0-9._~+/=-]{1,2048}$/;
const one=(headers,key)=>headers[key]?.length===1?headers[key][0]:null;
const unavailable=()=>new Fault('COMPANY_VERIFIER_UNAVAILABLE',503);
// 经既有只读核对的线上店名；此投影只描述公司商品范围。
const stores=new Map(Object.entries({
 intel:'DY-英特尔官方旗舰店',
 gigabyte:'DY-技嘉旗舰店',
 jonsbo:'DY-乔思伯官旗',
}));
const names=value=>Array.isArray(value)&&value.length<=1000&&new Set(value).size===value.length&&
 value.every(name=>typeof name==='string'&&name.length>0&&name.length<=128&&name.trim()===name)?new Set(value):null;
// 复用旧回环副本的公司字段合同。公司项目组名称只送回同一厂商的只读库存接口。
export function projectLocalPermissions(permissions){
 const visible=names(permissions.store_names),writes=names(permissions.products?.write_stores);
 const groups=names(permissions.project_groups),all=permissions.all_project_groups,modules=permissions.module_levels;
 const level=value=>Number.isSafeInteger(value)&&value>=0;
 if(!visible||!writes||!groups||typeof all!=='boolean'||!level(modules?.库存)||!level(modules?.核算成本)||
    [...writes].some(name=>!visible.has(name))||visible.size&&!groups.size&&!all||
    writes.size&&modules?.商品管理!==2)return null;
 return {groups:[...groups].sort(),allProjectGroups:all,shops:Object.fromEntries([...stores]
  .filter(([,name])=>visible.has(name)).map(([id,name])=>[id,{edit:writes.has(name),cost:modules.核算成本>0,inventory:modules.库存>0}]))};
}
function companyScope(permissions){
 const visible=names(permissions.store_names),writes=names(permissions.products?.write_stores);
 const selection=grants=>grants?[...stores].filter(([,name])=>grants.has(name)).map(([id])=>id):null;
 const writesConsistent=visible&&writes&&[...writes].every(name=>visible.has(name));
 return {assigned_company_stores:selection(visible),company_product_write_stores:writesConsistent?selection(writes):null};
}


async function readIdentity(response){
 const declared=response.headers.get('content-length');
 if(!response.headers.get('content-type')?.startsWith('application/json')||
    declared!==null&&Number(declared)>limit||!response.body)throw unavailable();
 const reader=response.body.getReader(),chunks=[];
 let length=0;
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   length+=value.byteLength;
   if(length>limit)throw unavailable();
   chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
 }catch{throw unavailable();}
 finally{await reader.cancel().catch(()=>{});}
}

export function createCompanyIdentity({request=fetch, includeLocalPermissions=false, workspacePath=null,projectAccess=false}={}){
 return async (headers,{read=false}={})=>{
  const authorization=one(headers,'authorization'),apikey=one(headers,'apikey');
  requireValue(authorization&&authorization.length<=8200&&bearer.test(authorization)&&
   apikey&&publicKey.test(apikey),'COMPANY_SESSION_REQUIRED',401);
  let response;
  // 仅只读核验遇到快速瞬断时补一次。两次共用原超时，不重放登录建档或业务事务。
  const signal=AbortSignal.timeout(8000),started=performance.now();
  for(let attempt=0;;attempt++){
   try{
   // 地址与 Schema 固定。禁止重定向，绝不转发长效密钥或请求体中的授权字段。
   response=await request(meEndpoint,{method:'POST',redirect:'error',signal,
    headers:{authorization,apikey,'Content-Profile':'api','Content-Type':'application/json'},
    body:'{}'});
    if(![502,503,504].includes(response.status)||response.headers.has('retry-after'))break;
    await response.body?.cancel().catch(()=>{});
   }catch(error){
    if(!['ECONNRESET','ECONNREFUSED','EAI_AGAIN','ETIMEDOUT','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT']
      .includes(error.cause?.code??error.code))throw unavailable();
   }
   if(!read||attempt||signal.aborted||performance.now()-started>1500)throw unavailable();
   await delay(60+Math.random()*60);
  }
  if(response.status===401||response.status===403){
   await response.body?.cancel().catch(()=>{});
   throw new Fault('COMPANY_SESSION_REJECTED',401);
  }
  if(response.status!==200){
   await response.body?.cancel().catch(()=>{});
   throw unavailable();
  }
  const value=await readIdentity(response);
  const {id,name}=value?.user??{};
  requireValue(typeof id==='string'&&staffId.test(id)&&typeof name==='string'&&name.trim()===name&&
   name.length>0&&name.length<=128&&!/[\u0000-\u001f\u007f]/.test(name)&&
   value.permissions&&typeof value.permissions==='object'&&!Array.isArray(value.permissions),
   'COMPANY_IDENTITY_INVALID',403);
  // 全权限职位及公司商品范围均不会生成工作台授权。
  return {issuer:'cq360',subject:id.toLowerCase(),name,company_scope:companyScope(value.permissions),
   // 项目组编号来自固定本人接口，拒绝浮点、精度丢失、重复或缺项，不用可变的组名猜编号。
   ...(projectAccess?{formal:{endpoint:meEndpoint,positions:names(value.user.positions),
    groups:projectIds(value.permissions.project_group_ids),groupNames:names(value.permissions.project_groups),
    shops:names(value.permissions.store_names)}}:{}),
   ...(workspacePath?{formal:{workspace:workspacePath.reduce((entry,field)=>
    entry&&Object.hasOwn(entry,field)?entry[field]:null,value),groups:names(value.permissions.project_groups),
    shops:names(value.permissions.store_names)}}:{}),
   ...(includeLocalPermissions?{local_permissions:projectLocalPermissions(value.permissions)}:{})};
 };
}

function projectIds(ids){
 if(!Array.isArray(ids)||ids.length>1000)return null;
 const result=new Set();
 for(const id of ids){
  if(!(Number.isSafeInteger(id)&&id>0||typeof id==='string'&&/^[1-9]\d{0,18}$/.test(id)))return null;
  result.add(String(id));
 }
 return result.size===ids.length?result:null;
}
