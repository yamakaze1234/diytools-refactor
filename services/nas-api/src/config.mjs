// 服务端配置不接受请求覆盖；正式与试验使用不同库、运行身份和监听端口。
import {readFileSync} from 'node:fs';
import {BlockList,isIPv4} from 'node:net';
import {isAbsolute,resolve} from 'node:path';
import {liveScopes} from './shop-scope.mjs';
export class Fault extends Error {constructor(code,status=400,details){super(code);this.code=code;this.status=status;this.details=details;}}
export const requireValue=(value,code='INVALID_REQUEST',status=400)=>{if(!value)throw new Fault(code,status);};
export const defaultCustomPriceWho=Object.freeze(['何江','罗燚城','莫廷舟','莫言','高洋']);
export function settings(env=process.env){
 // 旧认证模式不再可用，不能因残留地址而回退到外部密码核验。
 requireValue(env.NAS_AUTH_MODE===undefined||env.NAS_AUTH_MODE==='local','INVALID_AUTH_MODE');
 const profile=env.NAS_PROFILE||'trial',production=profile==='intel-production';
 requireValue(['trial','intel-production'].includes(profile),'INVALID_NAS_PROFILE');
 const database=production?'diy_workbench':'diy_workbench_trial';
 const deploymentId=production?env.NAS_DEPLOYMENT_ID:null;
 const batch=production?env.NAS_BOOTSTRAP_BATCH_ID:null;
 requireValue(env.WORKSPACE_ID&&env.PGDATABASE===database,'INVALID_DATABASE_OR_WORKSPACE');
 requireValue(!production||!/[\r\n]/.test(deploymentId||'')&&/^intel-production-[a-z0-9](?:[a-z0-9-]{0,29}[a-z0-9])?$/.test(deploymentId||'')&&
  /^intel-\d+-[a-f0-9]{16}-[a-f0-9]{8}$/.test(batch||''),'INVALID_PRODUCTION_IDENTITY');
 const password=env.PGPASSWORD_FILE?readFileSync(env.PGPASSWORD_FILE,'utf8').trim():env.PGPASSWORD;
 requireValue(password&&env.PGUSER,'DATABASE_CREDENTIALS_REQUIRED');
 const port=Number(env.PORT||8080);requireValue(Number.isInteger(port)&&port>0&&port<=65535,'INVALID_PORT');
 const dataset=env.NAS_DATASET||'samples';
 requireValue(['samples','intel_live'].includes(dataset),'INVALID_DATASET');
 requireValue(!production||dataset==='intel_live'&&env.PGUSER==='diy_api_intel_production','INVALID_PRODUCTION_ROLE');
 const writable=env.NAS_ENABLE_WRITES==='true';
 requireValue(!writable||(dataset==='intel_live'&&env.PGUSER===(production?'diy_api_intel_production':'diy_api_operations')),'INVALID_WRITE_ROLE');
 const catalogWritable=env.NAS_ENABLE_CATALOG_WRITES==='true';
 requireValue(!catalogWritable||writable,'INVALID_WRITE_ROLE');
 const workspaceWritable=env.NAS_ENABLE_WORKSPACE_WRITES==='true';
 requireValue(!workspaceWritable||catalogWritable,'INVALID_WRITE_ROLE');
 // 只在已启用工作区写入的正式数据集启动清理；间隔以毫秒设置，防止 Node 计时器溢出。
 const retentionEnabled=env.NAS_ENABLE_RETENTION??'true';
 requireValue(['true','false'].includes(retentionEnabled),'INVALID_RETENTION_SETTINGS');
 const initialDelayMs=Number(env.NAS_RETENTION_INITIAL_DELAY_MS??60000),intervalMs=Number(env.NAS_RETENTION_INTERVAL_MS??3600000);
 requireValue(Number.isInteger(initialDelayMs)&&initialDelayMs>=0&&initialDelayMs<=2147483647&&Number.isInteger(intervalMs)&&intervalMs>=1&&intervalMs<=2147483647,'INVALID_RETENTION_SETTINGS');
 const retention=workspaceWritable&&dataset==='intel_live'&&retentionEnabled==='true'?{initialDelayMs,intervalMs,workspaceId:env.WORKSPACE_ID}:null;
 const tlsPaths=[env.NAS_TLS_CERT_FILE,env.NAS_TLS_KEY_FILE,env.NAS_TLS_LAN_CIDR,env.NAS_TLS_PORT];
 let tls=null;
 if([...tlsPaths,env.NAS_TLS_LISTEN_HOST].some(Boolean)){
  const [network,bits]=String(env.NAS_TLS_LAN_CIDR||'').split('/');
  const [a,b]=network.split('.').map(Number),privateLan=a===10||a===172&&b>=16&&b<=31||a===192&&b===168;
  const tlsPort=Number(env.NAS_TLS_PORT);
  requireValue(tlsPaths.every(Boolean)&&isIPv4(network)&&privateLan&&/^(?:2[4-9]|3[0-2])$/.test(bits)&&
   env.NAS_TLS_LAN_CIDR===network+'/'+bits&&Number.isInteger(tlsPort)&&tlsPort>=1024&&tlsPort<=65535&&tlsPort!==port,
   'INVALID_LAN_TLS');
  if(env.NAS_TLS_LISTEN_HOST){
   const lan=new BlockList();lan.addSubnet(network,Number(bits),'ipv4');
   // 宿主网络避免Docker改写来源；回环和TLS必须各绑自己的地址。
   requireValue(env.LISTEN_HOST==='127.0.0.1'&&isIPv4(env.NAS_TLS_LISTEN_HOST)&&lan.check(env.NAS_TLS_LISTEN_HOST,'ipv4'),'INVALID_LAN_TLS_BIND');
  }
  tls={cert:readFileSync(env.NAS_TLS_CERT_FILE),key:readFileSync(env.NAS_TLS_KEY_FILE),
   network,prefix:Number(bits),port:tlsPort,host:env.NAS_TLS_LISTEN_HOST||env.LISTEN_HOST||'0.0.0.0'};
 }
 requireValue(!production||tls&&env.NAS_TLS_LISTEN_HOST&&tls.port!==18443&&port!==18080,
  'PRODUCTION_REQUIRES_SEPARATE_TLS_ENDPOINT');
 const clientOrigins=(env.NAS_CLIENT_ORIGINS||'').split(',').map(x=>x.trim()).filter(Boolean);
 for(const entry of clientOrigins){
  const parsed=new URL(entry);
  requireValue(entry==='tauri://localhost'||(parsed.origin===entry&&!parsed.username&&!parsed.password&&['http:','https:'].includes(parsed.protocol)),'INVALID_CLIENT_ORIGIN');
 }
 // 每店连接池默认提升至 8（三店总计 24，远低于 PG 默认连接上限），并支持环境变量覆盖。
 const pgPoolMax=Number(env.NAS_PG_POOL_MAX??8);
 requireValue(Number.isInteger(pgPoolMax)&&pgPoolMax>=1&&pgPoolMax<=20,'INVALID_PG_POOL_SETTINGS');
 // 写超时阶梯：PG statement_timeout (15s) < NAS HTTP requestTimeout (25s) < 客户端写超时 (30s/35s)。
 const pgStatementTimeoutMs=Number(env.NAS_PG_STATEMENT_TIMEOUT_MS??15000);
 requireValue(Number.isInteger(pgStatementTimeoutMs)&&pgStatementTimeoutMs>=1000&&pgStatementTimeoutMs<=30000,'INVALID_PG_TIMEOUT_SETTINGS');
 const httpRequestTimeoutMs=Number(env.NAS_HTTP_REQUEST_TIMEOUT_MS??25000);
 requireValue(Number.isInteger(httpRequestTimeoutMs)&&httpRequestTimeoutMs>=pgStatementTimeoutMs+2000&&httpRequestTimeoutMs<=60000,'INVALID_HTTP_TIMEOUT_SETTINGS');
 // 同一写请求刚完成入站 fresh 外网核权后的短复用窗口（默认 2s，0 表示总是二次外网复核）。
 const beforeCommitAuthReuseMs=Number(env.NAS_BEFORE_COMMIT_AUTH_REUSE_MS??2000);
 requireValue(Number.isInteger(beforeCommitAuthReuseMs)&&beforeCommitAuthReuseMs>=0&&beforeCommitAuthReuseMs<=5000,'INVALID_BEFORE_COMMIT_AUTH_REUSE');
 const pg={host:env.PGHOST||'postgres',port:Number(env.PGPORT||5432),database:env.PGDATABASE,user:env.PGUSER,password,max:pgPoolMax,connectionTimeoutMillis:5000,statement_timeout:pgStatementTimeoutMs,options:writable?'':'-c default_transaction_read_only=on'};
 const additionalShops=[];
 for(const scope of [liveScopes.gigabyte,liveScopes.jonsbo]){
  const [batch,passwordFile,imagesRoot,imagesWriteRoot]=['BOOTSTRAP_BATCH_ID','PASSWORD_FILE','IMAGE_ROOT','IMAGE_WRITE_ROOT'].map(name=>env[scope.envPrefix+name]);
  if(![batch,passwordFile,imagesRoot,imagesWriteRoot].some(value=>value!==undefined))continue;
  // 每个可选店是独立的正式运行区；缺一项也不准回退复用英特尔连接或目录。
  requireValue(production&&[batch,passwordFile,imagesRoot,imagesWriteRoot].every(Boolean)&&
   batch.startsWith(scope.shopId+'-')&&/^\d+-[a-f0-9]{16}-[a-f0-9]{8}$/.test(batch.slice(scope.shopId.length+1)),
   'INVALID_ADDITIONAL_SHOP_CONFIG');
  const password=readFileSync(passwordFile,'utf8').trim();
  requireValue(password,'DATABASE_CREDENTIALS_REQUIRED');
  requireValue(password!==pg.password&&additionalShops.every(shop=>shop.pg.password!==password),'STORE_CREDENTIALS_MUST_DIFFER');
  additionalShops.push({shopId:scope.shopId,batch,imagesRoot,imagesWriteRoot,pg:{...pg,user:scope.role,password}});
 }
 const lanCaseGallery=env.NAS_ENABLE_LAN_CASE_GALLERY==='true';
 requireValue(!lanCaseGallery||production&&!!tls&&additionalShops.length===2&&env.NAS_IMAGE_ROOT,'LAN_GALLERY_REQUIRES_THREE_STORE_TLS');
 const lanSalesSnapshot=env.NAS_ENABLE_LAN_SALES_SNAPSHOT==='true';
 const internalHostTax=env.NAS_ENABLE_INTERNAL_HOST_TAX==='true';
 requireValue(!(lanSalesSnapshot||internalHostTax)||production&&!!tls&&additionalShops.length===2,
  'SALES_ENDPOINTS_REQUIRE_THREE_STORE_TLS');
 // 正式环境只从专用凭据文件读取。内联值只供本地测试。
 const hostTaxToken=internalHostTax?(env.NAS_INTERNAL_HOST_TAX_TOKEN_FILE?
  readFileSync(env.NAS_INTERNAL_HOST_TAX_TOKEN_FILE,'utf8').trim():
  env.NODE_ENV==='test'?env.NAS_INTERNAL_HOST_TAX_TOKEN:null):null;
 requireValue(!internalHostTax||typeof hostTaxToken==='string'&&/^[A-Za-z0-9._~+/=-]{32,512}$/.test(hostTaxToken),
  'INVALID_INTERNAL_HOST_TAX_TOKEN');
 let customPriceSync=null;
 if(env.NAS_ENABLE_CUSTOM_PRICE_SYNC==='true'){
  requireValue(production&&!!tls&&additionalShops.length===2,'CUSTOM_PRICE_SYNC_REQUIRES_THREE_STORE_TLS');
  const filePath=env.NAS_CUSTOM_PRICE_FILE?.trim(),statePath=env.NAS_CUSTOM_PRICE_STATE_FILE?.trim();
  requireValue(filePath&&statePath&&isAbsolute(filePath)&&isAbsolute(statePath)&&resolve(filePath)!==resolve(statePath),
   'INVALID_CUSTOM_PRICE_SYNC_PATHS');
  const rawInterval=env.NAS_CUSTOM_PRICE_SYNC_INTERVAL_MS??'60000',intervalMs=Number(rawInterval);
  requireValue(/^\d+$/.test(rawInterval)&&Number.isSafeInteger(intervalMs)&&intervalMs>=5000&&intervalMs<=2147483647,
   'INVALID_CUSTOM_PRICE_SYNC_INTERVAL');
  const names=[...new Set((env.NAS_CUSTOM_PRICE_DEFAULT_WHO??'').split(/[,，]/).map(name=>name.trim()).filter(Boolean))];
  // 原生大象将空名单解释为适用全员，空配置必须回到默认五人。
  customPriceSync={filePath,statePath,intervalMs,defaultWho:names.length?names:[...defaultCustomPriceWho]};
 }
 const sharedGallery=env.NAS_ENABLE_SHARED_CASE_GALLERY==='true';
 requireValue(!sharedGallery||production&&additionalShops.length===2&&catalogWritable&&env.NAS_IMAGE_ROOT&&env.NAS_IMAGE_WRITE_ROOT,
  'SHARED_GALLERY_REQUIRES_THREE_STORE_WRITES');
 const sharedSources=env.NAS_ENABLE_SHARED_SOURCES==='true';
 requireValue(!sharedSources||production&&additionalShops.length===2&&workspaceWritable,'SHARED_SOURCES_REQUIRE_THREE_STORE_WRITES');
 // 只有三店正式 TLS 部署可用本地密码。单店和试验模板没有登录入口。
 const authMode=production&&writable&&tls&&additionalShops.length===2?'local':'disabled';
 requireValue(!env.NAS_AUTH_MODE||authMode==='local','LOCAL_AUTH_REQUIRES_THREE_STORE_TLS');
 const companyAccess=env.NAS_COMPANY_ACCESS_MAPPING_FILE;
 // 只有正式三店本地认证与扫码映射共存时，才接受显式 false。缺项或拼错不能放开旧账号。
 const legacyMode=env.NAS_COMPANY_ACCESS_LEGACY_READ_ONLY;
 const companyLegacyReadOnly=legacyMode==='true';
 const legacyShopRoles=legacyMode==='false'&&authMode==='local'&&env.WORKSPACE_ID==='workbench-main'&&!!companyAccess;
 requireValue(companyAccess===undefined&&legacyMode===undefined||production&&tls&&additionalShops.length===2&&
  (companyLegacyReadOnly||legacyShopRoles)&&(companyAccess===undefined||isAbsolute(companyAccess)),
  'COMPANY_ACCESS_REQUIRES_THREE_STORE_TLS');
 return {authMode,workspace:env.WORKSPACE_ID,port,dataset,writable,clientOrigins,profile,deploymentId,batch,additionalShops,lanCaseGallery,lanSalesSnapshot,hostTaxToken,customPriceSync,sharedGallery,sharedSources,
  imagesRoot:env.NAS_IMAGE_ROOT||null,imagesWriteRoot:catalogWritable?env.NAS_IMAGE_WRITE_ROOT||null:null,catalogWritable,workspaceWritable,retention,
  companyAccess:companyAccess?readFileSync(companyAccess,'utf8'):null,
  companyLegacyReadOnly,legacyShopRoles,beforeCommitAuthReuseMs,httpRequestTimeoutMs,
  host:env.LISTEN_HOST||'0.0.0.0',tls,pg};
}
