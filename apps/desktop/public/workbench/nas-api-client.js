/** NAS 接口客户端：桌面经原生桥接，浏览器的显式调用方提供当前令牌。 */
export class NasApiError extends Error{
 constructor(code,status=0,details=null){super(code);this.name='NasApiError';this.code=code;this.status=status;this.details=details;}
}

// 固定三个正式店铺；旧正式与试验接口只在没有新能力表时沿用英特尔合同。
export const nasShopIds=Object.freeze(['intel','gigabyte','jonsbo']);
export const nasWorkbenchEndpoint=(endpoint,shop)=>endpoint+':main'+(shop==='intel'?'':':'+shop);
function shopCapability(me,shop){
 if(me.shop_capabilities!==undefined){
  const entry=Object.hasOwn(me.shop_capabilities||{},shop)?me.shop_capabilities[shop]:null;
  return entry?.data_source===shop+'_live'?entry:null;
 }
 return shop==='intel'&&me.data_source==='intel_live'?me:null;
}
export function nasOperationsCapability(me,shop){
 if(!nasShopIds.includes(shop)||!Array.isArray(me?.shops)||!me.shops.some(row=>row?.shop_id===shop&&row.role==='operations'))return null;
 return shopCapability(me,shop);
}
export function nasWorkbenchCapability(me,shop){
 const operator=nasOperationsCapability(me,shop);
 if(operator)return operator;
 if(!nasShopIds.includes(shop)||!Array.isArray(me?.shops)||!me.shops.some(row=>row?.shop_id===shop&&row.role==='viewer'))return null;
 const entry=shopCapability(me,shop);
 // 只读权限只采用服务端声明的读取范围，拒绝继承运营写能力。
 return entry?{data_source:entry.data_source,viewer:true,configuration_writes:false,workspace_writes:false,
  catalog_writes:false,image_upload:false,shared_sources:false,
  cost_view:entry.cost_view,export_allowed:entry.export_allowed,sync_allowed:entry.sync_allowed}:null;
}

// 只接受两种明确的回执缺失响应。404 不意味着未提交：原请求仍可能在途，必须由服务用同编号去重。
export const receiptNotFound=error=>error?.status===404&&['RECEIPT_NOT_FOUND','NOT_FOUND'].includes(error.code);
export const receiptLookupError=error=>receiptNotFound(error)?new NasApiError('RECEIPT_NOT_FOUND',404):error;
// 重放时鉴权、权限或临时失败不能证明原请求未落库；只有不可通过的原版本条件可结束此次尝试。
export const originalVersionRejected=error=>error?.status===409&&['VERSION_CONFLICT','DEPENDENCY_CONFLICT','ERP_WORKER_OUTDATED'].includes(error.code);
// 这些受限接口明确回滚缺少迁移的事务；其它 5xx 仍视为提交结果未知。
export const migrationNotInstalled=error=>error?.status===503&&['NAS_SALES_FREEZE_NOT_INSTALLED','NAS_SALES_PENDING_IMAGE_NOT_INSTALLED','NAS_SALES_RECOVERY_NOT_INSTALLED','NAS_GLOBAL_TAX_NOT_INSTALLED','NAS_GLOBAL_UPGRADE_NOT_INSTALLED','NAS_ERP_ADOPTION_NOT_INSTALLED','NAS_COST_SYNC_NOT_INSTALLED','NAS_RETENTION_NOT_INSTALLED','NAS_SOURCE_CREATION_NOT_INSTALLED'].includes(error.code);

// 只读 GET 临时 503/超时指数退避重试；严禁用于任何 POST/PUT 写请求。
export const isTransientReadError=error=>error instanceof NasApiError&&(
 (error.code==='SERVICE_UNAVAILABLE'&&error.status===503)||
 (error.code==='REQUEST_TIMEOUT'&&(error.status===0||error.status===504)));

