// 主卡 502 隔离自动化验证：首次扫码 / 续票登录（GET /api/v1/me）后三店 actor_directory 同步、
// 历史审计与 044 变更日志即时姓名解析、同名/旧账号/权限隔离、拒绝登录 0 写入、缺失 044 降级重试及高频重复写保护。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {PGlite} from '@electric-sql/pglite';
import {startNasService} from '../src/main.mjs';
import {createHandler} from '../src/http.mjs';
import {createCompanyIdentity} from '../src/company-identity.mjs';
import {createLoginActorDirectorySync} from '../src/config-change-log.mjs';
import {hashPassword} from '../src/local-auth.mjs';
import {LiveStore} from '../src/live-store.mjs';

const SHOPS=['intel','gigabyte','jonsbo'];
const SHOP_NAMES={
 intel:'DY-英特尔官方旗舰店',
 gigabyte:'DY-技嘉旗舰店',
 jonsbo:'DY-乔思伯官旗',
};
const ALL_STORE_NAMES=Object.values(SHOP_NAMES);
const WORKSPACE='workbench-main';
const DEPLOYMENT_ID='intel-production-fixture-502';
const ENDPOINT='https://supabase.cq360.top:33333/rest/v1/rpc/me';

const readSql=name=>readFile(new URL('../sql/'+name,import.meta.url),'utf8');

