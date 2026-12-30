import {detailRoute,detailMaps} from './detail-maps.mjs';
import {AUDIT_VALID_SHOPS,dispatchAuditReadonlyRoute} from './audit-readonly-api.mjs';
import {traceNasRequest,markNasResponse} from './request-timing.mjs';
// HTTP 层统一验证身份、店铺范围及请求体；运行区与旧样本不会混读。
import {createServer} from 'node:http';
import {createServer as createTlsServer} from 'node:https';
import {BlockList,isIPv4} from 'node:net';
import {randomUUID} from 'node:crypto';
import {Fault,requireValue} from './config.mjs';
import {authorize} from './store.mjs';
import {operationId} from './live-store.mjs';
import {createLoginActorDirectorySync} from './config-change-log.mjs';
import {readImageUpload} from './images.mjs';
import {sendSalesBytes} from './lan-sales-snapshot.mjs';
import {workspaceIndexPage} from './workspace-index-page.mjs';

const identifier=raw=>{
 let value;try{value=decodeURIComponent(raw);}catch{throw new Fault('INVALID_REQUEST',400);}
 requireValue(value.length>0&&value.length<=256&&value!=='.'&&value!=='..'&&!/[\x00-\x1f\x7f]/.test(value));
 return value;
};
const companyProductIds=ids=>Array.isArray(ids)&&ids.length>0&&ids.length<=20&&new Set(ids).size===ids.length&&
     ids.every(id=>typeof id==='string'&&id.length>0&&id.length<=256&&id!=='.'&&id!=='..'&&!/[\x00-\x1f\x7f]/.test(id));
