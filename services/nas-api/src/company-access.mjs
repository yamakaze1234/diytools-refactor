// 扫码使用已核验项目组和店权的交集，旧账号使用同一请求内核验的 NAS 会话及本店有效角色。
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {Fault,requireValue} from './config.mjs';
import {createCompanyIdentity} from './company-identity.mjs';

const stores=new Map(Object.entries({
 'DY-英特尔官方旗舰店':'intel','DY-技嘉旗舰店':'gigabyte','DY-乔思伯官旗':'jonsbo',
}));
const normalized=value=>typeof value==='string'&&value.length>0&&value.length<=128&&value.trim()===value&&
 !/\p{Cc}/u.test(value)?value.normalize('NFC'):null;
const deny=()=>new Fault('FORBIDDEN',403);
const sensitive=/^(?:erp|tax|defaultTax|nasManualTax|(?:nas|manual)?TaxOverride|(?:erp|tax)(?:Price|Cost|Profit|Missing|Unknown|UnitCents)|cost|costs|profit|margin|manualTax|unitCost|originalCost|profitHistory|costPolicy|erp_unit_cents|tax_unit_cents|cost_policy|sourceText)$/i;
function withoutCosts(value){
 if(Array.isArray(value))return value.map(withoutCosts);
 if(!value||typeof value!=='object')return value;
 return Object.fromEntries(Object.entries(value).filter(([key])=>!sensitive.test(key)).map(([key,item])=>
  [key,key==='costSource'?[]:withoutCosts(item)]));
}

export function parseCompanyAccess(raw){
 let config;
 try{config=JSON.parse(raw);}catch{throw new Fault('INVALID_COMPANY_ACCESS_MAPPING');}
 const {providerWorkspace,workspacePath,rules}=config??{};
 const check=value=>requireValue(value,'INVALID_COMPANY_ACCESS_MAPPING');
 // 单一公司服务按固定签发来源、NAS 工作区和部署三者绑定，不伪造厂商工作区字段。
 if(config?.mode==='cq360-project-v1'){
  check(config.workspace==='workbench-main'&&normalized(config.deploymentId)&&
   config.endpoint==='https://supabase.cq360.top:33333/rest/v1/rpc/me'&&
   !workspacePath&&!providerWorkspace&&Array.isArray(rules)&&rules.length>0&&rules.length<=1000);
  const keys=new Set();
  const approved=rules.map(rule=>{
   check(rule&&typeof rule==='object'&&Object.keys(rule).every(key=>['groupId','groupName','position','store','role'].includes(key)));
   const {groupId,groupName,position,store,role}=rule;
   check(groupName===undefined||typeof groupName==='string'&&normalized(groupName)===groupName);
   const shop=stores.get(store),key=JSON.stringify([groupId,position,shop]);
   check(typeof groupId==='string'&&/^[1-9]\d{0,18}$/.test(groupId)&&normalized(position)===position&&
    typeof position==='string'&&shop&&['viewer','operations'].includes(role)&&!keys.has(key));
   keys.add(key);
   return {groupId,groupName,position,shop,role};
  });
  return {projectAccess:true,workspace:config.workspace,deploymentId:config.deploymentId,endpoint:config.endpoint,approved};
 }
 check(config?.mode===undefined);
 check(normalized(providerWorkspace)&&Array.isArray(workspacePath)&&workspacePath.length>=1&&workspacePath.length<=3&&
  workspacePath.every(field=>typeof field==='string'&&/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(field)&&
   !['constructor','prototype'].includes(field))&&Array.isArray(rules)&&rules.length<=1000);
 const groups=new Map();
 for(const rule of rules){
  check(rule&&typeof rule==='object'&&!Array.isArray(rule));
  const {group,store,role}=rule;
  const name=normalized(group),shop=stores.get(normalized(store));
  check(name&&shop&&['viewer','operations'].includes(role));
  if(!groups.has(name))groups.set(name,new Map());
  check(!groups.get(name).has(shop));
  groups.get(name).set(shop,role);
 }
 return {providerWorkspace,workspacePath,groups};
}