/** 构造三店正式结构 PGlite 隔离库（含 012/013/019/034/037/041 与可选 044 迁移）。 */
async function createThreeShopEnv({install044=true,localPassword='LocalPass#502!'}={}){
 const root=new PGlite();
 await root.exec('CREATE DATABASE diy_workbench');
 const db=new PGlite({loadDataDir:await root.dumpDataDir(),database:'diy_workbench'});
 await root.close();

 const localUid='local-op-same-name';
 const viewerOpUid='cq360:99999999-9999-4999-8999-999999999999';

 await db.exec(`
  CREATE ROLE diy_api_intel_production;
  CREATE ROLE diy_api_gigabyte_production;
  CREATE ROLE diy_api_jonsbo_production;
  CREATE SCHEMA nas_business;
  CREATE TABLE nas_business.members(
   workspace_id text NOT NULL,
   uid text NOT NULL,
   enabled boolean NOT NULL DEFAULT true,
   PRIMARY KEY(workspace_id, uid)
  );
  CREATE TABLE nas_business.shop_roles(
   workspace_id text NOT NULL,
   uid text NOT NULL,
   shop_id text NOT NULL,
   role text NOT NULL,
   PRIMARY KEY(workspace_id, uid, shop_id)
  );
  INSERT INTO nas_business.members VALUES
   ('${WORKSPACE}','${localUid}',true),
   ('${WORKSPACE}','${viewerOpUid}',true);
  INSERT INTO nas_business.shop_roles VALUES
   ('${WORKSPACE}','${localUid}','intel','operations');
 `);

 // 先创建三店运行 schema 与基础表，再安装真实 012/013/019/034/037/041/044 迁移。
 for(const shop of SHOPS){
  const role=`diy_api_${shop}_production`;
  await db.exec(`
   CREATE SCHEMA ${shop}_live;
   GRANT USAGE ON SCHEMA ${shop}_live TO ${role};
   CREATE TABLE ${shop}_live.bootstrap(shop_id text PRIMARY KEY, batch_id text NOT NULL, payload_sha256 text NOT NULL, loaded_at timestamptz NOT NULL DEFAULT now());
   INSERT INTO ${shop}_live.bootstrap VALUES('${shop}','batch-${shop}',repeat('0',64));
   CREATE TABLE ${shop}_live.shops(shop_id text PRIMARY KEY, profile jsonb NOT NULL DEFAULT '{}'::jsonb, settings jsonb NOT NULL DEFAULT '{}'::jsonb);
   INSERT INTO ${shop}_live.shops VALUES('${shop}','{"id":"${shop}"}','{"coupon":0}');
   CREATE TABLE ${shop}_live.catalog_shared_editors(resource_kind text PRIMARY KEY, allowed boolean NOT NULL DEFAULT true);
   CREATE TABLE ${shop}_live.sources(source_id text PRIMARY KEY, owner_shop text NOT NULL, shared boolean NOT NULL DEFAULT false, goodsid text NOT NULL, name text NOT NULL, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.costs(goodsid text PRIMARY KEY, owner_shop text NOT NULL, shared boolean NOT NULL DEFAULT false, erp numeric, tax numeric, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.intel_cost_overrides(goodsid text PRIMARY KEY, document jsonb NOT NULL, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.intel_settings_overrides(shop_id text PRIMARY KEY, settings jsonb NOT NULL, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.assets(legacy_uri text PRIMARY KEY, sha256 text NOT NULL, extension text NOT NULL, byte_count bigint NOT NULL);
   CREATE TABLE ${shop}_live.gallery(gallery_id text PRIMARY KEY, owner_shop text NOT NULL, shared boolean NOT NULL DEFAULT false, legacy_uri text NOT NULL, brand text NOT NULL DEFAULT '', model text NOT NULL DEFAULT '', color text NOT NULL DEFAULT '', edition text NOT NULL DEFAULT '', attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.templates(template_id text PRIMARY KEY, shop_id text NOT NULL, name text NOT NULL, configurations jsonb NOT NULL DEFAULT '[]'::jsonb, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.products(shop_id text NOT NULL, product_id text NOT NULL, PRIMARY KEY(shop_id, product_id));
   CREATE TABLE ${shop}_live.configurations(configuration_id text PRIMARY KEY, shop_id text NOT NULL, product_id text NOT NULL, name text NOT NULL, sku text NOT NULL DEFAULT '', spu text NOT NULL DEFAULT '', workspace_order numeric NOT NULL DEFAULT 1, workbench_price_cents bigint, fields jsonb NOT NULL DEFAULT '{}'::jsonb, design jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1, archived_at timestamptz);
   CREATE TABLE ${shop}_live.parts(configuration_id text NOT NULL, part_kind text NOT NULL, position integer NOT NULL, line_id text NOT NULL, slot text NOT NULL, goodsid text NOT NULL, name text NOT NULL, qty integer NOT NULL, source_id text, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, PRIMARY KEY(configuration_id, part_kind, position), UNIQUE(configuration_id, part_kind, line_id));
   CREATE TABLE ${shop}_live.addons(configuration_id text NOT NULL, position integer NOT NULL, fields jsonb NOT NULL DEFAULT '{}'::jsonb, items jsonb NOT NULL DEFAULT '[]'::jsonb, PRIMARY KEY(configuration_id, position));
   CREATE TABLE ${shop}_live.quotations(configuration_id text PRIMARY KEY, workbook_sha256 text NOT NULL DEFAULT repeat('0',64), source text NOT NULL DEFAULT 'maintenance', sheet text NOT NULL DEFAULT '综合表', status text NOT NULL DEFAULT 'unmatched', amount_cents bigint, imported_workbench_cents bigint, difference_cents bigint, workbook_rows jsonb NOT NULL DEFAULT '[]'::jsonb);
   CREATE TABLE ${shop}_live.intel_quotation_overrides(configuration_id text PRIMARY KEY, sku text NOT NULL, spu text NOT NULL, amount_cents bigint NOT NULL, workbook_sha256 text NOT NULL, workbook_row integer NOT NULL, version bigint NOT NULL DEFAULT 1);
   CREATE TABLE ${shop}_live.publications(configuration_id text PRIMARY KEY, published boolean NOT NULL DEFAULT false);
   CREATE TABLE ${shop}_live.save_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, shop_id text NOT NULL, configuration_id text NOT NULL, request_sha256 text NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.audit_events(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, shop_id text NOT NULL, configuration_id text NOT NULL, action text NOT NULL, previous_version bigint, next_version bigint NOT NULL, request_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.catalog_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, shop_id text NOT NULL, kind text NOT NULL, resource_id text NOT NULL, request_sha256 text NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.catalog_audit(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, action text NOT NULL, previous_version bigint, next_version bigint NOT NULL, request_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.workspace_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, shop_id text NOT NULL, kind text NOT NULL, request_sha256 text NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id));
   CREATE TABLE ${shop}_live.workspace_audit(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, position integer NOT NULL, resource_id text NOT NULL, action text NOT NULL, previous_version bigint, next_version bigint NOT NULL, request_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id, position));
   GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ${shop}_live TO ${role};

   INSERT INTO ${shop}_live.sources(source_id,owner_shop,shared,goodsid,name,attrs,version)
    VALUES('src-cpu-1','${shop}',false,'10001','测试处理器','{}',1);
   INSERT INTO ${shop}_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version)
    VALUES('10001','shared',true,900,950,'{}',1);
   INSERT INTO ${shop}_live.products VALUES('${shop}','prod-1');
   INSERT INTO ${shop}_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design,version)
    VALUES('cfg-${shop}-1','${shop}','prod-1','配置1','9001','8001',1,499900,'{"product":"测试主机链接"}'::jsonb,'{}'::jsonb,1);
   INSERT INTO ${shop}_live.parts VALUES
    ('cfg-${shop}-1','display',1,'d-cpu','CPU','10001','测试处理器',1,'src-cpu-1','{}'),
    ('cfg-${shop}-1','actual',1,'a-cpu','CPU','10001','测试处理器',1,'src-cpu-1','{}');
  `);
 }

 await db.exec(await readSql('012-production-operation-groups.template.sql'));
 const template013=await readSql('013-production-store-access.template.sql');
 for(const shop of ['gigabyte','jonsbo']){
  const access=`${shop}_access`,role=`diy_api_${shop}_production`;
  await db.exec(template013.replaceAll('__ACCESS__',access).replaceAll('__SHOP__',shop));
  await db.exec(`
   GRANT USAGE ON SCHEMA ${access} TO ${role};
   GRANT SELECT ON ${access}.members,${access}.shop_roles TO ${role};
   CREATE OR REPLACE FUNCTION ${shop}_live.catalog_is_operator() RETURNS boolean
    LANGUAGE sql STABLE SET search_path=pg_catalog AS $check$
    SELECT EXISTS(SELECT 1 FROM ${access}.shop_roles r
     WHERE r.workspace_id=current_setting('${shop}_live.catalog_workspace',true)
       AND r.uid=current_setting('${shop}_live.catalog_uid',true)
       AND r.role='operations' AND r.shop_id='${shop}')
   $check$;
   GRANT EXECUTE ON FUNCTION ${shop}_live.catalog_is_operator() TO ${role};
  `);
 }
 await db.exec('GRANT EXECUTE ON FUNCTION intel_live.catalog_is_operator() TO diy_api_intel_production');
 await db.exec(await readSql('019-nas-local-auth.sql'));
 await db.exec(await readSql('034-activity-filter-and-cleanup.sql'));
 await db.exec(await readSql('037-workbench-viewers.sql'));
 await db.exec(await readSql('041-company-project-members.sql'));
 if(install044)await db.exec(await readSql('044-actor-directory-and-config-change-log.sql'));

 // 植入同名旧本地密码账号，以及三店有权查看者（运营组）。
 const {salt,hash}=await hashPassword(localPassword);
 await db.query(`
  INSERT INTO nas_auth.accounts(workspace_id,uid,username_key,member_id,display_name,password_salt,password_hash)
  VALUES($1,$2,'local_wang','m-local-1','王小明',$3,$4)
 `, [WORKSPACE,localUid,salt,hash]);
 await db.query(`
  INSERT INTO nas_business.operation_group_members(workspace_id,group_code,uid)
  VALUES($1,'dou-intel-operations',$2),($1,'dou-intel-operations',$3)
 `, [WORKSPACE,localUid,viewerOpUid]);

 // 若安装 044，也同步为旧本地密码账号执行一次 044 幂等回填对齐生产初始状态。
 if(install044)await db.exec(await readSql('044-actor-directory-and-config-change-log.sql'));

 // 按 token 映射不同模拟公司员工响应，同时记录全部 SQL 执行日志以便精确计数。
 const sqlLog=[];
 const tokenProfiles=new Map();
 let pending=Promise.resolve();
 const under=work=>{
  const run=pending.then(work);
  pending=run.catch(()=>{});
  return run;
 };
 class Pool {
  constructor({user}){
   assert.match(user,/^diy_api_(intel|gigabyte|jonsbo)_production$/);
   this.role=user;
  }
  on(){}
  end(){return Promise.resolve();}
  query=(sql,args)=>under(async()=>{
   sqlLog.push({role:this.role,sql,args});
   await db.exec('BEGIN; SET LOCAL ROLE '+this.role);
   try{
    const result=await db.query(sql,args);
    await db.exec('COMMIT');
    return result;
   }catch(error){
    await db.exec('ROLLBACK');
    throw error;
   }
  });
  connect=()=>new Promise((resolve,reject)=>under(()=>new Promise(release=>resolve({
   release,
   query:async(sql,args)=>{
    if(sql.startsWith('BEGIN')){
     await db.exec(sql);
     return db.exec('SET LOCAL ROLE '+this.role);
    }
    sqlLog.push({role:this.role,sql,args});
    return db.query(sql,args);
   },
  }))).catch(reject));
 }

 const rules=[
  ...ALL_STORE_NAMES.map(store=>({groupId:'72',groupName:'运营项目组',position:'运营',store,role:'operations'})),
  {groupId:'73',groupName:'只读项目组',position:'查看员',store:SHOP_NAMES.gigabyte,role:'viewer'},
 ];
 const companyAccess=JSON.stringify({
  mode:'cq360-project-v1',
  workspace:WORKSPACE,
  deploymentId:DEPLOYMENT_ID,
  endpoint:ENDPOINT,
  rules,
 });

 // 默认注册三店全权查看者（运营）token，供查询 workspaceActivityPage 与 044 只读审计接口。
 tokenProfiles.set('viewer-op',{
  status:200,
  user:{id:'99999999-9999-4999-8999-999999999999',name:'审核查看员',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });

 const verifyCompany=createCompanyIdentity({
  projectAccess:true,
  request:async(url,init)=>{
   assert.equal(url,ENDPOINT);
   const auth=init.headers.authorization||'';
   const token=auth.replace(/^Bearer\s+/,'').split('.')[0];
   const profile=tokenProfiles.get(token);
   if(!profile)return new Response(null,{status:401});
   if(profile.status&&profile.status!==200)return new Response(null,{status:profile.status});
   return Response.json({user:profile.user,permissions:profile.permissions});
  },
 });

 const profiles=SHOPS.map(shopId=>({shopId,pg:{user:`diy_api_${shopId}_production`,database:'diy_workbench'}}));
 const service=await startNasService({
  ...profiles[0],
  workspace:WORKSPACE,
  authMode:'local',
  dataset:'intel_live',
  writable:true,
  catalogWritable:true,
  workspaceWritable:true,
  additionalShops:profiles.slice(1),
  clientOrigins:[],
  deploymentId:DEPLOYMENT_ID,
  port:0,
  host:'127.0.0.1',
  companyLegacyReadOnly:true,
  companyAccess,
 },{Pool,verifyCompany});

 const baseUrl=`http://127.0.0.1:${service.servers[0].address().port}`;
 const api=async(path,{token='viewer-op',apikey='fixture-key',method='GET',body=undefined,extraHeaders={}}={})=>{
  const headers={
   'x-workbench-deployment':DEPLOYMENT_ID,
   ...(token?{authorization:`Bearer ${token}.valid.jwt`}:{}),
   ...(apikey!==null?{apikey}:{}),
   ...(body!==undefined?{'content-type':'application/json'}:{}),
   ...extraHeaders,
  };
  const res=await fetch(baseUrl+path,{method,headers,body:body!==undefined?JSON.stringify(body):undefined});
  return {status:res.status,body:await res.json()};
 };

 const upsertSqlCount=()=>sqlLog.filter(entry=>entry.sql.includes('upsert_actor_directory')).length;
 const activityCheckSqlCount=()=>sqlLog.filter(entry=>
  entry.sql.includes('query_configuration_changes')||entry.sql.includes('has_table_privilege')
 ).length;
 const readActorRows=async(shop,uid=null)=>{
  const {rows}=await db.query(
   `SELECT actor_uid,provider,external_subject,display_name,username,first_seen_at,updated_at
    FROM ${shop}_live.actor_directory
    WHERE workspace_id=$1 AND ($2::text IS NULL OR actor_uid=$2)
    ORDER BY actor_uid`,
   [WORKSPACE,uid]
  );
  return rows;
 };

 return {
  db,service,baseUrl,api,sqlLog,tokenProfiles,upsertSqlCount,activityCheckSqlCount,readActorRows,
  localUid,localPassword,viewerOpUid,
 };
}

/** 向指定店铺植入早于本次登录的历史审计记录（audit_events / catalog_audit / workspace_audit / configuration_change_logs）。 */
async function seedHistoricalAudits(db,shop,actorUid,{withChangeLog=true,actorNameAtSave=null}={}){
 const opAudit=randomUUID(),opCatalog=randomUUID(),opWorkspace=randomUUID(),reqId=randomUUID();
 const createdAt='2026-12-20T08:00:00Z';
 const configId=`cfg-${shop}-1`;
 await db.query(
  `INSERT INTO ${shop}_live.save_receipts(workspace_id,actor_uid,operation_id,shop_id,configuration_id,request_sha256,result,created_at)
   VALUES($1,$2,$3,$4,$5,repeat('a',64),'{}'::jsonb,$6::timestamptz)`,
  [WORKSPACE,actorUid,opAudit,shop,configId,createdAt]
 );
 await db.query(
  `INSERT INTO ${shop}_live.audit_events(workspace_id,actor_uid,operation_id,shop_id,configuration_id,action,previous_version,next_version,request_id,created_at)
   VALUES($1,$2,$3,$4,$5,'replace',1,2,$6,$7::timestamptz)`,
  [WORKSPACE,actorUid,opAudit,shop,configId,reqId,createdAt]
 );
 await db.query(
  `INSERT INTO ${shop}_live.catalog_receipts(workspace_id,actor_uid,operation_id,shop_id,kind,resource_id,request_sha256,result,created_at)
   VALUES($1,$2,$3,$4,'sources','src-cpu-1',repeat('b',64),'{}'::jsonb,$5::timestamptz)`,
  [WORKSPACE,actorUid,opCatalog,shop,createdAt]
 );
 await db.query(
  `INSERT INTO ${shop}_live.catalog_audit(workspace_id,actor_uid,operation_id,action,previous_version,next_version,request_id,created_at)
   VALUES($1,$2,$3,'replace',1,2,$4,$5::timestamptz)`,
  [WORKSPACE,actorUid,opCatalog,reqId,createdAt]
 );
 await db.query(
  `INSERT INTO ${shop}_live.workspace_receipts(workspace_id,actor_uid,operation_id,shop_id,kind,request_sha256,result,created_at)
   VALUES($1,$2,$3,$4,'costs',repeat('c',64),'{}'::jsonb,$5::timestamptz)`,
  [WORKSPACE,actorUid,opWorkspace,shop,createdAt]
 );
 await db.query(
  `INSERT INTO ${shop}_live.workspace_audit(workspace_id,actor_uid,operation_id,position,resource_id,action,previous_version,next_version,request_id,created_at)
   VALUES($1,$2,$3,1,'10001','tax_edit',1,2,$4,$5::timestamptz)`,
  [WORKSPACE,actorUid,opWorkspace,reqId,createdAt]
 );
 if(withChangeLog){
  const {rows:[state]}=await db.query(`SELECT last_event_seq FROM ${shop}_live.configuration_change_stream_state WHERE shop_id=$1`,[shop]);
  const nextSeq=BigInt(state?.last_event_seq??0)+1n;
  await db.query(
   `INSERT INTO ${shop}_live.configuration_change_logs(
     event_seq,event_id,workspace_id,shop_id,operation_id,position,request_id,
     configuration_id,product_id,configuration_name,product_name,spu,sku,
     action,source,source_label,actor_uid,actor_name_at_save,before_version,after_version,
     saved_at,created_at
    ) VALUES($1,$2,$3,$4,$5,1,$6,$7,'prod-1','配置1','测试主机链接','8001','9001',
     'replace','config_edit','单套配置编辑',$8,$9,1,2,$10::timestamptz,$10::timestamptz)`,
   [nextSeq.toString(),`${shop}:${nextSeq.toString().padStart(16,'0')}`,WORKSPACE,shop,opAudit,reqId,configId,actorUid,actorNameAtSave,createdAt]
  );
  await db.query(`UPDATE ${shop}_live.configuration_change_stream_state SET last_event_seq=$1 WHERE shop_id=$2`,[nextSeq.toString(),shop]);
 }
 return {opAudit,opCatalog,opWorkspace};
}

test('1) 首次扫码 /api/v1/me 获准进入后三店全部同步可信姓名，历史审计与 044 日志即时解析且不回写原文',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const staffUuid='11111111-1111-4111-8111-111111111111';
 const cqUid=`cq360:${staffUuid}`;
 // 模拟该员工此前在三店已有早于本次登录的历史操作记录与 044 日志（actor_name_at_save=null，三店 actor_directory 均未映射）。
 for(const shop of SHOPS){
  await seedHistoricalAudits(env.db,shop,cqUid,{withChangeLog:true,actorNameAtSave:null});
  assert.deepEqual(await env.readActorRows(shop,cqUid),[]);
 }

 // 记录登录前各店旧审计原文快照，后续断言零改动。
 const snapshotRawAudits=async()=>{
  const out={};
  for(const shop of SHOPS){
   out[shop]={
    auditEvents:(await env.db.query(`SELECT workspace_id,actor_uid,operation_id,action,previous_version,next_version FROM ${shop}_live.audit_events ORDER BY operation_id`)).rows,
    catalogAudit:(await env.db.query(`SELECT workspace_id,actor_uid,operation_id,action,previous_version,next_version FROM ${shop}_live.catalog_audit ORDER BY operation_id`)).rows,
    workspaceAudit:(await env.db.query(`SELECT workspace_id,actor_uid,operation_id,position,resource_id,action FROM ${shop}_live.workspace_audit ORDER BY operation_id,position`)).rows,
    changeLogSaveNames:(await env.db.query(`SELECT event_seq::text,actor_uid,actor_name_at_save FROM ${shop}_live.configuration_change_logs ORDER BY event_seq`)).rows,
   };
  }
  return out;
 };
 const rawBefore=await snapshotRawAudits();

 // 登录前：三店操作记录回退显示原始 uid。
 for(const shop of SHOPS){
  const beforePage=await env.api(`/api/v1/operations/workspace/activity?shop_id=${shop}&page=0&page_size=30`,{token:'viewer-op'});
  assert.equal(beforePage.status,200);
  const opEntry=beforePage.body.data.operators.find(o=>o.uid===cqUid);
  assert.equal(opEntry?.name,cqUid,`${shop} 登录前筛选标签应回退 uid`);
  assert.ok(beforePage.body.data.rows.filter(r=>r.actor_uid===cqUid).every(r=>r.operator===cqUid));
 }

 // 首次扫码登录（/api/v1/me），未在任何店保存配置。
 env.tokenProfiles.set('first-scan',{
  status:200,
  user:{id:staffUuid,name:'林初扫',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });
 const me=await env.api('/api/v1/me',{
  token:'first-scan',
  extraHeaders:{'x-workbench-company-uid':cqUid},
 });
 assert.equal(me.status,200,JSON.stringify(me.body));
 assert.equal(me.body.uid,cqUid);
 assert.equal(me.body.company_name,'林初扫');

 // 三店 actor_directory 均已同步可信姓名。
 for(const shop of SHOPS){
  const rows=await env.readActorRows(shop,cqUid);
  assert.equal(rows.length,1,`${shop} 应写入 actor_directory`);
  assert.equal(rows[0].provider,'cq360');
  assert.equal(rows[0].external_subject,staffUuid);
  assert.equal(rows[0].display_name,'林初扫');
 }

 // 另一位有权查看者无需等待该员工在各店保存，直接刷新三店操作记录与 044 变更日志即解析显示姓名。
 for(const shop of SHOPS){
  const page=await env.api(`/api/v1/operations/workspace/activity?shop_id=${shop}&page=0&page_size=30`,{token:'viewer-op'});
  assert.equal(page.status,200);
  const opEntry=page.body.data.operators.find(o=>o.uid===cqUid);
  assert.equal(opEntry?.name,'林初扫',`${shop} 人员筛选标签应即时显示姓名`);
  const actorRows=page.body.data.rows.filter(r=>r.actor_uid===cqUid);
  assert.equal(actorRows.length,3,`${shop} 应查到 3 类历史审计记录`);
  assert.ok(actorRows.every(r=>r.operator==='林初扫'),`${shop} 全部历史审计行应即时解析出姓名`);

  const changes=await env.api(`/api/v1/operations/audit/configuration-changes?shop_id=${shop}`,{token:'viewer-op'});
  assert.equal(changes.status,200);
  const item=changes.body.data.items.find(row=>row.actor_uid===cqUid);
  assert.equal(item.actor_name_at_save,null,`${shop} 历史 044 日志 actor_name_at_save 绝不可被回写`);
  assert.equal(item.current_actor_name,'林初扫');
  assert.equal(item.actor_name_source,'directory_backfill');

  const actors=await env.api(`/api/v1/operations/audit/actors?shop_id=${shop}&actor_uids=${encodeURIComponent(cqUid)}`,{token:'viewer-op'});
  assert.equal(actors.status,200);
  assert.equal(actors.body.data.items[0]?.display_name,'林初扫');
 }

 // 旧审计表原文与 configuration_change_logs.actor_name_at_save 与登录前 100% 一致。
 assert.deepEqual(await snapshotRawAudits(),rawBefore);
});

test('2) 已有 cq360 成员（仅乔思伯有映射、英特尔/技嘉缺失）再次登录 /api/v1/me 自动补齐三店映射',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const staffUuid='22222222-2222-4222-8222-222222222222';
 const cqUid=`cq360:${staffUuid}`;
 // 模拟该老成员此前仅在乔思伯保存过（jonsbo_live.actor_directory 已有记录），英特尔和技嘉未映射但有历史审计。
 await env.db.query(`SELECT jonsbo_live.upsert_actor_directory($1,$2,'陈老成员','cq360','')`,[WORKSPACE,cqUid]);
 for(const shop of ['intel','gigabyte']){
  await seedHistoricalAudits(env.db,shop,cqUid,{withChangeLog:true,actorNameAtSave:null});
  assert.deepEqual(await env.readActorRows(shop,cqUid),[]);
 }
 const [jonsboBefore]=await env.readActorRows('jonsbo',cqUid);

 env.tokenProfiles.set('returning-staff',{
  status:200,
  user:{id:staffUuid,name:'陈老成员',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });
 const me=await env.api('/api/v1/me',{token:'returning-staff'});
 assert.equal(me.status,200);

 // 英特尔与技嘉补齐映射，乔思伯因名称未变跳过堆写保留原 updated_at。
 const [jonsboAfter]=await env.readActorRows('jonsbo',cqUid);
 assert.equal(jonsboAfter.updated_at.getTime(),jonsboBefore.updated_at.getTime());
 for(const shop of ['intel','gigabyte']){
  const rows=await env.readActorRows(shop,cqUid);
  assert.equal(rows.length,1);
  assert.equal(rows[0].display_name,'陈老成员');
  const page=await env.api(`/api/v1/operations/workspace/activity?shop_id=${shop}&page=0&page_size=30`,{token:'viewer-op'});
  assert.equal(page.status,200);
  assert.equal(page.body.data.operators.find(o=>o.uid===cqUid)?.name,'陈老成员');
  assert.ok(page.body.data.rows.filter(r=>r.actor_uid===cqUid).every(r=>r.operator==='陈老成员'));
 }
});

test('3) 同名不同人（不同 cq360:<uuid>）完全独立按 actor_uid 映射，且不与同名旧本地密码账号串扰',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const uuidA='33333333-3333-4333-8333-333333333331';
 const uuidB='33333333-3333-4333-8333-333333333332';
 const uidA=`cq360:${uuidA}`;
 const uidB=`cq360:${uuidB}`;
 // 三人同名均为“王小明”：uidA（公司甲）、uidB（公司乙）、env.localUid（旧本地密码账号）。
 await seedHistoricalAudits(env.db,'intel',uidA,{withChangeLog:true,actorNameAtSave:null});
 await seedHistoricalAudits(env.db,'intel',uidB,{withChangeLog:true,actorNameAtSave:null});
 await seedHistoricalAudits(env.db,'intel',env.localUid,{withChangeLog:true,actorNameAtSave:'王小明'});

 env.tokenProfiles.set('same-a',{
  status:200,
  user:{id:uuidA,name:'王小明',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });
 env.tokenProfiles.set('same-b',{
  status:200,
  user:{id:uuidB,name:'王小明',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });

 assert.equal((await env.api('/api/v1/me',{token:'same-a'})).status,200);
 assert.equal((await env.api('/api/v1/me',{token:'same-b'})).status,200);

 // 三店均分别保存独立的三条映射（local + uidA + uidB），互不覆盖。
 for(const shop of SHOPS){
  const all=await env.readActorRows(shop);
  assert.deepEqual(
   all.map(r=>[r.actor_uid,r.provider,r.display_name]),
   [
    [uidA,'cq360','王小明'],
    [uidB,'cq360','王小明'],
    [env.localUid,'local','王小明'],
   ]
  );
 }

 // uidA 改名后再登录，仅刷新 uidA，绝不影响同名的 uidB 与旧本地密码账号。
 env.tokenProfiles.get('same-a').user.name='王小明（新）';
 assert.equal((await env.api('/api/v1/me',{token:'same-a'})).status,200);
 for(const shop of SHOPS){
  const all=await env.readActorRows(shop);
  assert.deepEqual(
   all.map(r=>[r.actor_uid,r.provider,r.display_name]),
   [
    [uidA,'cq360','王小明（新）'],
    [uidB,'cq360','王小明'],
    [env.localUid,'local','王小明'],
   ]
  );
 }
 // 确认未篡改旧本地账号表 nas_auth.accounts。
 const {rows:localAccounts}=await env.db.query('SELECT uid,display_name FROM nas_auth.accounts ORDER BY uid');
 assert.deepEqual(localAccounts,[{uid:env.localUid,display_name:'王小明'}]);
});

test('4) 拒绝登录保护：停用账号、无店权、MEMBER_CHANGED、sync_company_member 拒绝与 401/403 验票失败均 0 写入',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const disabledUuid='44444444-4444-4444-8444-444444444401';
 const noRightUuid='44444444-4444-4444-8444-444444444402';
 const mismatchUuid='44444444-4444-4444-8444-444444444403';
 const conflictUuid='44444444-4444-4444-8444-444444444404';
 const disabledUid=`cq360:${disabledUuid}`;
 const noRightUid=`cq360:${noRightUuid}`;
 const mismatchUid=`cq360:${mismatchUuid}`;
 const conflictUid=`cq360:${conflictUuid}`;

 // 准备停用成员与冲突成员（已在 operation_group_members 中，sync_company_member 应拒绝）。
 await env.db.query(`INSERT INTO nas_business.members VALUES($1,$2,false),($1,$3,true)`,[WORKSPACE,disabledUid,conflictUid]);
 await env.db.query(`INSERT INTO nas_business.operation_group_members VALUES($1,'dou-intel-operations',$2)`,[WORKSPACE,conflictUid]);

 env.tokenProfiles.set('rej-401',{status:401});
 env.tokenProfiles.set('rej-403',{status:403});
 env.tokenProfiles.set('rej-disabled',{
  status:200,
  user:{id:disabledUuid,name:'停用员工',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });
 env.tokenProfiles.set('rej-no-right',{
  status:200,
  user:{id:noRightUuid,name:'无权员工',positions:['销售']},
  permissions:{project_group_ids:[99],project_groups:['无关项目组'],all_project_groups:false,store_names:['DY-英特尔官旗线下'],products:{write_stores:[]}},
 });
 env.tokenProfiles.set('rej-mismatch',{
  status:200,
  user:{id:mismatchUuid,name:'错号员工',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });
 env.tokenProfiles.set('rej-conflict',{
  status:200,
  user:{id:conflictUuid,name:'冲突员工',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });

 const startUpserts=env.upsertSqlCount();
 assert.equal((await env.api('/api/v1/me',{token:'rej-401'})).status,401);
 assert.equal((await env.api('/api/v1/me',{token:'rej-403'})).status,401);
 assert.equal((await env.api('/api/v1/me',{token:'rej-disabled'})).status,403);
 assert.equal((await env.api('/api/v1/me',{token:'rej-no-right'})).status,403);
 const mismatchRes=await env.api('/api/v1/me',{
  token:'rej-mismatch',
  extraHeaders:{'x-workbench-company-uid':'cq360:00000000-0000-4000-8000-000000000000'},
 });
 assert.equal(mismatchRes.status,403);
 assert.equal(mismatchRes.body.error,'MEMBER_CHANGED');
 assert.equal((await env.api('/api/v1/me',{token:'rej-conflict'})).status,403);

 // 全程 0 次 upsert_actor_directory 调用，三店均无这 4 位被拒账号的任何记录。
 assert.equal(env.upsertSqlCount()-startUpserts,0,'任何被拒登录严禁触发 upsert_actor_directory');
 for(const shop of SHOPS){
  for(const uid of [disabledUid,noRightUid,mismatchUid,conflictUid]){
   assert.deepEqual(await env.readActorRows(shop,uid),[],`${shop} 不应存在被拒主体 ${uid}`);
  }
 }
});

test('5) 旧本地密码登录、无姓名/空白/控制字符跳过、部分店 viewer 权限隔离、缺失 044 降级重试与单店模式',async t=>{
 // A. 真实三店环境：旧本地密码登录 0 写 + 仅技嘉 viewer 权限隔离。
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 // A1. 旧本地密码登录（无 apikey）绝不触发 upsert_actor_directory。
 const beforeLocalUpserts=env.upsertSqlCount();
 const loginRes=await fetch(`${env.baseUrl}/api/v1/auth/login`,{
  method:'POST',
  headers:{'x-workbench-deployment':DEPLOYMENT_ID,'content-type':'application/json'},
  body:JSON.stringify({username:'local_wang',password:env.localPassword}),
 });
 assert.equal(loginRes.status,200);
 const {access_token:localToken}=await loginRes.json();
 const localMe=await fetch(`${env.baseUrl}/api/v1/me`,{
  headers:{'x-workbench-deployment':DEPLOYMENT_ID,authorization:`Bearer ${localToken}`},
 });
 assert.equal(localMe.status,200);
 assert.equal(env.upsertSqlCount()-beforeLocalUpserts,0,'旧本地密码登录严禁触发跨店 actor_directory 同步');

 // A2. 仅获授技嘉单店 viewer 权限的员工：同步三店姓名目录后，绝不获得英特尔/乔思伯权限或技嘉写/审计权。
 const viewerUuid='55555555-5555-4555-8555-555555555555';
 const viewerUid=`cq360:${viewerUuid}`;
 env.tokenProfiles.set('only-giga-viewer',{
  status:200,
  user:{id:viewerUuid,name:'仅技嘉只读',positions:['查看员']},
  permissions:{project_group_ids:[73],project_groups:['只读项目组'],all_project_groups:false,store_names:[SHOP_NAMES.gigabyte],products:{write_stores:[]}},
 });
 const viewerMe=await env.api('/api/v1/me',{token:'only-giga-viewer'});
 assert.equal(viewerMe.status,200);
 assert.deepEqual(viewerMe.body.shops,[{shop_id:'gigabyte',role:'viewer'}]);

 // 仅获授权的技嘉同步姓名目录；无权限且无历史记录的英特尔/乔思伯严禁写入，company_shop_roles 仍仅限 gigabyte viewer。
 assert.deepEqual((await env.readActorRows('gigabyte',viewerUid)).map(r=>r.display_name),['仅技嘉只读']);
 assert.deepEqual(await env.readActorRows('intel',viewerUid),[],'无英特尔权限且无历史记录的技嘉 viewer 严禁写入英特尔目录');
 assert.deepEqual(await env.readActorRows('jonsbo',viewerUid),[],'无乔思伯权限且无历史记录的技嘉 viewer 严禁写入乔思伯目录');
 const {rows:viewerRoles}=await env.db.query('SELECT shop_id,role FROM nas_business.company_shop_roles WHERE uid=$1 ORDER BY shop_id',[viewerUid]);
 assert.deepEqual(viewerRoles,[{shop_id:'gigabyte',role:'viewer'}]);
 // 严格验证未授权店铺与写/审计接口全部拒绝为 403。
 assert.equal((await env.api('/api/v1/operations/configurations?shop_id=gigabyte',{token:'only-giga-viewer'})).status,200);
 assert.equal((await env.api('/api/v1/operations/configurations?shop_id=intel',{token:'only-giga-viewer'})).status,403);
 assert.equal((await env.api('/api/v1/operations/configurations?shop_id=jonsbo',{token:'only-giga-viewer'})).status,403);
 assert.equal((await env.api('/api/v1/operations/workspace/activity?shop_id=intel&page=0&page_size=30',{token:'only-giga-viewer'})).status,403);
 assert.equal((await env.api('/api/v1/operations/workspace/activity?shop_id=gigabyte&page=0&page_size=30',{token:'only-giga-viewer'})).status,403);
 assert.equal((await env.api('/api/v1/operations/audit/actors?shop_id=gigabyte',{token:'only-giga-viewer'})).status,403);
 assert.equal((await env.api('/api/v1/operations/workspace/settings?shop_id=gigabyte',{
  token:'only-giga-viewer',method:'POST',
  body:{operation_id:randomUUID(),changes:[{id:'gigabyte',action:'replace',expected_version:null,fields:{serviceText:'越权'}}]},
 })).status,403);

 // B. 无姓名 / 空白 / 含控制字符安全跳过（不写脏值、不阻断登录），以及单店 defaultStore 模式正常同步。
 const badNames=[undefined,null,'','   ','张\n三','张\r\n三','张\t三','张\x00三','a'.repeat(129)];
 let singleCalls=[];
 const singleStore={
  shopId:'intel',
  roles:async()=>[{shop_id:'intel',role:'operations'}],
  syncActorDirectory:async m=>{singleCalls.push(m);return true;},
 };
 const fakeFormal={roles:(_m,_s,local)=>local};
 let activeMember=null;
 const singleHandle=createHandler({
  store:singleStore,
  formalAccess:fakeFormal,
  authenticate:async()=>activeMember,
 });
 const callSingle=async member=>{
  activeMember=member;
  let status=0,body='';
  await singleHandle(
   {method:'GET',url:'/api/v1/me',headers:{},headersDistinct:{}},
   {writeHead(code){status=code;},end(raw){body=JSON.parse(raw);}}
  );
  return {status,body};
 };
 for(const bad of badNames){
  const res=await callSingle({
   workspaceId:WORKSPACE,uid:'cq360:55555555-5555-4555-8555-555555555500',name:bad,
   companyRights:{intel:'operations'},
  });
  assert.equal(res.status,200);
 }
 assert.equal(singleCalls.length,0,'空名/空白/控制字符/超长名均不得触发写库');
 const goodSingle=await callSingle({
  workspaceId:WORKSPACE,uid:'cq360:55555555-5555-4555-8555-555555555500',name:'单店模式成员',
  companyRights:{intel:'operations'},
 });
 assert.equal(goodSingle.status,200);
 assert.deepEqual(singleCalls,[{workspaceId:WORKSPACE,uid:'cq360:55555555-5555-4555-8555-555555555500',name:'单店模式成员'}]);

 // C. 某店缺失 044（报 42883 / 42P01）时安全降级不阻断登录，且失败不写入缓存以便补装后重试。
 const envNo044=await createThreeShopEnv({install044:false});
 t.after(async()=>{await envNo044.service.stop();await envNo044.db.close();});
 const retryUuid='55555555-5555-4555-8555-555555555599';
 const retryUid=`cq360:${retryUuid}`;
 envNo044.tokenProfiles.set('missing-044',{
  status:200,
  user:{id:retryUuid,name:'补装后生效',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });
 // 尚未安装 044（PG 报 42883）：登录必须仍返回 200，不阻断登录，且不写入缓存；操作记录保持原 uid 回退。
 await seedHistoricalAudits(envNo044.db,'intel',retryUid,{withChangeLog:false});
 assert.equal((await envNo044.api('/api/v1/me',{token:'missing-044'})).status,200);
 const fallbackPage=await envNo044.api('/api/v1/operations/workspace/activity?shop_id=intel&page=0&page_size=30',{token:'viewer-op'});
 assert.equal(fallbackPage.status,200);
 assert.equal(fallbackPage.body.data.operators.find(o=>o.uid===retryUid)?.name,retryUid,'未安装 044 且未映射时应保持原 uid 回退');
 assert.ok(fallbackPage.body.data.rows.filter(r=>r.actor_uid===retryUid).every(r=>r.operator===retryUid));
 const afterFirstFail=envNo044.upsertSqlCount();
 assert.equal(afterFirstFail,3,'未装 044 时三店尝试均安全降级');
 // 再次登录仍会重试（因上次失败未缓存）。
 assert.equal((await envNo044.api('/api/v1/me',{token:'missing-044'})).status,200);
 assert.equal(envNo044.upsertSqlCount()-afterFirstFail,3,'失败未缓存，下次登录继续重试');
 // 补装 044 后再次登录：三店全部成功写入并进入缓存，再下次登录为 0 写！
 await envNo044.db.exec(await readSql('044-actor-directory-and-config-change-log.sql'));
 assert.equal((await envNo044.api('/api/v1/me',{token:'missing-044'})).status,200);
 for(const shop of SHOPS){
  const rows=await envNo044.readActorRows(shop,retryUid);
  assert.equal(rows[0]?.display_name,'补装后生效');
 }
 const afterRecovered=envNo044.upsertSqlCount();
 assert.equal((await envNo044.api('/api/v1/me',{token:'missing-044'})).status,200);
 assert.equal(envNo044.upsertSqlCount()-afterRecovered,0,'补装成功后命中缓存，后续登录 0 写');

 // 42P01（表缺失）同样安全降级且不写入缓存。
 const fake42p01=new LiveStore({
  query:async()=>{throw Object.assign(new Error('relation does not exist'),{code:'42P01'});},
 },{shopId:'intel'});
 assert.equal(await fake42p01.syncActorDirectory({workspaceId:WORKSPACE,uid:retryUid,name:'表缺失降级'}),false);
});

test('6) 高频重复写保护、改名刷新、普通业务零跨店同步、有界缓存上限与登录开销实测',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const staffUuid='66666666-6666-4666-8666-666666666666';
 const cqUid=`cq360:${staffUuid}`;
 env.tokenProfiles.set('perf-staff',{
  status:200,
  user:{id:staffUuid,name:'高频测试员',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:ALL_STORE_NAMES,products:{write_stores:ALL_STORE_NAMES}},
 });

 // 第 1 次登录（冷启动未缓存）：触发 3 次 upsert_actor_directory（每店 1 次）。
 const beforeFirst=env.upsertSqlCount();
 const t0=performance.now();
 const firstRes=await env.api('/api/v1/me',{token:'perf-staff'});
 const firstMs=performance.now()-t0;
 assert.equal(firstRes.status,200);
 assert.equal(env.upsertSqlCount()-beforeFirst,3,'首次登录应向三店各写 1 次');

 // 第 2..21 次连续重复登录（相同姓名）：0 次 upsert_actor_directory！
 const repeats=20;
 const beforeRepeat=env.upsertSqlCount();
 const tRepeatStart=performance.now();
 for(let i=0;i<repeats;i++){
  const res=await env.api('/api/v1/me',{token:'perf-staff'});
  assert.equal(res.status,200);
 }
 const repeatTotalMs=performance.now()-tRepeatStart;
 const repeatAvgMs=repeatTotalMs/repeats;
 assert.equal(env.upsertSqlCount()-beforeRepeat,0,'相同姓名重复登录必须 0 次 upsert 数据库写调用');

 // 普通业务读写请求（非 /api/v1/me）绝不触发跨店同步。
 const beforeBiz=env.upsertSqlCount();
 assert.equal((await env.api('/api/v1/operations/configurations?shop_id=intel',{token:'perf-staff'})).status,200);
 assert.equal((await env.api('/api/v1/operations/workspace/activity?shop_id=gigabyte&page=0&page_size=30',{token:'perf-staff'})).status,200);
 assert.equal((await env.api('/api/v1/operations/audit/actors?shop_id=jonsbo',{token:'perf-staff'})).status,200);
 assert.equal((await env.api('/api/v1/operations/workspace/settings?shop_id=intel',{
  token:'perf-staff',method:'POST',
  body:{operation_id:randomUUID(),changes:[{id:'intel',action:'replace',expected_version:null,fields:{serviceText:'业务写入'}}]},
 })).status,200);
 assert.equal(env.upsertSqlCount()-beforeBiz,0,'普通业务读写请求严禁触发跨店 actor_directory 同步');

 // 改名后再次 /api/v1/me：准确触发 3 次 upsert 并刷新三店姓名，随后再次登录恢复 0 写。
 env.tokenProfiles.get('perf-staff').user.name='高频测试员·已改名';
 const beforeRename=env.upsertSqlCount();
 assert.equal((await env.api('/api/v1/me',{token:'perf-staff'})).status,200);
 assert.equal(env.upsertSqlCount()-beforeRename,3,'公司姓名变更后应准确刷新三店');
 for(const shop of SHOPS){
  const rows=await env.readActorRows(shop,cqUid);
  assert.equal(rows[0]?.display_name,'高频测试员·已改名');
 }
 const beforeAfterRenameRepeat=env.upsertSqlCount();
 assert.equal((await env.api('/api/v1/me',{token:'perf-staff'})).status,200);
 assert.equal(env.upsertSqlCount()-beforeAfterRenameRepeat,0,'改名同步后再次重复登录恢复 0 写');

 // 有界缓存上限验证（按 (workspaceId, uid, shopId) 维度，maxEntries=3，超出上限时按最久未用淘汰，防止内存无限增长）。
 let spyCalls=0;
 const boundedStores=new Map([['intel',{
  syncActorDirectory:async()=>{spyCalls+=1;return true;},
 }]]);
 const syncBounded=createLoginActorDirectorySync({shopStores:boundedStores,maxEntries:3});
 const mkMember=(n,name)=>(
  {workspaceId:WORKSPACE,uid:`cq360:00000000-0000-4000-8000-00000000000${n}`,name,companyRights:{intel:'operations'}}
 );
 await syncBounded(mkMember(1,'员1'),['intel']); // +1 -> 1 [1]
 await syncBounded(mkMember(2,'员2'),['intel']); // +1 -> 2 [1,2]
 await syncBounded(mkMember(3,'员3'),['intel']); // +1 -> 3 [1,2,3]
 await syncBounded(mkMember(1,'员1'),['intel']); // 命中并刷新 LRU -> +0 [2,3,1]
 assert.equal(spyCalls,3);
 await syncBounded(mkMember(4,'员4'),['intel']); // 满上限，淘汰最久未用的 2 -> +1 -> 4 [3,1,4]
 assert.equal(spyCalls,4);
 await syncBounded(mkMember(1,'员1'),['intel']); // 仍在缓存 -> +0
 assert.equal(spyCalls,4);
 await syncBounded(mkMember(2,'员2'),['intel']); // 已被淘汰 -> 重新同步 +1 -> 5
 assert.equal(spyCalls,5);

 console.log(
  `[502 登录重复写开销实测] 首次登录耗时=${firstMs.toFixed(2)}ms (upsert=3), ` +
  `后续 ${repeats} 次重复登录总耗时=${repeatTotalMs.toFixed(2)}ms, 平均=${repeatAvgMs.toFixed(2)}ms/次 (upsert=0)`
 );
});

test('7) 回归用例 A：仅技嘉权限且仅技嘉有记录的员工乙登录后，仅英特尔运营账号丙通过 audit/actors 列表与筛选均不可见',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const staffBUuid='77777777-7777-4777-8777-777777777702';
 const staffCUuid='77777777-7777-4777-8777-777777777703';
 const staffBUid=`cq360:${staffBUuid}`;
 const staffCUid=`cq360:${staffCUuid}`;

 // 员工乙仅在技嘉有历史操作，在英特尔和乔思伯均无任何历史记录。
 await seedHistoricalAudits(env.db,'gigabyte',staffBUid,{withChangeLog:true,actorNameAtSave:null});

 env.tokenProfiles.set('staff-b-giga',{
  status:200,
  user:{id:staffBUuid,name:'员工乙',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.gigabyte],products:{write_stores:[SHOP_NAMES.gigabyte]}},
 });
 env.tokenProfiles.set('staff-c-intel',{
  status:200,
  user:{id:staffCUuid,name:'账号丙',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.intel],products:{write_stores:[SHOP_NAMES.intel]}},
 });

 // 账号丙先登录（仅英特尔运营权限），此时读取英特尔人员目录不含员工乙。
 const cMe=await env.api('/api/v1/me',{token:'staff-c-intel'});
 assert.equal(cMe.status,200);
 assert.deepEqual(cMe.body.shops,[{shop_id:'intel',role:'operations'}]);
 const intelActorsBefore=await env.api('/api/v1/operations/audit/actors?shop_id=intel',{token:'staff-c-intel'});
 assert.equal(intelActorsBefore.status,200);
 assert.equal(intelActorsBefore.body.data.items.some(row=>row.actor_uid===staffBUid),false);

 // 员工乙调用 /api/v1/me 模拟首次扫码准入（仅技嘉运营权限，未保存配置）。
 const bMe=await env.api('/api/v1/me',{token:'staff-b-giga'});
 assert.equal(bMe.status,200);
 assert.deepEqual(bMe.body.shops,[{shop_id:'gigabyte',role:'operations'}]);

 // 账号丙在英特尔无论查全列表还是按 actor_uids 精准筛选，均严禁看到员工乙！
 const intelActorsAll=await env.api('/api/v1/operations/audit/actors?shop_id=intel',{token:'staff-c-intel'});
 assert.equal(intelActorsAll.status,200);
 assert.equal(intelActorsAll.body.data.items.some(row=>row.actor_uid===staffBUid),false,'英特尔人员目录全列表严禁泄露仅技嘉员工');
 const intelActorsFiltered=await env.api(`/api/v1/operations/audit/actors?shop_id=intel&actor_uids=${encodeURIComponent(staffBUid)}`,{token:'staff-c-intel'});
 assert.equal(intelActorsFiltered.status,200);
 assert.deepEqual(intelActorsFiltered.body.data.items,[],'英特尔按 actor_uids 筛选必须与全列表一致不可见');
 assert.equal(intelActorsFiltered.body.data.total,0);

 // 数据库直查确认 intel_live 与 jonsbo_live 均无员工乙记录，仅 gigabyte_live 已写入。
 assert.deepEqual(await env.readActorRows('intel',staffBUid),[]);
 assert.deepEqual(await env.readActorRows('jonsbo',staffBUid),[]);
 assert.deepEqual((await env.readActorRows('gigabyte',staffBUid)).map(r=>r.display_name),['员工乙']);

 // 技嘉侧操作记录与人员目录正常解析员工乙姓名。
 const gigaActivity=await env.api('/api/v1/operations/workspace/activity?shop_id=gigabyte&page=0&page_size=30',{token:'staff-b-giga'});
 assert.equal(gigaActivity.status,200);
 assert.equal(gigaActivity.body.data.operators.find(o=>o.uid===staffBUid)?.name,'员工乙');
 const gigaActors=await env.api(`/api/v1/operations/audit/actors?shop_id=gigabyte&actor_uids=${encodeURIComponent(staffBUid)}`,{token:'staff-b-giga'});
 assert.equal(gigaActors.status,200);
 assert.equal(gigaActors.body.data.items[0]?.display_name,'员工乙');

 // 员工乙改名后再次 /api/v1/me：仅刷新技嘉，无权限无记录的英特尔与乔思伯仍 0 探测、0 写入且不可见。
 env.tokenProfiles.get('staff-b-giga').user.name='员工乙·改名';
 const beforeRenameChecks=env.activityCheckSqlCount();
 const beforeRenameUpserts=env.upsertSqlCount();
 assert.equal((await env.api('/api/v1/me',{token:'staff-b-giga'})).status,200);
 assert.equal(env.activityCheckSqlCount()-beforeRenameChecks,0,'已缓存 no_activity 的他店改名时仍 0 探测');
 assert.equal(env.upsertSqlCount()-beforeRenameUpserts,1,'改名仅刷新已同步的技嘉');
 assert.deepEqual((await env.readActorRows('gigabyte',staffBUid)).map(r=>r.display_name),['员工乙·改名']);
 assert.deepEqual(await env.readActorRows('intel',staffBUid),[]);
 assert.deepEqual(await env.readActorRows('jonsbo',staffBUid),[]);
});

test('8) 回归用例 B：员工丁仅技嘉权但英特尔有历史记录时，英特尔即时回填姓名且乔思伯仍不可见（含生产最小权限兼容）',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const staffDUuid='88888888-8888-4888-8888-888888888804';
 const staffEUuid='88888888-8888-4888-8888-888888888805';
 const staffCUuid='88888888-8888-4888-8888-888888888803';
 const staffDUid=`cq360:${staffDUuid}`;
 const staffEUid=`cq360:${staffEUuid}`;
 const staffCUid=`cq360:${staffCUuid}`;

 // 模拟生产最小权限：撤销 diy_api_intel_production 对三张底层审计表的直接 SELECT 权限，验证仍能经 044 与只读回执正常探测且无 42501 报错。
 await env.db.exec('REVOKE SELECT ON intel_live.audit_events,intel_live.catalog_audit,intel_live.workspace_audit FROM diy_api_intel_production');

 // 员工丁：当前仅技嘉权限，早年在英特尔留有审计与 044 变更日志（actor_name_at_save=null），在乔思伯无任何记录。
 await seedHistoricalAudits(env.db,'intel',staffDUid,{withChangeLog:true,actorNameAtSave:null});
 // 员工戊：当前仅技嘉权限，早年在英特尔仅留有 044 上线前的旧 audit_events/save_receipts（无 configuration_change_logs），乔思伯无记录。
 await seedHistoricalAudits(env.db,'intel',staffEUid,{withChangeLog:false});

 const snapshotIntelRaw=async()=>({
  auditEvents:(await env.db.query('SELECT workspace_id,actor_uid,operation_id,action FROM intel_live.audit_events ORDER BY operation_id')).rows,
  catalogAudit:(await env.db.query('SELECT workspace_id,actor_uid,operation_id,action FROM intel_live.catalog_audit ORDER BY operation_id')).rows,
  workspaceAudit:(await env.db.query('SELECT workspace_id,actor_uid,operation_id,position,action FROM intel_live.workspace_audit ORDER BY operation_id,position')).rows,
  changeLogSaveNames:(await env.db.query('SELECT event_seq::text,actor_uid,actor_name_at_save FROM intel_live.configuration_change_logs ORDER BY event_seq')).rows,
 });
 const rawBefore=await snapshotIntelRaw();

 env.tokenProfiles.set('staff-d-giga',{
  status:200,
  user:{id:staffDUuid,name:'员工丁',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.gigabyte],products:{write_stores:[SHOP_NAMES.gigabyte]}},
 });
 env.tokenProfiles.set('staff-e-giga',{
  status:200,
  user:{id:staffEUuid,name:'员工戊',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.gigabyte],products:{write_stores:[SHOP_NAMES.gigabyte]}},
 });
 env.tokenProfiles.set('staff-c-intel-only',{
  status:200,
  user:{id:staffCUuid,name:'账号丙',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.intel],products:{write_stores:[SHOP_NAMES.intel]}},
 });

 assert.equal((await env.api('/api/v1/me',{token:'staff-c-intel-only'})).status,200);
 assert.equal((await env.api('/api/v1/me',{token:'staff-d-giga'})).status,200);
 assert.equal((await env.api('/api/v1/me',{token:'staff-e-giga'})).status,200);

 // 账号丙查询英特尔：workspaceActivityPage、configuration-changes 与 audit/actors（全列表与筛选一致）均即时解析员工丁与员工戊姓名。
 const intelActivity=await env.api('/api/v1/operations/workspace/activity?shop_id=intel&page=0&page_size=30',{token:'staff-c-intel-only'});
 assert.equal(intelActivity.status,200);
 assert.equal(intelActivity.body.data.operators.find(o=>o.uid===staffDUid)?.name,'员工丁');
 assert.equal(intelActivity.body.data.operators.find(o=>o.uid===staffEUid)?.name,'员工戊');
 assert.ok(intelActivity.body.data.rows.filter(r=>r.actor_uid===staffDUid).every(r=>r.operator==='员工丁'));
 assert.ok(intelActivity.body.data.rows.filter(r=>r.actor_uid===staffEUid).every(r=>r.operator==='员工戊'));

 const intelChanges=await env.api('/api/v1/operations/audit/configuration-changes?shop_id=intel',{token:'staff-c-intel-only'});
 assert.equal(intelChanges.status,200);
 const dChange=intelChanges.body.data.items.find(row=>row.actor_uid===staffDUid);
 assert.equal(dChange.actor_name_at_save,null,'历史 044 日志 actor_name_at_save 绝不可回写');
 assert.equal(dChange.current_actor_name,'员工丁');
 assert.equal(dChange.actor_name_source,'directory_backfill');

 const intelActorsAll=await env.api('/api/v1/operations/audit/actors?shop_id=intel',{token:'staff-c-intel-only'});
 assert.equal(intelActorsAll.status,200);
 assert.equal(intelActorsAll.body.data.items.find(row=>row.actor_uid===staffDUid)?.display_name,'员工丁');
 assert.equal(intelActorsAll.body.data.items.find(row=>row.actor_uid===staffEUid)?.display_name,'员工戊');

 const intelActorsFiltered=await env.api(`/api/v1/operations/audit/actors?shop_id=intel&actor_uids=${encodeURIComponent(staffDUid)}`,{token:'staff-c-intel-only'});
 assert.equal(intelActorsFiltered.status,200);
 assert.deepEqual(intelActorsFiltered.body.data.items.map(r=>[r.actor_uid,r.display_name]),[[staffDUid,'员工丁']]);

 // 无历史记录也无权限的乔思伯严禁写入或暴露员工丁与员工戊。
 assert.deepEqual(await env.readActorRows('jonsbo',staffDUid),[]);
 assert.deepEqual(await env.readActorRows('jonsbo',staffEUid),[]);
 const jonsboActorsAll=await env.api('/api/v1/operations/audit/actors?shop_id=jonsbo',{token:'viewer-op'});
 assert.equal(jonsboActorsAll.status,200);
 assert.equal(jonsboActorsAll.body.data.items.some(row=>row.actor_uid===staffDUid||row.actor_uid===staffEUid),false);
 const jonsboActorsFiltered=await env.api(`/api/v1/operations/audit/actors?shop_id=jonsbo&actor_uids=${encodeURIComponent(staffDUid)}`,{token:'viewer-op'});
 assert.equal(jonsboActorsFiltered.status,200);
 assert.deepEqual(jonsboActorsFiltered.body.data.items,[]);

 // 旧审计原文与 actor_name_at_save 零改动。
 assert.deepEqual(await snapshotIntelRaw(),rawBefore);
});

