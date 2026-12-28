// 隔离验证：043 SQL 迁移（部分索引、分精度微动过滤、轻量价格历史）、batchAudit、beforeCommit 短复用窗及连接池/超时阶梯。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {settings} from '../src/config.mjs';
import {serve} from '../src/http.mjs';
import {LiveStore} from '../src/live-store.mjs';
import {priceHistorySnapshot} from '../src/price-history.mjs';
import {createCompanyIdentity} from '../src/company-identity.mjs';
import {createFormalCompanyAccess,parseCompanyAccess} from '../src/company-access.mjs';

const self=fileURLToPath(import.meta.url);
const migration=name=>readFile(new URL('../sql/'+name,import.meta.url),'utf8');

async function buildThreeStorePglite(){
 const setup=new PGlite();
 await setup.exec('CREATE DATABASE diy_workbench');
 const db=new PGlite({loadDataDir:await setup.dumpDataDir(),database:'diy_workbench'});
 await setup.close();
 await db.exec(`
  DO $$ BEGIN
   IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='diy_api_intel_production') THEN CREATE ROLE diy_api_intel_production; END IF;
   IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='diy_api_gigabyte_production') THEN CREATE ROLE diy_api_gigabyte_production; END IF;
   IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='diy_api_jonsbo_production') THEN CREATE ROLE diy_api_jonsbo_production; END IF;
  END $$;
  CREATE SCHEMA workbench_sources;
  CREATE TABLE workbench_sources.entries(id text PRIMARY KEY, fields jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
  CREATE TABLE workbench_sources.aliases(entry_id text NOT NULL, shop_id text NOT NULL, source_id text NOT NULL, fields jsonb NOT NULL DEFAULT '{}'::jsonb, legacy jsonb NOT NULL DEFAULT '{}'::jsonb);
  CREATE OR REPLACE FUNCTION workbench_sources.allowed(shop text, workspace text, actor text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
  CREATE OR REPLACE FUNCTION workbench_sources.project(entry_key text, target_shops text[], edited_at timestamptz) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;
 `);
 for(const shop of ['intel','gigabyte','jonsbo']){
  await db.exec(`
   CREATE SCHEMA ${shop}_access;
   CREATE TABLE ${shop}_access.members(workspace_id text NOT NULL, uid text NOT NULL, enabled boolean NOT NULL DEFAULT true, PRIMARY KEY(workspace_id, uid));
   INSERT INTO ${shop}_access.members VALUES('w','op',true);
   CREATE SCHEMA ${shop}_live;
   CREATE TABLE ${shop}_live.shops(shop_id text PRIMARY KEY, profile jsonb NOT NULL DEFAULT '{}'::jsonb, settings jsonb NOT NULL DEFAULT '{}'::jsonb);
   CREATE TABLE ${shop}_live.intel_settings_overrides(shop_id text PRIMARY KEY, settings jsonb NOT NULL, version bigint NOT NULL DEFAULT 1);
   INSERT INTO ${shop}_live.shops VALUES('${shop}','{}','{"coupon":0}');
   CREATE TABLE ${shop}_live.costs(goodsid text PRIMARY KEY, owner_shop text NOT NULL, shared boolean NOT NULL DEFAULT false, erp numeric, tax numeric, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.intel_cost_overrides(goodsid text PRIMARY KEY, document jsonb NOT NULL, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.configurations(configuration_id text PRIMARY KEY, shop_id text NOT NULL, product_id text NOT NULL, name text NOT NULL, sku text NOT NULL DEFAULT '', spu text NOT NULL DEFAULT '', workspace_order numeric NOT NULL DEFAULT 1, workbench_price_cents bigint, fields jsonb NOT NULL DEFAULT '{}'::jsonb, design jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1, archived_at timestamptz);
   CREATE TABLE ${shop}_live.parts(configuration_id text NOT NULL, part_kind text NOT NULL, position integer NOT NULL, line_id text NOT NULL, slot text NOT NULL, goodsid text NOT NULL, name text NOT NULL, qty integer NOT NULL, source_id text, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, PRIMARY KEY(configuration_id, part_kind, position));
   CREATE TABLE ${shop}_live.addons(configuration_id text NOT NULL, position integer NOT NULL, fields jsonb NOT NULL DEFAULT '{}'::jsonb, items jsonb NOT NULL DEFAULT '[]'::jsonb, PRIMARY KEY(configuration_id, position));
   CREATE TABLE ${shop}_live.workspace_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, shop_id text NOT NULL, kind text NOT NULL, request_sha256 text NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.workspace_audit(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, position integer NOT NULL, resource_id text NOT NULL, action text NOT NULL, previous_version bigint, next_version bigint, request_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id, position));
   CREATE TABLE ${shop}_live.catalog_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.save_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.price_history(id bigserial PRIMARY KEY, workspace_id text NOT NULL, operation_id uuid NOT NULL, message text NOT NULL, items jsonb NOT NULL, configs jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
   CREATE OR REPLACE VIEW ${shop}_live.configuration_documents AS
    SELECT c.configuration_id, c.shop_id, c.version, c.archived_at,
     c.fields || c.design || jsonb_build_object(
      'id', c.configuration_id, 'shopId', c.shop_id, 'productId', c.product_id, 'name', c.name, 'skuId', c.sku,
      'spu', c.spu, 'workspaceOrder', c.workspace_order, 'price', c.workbench_price_cents / 100.0,
      'parts', coalesce((SELECT jsonb_agg(p.attrs || jsonb_build_object('lineId', p.line_id, 'slot', p.slot, 'goodsId', p.goodsid, 'name', p.name, 'qty', p.qty) ORDER BY p.position) FROM ${shop}_live.parts p WHERE p.configuration_id = c.configuration_id AND p.part_kind = 'display'), '[]'::jsonb),
      'actualParts', coalesce((SELECT jsonb_agg(p.attrs || jsonb_build_object('lineId', p.line_id, 'slot', p.slot, 'goodsId', p.goodsid, 'name', p.name, 'qty', p.qty) ORDER BY p.position) FROM ${shop}_live.parts p WHERE p.configuration_id = c.configuration_id AND p.part_kind = 'actual'), '[]'::jsonb),
      'addons', coalesce((SELECT jsonb_agg(a.fields || jsonb_build_object('items', a.items) ORDER BY a.position) FROM ${shop}_live.addons a WHERE a.configuration_id = c.configuration_id), '[]'::jsonb)
     ) AS document
    FROM ${shop}_live.configurations c;
  `);
 }
 await db.exec(await migration('028-cross-shop-cost-sync.sql'));
 return db;
}

