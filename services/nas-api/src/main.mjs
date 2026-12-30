// 长期服务入口；启动前核对实际库和已批准的独立正式批次。
import {trialMonitor} from './database-monitor.mjs';
import pg from 'pg';
import {realpath,stat} from 'node:fs/promises';
import {relative,isAbsolute,sep} from 'node:path';
import {Fault,settings} from './config.mjs';
import {createLocalAuth} from './local-auth.mjs';
import {Store} from './store.mjs';
import {LiveStore} from './live-store.mjs';
import {createImageHandler,createImageWriter,combineImageHandlers} from './images.mjs';
import {serve} from './http.mjs';
import {scopedDatabase} from './shop-scope.mjs';
import {createLanCaseGallery} from './lan-case-gallery.mjs';
import {createLanSalesSnapshot} from './lan-sales-snapshot.mjs';
import {createInternalHostTax,createManualTaxReader} from './internal-host-tax.mjs';
import {createCustomPriceSync} from './custom-price-sync.mjs';
import {startRetention} from './retention.mjs';
import {createFormalCompanyAccess,parseCompanyAccess} from './company-access.mjs';
import {pathToFileURL} from 'node:url';

export async function startNasService(config,{Pool=pg.Pool,verifyCompany,monitorTrial=false}={}){
const pools=[];
const servers=[];
const listen=(server,port,host)=>new Promise((resolve,reject)=>{
 server.once('error',reject);server.listen(port,host,()=>{server.off('error',reject);resolve();});
});
const nested=(parent,child)=>{
 const path=relative(parent,child);
 return !path||!isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep);
};
async function checkImageRoots(shops){
 const roots=[];
 for(const raw of shops.flatMap(shop=>[shop.imagesRoot,shop.imagesWriteRoot]).filter(Boolean)){
  const path=await realpath(raw),info=await stat(path,{bigint:true});
  // 既拒绝父子目录和符号链接别名，也拒绝指向同一目录的独立挂载。
  if(!info.isDirectory()||roots.some(root=>nested(root.path,path)||nested(path,root.path)||root.dev===info.dev&&root.ino===info.ino))
   throw Error('overlapping image roots');
  roots.push({path,dev:info.dev,ino:info.ino});
 }
}
function connect(pgConfig){
 const pool=new Pool(pgConfig);
 pools.push(pool);
 // 空闲连接断开不会终止整台服务；带业务请求的连接错误仍由当前请求处理。
 pool.on('error',()=>console.error('数据库空闲连接已断开'));
 return pool;
}
try {
 const live=config.dataset==='intel_live';
 const groupAccess=config.additionalShops.length>0;
 const profiles=[{...config,shopId:'intel'},...config.additionalShops];
 if(groupAccess)await checkImageRoots(profiles);
 const shopStores=new Map(),imageHandlers=[],imagesByShop=new Map(),shopDatabases=new Map();
 let store,localAuth,customPriceSync;
 // 旧账号只接受 NAS 签发的会话，未启用本地认证时拒绝所有员工业务请求。
 const legacy=async header=>{
  if(!localAuth)throw new Fault('UNAUTHENTICATED',401);
  return localAuth.authenticate(header);
 };
 // 回退时可停用公司验票，同时保留旧账号只读和原有数据库写入防护。
 const companyLogin=Boolean(config.companyAccess);
 // 恢复店权时仍走完整的正式边界，包括扫码验票、财务过滤、原图和提交复核。
 const useShopRoles=config.legacyShopRoles===true;
 if(useShopRoles&&(!companyLogin||config.companyLegacyReadOnly!==false||config.authMode!=='local'||
    config.workspace!=='workbench-main'||!live||profiles.length!==3)||
    companyLogin&&!config.companyLegacyReadOnly&&!useShopRoles)throw new Fault('COMPANY_LEGACY_WRITE_FENCE_REQUIRED');
 const mapping=companyLogin?parseCompanyAccess(config.companyAccess):null;
 const companyAccess=companyLogin||config.companyLegacyReadOnly?createFormalCompanyAccess(mapping,{
  workspace:config.workspace,deploymentId:config.deploymentId,legacy,verify:verifyCompany,
  localSession:useShopRoles?header=>localAuth.sessionReader(header):null,
  beforeCommitReuseMs:config.beforeCommitAuthReuseMs??0,
  projectDb:()=>shopDatabases.get('intel'),storeFor:shop=>shopStores.get(shop)}):null;
 for(const profile of profiles){
  const pool=connect(profile.pg);
  const db=live?scopedDatabase(pool,profile.shopId,{groupAccess}):pool;
  if(profile.shopId==='intel'&&config.authMode==='local'){
   await pool.query('SELECT uid,password_hash FROM nas_auth.accounts LIMIT 0');
   await pool.query('SELECT access_hash,refresh_hash,credential_salt FROM nas_auth.sessions LIMIT 0');
   await pool.query('SELECT uid,enabled FROM nas_auth.members LIMIT 0');
   localAuth=createLocalAuth(pool,config);
  }
  const result=await db.query('SELECT current_database() AS name,current_user AS role');
  if(result.rows[0]?.name!==profile.pg.database||result.rows[0]?.role!==profile.pg.user)throw Error('wrong database or runtime role');
  await db.query('SELECT workspace_id FROM nas_business.members LIMIT 0');
  await db.query('SELECT shop_id,role FROM nas_business.shop_roles LIMIT 0');
  if(live){
   const state=await db.query('SELECT shop_id,batch_id FROM intel_live.bootstrap WHERE shop_id=$1',[profile.shopId]);
   if(state.rows.length!==1||profile.batch&&state.rows[0].batch_id!==profile.batch)throw Error('missing or wrong live bootstrap');
   if(config.catalogWritable||profile.shopId!=='intel')await db.query('SELECT resource_kind FROM intel_live.catalog_shared_editors LIMIT 0');
   if(config.workspaceWritable)await db.query('SELECT operation_id FROM intel_live.workspace_receipts LIMIT 0');
   if(config.sharedGallery){
    await db.query('SELECT gallery_id FROM workbench_gallery.catalog LIMIT 0');
    await db.query('SELECT configurations FROM workbench_gallery.image_references(NULL) WHERE false');
    const {rows:[{installed}]}=await db.query(`SELECT EXISTS(
     SELECT 1 FROM pg_trigger WHERE tgrelid='intel_live.gallery'::regclass AND tgname='share_gallery_original'
      AND tgenabled IN ('O','A') AND tgfoid='workbench_gallery.publish_gallery_asset()'::regprocedure
    ) AS installed`);
    if(!installed)throw Error('missing shared gallery trigger');
   }
   if(config.sharedSources){
    const {rows:[{installed}]}=await db.query("SELECT has_function_privilege('workbench_sources.list(text,text,text,text)','EXECUTE') AS installed");
    if(!installed)throw Error('missing shared source catalog');
   }
   shopStores.set(profile.shopId,new LiveStore(db,{shopId:profile.shopId,writable:config.writable,catalogWritable:config.catalogWritable,
    workspaceWritable:config.workspaceWritable,sharedGallery:config.sharedGallery,sharedSources:config.sharedSources,
    beforeShared:companyAccess?.beforeShared,beforeCommit:companyAccess?.beforeCommit,
    onCostCommitted:config.customPriceSync?()=>customPriceSync?.trigger():undefined,
    writeImage:config.catalogWritable?createImageWriter(profile.imagesWriteRoot,profile.imagesRoot):null}));
   if(profile.imagesRoot||profile.imagesWriteRoot){
    const handler=createImageHandler(db,profile.imagesRoot,profile.imagesWriteRoot);
    imageHandlers.push(handler);imagesByShop.set(profile.shopId,handler);
   }
   shopDatabases.set(profile.shopId,db);
  }else store=new Store(db);
 }
 // 新模式启动前只检查数据库能力，缺少迁移时不进入登录流程。
 if(mapping?.projectAccess){
  const {rows}=await shopDatabases.get('intel').query(
   "SELECT has_function_privilege(current_user,to_regprocedure('intel_access.sync_company_member(text,jsonb)'),'EXECUTE') AS installed");
  if(rows[0]?.installed!==true)throw new Fault('COMPANY_MEMBER_SYNC_NOT_INSTALLED',503);
 }
 const readManual=config.customPriceSync||config.hostTaxToken?createManualTaxReader(shopDatabases):null;
 if(config.customPriceSync)customPriceSync=createCustomPriceSync({...config.customPriceSync,databases:shopDatabases,readManual});
 const scopedImage=companyAccess?async(member,shop,sha,ext,req,res)=>{
  if(!await companyAccess.authorizeImage(member,shop))throw new Fault('FORBIDDEN',403);
  const serveImage=imagesByShop.get(shop);
  if(!serveImage)throw new Fault('NOT_FOUND',404);
  res.setHeader('x-workbench-deployment',config.deploymentId);
  const options={authenticated:true};
  try{return await serveImage(sha,ext,req,res,options);}
  catch(error){
   if(!config.sharedGallery||res.headersSent||!(error instanceof Fault)||error.code!=='IMAGE_UNAVAILABLE')throw error;
   // 共享图库在请求店已登记摘要，原图仍可存放在上传源店。只对有效共享记录查找原字节。
   const shared=await shopDatabases.get(shop).query(`SELECT 1 FROM workbench_gallery.catalog
    WHERE sha256=$1 AND extension=$2 AND attrs->>'deletedAt' IS NULL LIMIT 1`,[sha,ext]);
   if(!shared.rows.length)throw error;
   return combineImageHandlers(imageHandlers)(sha,ext,req,res,options);
  }
 }:null;
 const monitor=monitorTrial?trialMonitor(config,profiles,pools,connect):null;
 const handlers={monitor,authenticate:companyAccess?.authenticate??legacy,localAuth,authMode:config.authMode,store,shopStores:live?shopStores:null,
  formalAccess:companyAccess,companyLogin,requestScope:companyAccess?.requestScope,scopedImage,clientOrigins:config.clientOrigins,deploymentId:config.deploymentId,
  serveImage:combineImageHandlers(imageHandlers),lanGallery:config.lanCaseGallery?createLanCaseGallery(shopDatabases):null,
  lanSalesSnapshot:config.lanSalesSnapshot?createLanSalesSnapshot(shopDatabases):null,
  internalHostTax:config.hostTaxToken?createInternalHostTax(shopDatabases,config.hostTaxToken,{readManual}):null};
 const requestTimeoutMs=config.httpRequestTimeoutMs??25000;
 servers.push(serve(handlers,null,{healthOnly:!!config.tls,requestTimeoutMs}));
 if(config.tls)servers.push(serve(handlers,config.tls,{requestTimeoutMs}));
 await Promise.all(servers.map((server,i)=>listen(server,i===0?config.port:config.tls.port,i===0?config.host:config.tls.host)));
 console.log(config.tls?'NAS business API ready · LAN TLS enabled':'NAS business API ready');
 customPriceSync?.start();
 const stopRetention=live&&config.retention?startRetention(shopStores,config.retention):null;
 let stopping=false;
 const stop=async()=>{
  if(stopping)return;
  stopping=true;
  await Promise.all([customPriceSync?.stop(),stopRetention?.(),...servers.map(server=>new Promise(resolve=>server.close(resolve)))]);
  await Promise.all(pools.map(pool=>pool.end()));
 };
 return {servers,stop};
}catch(error) {
 for(const server of servers)server.close();
 await Promise.allSettled(pools.map(pool=>pool.end()));throw error;
}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 try{
  const {stop}=await startNasService(settings());
  const shutdown=()=>stop().then(()=>process.exit(0),()=>process.exit(1));
  process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
 }catch{console.error('启动失败：请核对目标库、导入批次、挂载和监听配置');process.exitCode=1;}
}