test('9) 回归用例 C：他店跳过项重复登录 0 查询 0 写入，后续新获授店权立即绕过 no_activity 补齐映射',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const staffUuid='99999999-1111-4999-8999-111111111109';
 const staffUid=`cq360:${staffUuid}`;
 env.tokenProfiles.set('staff-grow',{
  status:200,
  user:{id:staffUuid,name:'扩权员工',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.gigabyte],products:{write_stores:[SHOP_NAMES.gigabyte]}},
 });

 // 第 1 次登录（仅技嘉权，英特尔/乔思伯均无历史记录）：仅写技嘉 1 次，探测英特尔/乔思伯并缓存 no_activity。
 const beforeFirstChecks=env.activityCheckSqlCount();
 const beforeFirstUpserts=env.upsertSqlCount();
 const t0=performance.now();
 assert.equal((await env.api('/api/v1/me',{token:'staff-grow'})).status,200);
 const firstSingleShopMs=performance.now()-t0;
 assert.equal(env.upsertSqlCount()-beforeFirstUpserts,1,'首次仅技嘉权限登录应只写 1 次技嘉');
 assert.ok(env.activityCheckSqlCount()-beforeFirstChecks>0,'首次未授权他店应执行只读历史探测');
 assert.deepEqual(await env.readActorRows('intel',staffUid),[]);
 assert.deepEqual(await env.readActorRows('jonsbo',staffUid),[]);
 assert.deepEqual((await env.readActorRows('gigabyte',staffUid)).map(r=>r.display_name),['扩权员工']);

 // 第 2..21 次重复登录（相同权限、相同姓名）：对技嘉与两个跳过他店均为 0 次历史探测与 0 次写库！
 const repeats=20;
 const beforeRepeatChecks=env.activityCheckSqlCount();
 const beforeRepeatUpserts=env.upsertSqlCount();
 const tRepeat=performance.now();
 for(let i=0;i<repeats;i++){
  assert.equal((await env.api('/api/v1/me',{token:'staff-grow'})).status,200);
 }
 const repeatAvgMs=(performance.now()-tRepeat)/repeats;
 assert.equal(env.activityCheckSqlCount()-beforeRepeatChecks,0,'重复登录对他店 no_activity 缓存必须 0 次历史查询');
 assert.equal(env.upsertSqlCount()-beforeRepeatUpserts,0,'重复登录必须 0 次 upsert 写入');

 // 后续新获授英特尔运营权限并再次 /api/v1/me：立即绕过英特尔旧 no_activity 缓存补齐同步，且技嘉 0 写、乔思伯 0 探测 0 写！
 env.tokenProfiles.get('staff-grow').permissions.store_names=[SHOP_NAMES.gigabyte,SHOP_NAMES.intel];
 env.tokenProfiles.get('staff-grow').permissions.products.write_stores=[SHOP_NAMES.gigabyte,SHOP_NAMES.intel];
 const beforeExpandChecks=env.activityCheckSqlCount();
 const beforeExpandUpserts=env.upsertSqlCount();
 const expandMe=await env.api('/api/v1/me',{token:'staff-grow'});
 assert.equal(expandMe.status,200);
 assert.deepEqual(expandMe.body.shops,[{shop_id:'intel',role:'operations'},{shop_id:'gigabyte',role:'operations'}]);
 assert.equal(env.activityCheckSqlCount()-beforeExpandChecks,0,'扩权到英特尔直接走已授权同步，乔思伯保持 no_activity 0 探测');
 assert.equal(env.upsertSqlCount()-beforeExpandUpserts,1,'扩权仅补齐英特尔 1 次写入，技嘉保持缓存命中');

 assert.deepEqual((await env.readActorRows('intel',staffUid)).map(r=>r.display_name),['扩权员工']);
 assert.deepEqual(await env.readActorRows('jonsbo',staffUid),[]);
 const intelActors=await env.api(`/api/v1/operations/audit/actors?shop_id=intel&actor_uids=${encodeURIComponent(staffUid)}`,{token:'viewer-op'});
 assert.equal(intelActors.status,200);
 assert.equal(intelActors.body.data.items[0]?.display_name,'扩权员工');

 // 扩权后再次重复登录：恢复 0 探测 0 写入。
 const beforeFinalChecks=env.activityCheckSqlCount();
 const beforeFinalUpserts=env.upsertSqlCount();
 assert.equal((await env.api('/api/v1/me',{token:'staff-grow'})).status,200);
 assert.equal(env.activityCheckSqlCount()-beforeFinalChecks,0);
 assert.equal(env.upsertSqlCount()-beforeFinalUpserts,0);

 console.log(
  `[502 单店边界登录开销实测] 首次单店+双他店探测耗时=${firstSingleShopMs.toFixed(2)}ms (upsert=1), ` +
  `后续 ${repeats} 次重复登录平均=${repeatAvgMs.toFixed(2)}ms/次 (check=0, upsert=0)`
 );
});