test('043 迁移幂等安装、建立三店实际配件部分索引、按分过滤浮点微动且剥离 design/parts/addons',async t=>{
 const sql043=await migration('043-cost-sync-perf-and-parts-index.sql');
 assert.ok(!sql043.includes('\r'),'043 迁移文件必须使用 LF 换行');
 const db=await buildThreeStorePglite();
 t.after(()=>db.close());

 // 重复安装两次验证幂等性。
 await db.exec(sql043);
 await db.exec(sql043);

 // 验证三店实际配件货号部分索引已创建。
 for(const shop of ['intel','gigabyte','jonsbo']){
  const {rows}=await db.query(`SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename='parts' AND indexname=$2`,
   [shop+'_live',shop+'_live_actual_part_goodsid']);
  assert.equal(rows.length,1,shop+' 缺少实际配件部分索引');
  assert.match(rows[0].indexdef,/goodsid,\s*configuration_id.*WHERE.*part_kind\s*=\s*'actual'/i);
 }

 // 预置带大体积 design / 展示件 / addons 的配置和初始成本。
 for(const shop of ['intel','gigabyte','jonsbo']){
  await db.query(`INSERT INTO ${shop}_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version)
   VALUES('81071','shared',true,74.99999991,80,'{"name":"航嘉S900","sku":"S900"}',1),
         ('74527','shared',true,null,360,'{"name":"TH360","sku":"TH360","erpMissing":true}',1)`);
  await db.query(`INSERT INTO ${shop}_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design)
   VALUES('cfg-1',$1,'prod-1','配置1','111','222',1,399900,
    '{"product":"样例链接","productUrl":"https://example.test/p/1","installment":6,"overviewFeeRate":4}'::jsonb,
    '{"theme":"dark","modules":[{"id":"big","huge":"design-payload-must-not-appear"}],"posterImages":[{"url":"/uploads/a.png"}]}'::jsonb)`,[shop]);
  await db.query(`INSERT INTO ${shop}_live.parts VALUES
   ('cfg-1','display',1,'d1','电源','81071','展示电源名',1,NULL,'{}'),
   ('cfg-1','actual',1,'a1','电源','81071','航嘉S900',1,NULL,'{"tax":80,"erp":74.99999991}'),
   ('cfg-1','actual',2,'a2','散热','74527','TH360',1,NULL,'{"tax":360,"erp":null,"erpMissing":true}')`);
  await db.query(`INSERT INTO ${shop}_live.addons VALUES('cfg-1',1,'{"text":"加购不要进历史上下文"}','[{"goodsId":"81071","qty":1}]')`);
 }

 // 1) 8 位小数微波动（按分均为 7500 分）：应被过滤，不触发三店配置上下文查询，价格历史为空。
 const jitterOp=randomUUID();
 const jitterChanges=[{
  id:'81071',action:'erp_sync',expected_version:'1',
  expected_versions:{intel:'1',gigabyte:'1',jonsbo:'1'},
  fields:{erp:74.99999996,stockAvailable:12,name:'航嘉S900',sku:'S900'},
 }];
 const {rows:[{data:jitterData}]}=await db.query(
  'SELECT workbench_sources.apply_cost_sync($1,$2,$3,$4,$5::jsonb,$6) AS data',
  ['intel','w','op','erp_sync',JSON.stringify(jitterChanges),jitterOp]
 );
 for(const shop of ['intel','gigabyte','jonsbo']){
  assert.deepEqual(jitterData[shop].configs,[],shop+' 浮点微波动不应拖出配置上下文');
  const snap=priceHistorySnapshot({
   ...jitterData[shop],
   costs:new Map(jitterData[shop].costs.map(c=>[c.goodsId,c])),
   changes:new Map(jitterData[shop].changes.map(r=>[r.id,{before:r.before,after:r.after}])),
  });
  assert.deepEqual(snap.items,[]);
  assert.deepEqual(snap.configs,[]);
 }

 // 2) 真实变价（含 NULL -> 数值 与 实价变动）：轻量上下文不含 design/parts/addons，但与全量视图算出的 priceHistorySnapshot 100% 一致。
 const realOp=randomUUID();
 const realChanges=[
  {id:'81071',action:'erp_sync',expected_version:'2',expected_versions:{intel:'2',gigabyte:'2',jonsbo:'2'},
   fields:{erp:85.5,stockAvailable:10,name:'航嘉S900',sku:'S900'}},
  {id:'74527',action:'erp_sync',expected_version:'1',expected_versions:{intel:'1',gigabyte:'1',jonsbo:'1'},
   fields:{erp:355,stockAvailable:5,name:'TH360',sku:'TH360'}},
 ];
 const {rows:[{data:realData}]}=await db.query(
  'SELECT workbench_sources.apply_cost_sync($1,$2,$3,$4,$5::jsonb,$6) AS data',
  ['intel','w','op','erp_sync',JSON.stringify(realChanges),realOp]
 );
 for(const shop of ['intel','gigabyte','jonsbo']){
  const [lightCfg]=realData[shop].configs;
  assert.equal(lightCfg.id,'cfg-1');
  assert.equal(lightCfg.product,'样例链接');
  assert.equal(lightCfg.productUrl,'https://example.test/p/1');
  assert.equal(lightCfg.installment,6);
  assert.equal(lightCfg.overviewFeeRate,4);
  assert.equal(Object.hasOwn(lightCfg,'modules'),false,'轻量上下文严禁包含 design 字段');
  assert.equal(Object.hasOwn(lightCfg,'posterImages'),false);
  assert.equal(Object.hasOwn(lightCfg,'parts'),false,'轻量上下文严禁包含展示件');
  assert.equal(Object.hasOwn(lightCfg,'addons'),false,'轻量上下文严禁包含 addons');

  const {rows:[{document:fullDoc}]}=await db.query(`SELECT document FROM ${shop}_live.configuration_documents WHERE configuration_id='cfg-1'`);
  const costsMap=new Map(realData[shop].costs.map(c=>[c.goodsId,c]));
  const changesMap=new Map(realData[shop].changes.map(r=>[r.id,{before:r.before,after:r.after}]));
  const lightSnap=priceHistorySnapshot({...realData[shop],costs:costsMap,changes:changesMap});
  const fullSnap=priceHistorySnapshot({...realData[shop],configs:[fullDoc],costs:costsMap,changes:changesMap});
  assert.deepEqual(lightSnap,fullSnap,shop+' 轻量上下文与全量视图算出的价格历史必须完全一致');
  assert.equal(lightSnap.items.length,2);
  assert.equal(lightSnap.configs.length,1);
 }

 // 3) 0 与 NULL 边界：erp 从 355 变为 null（erpUnknown: true）必须被识别为有效变动。
 const nullOp=randomUUID();
 const nullChanges=[{
  id:'74527',action:'erp_sync',expected_version:'2',expected_versions:{intel:'2',gigabyte:'2',jonsbo:'2'},
  fields:{erp:null,stockAvailable:0,name:'TH360',sku:'TH360'},
 }];
 const {rows:[{data:nullData}]}=await db.query(
  'SELECT workbench_sources.apply_cost_sync($1,$2,$3,$4,$5::jsonb,$6) AS data',
  ['intel','w','op','erp_sync',JSON.stringify(nullChanges),nullOp]
 );
 assert.equal(nullData.intel.configs.length,1,'数值变 NULL/erpUnknown 必须保留价格历史上下文');
});