const activityKinds=new Set(['configurations','sources','shared-sources','costs','addons','gallery','templates','settings','quotations','assets']);
function activityFilters({from=null,to=null,actor=null,kind=null}){
 const validDate=value=>{
  if(value===null)return true;
  if(typeof value!=='string'||!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value))return false;
  const stamp=Date.parse(value+'T00:00:00Z');
  return Number.isFinite(stamp)&&new Date(stamp).toISOString().startsWith(value+'T');
 };
 // UID 与认证层使用相同的文本边界，也接受系统清理标识。
 requireValue(validDate(from)&&validDate(to)&&(!from||!to||from<=to)&&
  (actor===null||(typeof actor==='string'&&actor.trim()===actor&&actor.length>0&&actor.length<=256&&!/[\x00-\x1f\x7f]/.test(actor)))&&
  (kind===null||activityKinds.has(kind)));
 return {from,to,actor,kind};
}
async function jsonBody(req,limit=1024*1024){
 requireValue(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''),'INVALID_CONTENT_TYPE',415);
 const parts=[];let size=0,tooLarge=false;
 requireValue(!req.headers['content-length']||Number(req.headers['content-length'])<=limit,'PAYLOAD_TOO_LARGE',413);
 for await(const piece of req){size+=piece.length;if(size>limit)tooLarge=true;else parts.push(piece);}
 requireValue(!tooLarge,'PAYLOAD_TOO_LARGE',413);
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));}
 catch{throw new Fault('INVALID_JSON',400);}
}
function capabilities(store,operations,dataSource){
 return {data_source:dataSource,configuration_writes:operations&&store?.writable===true,
  catalog_writes:operations&&store?.catalog?.writable===true,
  ...(store?.sharedSources?{shared_sources:operations}:{}),
  workspace_writes:operations&&store?.workspaceWritable===true,image_upload:operations&&!!store?.catalog?.writeImage};
}
// 只读账号只访问明确审核过的查询。新路由和批量数据导出默认仍需运营权限。
const viewerReadRoutes=/^\/api\/v1\/operations\/(?:workspace-(?:index|catalog)|workspace\/quotations\/[^/]+|configurations(?:\/[^/]+(?:\/addons)?)?|(?:sources|costs|templates|gallery)\/[^/]+|catalog\/(?:sources|addons|gallery|templates)(?:\/[^/]+)?)$/;
export function createHandler({monitor=null,authenticate,store:defaultStore,shopStores=null,serveImage,clientOrigins=[],deploymentId=null,lanGallery=null,lanSalesSnapshot=null,internalHostTax=null,localAuth=null,authMode='disabled',accessPolicy=null,formalAccess=null,scopedImage=null,companyLogin=false}){
 const live=!!shopStores||typeof defaultStore?.lookupReceipt==='function';
 const rolePolicy=formalAccess??accessPolicy;
 const syncLoginActorDirectory=createLoginActorDirectorySync({shopStores,defaultStore});
 return async(req,res)=>{
  const requestId=randomUUID(),cors={};
  let filter=null;
  const send=(status,value,headers={})=>{
   if(res.headersSent){res.destroy();return;}
   res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','x-request-id':requestId,
    ...(deploymentId?{'x-workbench-deployment':deploymentId}:{}),...cors,...headers});
   const body=JSON.stringify(Array.isArray(value)?value:{...((filter&&status<300)?filter(value):value),request_id:requestId});
   markNasResponse(requestId,body);
   res.end(body);
  };
  try{
   const url=new URL(req.url,'http://localhost'),method=req.method;
   if(url.pathname==='/healthz'&&method==='GET')return send(200,{ok:true,checks:{process:true},...(deploymentId?{deployment_id:deploymentId}:{}),
    ...(companyLogin&&formalAccess?{company_identity:'verified-name-v1'}:{}),
    ...(localAuth?{auth_mode:authMode}:{}),...(companyLogin?{company_login:'short-ticket-v1'}:{})});
   if(url.pathname==='/api/v1/database'||url.pathname==='/api/v1/database/access'){
    requireValue(monitor,'NOT_FOUND',404);
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    return send(200,await monitor(req.headers.authorization,url.pathname.endsWith('/access')));
   }
   if(url.pathname.startsWith('/sales-snapshot/v1/')){
    requireValue(lanSalesSnapshot&&req.socket.encrypted,'NOT_FOUND',404);
    const manifest=url.pathname==='/sales-snapshot/v1/manifest';
    requireValue(manifest||url.pathname==='/sales-snapshot/v1/snapshot','NOT_FOUND',404);
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    const revisions=url.searchParams.getAll('revision');
    requireValue(!url.search||!manifest&&revisions.length===1&&url.searchParams.size===1&&
     /^sha256:[a-f0-9]{64}$/.test(revisions[0]));
    const pack=manifest?await lanSalesSnapshot.latest():await lanSalesSnapshot.version(revisions[0]);
    return sendSalesBytes(req,res,pack,'x-snapshot-revision',{manifest});
   }
   if(url.pathname.startsWith('/internal-costs/v1/')){
    requireValue(internalHostTax&&req.socket.encrypted&&url.pathname==='/internal-costs/v1/host-tax','NOT_FOUND',404);
    requireValue(internalHostTax.authorized(req.headers.authorization),'UNAUTHENTICATED',401);
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    requireValue(!url.search);
    return sendSalesBytes(req,res,await internalHostTax.latest(),'x-cost-revision');
   }
   if(url.pathname.startsWith('/case-gallery/v1/')){
    // 无账号入口在 TLS 的真实来源检查之后执行，只开放图库列表与在用原图。
    requireValue(lanGallery&&serveImage,'NOT_FOUND',404);
    if(url.pathname==='/case-gallery/v1/images'){
     requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
     return send(200,{ok:true,...await lanGallery.list(url.searchParams)});
    }
    const download=/^\/case-gallery\/v1\/download\/([0-9a-f]{64})\.(png|jpg|jpeg)$/.exec(url.pathname);
    requireValue(download,'NOT_FOUND',404);
    requireValue(method==='GET'||method==='HEAD','METHOD_NOT_ALLOWED',405);
    requireValue(!url.search,'INVALID_REQUEST',400);
    const [,sha,extension]=download;
    requireValue(await lanGallery.hasImage(sha,extension),'NOT_FOUND',404);
    return await serveImage(sha,extension,req,res,{download:true});
   }
   const image=/^\/images\/([0-9a-f]{64})\.(png|jpg|jpeg)$/.exec(url.pathname);
   if(image&&serveImage&&['GET','HEAD'].includes(method)){
    if(scopedImage){
     requireValue(req.headers['x-workbench-deployment']===deploymentId,'NAS_DEPLOYMENT_MISMATCH',409);
     const shop=url.searchParams.get('shop_id');
     requireValue(url.searchParams.size===1&&shopStores?.has(shop),'FORBIDDEN',403);
     return await scopedImage(await authenticate(req.headers.authorization,{headers:req.headersDistinct,fresh:true,batchRead:true}),shop,image[1],image[2],req,res);
    }
    if(accessPolicy)await accessPolicy.image(await authenticate(req.headers.authorization),image[1],image[2]);
    return await serveImage(image[1],image[2],req,res);
   }
   if(req.headers.origin&&clientOrigins.includes(req.headers.origin)){
    cors['access-control-allow-origin']=req.headers.origin;
    cors.vary='Origin';
   }
   if(method==='OPTIONS'){
    requireValue(cors['access-control-allow-origin']&&url.pathname.startsWith('/api/v1/'),'FORBIDDEN',403);
    res.writeHead(204,{...cors,'access-control-allow-methods':'GET, POST, PUT','access-control-allow-headers':'authorization,content-type'+(deploymentId?',x-workbench-deployment':''),'access-control-max-age':'300'});res.end();return;
   }
   // 正式服务在认证和任何读写前拒绝旧试验程序或错误环境；匿名原图仍按摘要访问。
   if(deploymentId)requireValue(req.headers['x-workbench-deployment']===deploymentId,'NAS_DEPLOYMENT_MISMATCH',409);
   if(accessPolicy&&url.pathname.startsWith('/api/v1/dingtalk-test/')){
    requireValue(method==='POST'&&!req.headers.origin&&!url.search,'FORBIDDEN',403);
    return send(200,await accessPolicy.command(url.pathname.split('/').at(-1),await jsonBody(req,16*1024),req.headers.authorization,req.headers.apikey));
   }
   if(accessPolicy?.inventory&&url.pathname==='/rest/v1/'+encodeURIComponent('库存视图')){
    requireValue(method==='GET'&&!req.headers.origin,'FORBIDDEN',403);
    const {page,range,revision}=accessPolicy.inventory(url.searchParams,req.headers);
    return send(200,page,{'content-range':range,'x-workbench-inventory-snapshot':revision});
   }
   // 员工 SDK 契约只在隔离验收服务开放，调用方仍须带本包部署标识。
   if(accessPolicy&&['/functions/v1/get-key/exchange','/rest/v1/rpc/me'].includes(url.pathname)){
    requireValue(!req.headers.origin&&!url.search,'FORBIDDEN',403);
    requireValue(method==='POST','METHOD_NOT_ALLOWED',405);
    // 只影响验收服务的换票与核权，用断开连接验证原生网络故障分支。
    if(accessPolicy.employeeConnectionDown?.())return res.destroy();
    if(url.pathname.endsWith('/exchange')){
     requireValue(!req.headers['transfer-encoding']&&Number(req.headers['content-length']??0)===0);
     const keys=[req.headers['x-access-key'],req.headers['x-personal-key']].filter(key=>key!==undefined);
     requireValue(keys.length===1,'INVALID_PERSONAL_KEY_HEADER',400);
     return send(200,accessPolicy.exchange(keys[0]));
    }
    requireValue(req.headers['content-profile']==='api');
    const body=await jsonBody(req,1024);
    requireValue(body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===0);
    return send(200,accessPolicy.companyMe(req.headers.authorization,req.headers.apikey));
   }
   if(url.pathname.startsWith('/api/v1/auth/')){
    // 登录凭据只允许原生 HTTPS 客户端提交，WebView 不直接持有令牌。
    requireValue(localAuth,'NOT_FOUND',404);
    requireValue(!req.headers.origin&&!url.search,'FORBIDDEN',403);
    requireValue(method==='POST','METHOD_NOT_ALLOWED',405);
    const body=await jsonBody(req,16*1024);
    switch(url.pathname.slice('/api/v1/auth/'.length)){
    case 'login': return send(200,{ok:true,...await localAuth.login(body,req.socket.remoteAddress)});
    case 'refresh': return send(200,{ok:true,...await localAuth.refresh(body)});
    case 'logout': return send(200,{ok:true,...await localAuth.logout(body)});
    case 'session': return send(200,{ok:true,...await localAuth.authenticate(req.headers.authorization)});
    default: throw new Fault('NOT_FOUND',404);
    }
   }
   const write=method==='POST'||method==='PUT';
   accessPolicy?.requireProjectKey?.(req.headers);
   // 登录建档和所有写操作独立验票，普通读取仍逐请求查询本地角色。
   const batchRead=method==='GET'&&url.pathname!=='/api/v1/me';
   const member=await authenticate(req.headers.authorization,{fresh:live&&write,headers:req.headersDistinct,batchRead,
    loginRead:method==='GET'&&url.pathname==='/api/v1/me'});
   // 写请求额外在数据库事务内重新核对运营权限，读请求也不缓存本地授权。
   if(url.pathname==='/api/v1/me'){
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    // 声明的主体仅用于比对，不能替代公司核验。错号时禁止建档。
    const expected=req.headers['x-workbench-company-uid'];
    if(expected!==undefined)requireValue(formalAccess&&member.companyRights&&member.uid===expected,'MEMBER_CHANGED',403);
    // 原密码登录与普通业务请求不会触发公司成员建档。
    await formalAccess?.prepareMember?.(member);
    const shopCapabilities={};
    const roles=shopStores?(await Promise.all([...shopStores].map(async([shopId,store])=>{
     const local=(await store.roles(member)).filter(role=>role.shop_id===shopId);
     const granted=rolePolicy?rolePolicy.roles(member,shopId,local):local;
     if(granted.length)shopCapabilities[shopId]={...capabilities(store,granted.some(row=>row.role==='operations'),store.dataSource),
      ...accessPolicy?.capabilities(member,shopId)};
     return granted;
    }))).flat():await defaultStore.roles(member);
    requireValue(roles.length,'FORBIDDEN',403);
    // 仅在公司身份通过全部认证与准入门禁后，按最终放行店铺集合同步可信姓名到 actor_directory：
    // 已获授权店直接同步，未获授权他店仅在确认存在本店历史操作记录时回填，无权且无记录他店严禁写入。
    if(formalAccess&&member.companyRights&&typeof member.uid==='string'&&member.uid.startsWith('cq360:'))
     await syncLoginActorDirectory(member,roles.map(role=>role.shop_id));
    return send(200,{ok:true,uid:member.uid,workspace_id:member.workspaceId,shops:roles,...(deploymentId?{deployment_id:deploymentId}:{}),
     // 账号版只回传当前已验证成员的姓名，店权、草稿和回执仍使用原 UID。
     ...(localAuth&&!formalAccess&&!accessPolicy&&member.name?{name:member.name}:{}),
     ...(expected!==undefined?{company_name:member.name}:{}),
     ...(accessPolicy&&member.sampleScope?{sample_scope:member.sampleScope}:{}),...(live?{
     workspace_views:1,...capabilities(shopStores?shopStores.get('intel'):defaultStore,roles.some(r=>r.shop_id==='intel'&&r.role==='operations'),'intel_live'),
     ...(shopStores?{shop_capabilities:shopCapabilities}:{})
    }:{})});
   }
   if(!live)requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
   const prefixes=/^\/api\/v1\/(operations|sales)\//.exec(url.pathname);
   requireValue(prefixes,'NOT_FOUND',404);
   // 阶段二按店只读审计接口：仅允许 GET、必须显式传单个合法 shop_id（缺/非法 400）、严格要求目标店 operations 权限（viewer/跨店 403）。
   if(live&&prefixes[1]==='operations'&&url.pathname.startsWith('/api/v1/operations/audit/')){
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    const shopValues=url.searchParams.getAll('shop_id');
    if(shopValues.length!==1||!AUDIT_VALID_SHOPS.has(shopValues[0]))
     throw new Fault('VALIDATION_FAILED',400,{field:'shop_id'});
    const auditShop=shopValues[0];
    const auditStore=shopStores?shopStores.get(auditShop):(auditShop===(defaultStore?.shopId??'intel')?defaultStore:null);
    requireValue(auditStore,'FORBIDDEN',403);
    const storedAuditRoles=await auditStore.roles(member);
    const auditRoles=rolePolicy?rolePolicy.roles(member,auditShop,storedAuditRoles):storedAuditRoles;
    authorize(auditRoles,auditShop,false,false);
    if(accessPolicy)filter=accessPolicy.authorize(member,auditShop,method,url.pathname);
    if(formalAccess)filter=formalAccess.filter(auditRoles,url.pathname);
    const result=await dispatchAuditReadonlyRoute({
     pathname:url.pathname,
     params:url.searchParams,
     store:auditStore,
     member,
     shop:auditShop,
     decodeId:identifier,
    });
    return send(result.status,result.body);
   }
   // 旧客户端默认使用英特尔；显式参数只能选已启动的一个店。
   const sales=prefixes[1]==='sales',shop=url.searchParams.get('shop_id')??'intel';
   if(sales)requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
   requireValue(url.searchParams.getAll('shop_id').length<=1);
   const store=shopStores?shopStores.get(shop):defaultStore;
   requireValue(store&&(!live||shopStores||shop==='intel'),'FORBIDDEN',403);
   const recovery=live&&!sales&&/^\/api\/v1\/operations\/workspace\/sales-recovery\/([^/]+)$/.exec(url.pathname);
   if(recovery){
    if(accessPolicy)accessPolicy.authorize(member,shop,method,url.pathname);
    if(formalAccess)authorize(formalAccess.roles(member,shop,await store.roles(member)),shop,false,method==='GET');
    // 当前会话可核对或撤销本人此前在本店登记的操作，失去运营权限也不能改写销售正文。
    requireValue(operationId(recovery[1])&&[...url.searchParams.keys()].every(key=>key==='shop_id'));
    requireValue(method==='GET'||method==='POST','METHOD_NOT_ALLOWED',405);
    if(method==='POST'){
     const body=await jsonBody(req,1024);
     requireValue(body&&typeof body==='object'&&!Array.isArray(body)&&Object.keys(body).length===0);
    }
    return send(200,{ok:true,data:await store.salesRecovery(member,shop,recovery[1].toLowerCase(),{cancel:method==='POST'})});
   }
   const storedRoles=await store.roles(member);
   const roles=rolePolicy?rolePolicy.roles(member,shop,storedRoles):storedRoles;
   const viewerExport=accessPolicy&&url.pathname==='/api/v1/operations/workspace-export-snapshot';
   const viewerCompanyPreview=accessPolicy&&url.pathname==='/api/v1/operations/workspace/company-preview';
   // 只读角色可按原成员和店铺查已存回执，无法借此重放写请求。
   const viewerReceipt=formalAccess&&/^\/api\/v1\/operations\/(?:save-receipts|(?:workspace|catalog)\/receipts)\/[^/]+$/.test(url.pathname);
   authorize(roles,shop,sales,live&&method==='GET'&&(viewerReadRoutes.test(url.pathname)||viewerExport||viewerCompanyPreview||viewerReceipt));
   if(accessPolicy)filter=accessPolicy.authorize(member,shop,method,url.pathname);
   if(formalAccess)filter=formalAccess.filter(roles,url.pathname);
   if(accessPolicy&&!sales&&url.pathname==='/api/v1/operations/workspace/company-preview'){
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    requireValue([...url.searchParams.keys()].every(key=>key==='shop_id'||key==='products')&&url.searchParams.getAll('products').length===1);
    let ids;
    try{ids=JSON.parse(url.searchParams.get('products'));}catch{throw new Fault('INVALID_REQUEST',400);}
    requireValue(companyProductIds(ids));
    return send(200,{ok:true,data:await accessPolicy.companyPreview(member,shop,ids,store)});
   }
   if(accessPolicy?.companySync&&!sales&&url.pathname==='/api/v1/operations/workspace/company-sync-simulation'){
    requireValue(method==='POST','METHOD_NOT_ALLOWED',405);
    requireValue([...url.searchParams.keys()].every(key=>key==='shop_id'));
    const body=await jsonBody(req,8192);
    requireValue(body&&typeof body==='object'&&Object.keys(body).every(key=>key==='productIds'||key==='revision')&&
     typeof body.revision==='string'&&/^[a-f0-9]{64}$/.test(body.revision));
    const ids=body.productIds;
    requireValue(companyProductIds(ids));
    return send(200,{ok:true,data:await accessPolicy.companySync(member,shop,body,store)});
   }
   // 详情定位沿用上方 fresh 身份、运营角色与本店权限。
   const detail=live&&!sales&&detailRoute.exec(url.pathname);
   if(detail)return send(200,{ok:true,data:await detailMaps(store,member,shop,detail,method,url.searchParams,()=>jsonBody(req,2*1024*1024))});
   const catalogRoute=live&&!sales&&/^\/api\/v1\/operations\/catalog\/(sources|addons|gallery|templates|assets|receipts|shared-sources)(?:\/([^/]+)(?:\/(archive|restore|copy|apply|purge))?)?$/.exec(url.pathname);
   const isUpload=catalogRoute?.[1]==='assets'&&!catalogRoute[2]&&method==='POST';
   const activityPage=live&&!sales&&url.pathname==='/api/v1/operations/workspace/activity';
   const exportSnapshot=live&&!sales&&url.pathname==='/api/v1/operations/workspace-export-snapshot';
   const indexRead=live&&!sales&&url.pathname==='/api/v1/operations/workspace-index';
   const allowed=exportSnapshot?['shop_id','include','include_deleted']:activityPage?['shop_id','page','page_size','from','to','actor','kind']:catalogRoute?['shop_id',...(isUpload?['operation_id']:[])]:live&&!sales?
    ['shop_id','limit','offset','search','archived',...(indexRead||url.pathname==='/api/v1/operations/workspace-catalog'?['workspace_view']:[]),...(indexRead?['index_format','index_offset','index_snapshot']:[])]:['shop_id','limit','offset','search'];
   for(const key of url.searchParams.keys())requireValue(allowed.includes(key)&&url.searchParams.getAll(key).length===1);
   if(exportSnapshot){
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    const include=(url.searchParams.get('include')??'sources,configs').split(','),deleted=url.searchParams.get('include_deleted')??'false';
    requireValue(include.length===new Set(include).size&&include.every(kind=>['sources','configs'].includes(kind))&&['true','false'].includes(deleted));
    return send(200,{ok:true,data:await store.workspaceExportSnapshot(member,shop,{include,includeDeleted:deleted==='true',
     readShared:!viewerExport||roles.some(row=>row.role==='operations')})});
   }
   if(live&&!sales&&url.pathname==='/api/v1/operations/workspace-source-refs'){
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    requireValue([...url.searchParams.keys()].every(key=>key==='shop_id'));
    return send(200,{ok:true,data:await store.workspaceSourceReferences(shop)});
   }
   const workspaceRoute=live&&!sales&&/^\/api\/v1\/operations\/workspace\/(configurations|link-zone|sales-publish|receipts|import-preview|costs|settings|quotations|activity|profit|source-usage|price-history)(?:\/([^/]+))?$/.exec(url.pathname);
   if(workspaceRoute){
    const [,kind,id]=workspaceRoute;
    requireValue(activityPage||[...url.searchParams.keys()].every(key=>key==='shop_id'));
    if(kind==='profit'){
     requireValue(method==='POST'&&['start','status','history','reset'].includes(id),'METHOD_NOT_ALLOWED',405);
     return send(200,{ok:true,data:await store.workspaceProfit(member,shop,id,await jsonBody(req))});
    }
    if(kind==='price-history'){
     requireValue(method==='POST'&&['list','detail','day','handle'].includes(id),'METHOD_NOT_ALLOWED',405);
     return send(200,{ok:true,data:await store.workspacePriceHistory(member,id,await jsonBody(req))});
    }
    if(kind==='receipts'){
     requireValue(method==='GET'&&id&&operationId(id),'METHOD_NOT_ALLOWED',405);
     return send(200,{ok:true,data:await store.workspaceReceipt(member,shop,id)});
    }
    if(kind==='activity'){
     if(id==='purge'){
      requireValue(method==='POST','METHOD_NOT_ALLOWED',405);
      requireValue(store.workspaceWritable,'WRITES_DISABLED',405);
      const body=await jsonBody(req,8192);
      requireValue(body&&typeof body==='object'&&!Array.isArray(body)&&
       Object.keys(body).every(key=>['from','to','actor','kind','dry_run'].includes(key))&&
       (!Object.hasOwn(body,'dry_run')||typeof body.dry_run==='boolean'));
      const data=await store.purgeWorkspaceActivity(member,shop,{...activityFilters(body),dryRun:body.dry_run??false});
      return send(200,{ok:true,data});
     }
     requireValue(method==='GET'&&!id,'METHOD_NOT_ALLOWED',405);
     if([...url.searchParams.keys()].some(key=>key!=='shop_id')){
      // 旧的无参数读保留数组合同，只有原操作记录界面走真实分页。
      const page=url.searchParams.get('page')??'0',size=url.searchParams.get('page_size')??'30';
      const filters=activityFilters({from:url.searchParams.get('from')||null,to:url.searchParams.get('to')||null,
       actor:url.searchParams.get('actor'),kind:url.searchParams.get('kind')});
      requireValue(/^\d{1,7}$/.test(page)&&/^\d{1,3}$/.test(size)&&Number(size)>=1&&Number(size)<=100);
      return send(200,{ok:true,data:await store.workspaceActivityPage(member,{...filters,page:Number(page),size:Number(size)})});
     }
     return send(200,{ok:true,data:await store.workspaceActivity(member,200)});
    }
    if(kind==='costs'&&id==='sync-preview'&&method==='GET')
     return send(200,{ok:true,data:await store.workspaceCostSyncSnapshot(member,shop)});
    if(kind==='quotations'&&method==='GET'&&id)
     return send(200,{ok:true,data:await store.workspaceQuotations(shop,identifier(id))});
    requireValue(method==='POST'&&!id,'METHOD_NOT_ALLOWED',405);
    if(kind==='link-zone')return send(200,{ok:true,data:await store.linkZone(member,shop,await jsonBody(req),requestId)});
    if(kind==='sales-publish')return send(200,{ok:true,data:await store.salesPublish(member,shop,await jsonBody(req),requestId)});
    if(kind==='source-usage')return send(200,{ok:true,data:await store.workspaceSourceUsage(shop,await jsonBody(req))});
    if(kind==='import-preview')return send(200,{ok:true,data:await store.workspaceImportPreview(await jsonBody(req))});
    if(kind!=='configurations'){
     const body=await jsonBody(req);
     accessPolicy?.workspaceWrite(member,shop,kind,body);
     return send(200,{ok:true,data:await store.workspaceMaintain(member,shop,kind,body,requestId)});
    }
    return send(200,{ok:true,data:await store.workspaceBatch(member,shop,await jsonBody(req),requestId)});
   }
   if(catalogRoute){
    const kind=catalogRoute[1],id=catalogRoute[2]?identifier(catalogRoute[2]):null,extra=catalogRoute[3];
    requireValue(extra!=='purge'||kind==='sources','METHOD_NOT_ALLOWED',405);
    if(kind==='receipts'){
     requireValue(method==='GET'&&id&&!extra&&operationId(id),'METHOD_NOT_ALLOWED',405);
     return send(200,{ok:true,data:await store.catalog.receipt(member,shop,id)});
    }
    if(isUpload){
     requireValue(store.catalog.writable&&store.catalog.writeImage,'IMAGE_UPLOAD_DISABLED',405);
     const operation_id=url.searchParams.get('operation_id');requireValue(operationId(operation_id));
     const image=await readImageUpload(req);
     return send(201,{ok:true,data:await store.catalog.save(member,shop,kind,image.uri,'upload',{operation_id},requestId,image)});
    }
    requireValue(kind!=='assets','METHOD_NOT_ALLOWED',405);
    if(method==='GET'&&!extra){
     const canEdit=roles.some(row=>row.shop_id===shop&&row.role==='operations');
     return send(200,{ok:true,data:await store.catalog.list(member,kind,id,{canEdit})});
    }
    requireValue(store.catalog.writable,'WRITES_DISABLED',405);
    const action=method==='POST'&&id&&extra?extra:method==='POST'&&!id?'create':method==='PUT'&&id&&!extra?'replace':null;
    requireValue(action,'METHOD_NOT_ALLOWED',405);
    const body=await jsonBody(req);
    accessPolicy?.catalogWrite(member,shop,kind,body);
    const entity=id||(kind==='sources'?body?.document?.sourceId:body?.document?.id);
    return send(action==='create'||action==='copy'?201:200,{ok:true,data:await store.catalog.save(member,shop,kind,entity,action,body,requestId)});
   }
   if(live&&!sales&&['/api/v1/operations/workspace-index','/api/v1/operations/workspace-catalog'].includes(url.pathname)){
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    // 老客户端不传视图时保持原协议；视图只缩减响应，不改变前置核权。
    const view=url.searchParams.get('workspace_view')??'full';
    if(indexRead&&view==='revision'){
     requireValue([...url.searchParams.keys()].every(key=>key==='shop_id'||key==='workspace_view'));
     return send(200,{ok:true,data:await store.workspaceRevision(shop)});
    }
    requireValue(view==='full'||view==='shipment'||(!indexRead&&view==='summary'));
    if(!indexRead)return send(200,{ok:true,data:await store.workspaceCatalog(shop,{view})});
    const format=url.searchParams.get('index_format'),snapshot=url.searchParams.get('index_snapshot'),cursor=url.searchParams.get('index_offset');
    if(format===null){
     requireValue(snapshot===null&&cursor===null);
     return send(200,{ok:true,data:await store.workspaceIndex(shop)});
    }
    requireValue(format==='page-v1'&&(snapshot===null&&cursor===null||/^[a-f0-9]{64}$/.test(snapshot??'')&&/^[1-9]\d{0,7}$/.test(cursor??'')));
    const index=await store.workspaceIndex(shop,{includeActualGoodsIds:true,shipment:view==='shipment'});
    return send(200,{ok:true,data:workspaceIndexPage(index,{shop,member,offset:Number(cursor??0),snapshot,requestId})});
   }
   const operationResource=live&&!sales&&/^\/api\/v1\/operations\/(save-receipts|sources|costs|templates|gallery)\/([^/]+)$/.exec(url.pathname);
   if(operationResource){
    requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
    const id=identifier(operationResource[2]),kind=operationResource[1];
    if(kind==='save-receipts')requireValue(operationId(id));
    const data=kind==='save-receipts'?await store.lookupReceipt(member,shop,id):await store.resource(shop,kind,id);
    return send(200,{ok:true,data});
   }
   const match=/^\/api\/v1\/(operations|sales)\/configurations(?:\/([^/]+)(?:\/(addons|design|archive|restore))?)?$/.exec(url.pathname);
   requireValue(match,'NOT_FOUND',404);
   const id=match[2]?identifier(match[2]):null,leaf=match[3];
   if(write){
    requireValue(live&&!sales,'METHOD_NOT_ALLOWED',405);
    const action=method==='POST'&&!id?'create':id&&method==='PUT'&&!leaf?'replace':
     id&&method==='PUT'&&leaf==='design'?'design':id&&method==='POST'&&['archive','restore'].includes(leaf)?leaf:null;
    requireValue(action,'METHOD_NOT_ALLOWED',405);
    requireValue(store.writable,'WRITES_DISABLED',405);
    const body=await jsonBody(req);
    const data=await store.save(member,shop,id||body?.document?.id,action,body,requestId);
    return send(action==='create'?201:200,{ok:true,data});
   }
   requireValue(method==='GET','METHOD_NOT_ALLOWED',405);
   requireValue(!leaf||leaf==='addons','METHOD_NOT_ALLOWED',405);
   const numeric=(key,fallback,max)=>{const raw=url.searchParams.get(key)??String(fallback);requireValue(/^\d+$/.test(raw));const n=Number(raw);requireValue(Number.isSafeInteger(n)&&n<=max);return n;};
   const limit=numeric('limit',50,100),offset=numeric('offset',0,1000000);requireValue(limit>0);
   const rawArchived=url.searchParams.get('archived');requireValue(rawArchived===null||['true','false'].includes(rawArchived));
   const archived=rawArchived==='true';
   const search=url.searchParams.get('search')||'';requireValue(search.length<=200);
   const data=id?(leaf?await store.addons(shop,id,sales):await store.detail(shop,id,sales,{archived})):await store.configurations(shop,{sales,limit,offset,search,archived});
   send(200,{ok:true,data});
  }catch(e){send(e instanceof Fault?e.status:503,{ok:false,error:e instanceof Fault?e.code:'SERVICE_UNAVAILABLE',...(e instanceof Fault&&e.details?{details:e.details}:{})});}
 };
}
export function lanAllowed(network,prefix){
 const allowed=new BlockList();
 allowed.addSubnet(network,prefix,'ipv4');
 // 仅接受真实 TCP 来源；客户端自报地址、转发头和其它网卡都不能放宽范围。
 return value=>{
  const ip=String(value||'').replace(/^::ffff:/i,'');
  return isIPv4(ip)&&allowed.check(ip,'ipv4');
 };
}
export function scopedHandler(deps,tls){
 const handler=createHandler({...deps,lanGallery:tls?deps.lanGallery:null,
  lanSalesSnapshot:tls?deps.lanSalesSnapshot:null,internalHostTax:tls?deps.internalHostTax:null});
 const dispatch=deps.requestScope?(req,res)=>deps.requestScope(req,()=>handler(req,res)):handler;
 return (req,res)=>traceNasRequest(req,res,()=>dispatch(req,res));
}
export function serve(deps,tls=null,{healthOnly=false,requestTimeoutMs=25000}={}){
 const handler=scopedHandler(deps,tls);
 const server=tls?(()=>{const inside=lanAllowed(tls.network,tls.prefix);
  return createTlsServer({cert:tls.cert,key:tls.key,minVersion:'TLSv1.2'},(req,res)=>{
   if(!inside(req.socket.remoteAddress)){
    res.writeHead(403,{'content-type':'application/json','cache-control':'no-store'});res.end('{"ok":false,"error":"FORBIDDEN"}');return;
   }
   return handler(req,res);
  });
 })():createServer(healthOnly?(req,res)=>{
  // 启用内网 HTTPS 后，原回环端口保留健康探针，不能经旧代理转发运营接口。
  if(req.method==='GET'&&req.url==='/healthz')return handler(req,res);
  res.writeHead(404,{'content-type':'application/json','cache-control':'no-store'});res.end('{"ok":false,"error":"NOT_FOUND"}');
 }:handler);
 server.requestTimeout=requestTimeoutMs;server.headersTimeout=Math.min(10000,requestTimeoutMs);return server;
}