test('10) 回归用例 D：生产最小权限下仅存在 044 前成本维护记录（workspace_audit+workspace_receipts）也能回填姓名且乔思伯隔离',async t=>{
 const env=await createThreeShopEnv();
 t.after(async()=>{await env.service.stop();await env.db.close();});

 const staffUuid='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10';
 const intelOpUuid='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11';
 const staffUid=`cq360:${staffUuid}`;

 // 模拟生产最小权限：撤去 diy_api_intel_production 对三张底层审计表的直接 SELECT，保留三张回执表可读。
 await env.db.exec('REVOKE SELECT ON intel_live.audit_events,intel_live.catalog_audit,intel_live.workspace_audit FROM diy_api_intel_production');

 // 仅在英特尔植入 044 之前的成本维护工作区审计与回执（不含 audit_events/save_receipts/catalog_audit/catalog_receipts/configuration_change_logs），乔思伯无记录。
 const opCost=randomUUID(),reqId=randomUUID();
 const createdAt='2026-12-18T08:00:00Z';
 await env.db.query(
  `INSERT INTO intel_live.workspace_receipts(workspace_id,actor_uid,operation_id,shop_id,kind,request_sha256,result,created_at)
   VALUES($1,$2,$3,'intel','costs',repeat('d',64),'{}'::jsonb,$4::timestamptz)`,
  [WORKSPACE,staffUid,opCost,createdAt]
 );
 await env.db.query(
  `INSERT INTO intel_live.workspace_audit(workspace_id,actor_uid,operation_id,position,resource_id,action,previous_version,next_version,request_id,created_at)
   VALUES($1,$2,$3,1,'10001','tax_edit',1,2,$4,$5::timestamptz)`,
  [WORKSPACE,staffUid,opCost,reqId,createdAt]
 );

 const snapshotCostRaw=async()=>({
  workspaceReceipts:(await env.db.query('SELECT workspace_id,actor_uid,operation_id,shop_id,kind FROM intel_live.workspace_receipts ORDER BY operation_id')).rows,
  workspaceAudit:(await env.db.query('SELECT workspace_id,actor_uid,operation_id,position,resource_id,action FROM intel_live.workspace_audit ORDER BY operation_id,position')).rows,
 });
 const rawBefore=await snapshotCostRaw();

 env.tokenProfiles.set('staff-cost-only-giga',{
  status:200,
  user:{id:staffUuid,name:'成本旧记录员',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.gigabyte],products:{write_stores:[SHOP_NAMES.gigabyte]}},
 });
 env.tokenProfiles.set('intel-op-checker',{
  status:200,
  user:{id:intelOpUuid,name:'英特尔核验员',positions:['运营']},
  permissions:{project_group_ids:[72],project_groups:['运营项目组'],all_project_groups:false,store_names:[SHOP_NAMES.intel],products:{write_stores:[SHOP_NAMES.intel]}},
 });

 assert.equal((await env.api('/api/v1/me',{token:'intel-op-checker'})).status,200);
 // 员工登录（仅技嘉权）：经 workspace_receipts 回退探测命中英特尔旧成本记录并补齐英特尔目录；乔思伯无记录仍跳过。
 const loginMe=await env.api('/api/v1/me',{token:'staff-cost-only-giga'});
 assert.equal(loginMe.status,200);
 assert.deepEqual(loginMe.body.shops,[{shop_id:'gigabyte',role:'operations'}]);

 assert.deepEqual((await env.readActorRows('intel',staffUid)).map(r=>r.display_name),['成本旧记录员']);
 assert.deepEqual((await env.readActorRows('gigabyte',staffUid)).map(r=>r.display_name),['成本旧记录员']);
 assert.deepEqual(await env.readActorRows('jonsbo',staffUid),[]);

 // 英特尔运营查 workspaceActivityPage（人员筛选标签与成本历史行）和 audit/actors（全列表与 actor_uids 筛选一致）均显示真实姓名。
 const intelActivity=await env.api('/api/v1/operations/workspace/activity?shop_id=intel&page=0&page_size=30',{token:'intel-op-checker'});
 assert.equal(intelActivity.status,200);
 assert.equal(intelActivity.body.data.operators.find(o=>o.uid===staffUid)?.name,'成本旧记录员');
 const costRows=intelActivity.body.data.rows.filter(r=>r.actor_uid===staffUid);
 assert.equal(costRows.length,1);
 assert.equal(costRows[0].operator,'成本旧记录员');

 const intelActorsAll=await env.api('/api/v1/operations/audit/actors?shop_id=intel',{token:'intel-op-checker'});
 assert.equal(intelActorsAll.status,200);
 assert.equal(intelActorsAll.body.data.items.find(r=>r.actor_uid===staffUid)?.display_name,'成本旧记录员');
 const intelActorsFiltered=await env.api(`/api/v1/operations/audit/actors?shop_id=intel&actor_uids=${encodeURIComponent(staffUid)}`,{token:'intel-op-checker'});
 assert.equal(intelActorsFiltered.status,200);
 assert.deepEqual(intelActorsFiltered.body.data.items.map(r=>[r.actor_uid,r.display_name]),[[staffUid,'成本旧记录员']]);

 // 乔思伯侧全列表与筛选均不可见该员工。
 const jonsboActorsAll=await env.api('/api/v1/operations/audit/actors?shop_id=jonsbo',{token:'viewer-op'});
 assert.equal(jonsboActorsAll.status,200);
 assert.equal(jonsboActorsAll.body.data.items.some(r=>r.actor_uid===staffUid),false);
 const jonsboActorsFiltered=await env.api(`/api/v1/operations/audit/actors?shop_id=jonsbo&actor_uids=${encodeURIComponent(staffUid)}`,{token:'viewer-op'});
 assert.equal(jonsboActorsFiltered.status,200);
 assert.deepEqual(jonsboActorsFiltered.body.data.items,[]);

 // 原工作区审计与回执表内容零改动。
 assert.deepEqual(await snapshotCostRaw(),rawBefore);

 // 重复登录保持 0 探测、0 写入。
 const beforeRepeatChecks=env.activityCheckSqlCount();
 const beforeRepeatUpserts=env.upsertSqlCount();
 assert.equal((await env.api('/api/v1/me',{token:'staff-cost-only-giga'})).status,200);
 assert.equal(env.activityCheckSqlCount()-beforeRepeatChecks,0);
 assert.equal(env.upsertSqlCount()-beforeRepeatUpserts,0);
});