test('workspaceOperation 批量审计使用单条 jsonb_to_recordset INSERT 且原操作编号幂等防重复写',async()=>{
 const queries=[];
 let receiptRow=null;
 const conn={
  async query(sql,params){
   queries.push({sql,params});
   if(sql.includes('FROM intel_live.workspace_receipts'))return {rows:receiptRow?[receiptRow]:[]};
   if(sql.includes('FROM intel_live.save_receipts')||sql.includes('FROM intel_live.catalog_receipts'))return {rows:[]};
   if(sql.startsWith('INSERT INTO intel_live.workspace_receipts')){
    receiptRow={request_sha256:params[5],kind:params[4],result:JSON.parse(params[6])};
    return {rows:[]};
   }
   return {rows:[]};
  },
  release(){},
 };
 const store=new LiveStore({connect:async()=>conn,query:conn.query},{shopId:'intel',writable:true,workspaceWritable:true,sharedSources:true});
 store.catalog={bind:async()=>{}};
 const op=randomUUID(),reqId=randomUUID();
 const changes=Array.from({length:25},(_,i)=>({id:String(1000+i),action:'erp_sync',previousVersion:'1',result:{id:String(1000+i),version:'2'}}));
 const body={operation_id:op,changes:changes.map(c=>({id:c.id}))};
 let applyCalls=0;
 const first=await store.workspaceOperation({workspaceId:'w',uid:'op'},'intel','costs',body,reqId,async()=>{applyCalls++;return changes;},{shared:true,batchAudit:true});
 const auditInserts=queries.filter(q=>q.sql.includes('INSERT INTO intel_live.workspace_audit'));
 assert.equal(auditInserts.length,1,'25 条变更必须合并为 1 条批量审计 INSERT');
 assert.match(auditInserts[0].sql,/jsonb_to_recordset/);
 assert.equal(JSON.parse(auditInserts[0].params[3]).length,25);

 // 同编号同正文重放：直接返回历史回执，不再调用 apply 也不新增审计行。
 const replay=await store.workspaceOperation({workspaceId:'w',uid:'op'},'intel','costs',body,randomUUID(),async()=>{applyCalls++;return changes;},{shared:true,batchAudit:true});
 assert.deepEqual(replay,first);
 assert.equal(applyCalls,1);
 assert.equal(queries.filter(q=>q.sql.includes('INSERT INTO intel_live.workspace_audit')).length,1);
});

