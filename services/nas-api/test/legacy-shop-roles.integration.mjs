/** 原账号与扫码共用正式 HTTP、店铺视图及事务。只使用合成三店夹具和内存 PostgreSQL。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {settings} from '../src/config.mjs';
import {hashPassword} from '../src/local-auth.mjs';
import {installSharedSources} from '../tools/install-shared-sources.mjs';
import {planSharedCostSync} from '../../../apps/desktop/public/workbench/nas-cost-overlay.js';
import {defaultShopPosterTemplate} from '../../../apps/desktop/public/workbench/shop-poster-template.js';
import {ordinaryConfigs} from '../../../apps/desktop/public/workbench/template-library.js';

const [fixture,candidate,rollback]=process.argv.slice(2);
const shops=['intel','gigabyte','jonsbo'],workspace='workbench-main',deploymentId='intel-production-fixture';
const file=name=>fileURLToPath(new URL(name,import.meta.url));
const start=async path=>(await import(path?pathToFileURL(path).href:'../src/main.mjs')).startNasService;
const profiles=shops.map(shopId=>({shopId,pg:{user:'diy_api_'+shopId+'_production',database:'diy_workbench'}}));

test('正式三店映射的显式开关，不能因配置缺失或拼写错误放行',()=>{
 // 以下占位文件只供配置解析，不建立 TLS 连接，不涉及真实账号或配置。
 const env={NAS_PROFILE:'intel-production',NAS_DEPLOYMENT_ID:deploymentId,WORKSPACE_ID:workspace,
  PGUSER:profiles[0].pg.user,PGPASSWORD:'synthetic',PGDATABASE:'diy_workbench',NAS_DATASET:'intel_live',
  NAS_BOOTSTRAP_BATCH_ID:'intel-1-0000000000000000-00000000',NAS_ENABLE_WRITES:'true',
  NAS_TLS_CERT_FILE:file('../package.json'),NAS_TLS_KEY_FILE:file('../package.json'),NAS_TLS_PORT:'19443',
  NAS_TLS_LAN_CIDR:'192.168.50.0/24',NAS_TLS_LISTEN_HOST:'192.168.50.20',LISTEN_HOST:'127.0.0.1',
  NAS_COMPANY_ACCESS_MAPPING_FILE:file('../package.json')};
 for(const shop of shops.slice(1)){
  const key='NAS_'+shop.toUpperCase()+'_';
  env[key+'BOOTSTRAP_BATCH_ID']=shop+'-1-0000000000000000-00000000';
  env[key+'IMAGE_ROOT']='fixture/'+shop;env[key+'IMAGE_WRITE_ROOT']='uploads/'+shop;
  env[key+'PASSWORD_FILE']=file(shop==='jonsbo'?'../package.json':'../src/config.mjs');
 }
 const parse=(value,other={})=>settings({...env,NAS_COMPANY_ACCESS_LEGACY_READ_ONLY:value,...other});
 for(const value of [undefined,'','0','False','false '])assert.throws(()=>parse(value),/COMPANY_ACCESS/);
 for(const other of [{WORKSPACE_ID:'other'},{NAS_ENABLE_WRITES:'false'},{NAS_COMPANY_ACCESS_MAPPING_FILE:undefined}])
  assert.throws(()=>parse('false',other),/COMPANY_ACCESS/);
 assert.equal(parse('true').legacyShopRoles,false);
 assert.equal(parse('false').legacyShopRoles,true);
});

test('旧版只读 → 原有效店权 → 原版回退，复用同一合成库和会话',async t=>{
 assert.ok(fixture);
 const initial=new PGlite();
 await initial.exec('CREATE DATABASE diy_workbench');
 const db=new PGlite({loadDataDir:await initial.dumpDataDir(),database:'diy_workbench'});
 await initial.close();
 let server,active,intervene;
 let pending=Promise.resolve();
 t.after(async()=>{await server?.stop();await db.close();});
 // PGlite 仅一条物理连接。串行请求内的跨池复查按真实受限角色切换，不能用业务连接读取认证表。
 class Pool {
  constructor({user}){assert.ok(profiles.some(p=>p.pg.user===user));this.role=user;}
  on(){}
  async end(){}
  query(sql,args){
   // /me 并发查询三店，测试替身在同一物理连接上隔离每次角色切换。
   const result=pending.then(()=>this.run(sql,args));
   pending=result.catch(()=>{});
   return result;
  }
  async run(sql,args){
   if(active){
    await db.exec('SET LOCAL ROLE '+this.role);
    try{return await db.query(sql,args);}finally{await db.exec('SET LOCAL ROLE '+active);}
   }
   await db.exec('BEGIN; SET LOCAL ROLE '+this.role);
   try{const result=await db.query(sql,args);await db.exec('COMMIT');return result;}
   catch(error){await db.exec('ROLLBACK');throw error;}
  }
  async connect(){
   assert.ok(!active);
   active=this.role;
   return {release(){active=null;},query:async(sql,args)=>{
    if(sql.startsWith('BEGIN')){await db.exec(sql);return db.exec('SET LOCAL ROLE '+active);}
    const result=await db.query(sql,args);
    // 回执和审计都已写入后再模拟撤权，确保走到最终复核，失败须连正文和审计一起回滚。
    if(intervene&&/INSERT INTO \w+_live\.workspace_audit/i.test(sql)){
     const change=intervene;intervene=null;
     await db.exec('RESET ROLE; '+change+'; SET LOCAL ROLE '+active);
    }
    return result;
   }};
  }
 }
 for(const name of ['intel-fixture.sql','gigabyte/02-gigabyte-import.sql','jonsbo/02-jonsbo-import.sql',
  'access/04-install-three-operations-private.sql'])await db.exec(await readFile(join(fixture,name),'utf8'));
 const dir=new URL('../sql/',import.meta.url);
 for(const name of (await readdir(dir)).sort()){
  if(name==='017-shared-sources.sql'){await installSharedSources(db,{});continue;}
  if(!/^(016|019|02\d|03\d|04[0-5])-.*\.sql$/.test(name)||name.includes('preflight'))continue;
  try{await db.exec(await readFile(new URL(name,dir),'utf8'));}catch(error){throw Error(name+' '+error.message);}
 }
 const all='fixture_existing01',partial='fixture_legacy03',viewer='fixture_view',sales='fixture_sales';
 const password=randomUUID();
 await db.exec(`INSERT INTO nas_business.members VALUES ('workbench-main','fixture_view',true),
  ('workbench-main','fixture_sales',true),('workbench-main','fixture_empty',true);
  INSERT INTO nas_business.shop_roles VALUES ('workbench-main','fixture_sales','intel','sales');
  INSERT INTO nas_business.operation_group_members VALUES ('workbench-main','workbench-viewers','fixture_view',now());
  UPDATE intel_live.configurations SET fields=fields||'{"isTemplate":true}' WHERE configuration_id='fixture-overlap'`);
 for(const uid of [all,partial,viewer,sales,'fixture_empty','fixture_disabled04']){
  const {salt,hash}=await hashPassword(password);
  await db.query('INSERT INTO nas_auth.accounts(workspace_id,uid,username_key,member_id,display_name,password_salt,password_hash) VALUES($1,$2,$2,$2,$3,$4,$5)',
   [workspace,uid,'同名样本',salt,hash]);
 }
 const endpoint='https://supabase.cq360.top:33333/rest/v1/rpc/me',companyId=randomUUID();
 const names=['DY-英特尔官方旗舰店','DY-技嘉旗舰店','DY-乔思伯官旗'];
 const rules=names.map((store,i)=>({groupId:'7',store,position:'合成',role:i?'viewer':'operations'}));
 const companyAccess=JSON.stringify({mode:'cq360-project-v1',workspace,deploymentId,endpoint,rules});
 const opts={...profiles[0],workspace,authMode:'local',dataset:'intel_live',writable:true,catalogWritable:true,
  workspaceWritable:true,sharedSources:true,additionalShops:profiles.slice(1),clientOrigins:[],deploymentId,
  port:0,host:'127.0.0.1',companyAccess,beforeCommitAuthReuseMs:2000};
 let visible=names,companyCalls=0;
 const verifyCompany=async()=>{
  companyCalls++;
  return {issuer:'cq360',subject:companyId,name:'同名样本',formal:{groups:new Set(['7']),groupNames:new Set(['样本']),
   shops:new Set(visible),positions:new Set(['合成']),endpoint}};
 };
 const boot=async(path,restore)=>{
  await server?.stop();
  server=await (await start(path))({...opts,companyLegacyReadOnly:!restore,legacyShopRoles:restore},{Pool,verifyCompany});
 };
 const call=async(token,path,body,status=200,extra={})=>{
  const url='http://127.0.0.1:'+server.servers[0].address().port+path;
  const response=await fetch(url,{method:body?'POST':'GET',headers:{'x-workbench-deployment':deploymentId,
   'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...extra},body:body?JSON.stringify(body):undefined});
  const data=await response.json();
  assert.equal(response.status,status,path+' '+(data.error??'')+' '+JSON.stringify(data.details??{}));
  return data;
 };
 const login=(username,status)=>call(null,'/api/v1/auth/login',{username,password},status);
 const me=(token,status)=>call(token,'/api/v1/me',null,status);
 const scan=(path='/api/v1/me',body,status)=>call('sample.company.ticket',path,body,status,{apikey:'synthetic'});
 const operations='/api/v1/operations/',preview=operations+'workspace/costs/sync-preview?shop_id=intel';
 const cost=operations+'costs/100001?shop_id=intel';
 const index=shop=>operations+'workspace-index?shop_id='+shop;
 const savePath=shop=>operations+'workspace/settings?shop_id='+shop;
 const save=(id,expected_version=null,fields={serviceText:'隔离验证'})=>({operation_id:randomUUID(),
  changes:[{id,action:'replace',expected_version,fields}]});
 const versions=async()=>JSON.stringify(await Promise.all(shops.map(async shop=>(await db.query(`SELECT
  (SELECT jsonb_agg(s) FROM ${shop}_live.intel_settings_overrides s) AS settings,
  (SELECT count(*) FROM ${shop}_live.workspace_audit) AS audit,
  (SELECT count(*) FROM ${shop}_live.workspace_receipts) AS receipts`)).rows)));
 const roles=info=>info.shops.map(row=>row.shop_id+'/'+row.role);
 const expected=shops.map(s=>s+'/operations'),limited=shops.map(s=>s+'/viewer');
 await boot(rollback,false);
 const session=await login(all.toUpperCase()),token=session.access_token;
 assert.deepEqual(roles(await me(token)),limited);
 await call(token,savePath('intel'),save('intel'),403);
 const baseline=await scan();
 assert.deepEqual(roles(baseline),['intel/operations','gigabyte/viewer','jonsbo/viewer']);
 const callsBefore=companyCalls;
 await boot(candidate,true);
 await t.test('不换会话保留三店运营、单店运营、浏览、销售、无权和停用边界',async()=>{
  const health=await call(null,'/healthz');
  assert.equal(health.auth_mode,'local');assert.equal(health.company_login,'short-ticket-v1');
  assert.equal((await call(token,'/api/v1/auth/session',{})).uid,all);
  const info=await me(token);
  assert.deepEqual(roles(info),expected);
  for(const shop of shops)assert.equal(info.shop_capabilities[shop].workspace_writes,true);
  assert.equal((await call(token,index('intel'))).data.summaries.find(r=>r.id==='fixture-overlap').isTemplate,true);
  assert.ok((await call(token,cost)).data.document);
  const one=(await login(partial)).access_token,view=(await login(viewer)).access_token,sell=(await login(sales)).access_token;
  assert.deepEqual(roles(await me(one)),['intel/operations']);
  assert.deepEqual(roles(await me(view)),limited);
  assert.deepEqual(roles(await me(sell)),['intel/sales']);
  await login('fixture_disabled04',401);
  await me((await login('fixture_empty')).access_token,403);
  await call(sell,'/api/v1/sales/configurations?shop_id=intel');
  await call(sell,index('intel'),null,403);
  await call(view,index('intel'));
  await call(view,cost,null,403);
  await call(view,savePath('intel'),save('intel'),403);
  await call(one,index('gigabyte'),null,403);
  await call(one,savePath('jonsbo'),save('jonsbo'),403);
  await call(one,preview,null,403);
  // 同一人可兼有运营和浏览角色，店铺能力、核算字段与跨店预览都必须按请求重算。
  await db.exec("INSERT INTO nas_business.operation_group_members VALUES ('workbench-main','workbench-viewers','fixture_legacy03',now())");
  const mixed=await me(one);
  assert.deepEqual(roles(mixed),['intel/operations','gigabyte/viewer','jonsbo/viewer']);
  assert.equal(mixed.shop_capabilities.intel.workspace_writes,true);
  assert.equal(mixed.shop_capabilities.gigabyte.workspace_writes,false);
  await call(one,index('gigabyte'));
  await call(one,operations+'costs/100001?shop_id=gigabyte',null,403);
  await call(one,preview,null,403);
  await call(one,savePath('gigabyte'),save('gigabyte'),403);
  await db.exec("DELETE FROM nas_business.operation_group_members WHERE uid='fixture_legacy03' AND group_code='workbench-viewers'");
  await call(one,index('gigabyte'),null,403);
  await call(one,savePath('intel'),save('intel'));
  await call(token,index('intel'),null,409,{'x-workbench-deployment':'other'});
  await call(token,'/api/v1/me',null,403,{'x-workbench-company-uid':baseline.uid});
  assert.equal(companyCalls,callsBefore);
 });
 await t.test('仅带布尔标记的历史模板不进入普通配置，两套整组保存按原顺序回读',async()=>{
  const rows=(await call(token,index('intel'))).data.summaries;
  assert.equal(ordinaryConfigs(rows).some(row=>row.id==='fixture-overlap'),false);
  const configs=['first','second'].map(id=>({id,shopId:'intel',parts:[],actualParts:[],addons:[],modules:[]}));
  const body={operation_id:randomUUID(),document:{id:'group-example',shopId:'intel',name:'合成模板',configs}};
  await call(token,operations+'catalog/templates?shop_id=intel',body,201);
  const stored=await call(token,operations+'templates/group-example?shop_id=intel');
  assert.deepEqual(stored.data.document.configs,configs);
  await call(token,operations+'templates/group-example?shop_id=gigabyte',null,404);
 });
 await t.test('运营、浏览与销售逐请求重新查店权，扫码与旧账号同名隔离',async()=>{
  assert.deepEqual(roles(await scan()),roles(baseline));
  await scan(savePath('gigabyte'),save('gigabyte'),403);
  await scan(savePath('intel'),save('intel','1'));
  visible=names.slice(1);
  await scan(savePath('intel'),save('intel','2'),403);
  assert.deepEqual(roles(await me(token)),expected);
  visible=names;
  await db.exec("DELETE FROM nas_business.operation_group_members WHERE uid='fixture_existing01'");
  assert.deepEqual(roles(await me(token)),['intel/sales']);
  await call(token,savePath('intel'),save('intel','2'),403);
  await call(token,index('jonsbo'),null,403);
  await db.exec("INSERT INTO nas_business.operation_group_members VALUES ('workbench-main','dou-intel-operations','fixture_existing01',now())");
  await db.exec("UPDATE nas_business.members SET enabled=false WHERE uid='fixture_existing01'");
  await me(token,401);
  await db.exec("UPDATE nas_business.members SET enabled=true WHERE uid='fixture_existing01'");
  assert.deepEqual(roles(await me(token)),expected);
  assert.deepEqual((await db.query('SELECT DISTINCT uid FROM nas_business.company_shop_roles')).rows,[{uid:baseline.uid}]);
 });
 await t.test('实际写入回执后撤店、停用、过期、登出或绑定变化，提交全部回滚',async()=>{
  for(const [shop,sql,status] of [
   ['intel',"DELETE FROM nas_business.operation_group_members WHERE uid='fixture_existing01'",403],
   ['gigabyte',"UPDATE nas_business.members SET enabled=false WHERE uid='fixture_existing01'",401],
   ['intel',"UPDATE nas_auth.sessions SET access_until=now() WHERE uid='fixture_existing01'",401],
   ['jonsbo',"DELETE FROM nas_auth.sessions WHERE uid='fixture_existing01'",401],
   ['intel',"UPDATE nas_auth.accounts SET member_id='changed' WHERE uid='fixture_existing01'",403]
  ]){
   const before=await versions();
   intervene=sql;
   await call(token,savePath(shop),save(shop,shop==='intel'?'2':null),status);
   assert.equal(intervene,null);assert.equal(await versions(),before);
  }
 });
 await t.test('三店成本预览和 ERP 应用，缺一店撤销整笔，成功请求可按原号回读',async()=>{
  const original=(await call(token,preview)).data;
  const {changes}=planSharedCostSync(original,[{goodsId:'100001',name:'测试',sku:'A',erp:128.75,
   stockAvailable:-1,stockIncomingAvailable:2,erpCategory:'合成'}],'erp','intel');
  assert.equal(changes.length,1);
  const path=operations+'workspace/costs?shop_id=intel',payload={operation_id:randomUUID(),changes};
  await call((await login(partial)).access_token,path,payload,403);
  const before=await versions();
  intervene="DELETE FROM nas_business.operation_group_shops WHERE shop_id='jonsbo' AND group_code='dou-intel-operations'";
  await call(token,path,payload,403);
  assert.equal(intervene,null);assert.equal(await versions(),before);
  assert.deepEqual((await call(token,preview)).data,original);
  await call(token,path,payload);
  const stored=await versions();
  await call(token,path,payload);
  assert.equal(await versions(),stored);
  for(const store of Object.values((await call(token,preview)).data.stores))assert.equal(store['100001'].erp,128.75);
 });
 await t.test('新旧海报同店交替保存，保留另一主题及品牌，不覆盖他店',async()=>{
  const tpl=defaultShopPosterTemplate('gigabyte','dark');
  const mark={mode:'text',text:'合成',fontFamily:tpl.fontFamily,color:'#123456',size:44,png:''};
  const brands={light:mark,dark:mark};
  await call(token,savePath('gigabyte'),save('gigabyte',null,{posterTemplate:{...tpl,brands}}));
  const {themes,...old}=defaultShopPosterTemplate('gigabyte','light');
  old.upgradeColor='#567890';
  await call(token,savePath('gigabyte'),save('gigabyte','1',{posterTemplate:old}));
  const read=async shop=>(await call(token,operations+'workspace-catalog?shop_id='+shop)).data.shopSettings[shop];
  const saved=(await read('gigabyte')).posterTemplate;
  assert.deepEqual(saved.brands,brands);
  assert.deepEqual(saved.themes.dark,tpl.themes.dark);
  assert.equal(saved.themes.light.upgradeColor,old.upgradeColor);
  assert.equal((await read('jonsbo')).posterTemplate?.brands,undefined);
  await call(token,savePath('jonsbo'),save('jonsbo'));
 });
 await t.test('同库回退保留旧会话和原扫码角色，恢复候选后续签与退出均生效',async()=>{
  const saved=await versions();
  await boot(candidate,false);
  assert.deepEqual(roles(await me(token)),limited);
  await call(token,savePath('intel'),save('intel','2'),403);
  assert.deepEqual(roles(await scan()),roles(baseline));
  await boot(rollback,false);
  assert.deepEqual(roles(await me(token)),limited);
  await call(token,savePath('intel'),save('intel','2'),403);
  await call(token,cost,null,403);
  assert.deepEqual(roles(await scan()),roles(baseline));
  await call(token,index('intel'));
  await call(token,operations+'workspace-catalog?shop_id=gigabyte');
  assert.equal(await versions(),saved);
  await boot(candidate,true);
  const next=await call(null,'/api/v1/auth/refresh',{grant_type:'refresh_token',refresh_token:session.refresh_token});
  await me(token,401);
  assert.deepEqual(roles(await me(next.access_token)),expected);
  await call(null,'/api/v1/auth/logout',{refresh_token:next.refresh_token});
  await me(next.access_token,401);
  assert.equal(await versions(),saved);
 });
});
