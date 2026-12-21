import {companyStoreNames} from './cq360-test-contract.mjs';

const company='https://supabase.cq360.top:33333';
const inventory='/rest/v1/'+encodeURIComponent('库存视图');
const intel=companyStoreNames.intel;
const eligible=goodsId=>typeof goodsId==='string'&&/^\d{1,20}$/.test(goodsId)&&/[1-9]/.test(goodsId);
const distinctStrings=values=>Array.isArray(values)&&values.every(i=>typeof i==='string'&&i)&&new Set(values).size===values.length;
function requireNameAccess(me){
 const p=me?.permissions;
 const who=me?.user?.id;
 if(typeof who!=='string'||!who||!distinctStrings(p?.store_names)||!p.store_names.includes(intel)||
  !Number.isSafeInteger(p.module_levels?.库存)||p.module_levels.库存<1||
  typeof p.all_project_groups!=='boolean'||!distinctStrings(p.project_groups)||
  (!p.all_project_groups&&!p.project_groups.length))throw Error('COMPANY_NAME_SCOPE_DENIED');
 return {who,group:p.project_groups[0]??null,groups:p.project_groups,allGroups:p.all_project_groups};
}

// 只接收精确货号的授权原名。截断、重复、空名称和查无各自留档。
export function inventoryNamesFromResponse(requested,rows,range){
 const issued=new Set(requested),matched=new Map(),result=new Map();
 if(!Array.isArray(rows)||!(rows.length?range==='0-'+(rows.length-1)+'/'+rows.length:range==='*/0'))throw Error('COMPANY_NAME_RESPONSE_INCOMPLETE');
 for(const row of rows){
  const id=row?.goods_id;
  if(!issued.has(id))throw Error('COMPANY_NAME_GOODS_MISMATCH');
  const values=matched.get(id)??[];
  values.push(row);matched.set(id,values);
 }
 for(const id of requested){
  const list=matched.get(id)??[];
  const row=list[0];
  result.set(id,list.length>1?{status:'conflict'}:!row?{status:'not_found'}:
   typeof row.商品名称==='string'&&row.商品名称.trim()?
    {status:'verified',name:row.商品名称,updatedAt:row.同步时间??null}:{status:'not_visible'});
 }
 return result;
}

export async function readAuthorizedCompanyNames(key,ids,fetchImpl=globalThis.fetch){
 if(!/^staff_[A-Za-z0-9_-]{43}$/.test(key))throw Error('COMPANY_ACCESS_KEY_FORMAT');
 const requested=[...new Set(ids)].filter(eligible);
 if(!requested.length)return new Map();
 const read=async(path,options)=>{
  const response=await fetchImpl(new URL(path,company),{...options,redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error(response.status===401||response.status===403?'COMPANY_NAME_SCOPE_DENIED':'COMPANY_NAME_READ_FAILED');
  return response;
 };
 const login=await (await read('/functions/v1/get-key/exchange',{method:'POST',headers:{'X-ACCESS-KEY':key}})).json();
 if(typeof login.access_token!=='string'||!login.access_token||typeof login.apikey!=='string'||!login.apikey)throw Error('COMPANY_NAME_LOGIN_INVALID');
 const headers={apikey:login.apikey,authorization:'Bearer '+login.access_token};
 const me=()=>read('/rest/v1/rpc/me',{method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}'}).then(r=>r.json());
 const initial=requireNameAccess(await me());
 if(login.user?.id!==initial.who)throw Error('COMPANY_NAME_MEMBER_CHANGED');
 // 与工作台默认取第一个获准组的请求格式一致；只取原名字段，沿途按原权限过滤。
 const scopedHeaders={...headers,prefer:'count=exact'};
 if(initial.group)scopedHeaders['X-Project-Group']=Array.from(Buffer.from(initial.group),
  byte=>'%'+byte.toString(16).toUpperCase().padStart(2,'0')).join('');
 const answer=new Map();
 for(let p=0;p<requested.length;p+=40){
  const section=requested.slice(p,p+40);
  const query=new URLSearchParams({select:'goods_id::text,商品名称,同步时间',goods_id:'in.('+section.join(',')+')',order:'goods_id'});
  const reply=await read(inventory+'?'+query,{method:'GET',headers:scopedHeaders});
  for(const [id,row] of inventoryNamesFromResponse(section,await reply.json(),reply.headers.get('content-range')))answer.set(id,row);
 }
 if(JSON.stringify(requireNameAccess(await me()))!==JSON.stringify(initial))throw Error('COMPANY_NAME_SCOPE_CHANGED');
 return answer;
}