export function createFormalCompanyAccess(mapping,{workspace,deploymentId,legacy,storeFor,projectDb,
 localSession=null,beforeCommitReuseMs=0,now=()=>Date.now(),
 verify=mapping&&createCompanyIdentity({workspacePath:mapping.workspacePath,projectAccess:mapping.projectAccess})}){
 if(mapping?.projectAccess)requireValue(workspace===mapping.workspace&&deploymentId===mapping.deploymentId&&projectDb,
  'INVALID_COMPANY_ACCESS_MAPPING');
 const context=new AsyncLocalStorage();
 // 每个部署、工作区及公司映射实例独享队列。只合并尚未发出验票的读取，
 // 确保公司核验发生在每个请求到达之后。队列键不保存明文凭证。
 const pending=new Map();
 const verifyRead=proof=>{
  const key=createHash('sha256').update(JSON.stringify([proof.authorization,proof.apikey])).digest('hex');
  if(pending.has(key))return pending.get(key);
  if(pending.size>=256)return verify(proof,{read:true});
  // 仅收集同一轮 I/O 就绪的请求，不给串行读取增加固定等待。
  const batch=new Promise(done=>setImmediate(done)).then(()=>{
   // 先封批再查询，后来的请求不能复用撤权前的在途结果或失败结果。
   pending.delete(key);
   return verify(proof,{read:true});
  });
  pending.set(key,batch);
  return batch;
 };
 const resolve=async(proof,options={})=>{
  const verified=await (options.batchRead?verifyRead(proof):verify(proof,{read:options.loginRead===true}));
  const {workspace:provider,groups,shops}=verified.formal??{};
  if(verified.issuer!=='cq360'||!(groups instanceof Set)||!(shops instanceof Set)||
     [...groups,...shops].some(name=>!normalized(name)))throw deny();
  const visible=new Set([...shops].map(name=>stores.get(normalized(name))).filter(Boolean));
  const rights={};
  // all_project_groups、职位名称和商品写权限都不会代替明确的当前项目组。
  if(mapping.projectAccess){
   const {endpoint,positions,groupNames}=verified.formal;
   if(endpoint!==mapping.endpoint||!(positions instanceof Set))throw deny();
   // 公司本人接口按组编号排序返回两列。必须同一行命中，防止跨组拼接。
   const labels=groupNames instanceof Set&&groupNames.size===groups.size?[...groupNames]:[];
   const byId=new Map([...groups].map((id,i)=>[id,labels[i]]));
   for(const {groupId,groupName,position,shop,role} of mapping.approved){
    if(!groups.has(groupId)||groupName!==undefined&&byId.get(groupId)!==groupName)continue;
    if(positions.has(position)&&visible.has(shop)&&(!rights[shop]||role==='operations'))rights[shop]=role;
   }
  }else{
   if(provider!==mapping.providerWorkspace)throw deny();
   for(const group of groups)for(const [shop,role] of mapping.groups.get(normalized(group))??[])
   if(visible.has(shop)&&(role==='operations'||!rights[shop]))rights[shop]=role;
  }
  if(!Object.keys(rights).length)throw deny();
  return {uid:'cq360:'+verified.subject,workspaceId:workspace,name:verified.name,companyRights:rights,
   companyGroups:[...new Set([...groups].map(normalized))].sort()};
 };
 const roles=(member,shop,current)=>{
  // 仅认可当前请求从本地会话查出的成员，不从客户端字段或缺失的公司权限推断身份。
  const request=context.getStore();
  if(request?.readLocal&&request.member===member)return current.filter(row=>row.shop_id===shop);
  const role=member.companyRights?.[shop];
  if(member.companyRights&&!role)return [];
  // DB 验证活动成员与原表权限。不把现有旧账号等同于同名公司身份。
  return current.filter(row=>row.shop_id===shop).map(row=>({...row,
   role:row.role==='operations'&&role!=='operations'?'viewer':row.role}));
 };
 const available=async(member,shop)=>roles(member,shop,await storeFor(shop)?.roles(member)??[]);
 return {
  roles,
  requestScope(_req,run){return context.run({},run);},
  async authenticate(header,options){
   const incoming=options.headers;
   if(!incoming?.apikey){
    const readLocal=localSession?.(header);
    const member=readLocal?await readLocal():await legacy(header,{...options,fresh:true});
    if(member.uid?.startsWith('cq360:'))throw deny();
    if(readLocal){
     if(!member.uid||member.workspaceId!==workspace||member.companyRights||!context.getStore())throw deny();
     Object.assign(context.getStore(),{readLocal,member});
    }
    return member;
   }
   if(!mapping)throw new Fault('COMPANY_SESSION_REJECTED',401);
   const proof={authorization:incoming.authorization,apikey:incoming.apikey};
   const member=await resolve(proof,options);
   // 仅在同一写请求上下文内记录刚验时间，严禁跨请求复用外部核权结果。
   Object.assign(context.getStore(),{proof,member,fresh:options.fresh===true,verifiedAt:now()});
   return member;
  },
  async prepareMember(member){
   // 仅在本人扫码或续票查询身份时对齐数据库，普通请求仍逐次核权。
   if(!mapping?.projectAccess||!member.companyRights)return;
   if(context.getStore()?.member!==member)throw deny();
   const {rows}=await projectDb().query('SELECT intel_access.sync_company_member($1,$2::jsonb) AS accepted',
    [member.uid,JSON.stringify(member.companyRights)]);
   if(rows[0]?.accepted!==true)throw deny();
  },
  async authorizeImage(member,shop){return (await available(member,shop)).length>0;},
  async beforeShared(){
   // 旧的同步预览函数只检查发起店，却会返回三店成本。旧账号须先有完整三店运营权。
   const request=context.getStore();
   if(!request?.readLocal)return;
   for(const shop of stores.values()){
    if(!(await available(request.member,shop)).some(row=>row.role==='operations'))throw deny();
   }
  },
  filter(roles,path){
   if(roles.some(row=>row.role==='operations'))return null;
   if(path.startsWith('/api/v1/operations/costs/'))throw deny();
   return withoutCosts;
  },
  async beforeCommit({shop,mode,db}){
   const request=context.getStore();
   // 系统巡检无 HTTP 请求，沿用原数据库账户和事务；旧客户端业务写须经新边界。
   if(!request)return;
   const current=request.member;
   if(request.readLocal){
    // 本地写入不复用公司验票窗口。仅英特尔连接可查 nas_auth，其余店沿用认证池。
    const checked=await request.readLocal(shop==='intel'?db:undefined);
    if(checked.uid!==current.uid||checked.workspaceId!==current.workspaceId||checked.memberId!==current.memberId)throw deny();
   }else{
    if(!request.proof)throw deny();
    const elapsed=Number.isFinite(request.verifiedAt)?now()-request.verifiedAt:Infinity;
    const reuseRecent=beforeCommitReuseMs>0&&request.fresh===true&&elapsed>=0&&elapsed<beforeCommitReuseMs;
    if(!reuseRecent){
     const checked=await resolve(request.proof);
     if(checked.uid!==current.uid||!isDeepStrictEqual(checked.companyGroups,current.companyGroups)||
        !isDeepStrictEqual(checked.companyRights,current.companyRights))throw deny();
    }
   }
   const targets=mode==='shared'?[...stores.values()]:[shop];
   for(const target of targets){
    const local=target===shop?(await db.query(`SELECT r.shop_id,r.role FROM nas_business.members m
     JOIN nas_business.shop_roles r USING(workspace_id,uid) WHERE m.workspace_id=$1 AND m.uid=$2 AND m.enabled`,
     [current.workspaceId,current.uid])).rows:await storeFor(target)?.roles(current)??[];
    if(!roles(current,target,local).some(row=>row.role==='operations'))throw deny();
   }
  },
 };
}