test('beforeCommit 短复用窗免重复外网请求，超窗/非 fresh/本地禁用均严格拒绝',async()=>{
 const storeName='DY-英特尔官方旗舰店';
 const state={calls:0,nowMs:10000,groups:['甲'],localEnabled:true,localRole:'operations',peerRole:'operations'};
 const workspace='workbench-main',deploymentId='intel-production-fixture';
 const mapping=parseCompanyAccess(JSON.stringify({mode:'cq360-project-v1',workspace,deploymentId,
  endpoint:'https://supabase.cq360.top:33333/rest/v1/rpc/me',
  rules:[
   {groupId:'1',groupName:'甲',position:'运营',store:storeName,role:'operations'},
   {groupId:'1',groupName:'甲',position:'运营',store:'DY-技嘉旗舰店',role:'operations'},
   {groupId:'1',groupName:'甲',position:'运营',store:'DY-乔思伯官旗',role:'operations'},
  ]}));
 const verify=createCompanyIdentity({projectAccess:true,request:async()=>{
  state.calls++;
  return Response.json({user:{id:'00000000-0000-4000-8000-000000000001',name:'员工',positions:['运营']},
   permissions:{store_names:[storeName,'DY-技嘉旗舰店','DY-乔思伯官旗'],project_groups:state.groups,project_group_ids:state.groups.map(()=>1)}});
 }});
 const fakeDb={query:async()=>({rows:state.localEnabled?[{shop_id:'intel',role:state.localRole}]:[]})};
 const storeFor=shop=>({roles:async()=>state.localEnabled?[{shop_id:shop,role:state.peerRole}]:[]});
 const policy=createFormalCompanyAccess(mapping,{workspace,deploymentId,verify,storeFor,beforeCommitReuseMs:2000,now:()=>state.nowMs,
  projectDb:()=>({query:async()=>({rows:[{accepted:true}]})})});
 const headers={authorization:['Bearer a.test.jwt'],apikey:['fixture']};

 // 1) 入站 fresh 验票后 500ms 内提交：不重复发外网 HTTPS，仍复核三店本地角色。
 await policy.requestScope({},async()=>{
  await policy.authenticate(null,{headers,fresh:true});
  assert.equal(state.calls,1);
  state.nowMs+=500;
  await policy.beforeCommit({shop:'intel',mode:'shared',db:fakeDb});
  assert.equal(state.calls,1,'短窗口内不应重复发外网 HTTPS 请求');
  // 本地被撤权时即使在短窗口内也必须立即拒绝。
  state.localEnabled=false;
  await assert.rejects(policy.beforeCommit({shop:'intel',mode:'shared',db:fakeDb}),{status:403});
  state.localEnabled=true;
  state.peerRole='viewer';
  await assert.rejects(policy.beforeCommit({shop:'intel',mode:'shared',db:fakeDb}),{status:403});
  state.peerRole='operations';
 });

 // 2) 超出 2000ms 复用窗：必须重新外网复核并在公司侧撤权时拒绝。
 await policy.requestScope({},async()=>{
  await policy.authenticate(null,{headers,fresh:true});
  assert.equal(state.calls,2);
  state.nowMs+=2500;
  state.groups=[];
  await assert.rejects(policy.beforeCommit({shop:'intel',mode:'shared',db:fakeDb}),{status:403});
  assert.equal(state.calls,3,'超窗后必须重新外网复核');
 });

 // 3) 非 fresh 入站（普通读上下文）：绝不复用，必须外网复核。
 state.groups=['甲'];
 await policy.requestScope({},async()=>{
  await policy.authenticate(null,{headers,fresh:false});
  assert.equal(state.calls,4);
  state.nowMs+=100;
  await policy.beforeCommit({shop:'intel',mode:'intel',db:fakeDb});
  assert.equal(state.calls,5,'非 fresh 入站不得跳过外网复核');
 });
});