export async function retryReadOnlyGet(read,{maxRetries=3,baseDelayMs=300,signal,sleep}={}){
 const wait=sleep??(ms=>new Promise((resolve,reject)=>{
  if(signal?.aborted)return reject(signal.reason??new DOMException('已取消','AbortError'));
  const timer=setTimeout(()=>{signal?.removeEventListener('abort',onAbort);resolve();},ms);
  const onAbort=()=>{clearTimeout(timer);reject(signal.reason??new DOMException('已取消','AbortError'));};
  signal?.addEventListener('abort',onAbort,{once:true});
 }));
 for(let attempt=0;;attempt++){
  signal?.throwIfAborted();
  try{return await read();}
  catch(error){
   signal?.throwIfAborted();
   if(!isTransientReadError(error)||attempt>=maxRetries)throw error;
   await wait(baseDelayMs*2**attempt);
  }
 }
}

/** 每次请求读取当前登录令牌；写请求禁止自动重试，避免重复提交。写超时默认 35s > 原生 30s > 服务端 25s。 */
export function createNasApiClient({baseUrl,getToken,fetchImpl=globalThis.fetch,timeoutMs=15000,writeTimeoutMs,nativeRequest,shopId='intel',onSaved}){
 if(!nasShopIds.includes(shopId))throw new NasApiError('INVALID_SHOP');
 const native=typeof nativeRequest==='function';
 let base;
 if(!native){
  try{base=new URL(baseUrl);}catch{throw new NasApiError('INVALID_API_URL');}
  if(base.protocol!=='https:'||base.username||base.password||base.search||base.hash)throw new NasApiError('INVALID_API_URL');
  if(typeof getToken!=='function'||typeof fetchImpl!=='function')throw new NasApiError('INVALID_CLIENT_OPTIONS');
  base.pathname=base.pathname.replace(/\/+$/,'')+'/';
 }
 if(!Number.isInteger(timeoutMs)||timeoutMs<1)throw new NasApiError('INVALID_CLIENT_OPTIONS');
 const effectiveWriteTimeoutMs=writeTimeoutMs===undefined?(timeoutMs===15000?35000:timeoutMs):writeTimeoutMs;
 if(!Number.isInteger(effectiveWriteTimeoutMs)||effectiveWriteTimeoutMs<1)throw new NasApiError('INVALID_CLIENT_OPTIONS');
 let identityHeader=null,pendingCommits=0;
 const segment=value=>{
  if(typeof value!=='string'||!value||value.length>256||/[\x00-\x1f]/.test(value)||value==='.'||value==='..')throw new NasApiError('INVALID_IDENTIFIER');
  return encodeURIComponent(value);
 };
 const request=async(path,parameters={},method='GET',data,{signal,nasStartupRead=false}={})=>{
  signal?.throwIfAborted();
  const headers={};
  if(native&&identityHeader&&path!=='me')headers['x-workbench-nas-owner']=identityHeader;
  if(!native){
   const token=await getToken();
   if(typeof token!=='string'||!token||/[\r\n]/.test(token))throw new NasApiError('UNAUTHENTICATED',401);
   headers.authorization='Bearer '+token;
  }
  const search=new URLSearchParams();
  for(const [key,value] of Object.entries(parameters))if(value!==undefined)search.set(key,String(value));
  const route=(path==='native-upload'?'upload':'api/v1/'+path)+(search.size?'?'+search:'');
  const options={method,headers,redirect:'error',cache:'no-store'};
  if(data!==undefined){headers['content-type']='application/json';options.body=JSON.stringify(data);}
  const write=method!=='GET';
  // 有操作编号的写请求才可能产生审计；查询型 POST 不占用保存状态。
  const commit=write&&typeof (data?.operation_id??data?.operationId)==='string';
  if(commit)pendingCommits++;
  const controller=new AbortController();
  const requestSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  const timer=setTimeout(()=>controller.abort(),write?effectiveWriteTimeoutMs:timeoutMs);
  try{
   // 拒绝重定向，避免服务器重定向到其他地址时暴露原账号令牌。
   requestSignal.throwIfAborted();
   // 自定义选项只供桌面桥接识别，不作为 HTTP 请求头发往 NAS。
   const response=await (native?nativeRequest('/'+route,{...options,signal:requestSignal,...(nasStartupRead?{nasStartupRead:true}:{})}):fetchImpl(new URL(route,base),{...options,signal:requestSignal}));
   const body=await response.json();
   requestSignal.throwIfAborted();
   if(!response.ok||body?.ok!==true){
    const code=typeof body?.error==='string'&&/^[A-Z_]{1,64}$/.test(body.error)?body.error:'INVALID_API_RESPONSE';
    if(write&&!migrationNotInstalled({code,status:response.status})&&(response.status>=500||(response.ok&&body?.ok!==true)))throw new NasApiError('SAVE_STATUS_UNKNOWN',response.status);
    throw new NasApiError(code,response.status,body?.details||null);
   }
   // 顶栏仅排除当前客户端取得的正式回执，不能把同账号在另一台机器上的操作一并忽略。
   const receipt=body.data;
   const confirmedReceipt=method==='GET'&&/^operations\/(?:save-receipts|workspace\/receipts|catalog\/receipts)\//.test(path);
   const salesPreparation=path==='operations/workspace/sales-publish'&&['stage','reserve'].includes(data?.mode);
   if(onSaved&&!salesPreparation&&receipt?.shop_id===shopId&&typeof receipt.operation_id==='string'&&
     (write&&receipt.operation_id===(data?.operation_id??data?.operationId)||confirmedReceipt&&path.endsWith('/'+receipt.operation_id))){
    try{await onSaved(receipt);}catch{/* 本机变更提示失败不能改变一份已确认回执。 */}
   }
   return body;
  }catch(error){
   if(error instanceof NasApiError)throw error;
   signal?.throwIfAborted();
   throw new NasApiError(write?'SAVE_STATUS_UNKNOWN':controller.signal.aborted?'REQUEST_TIMEOUT':'NETWORK_OR_RESPONSE_ERROR');
  }finally{clearTimeout(timer);if(commit)pendingCommits--;}
 };
 // 首屏与保存后的后台 GET 按页独立退避，避免重读前面已成功的分页。
 const readOnce=task=>task();
 async function workspaceIndex({signal,startupRead=readOnce,shipment=false}={}){
  const expectedOwner=identityHeader;
  const path='operations/workspace-index',parameters={shop_id:shopId,index_format:'page-v1',...(shipment?{workspace_view:'shipment'}:{})};
  const read=async params=>{
   if(identityHeader!==expectedOwner)throw new NasApiError('MEMBER_CHANGED',403);
   const {data}=await request(path,params,'GET',undefined,{signal,nasStartupRead:startupRead!==readOnce});
   if(identityHeader!==expectedOwner)throw new NasApiError('MEMBER_CHANGED',403);
   if(typeof data?.revision!=='string'||!Array.isArray(data.summaries))throw new NasApiError('INVALID_API_RESPONSE',0,{field:'workspaceIndex'});
   return data;
  };
  // 首页协议协商共用一次重试预算。旧服务拒绝分页参数时立即回读，
  // 本次加载剩余尝试只用旧协议，不再探测分页，也不重新开始退避。
  let legacyMode=false;
  const first=await startupRead(async()=>{
   if(!legacyMode){
    try{return await read(parameters);}
    catch(error){
     if(error.status!==400||error.code!=='INVALID_REQUEST')throw error;
     legacyMode=true;
    }
   }
   const legacy=await read({shop_id:shopId});
   if(Object.hasOwn(legacy,'indexPage'))throw new NasApiError('INVALID_API_RESPONSE',0,{field:'workspaceIndex'});
   return legacy;
  });
  if(!Object.hasOwn(first,'indexPage'))return first;
  const head={...first},snapshot=first.indexPage?.snapshot,total=first.indexPage?.total;
  delete head.summaries;delete head.indexPage;
  const header=JSON.stringify(head);
  const encoder=new TextEncoder(),rows=[],seen=new Set();
  const maxBytes=64*1024*1024,invalid=()=>new NasApiError('INVALID_API_RESPONSE',0,{field:'workspaceIndex'});
  let bytes=0;
  for(let data=first,page=0;;page++){
   const {summaries,indexPage,...metadata}=data;
   const end=rows.length+summaries.length;
   if(page>=64||indexPage?.format!=='page-v1'||indexPage.shop!==shopId||
    typeof snapshot!=='string'||!/^[a-f0-9]{64}$/.test(snapshot)||indexPage.snapshot!==snapshot||
    !Number.isSafeInteger(total)||total<0||indexPage.total!==total||indexPage.offset!==rows.length||
    JSON.stringify(metadata)!==header||end>total||indexPage.next!==(end===total?null:end)||
    (!summaries.length&&end<total))throw invalid();
   bytes+=encoder.encode(JSON.stringify(data)).length;
   if(bytes>maxBytes)throw invalid();
   for(const row of summaries){
    if(row?.shopId!==shopId||typeof row.id!=='string'||!row.id||seen.has(row.id)||
     !(shipment&&row.actualGoodsIds===undefined)&&(!Array.isArray(row.actualGoodsIds)||!row.actualGoodsIds.every(id=>typeof id==='string'&&/^\d{1,20}$/.test(id)&&/[1-9]/.test(id))))throw invalid();
    seen.add(row.id);rows.push(row);
   }
   // 只在完整校验后发布索引，任何旧页、取消或身份错误都不会替换 UI 中的现有目录。
   if(indexPage.next===null)return {...head,summaries:rows};
   // 后续页按当前快照和偏移量单独重试，不能回退协议或重读首页。
   data=await startupRead(()=>read({...parameters,index_offset:indexPage.next,index_snapshot:snapshot}));
  }
 }
 const scope=(role,shop)=>{
  if(!['operations','sales'].includes(role))throw new NasApiError('INVALID_ROLE');
  segment(shop);
  return {path:role+'/configurations',parameters:{shop_id:shop}};
 };
 return {
  isCommitting:()=>pendingCommits>0,
  bindIdentity(workspace,uid){
   if(!native)return;
   segment(workspace);segment(uid);
   identityHeader=encodeURIComponent(JSON.stringify([workspace,uid]));
  },
  me:({signal,startupRead=readOnce}={})=>startupRead(()=>request('me',{},'GET',undefined,{signal,nasStartupRead:startupRead!==readOnce})),
  workspaceIndex,
  // 版本核对仍实时请求服务端，禁止复用上一次加载的版本或跨身份读取。
  async workspaceRevision(){
   const owner=identityHeader;
   const {data}=await request('operations/workspace-index',{shop_id:shopId,workspace_view:'revision'},'GET');
   if(identityHeader!==owner)throw new NasApiError('MEMBER_CHANGED',403);
   if(typeof data?.revision!=='string'||!/^[a-f0-9]{64}$/.test(data.revision))
    throw new NasApiError('INVALID_API_RESPONSE',0,{field:'workspaceIndex'});
   return data;
  },
  async workspaceCatalog({signal,startupRead=readOnce,view}={}){
   return (await startupRead(()=>request('operations/workspace-catalog',{shop_id:shopId,workspace_view:view},'GET',undefined,{signal,nasStartupRead:startupRead!==readOnce}))).data;
  },
  async costSyncSnapshot(){return (await request('operations/workspace/costs/sync-preview',{shop_id:shopId})).data;},
  async workspaceWrite(kind,body){
   if(!['configurations','link-zone','sales-publish','costs','settings','quotations'].includes(kind))throw new NasApiError('INVALID_RESOURCE');
   return (await request('operations/workspace/'+kind,{shop_id:shopId},'POST',body)).data;
  },
  async salesPublish(body){return (await request('operations/workspace/sales-publish',{shop_id:shopId},'POST',body)).data;},
  async salesRecovery(op,cancel=false){
   return (await request('operations/workspace/sales-recovery/'+segment(op),{shop_id:shopId},
    cancel?'POST':'GET',cancel?{}:undefined)).data;
  },
  // 公司副本预览使用独立 GET，沿用当前店和原生会话校验。
  async companyPreview(ids){return (await request('operations/workspace/company-preview',{shop_id:shopId,products:JSON.stringify(ids)})).data;},
  async simulateCompanySync(ids,revision){
   return (await request('operations/workspace/company-sync-simulation',{shop_id:shopId},'POST',{productIds:ids,revision})).data;
  },
  async workspaceReceipt(op){return (await request('operations/workspace/receipts/'+segment(op),{shop_id:shopId})).data;},
  async quotation(id){return (await request('operations/workspace/quotations/'+segment(id),{shop_id:shopId})).data;},
  async activity({signal}={}){return (await request('operations/workspace/activity',{shop_id:shopId},'GET',undefined,{signal})).data;},
  async activityPage({page,pageSize,from,to,actor,kind}){
   return (await request('operations/workspace/activity',{shop_id:shopId,page,page_size:pageSize,
    from:from||undefined,to:to||undefined,actor:actor||undefined,kind:kind||undefined})).data;
  },
  async purgeActivity(body){
   return (await request('operations/workspace/activity/purge',{shop_id:shopId},'POST',body)).data;
  },
  async sourceReferenceSnapshot(){return (await request('operations/workspace-source-refs',{shop_id:shopId})).data;},
  async sourceUsage(sources,goods){return (await request('operations/workspace/source-usage',{shop_id:shopId},'POST',{sources,goods})).data;},
  async priceHistory(action,body){
   if(!['list','detail','day','handle'].includes(action))throw new NasApiError('INVALID_ACTION');
   return (await request('operations/workspace/price-history/'+action,{shop_id:shopId},'POST',body)).data;
  },
  async importPreview(images){return (await request('operations/workspace/import-preview',{shop_id:shopId},'POST',{images})).data;},
  async catalog(kind,id=null){
   if(!['sources','addons','gallery','templates','shared-sources'].includes(kind))throw new NasApiError('INVALID_RESOURCE');
   return (await request('operations/catalog/'+kind+(id?'/'+segment(id):''),{shop_id:shopId})).data;
  },
  async saveCatalog(kind,id,action,body){
   if(!['sources','addons','gallery','templates','shared-sources'].includes(kind)||!(['create','replace','archive','restore','copy','apply'].includes(action)||action==='purge'&&kind==='sources'))throw new NasApiError('INVALID_ACTION');
   const leaf=action==='create'?'':'/'+segment(id)+(action==='replace'?'':'/'+action);
   return (await request('operations/catalog/'+kind+leaf,{shop_id:shopId},action==='replace'?'PUT':'POST',body)).data;
  },
  async catalogReceipt(operationId){return (await request('operations/catalog/receipts/'+segment(operationId),{shop_id:shopId})).data;},
  async uploadImage(data){
   if(!native)throw new NasApiError('IMAGE_UPLOAD_DISABLED',405);
   return (await request('native-upload',{},'POST',{...data,shopId})).data;
  },
  async list({shop=shopId,role='operations',limit=50,offset=0,search='',archived=false}={}){
   if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>1000000||typeof search!=='string'||search.length>200)throw new NasApiError('INVALID_QUERY');
   const {path,parameters}=scope(role,shop);
   return (await request(path,{...parameters,limit,offset,search,archived:archived?true:undefined})).data;
  },
  async detail(id,{shop=shopId,role='operations',archived=false,signal,retryTransient=false,retryOptions}={}){
   const {path,parameters}=scope(role,shop);
   const load=async()=>(await request(path+'/'+segment(id),{...parameters,archived:archived?true:undefined},'GET',undefined,{signal})).data;
   return retryTransient?retryReadOnlyGet(load,{...retryOptions,signal}):load();
  },
  async addons(id,{shop=shopId,role='operations'}={}){
   const {path,parameters}=scope(role,shop);
   return (await request(path+'/'+segment(id)+'/addons',parameters)).data;
  },
  async save(action,id,body,{shop=shopId}={}){
   const {path,parameters}=scope('operations',shop);
   if(!['create','replace','design','archive','restore'].includes(action))throw new NasApiError('INVALID_ACTION');
   const suffix=action==='create'?'':'/'+segment(id)+(['design','archive','restore'].includes(action)?'/'+action:'');
   return (await request(path+suffix,parameters,['replace','design'].includes(action)?'PUT':'POST',body)).data;
  },
  async receipt(operationId,{shop=shopId}={}){
   return (await request('operations/save-receipts/'+segment(operationId),{shop_id:shop})).data;
  },
  async resource(kind,id,{shop=shopId}={}){
   if(!['sources','costs','templates','gallery'].includes(kind))throw new NasApiError('INVALID_RESOURCE');
   return (await request('operations/'+kind+'/'+segment(id),{shop_id:shop})).data;
  },
 };
}