test('PG 连接池与超时阶梯配置支持环境变量覆盖并保持 PG < NAS HTTP 阶梯约束',()=>{
 const base={NAS_PROFILE:'intel-production',NAS_DATASET:'intel_live',PGDATABASE:'diy_workbench',PGUSER:'diy_api_intel_production',
  WORKSPACE_ID:'workbench-main',PGPASSWORD:'fixture-only',NAS_ENABLE_WRITES:'true',
  NAS_DEPLOYMENT_ID:'intel-production-v1',NAS_BOOTSTRAP_BATCH_ID:'intel-8151-9824e38b051851d8-fd417cd8',NAS_TLS_CERT_FILE:self,NAS_TLS_KEY_FILE:self,
  NAS_TLS_LAN_CIDR:'192.168.201.0/24',NAS_TLS_LISTEN_HOST:'192.168.201.10',NAS_TLS_PORT:'19443',LISTEN_HOST:'127.0.0.1',PORT:'19080'};
 const def=settings(base);
 assert.equal(def.pg.max,8);
 assert.equal(def.pg.statement_timeout,15000);
 assert.equal(def.httpRequestTimeoutMs,25000);
 assert.equal(def.beforeCommitAuthReuseMs,2000);
 assert.ok(def.pg.statement_timeout<def.httpRequestTimeoutMs);

 const custom=settings({...base,NAS_PG_POOL_MAX:'10',NAS_PG_STATEMENT_TIMEOUT_MS:'12000',NAS_HTTP_REQUEST_TIMEOUT_MS:'22000',NAS_BEFORE_COMMIT_AUTH_REUSE_MS:'0'});
 assert.equal(custom.pg.max,10);
 assert.equal(custom.pg.statement_timeout,12000);
 assert.equal(custom.httpRequestTimeoutMs,22000);
 assert.equal(custom.beforeCommitAuthReuseMs,0);

 assert.throws(()=>settings({...base,NAS_PG_POOL_MAX:'0'}),/INVALID_PG_POOL_SETTINGS/);
 assert.throws(()=>settings({...base,NAS_PG_POOL_MAX:'99'}),/INVALID_PG_POOL_SETTINGS/);
 assert.throws(()=>settings({...base,NAS_PG_STATEMENT_TIMEOUT_MS:'15000',NAS_HTTP_REQUEST_TIMEOUT_MS:'15000'}),/INVALID_HTTP_TIMEOUT_SETTINGS/);
 assert.throws(()=>settings({...base,NAS_BEFORE_COMMIT_AUTH_REUSE_MS:'9000'}),/INVALID_BEFORE_COMMIT_AUTH_REUSE/);

 const server=serve({store:{}},null,{requestTimeoutMs:custom.httpRequestTimeoutMs});
 assert.equal(server.requestTimeout,22000);
});
