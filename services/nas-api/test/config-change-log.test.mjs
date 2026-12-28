// 阶段一隔离验证：044 双库幂等迁移、每店账号姓名映射隔离、/api/v1/me 零写库、
// 配置保存同事务实际/展示配件差异与 change_kinds[] 精准区分、回滚与重放幂等、
// 连续前缀 30 天清理水位线及 50 套批量单条写入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {LiveStore} from '../src/live-store.mjs';
import {serve} from '../src/http.mjs';
import {scopedDatabase} from '../src/shop-scope.mjs';
import {analyzePartChanges,buildConfigurationChangeEntry,resolveChangeSource} from '../src/config-change-log.mjs';

const migration=name=>readFile(new URL('../sql/'+name,import.meta.url),'utf8');

async function buildWorkbenchFixture({database='diy_workbench',shops=['intel','gigabyte','jonsbo']}={}){
 const root=new PGlite();
 await root.exec(`CREATE DATABASE ${database}`);
 const db=new PGlite({loadDataDir:await root.dumpDataDir(),database});
 await root.close();

 const cqUid='cq360:11111111-1111-4111-8111-111111111111';
 const cqUnmappedUid='cq360:22222222-2222-4222-8222-222222222222';
 const localUid='local-op-01';
 const roleFor=shop=>database==='diy_workbench_trial'&&shop==='intel'?'diy_api_operations':`diy_api_${shop}_production`;

 await db.exec(`
  ${shops.map(s=>`CREATE ROLE ${roleFor(s)};`).join('\n')}
  CREATE SCHEMA nas_business;
  CREATE TABLE nas_business.members(workspace_id text NOT NULL, uid text NOT NULL, enabled boolean NOT NULL DEFAULT true, PRIMARY KEY(workspace_id, uid));
  CREATE TABLE nas_business.shop_roles(workspace_id text NOT NULL, uid text NOT NULL, shop_id text NOT NULL, role text NOT NULL, PRIMARY KEY(workspace_id, uid, shop_id));
  INSERT INTO nas_business.members VALUES
   ('workbench-main','${cqUid}',true),
   ('workbench-main','${cqUnmappedUid}',true),
   ('workbench-main','${localUid}',true),
   ('workbench-main','viewer-01',true);
  INSERT INTO nas_business.shop_roles VALUES
   ${shops.map(s=>`('workbench-main','${cqUid}','${s}','operations')`).join(',')},
   ${shops.map(s=>`('workbench-main','${cqUnmappedUid}','${s}','operations')`).join(',')},
   ('workbench-main','${localUid}','intel','operations'),
   ('workbench-main','viewer-01','intel','viewer');
 `);
 if(database==='diy_workbench'){
  await db.exec(await migration('019-nas-local-auth.sql'));
  await db.query(`
   INSERT INTO nas_auth.accounts(workspace_id,uid,username_key,member_id,display_name,password_salt,password_hash)
   VALUES('workbench-main',$1,'zhangsan','m-01','张三（本地）',decode(repeat('aa',16),'hex'),decode(repeat('bb',32),'hex'))
  `,[localUid]);
 }

 for(const shop of shops){
  const role=roleFor(shop);
  await db.exec(`
   CREATE SCHEMA ${shop}_access;
   CREATE VIEW ${shop}_access.shop_roles AS
    SELECT workspace_id,uid,shop_id,role FROM nas_business.shop_roles WHERE shop_id='${shop}';
   CREATE VIEW ${shop}_access.members AS
    SELECT workspace_id,uid,enabled FROM nas_business.members;
   GRANT USAGE ON SCHEMA ${shop}_access TO ${role};
   GRANT SELECT ON ${shop}_access.shop_roles,${shop}_access.members TO ${role};

   CREATE SCHEMA ${shop}_live;
   GRANT USAGE ON SCHEMA ${shop}_live TO ${role};
   CREATE TABLE ${shop}_live.bootstrap(shop_id text PRIMARY KEY, batch_id text NOT NULL, payload_sha256 text NOT NULL, loaded_at timestamptz NOT NULL DEFAULT now());
   INSERT INTO ${shop}_live.bootstrap VALUES('${shop}','batch-${shop}',repeat('0',64));
   CREATE TABLE ${shop}_live.shops(shop_id text PRIMARY KEY, profile jsonb NOT NULL DEFAULT '{}'::jsonb, settings jsonb NOT NULL DEFAULT '{}'::jsonb);
   INSERT INTO ${shop}_live.shops VALUES('${shop}','{"id":"${shop}"}','{"coupon":0}');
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
   CREATE OR REPLACE FUNCTION ${shop}_live.catalog_is_operator() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $op$
    SELECT EXISTS(
     SELECT 1 FROM nas_business.members m JOIN nas_business.shop_roles r USING(workspace_id,uid)
     WHERE m.workspace_id=current_setting('${shop}_live.catalog_workspace',true)
       AND m.uid=current_setting('${shop}_live.catalog_uid',true)
       AND m.enabled AND r.shop_id='${shop}' AND r.role='operations'
    )
   $op$;
   CREATE OR REPLACE FUNCTION ${shop}_live.withdraw_publication(config_id text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $w$
    UPDATE ${shop}_live.publications SET published=false WHERE configuration_id=config_id
   $w$;
   CREATE OR REPLACE FUNCTION ${shop}_live.catalog_can_write(owner text, is_shared boolean, kind text) RETURNS boolean LANGUAGE sql STABLE AS $cw$ SELECT true $cw$;
   GRANT EXECUTE ON FUNCTION ${shop}_live.catalog_is_operator(),${shop}_live.withdraw_publication(text) TO ${role};
   GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ${shop}_live TO ${role};

   INSERT INTO ${shop}_live.sources(source_id,owner_shop,shared,goodsid,name,attrs,version) VALUES
    ('src-cpu-old','${shop}',false,'10001','酷睿 i5-14400F','{}',1),
    ('src-cpu-new','${shop}',false,'10002','酷睿 i7-14700F','{}',1),
    ('src-ram-old','${shop}',false,'20001','金士顿 16G','{}',1),
    ('src-ram-new','${shop}',false,'20002','海盗船 32G','{}',1),
    ('src-ssd-add','${shop}',false,'30001','致态 1TB','{}',1);
   INSERT INTO ${shop}_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version) VALUES
    ('10001','shared',true,900,950,'{}',1),
    ('10002','shared',true,1900,2000,'{}',1),
    ('20001','shared',true,220,240,'{}',1),
    ('20002','shared',true,480,520,'{}',1),
    ('30001','shared',true,380,410,'{}',1);
   INSERT INTO ${shop}_live.products VALUES('${shop}','prod-1');
   INSERT INTO ${shop}_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design,version)
   VALUES('cfg-1','${shop}','prod-1','配置1','9001','8001',1,499900,
    '{"product":"爆款主机链接"}'::jsonb,
    '{"theme":"dark","modules":[{"id":"heavy","blob":"HUGE_DESIGN_PAYLOAD_DO_NOT_LOG"}]}'::jsonb,
    1);
   INSERT INTO ${shop}_live.parts VALUES
    ('cfg-1','display',1,'d-cpu','CPU','10001','酷睿 i5-14400F',1,'src-cpu-old','{"posterVisible":true,"displayName":"英特尔 i5-14400F"}'),
    ('cfg-1','display',2,'d-ram','内存','20001','金士顿 16G',1,'src-ram-old','{"posterVisible":true}'),
    ('cfg-1','actual',1,'a-cpu','CPU','10001','酷睿 i5-14400F',1,'src-cpu-old','{"erp":900,"tax":950}'),
    ('cfg-1','actual',2,'a-ram','内存','20001','金士顿 16G',2,'src-ram-old','{"erp":220,"tax":240}');
  `);
 }
 if(database==='diy_workbench')await db.exec(await migration('032-recycle-retention.sql'));
 return {db,cqUid,cqUnmappedUid,localUid};
}

function createRolePool(db,role,sqlLog=null){
 let pending=Promise.resolve();
 const under=work=>{
  const run=pending.then(work);
  pending=run.catch(()=>{});
  return run;
 };
 const runQuery=(sql,args)=>{
  if(sqlLog)sqlLog.push({sql,args});
  return db.query(sql,args);
 };
 return {
  query:(sql,args)=>under(async()=>{
   await db.exec('BEGIN; SET LOCAL ROLE '+role);
   try{
    const result=await runQuery(sql,args);
    await db.exec('COMMIT');
    return result;
   }catch(error){
    await db.exec('ROLLBACK');
    throw error;
   }
  }),
  connect:()=>new Promise((resolve,reject)=>under(()=>new Promise(release=>resolve({
   release,
   query:async(sql,args)=>{
    if(sql.startsWith('BEGIN')){
     await db.exec(sql);
     return db.exec('SET LOCAL ROLE '+role);
    }
    return runQuery(sql,args);
   },
  }))).catch(reject)),
 };
}

function makeDoc(shop,id,overrides={}){
 return {
  id,
  shopId:shop,
  productId:'prod-1',
  product:'爆款主机链接',
  name:'配置1',
  skuId:'9001',
  spu:'8001',
  workspaceOrder:1,
  price:4999,
  parts:[
   {lineId:'d-cpu',slot:'CPU',goodsId:'10001',name:'酷睿 i5-14400F',displayName:'英特尔 i5-14400F',posterVisible:true,qty:1,sourceId:'src-cpu-old'},
   {lineId:'d-ram',slot:'内存',goodsId:'20001',name:'金士顿 16G',posterVisible:true,qty:1,sourceId:'src-ram-old'},
  ],
  actualParts:[
   {lineId:'a-cpu',slot:'CPU',goodsId:'10001',name:'酷睿 i5-14400F',qty:1,sourceId:'src-cpu-old'},
   {lineId:'a-ram',slot:'内存',goodsId:'20001',name:'金士顿 16G',qty:2,sourceId:'src-ram-old'},
  ],
  addons:[],
  theme:'dark',
  modules:[{id:'heavy',blob:'HUGE_DESIGN_PAYLOAD_DO_NOT_LOG'}],
  ...overrides,
 };
}

test('analyzePartChanges / buildConfigurationChangeEntry 精准区分 has_actual_bom_change、排序/改名/展示变动与旧客户端兜底',()=>{
 const bom=analyzePartChanges(
  [
   {lineId:'l1',slot:'CPU',goodsId:'10001',name:'i5',qty:1},
   {lineId:'l2',slot:'内存',goodsId:'20001',name:'16G',qty:1},
   {lineId:'l3',slot:'电源',goodsId:'40001',name:'老电源',qty:1},
   {lineId:'l4',slot:'散热',goodsId:'50001',name:'风冷',qty:1},
  ],
  [
   {lineId:'l1',slot:'CPU',goodsId:'10002',name:'i7',qty:1},
   {lineId:'l2',slot:'内存',goodsId:'20001',name:'16G',qty:2},
   {lineId:'l5',slot:'散热',goodsId:'50002',name:'水冷',qty:1},
   {lineId:'l6',slot:'硬盘',goodsId:'30001',name:'1TB',qty:1},
  ],
  'actual'
 );
 assert.equal(bom.hasActualBomChange,true);
 assert.deepEqual(bom.kinds.sort(),['actual_add','actual_qty','actual_remove','actual_replace']);
 assert.deepEqual(bom.diff.map(d=>[d.type,d.slot,d.before_goodsid,d.after_goodsid,d.before_qty,d.after_qty]),[
  ['replaced','CPU','10001','10002',1,1],
  ['qty_changed','内存','20001','20001',1,2],
  ['removed','电源','40001',null,1,0],
  ['replaced','散热','50001','50002',1,1],
  ['added','硬盘',null,'30001',0,1],
 ]);

 // 实际配件纯改名 + 纯调序：has_actual_bom_change 必须为 false！
 const renameAndReorder=analyzePartChanges(
  [
   {lineId:'l1',slot:'CPU',goodsId:'10001',name:'老名字 i5',qty:1,position:1},
   {lineId:'l2',slot:'内存',goodsId:'20001',name:'16G',qty:2,position:2},
  ],
  [
   {lineId:'l2',slot:'内存',goodsId:'20001',name:'16G',qty:2,position:1},
   {lineId:'l1',slot:'CPU',goodsId:'10001',name:'新名字 i5',qty:1,position:2},
  ],
  'actual'
 );
 assert.equal(renameAndReorder.hasActualBomChange,false);
 assert.deepEqual(renameAndReorder.kinds.sort(),['actual_label','actual_reorder']);

 // specialComponent 变更属于实际 BOM 实质变化。
 const special=analyzePartChanges(
  [{lineId:'l1',slot:'其他',goodsId:'90001',name:'装机服务',qty:1,specialComponent:false}],
  [{lineId:'l1',slot:'其他',goodsId:'90001',name:'装机服务',qty:1,specialComponent:true}],
  'actual'
 );
 assert.equal(special.hasActualBomChange,true);
 assert.deepEqual(special.kinds,['actual_replace']);

 // 展示侧修改 displayName 与 posterVisible：仅触发 has_display_part_change，不触发 has_actual_bom_change。
 const displayOnly=buildConfigurationChangeEntry({
  configurationId:'cfg-1',action:'replace',changeSource:'text_override',beforeVersion:'1',afterVersion:'2',
  beforeActualParts:[{lineId:'a1',slot:'CPU',goodsId:'10001',name:'i5',qty:1}],
  afterActualParts:[{lineId:'a1',slot:'CPU',goodsId:'10001',name:'i5',qty:1}],
  beforeDisplayParts:[{lineId:'d1',slot:'CPU',goodsId:'10001',name:'i5',displayName:'旧展名',posterVisible:true,qty:1}],
  afterDisplayParts:[{lineId:'d1',slot:'CPU',goodsId:'10001',name:'i5',displayName:'新展名',posterVisible:false,qty:1}],
 });
 assert.equal(displayOnly.has_actual_bom_change,false);
 assert.equal(displayOnly.has_display_part_change,true);
 assert.deepEqual(displayOnly.change_kinds.sort(),['display_name','display_poster_visible']);

 // 纯改价 vs 元数据保存。
 const priceOnly=buildConfigurationChangeEntry({
  configurationId:'cfg-1',action:'replace',changeSource:'config_edit',beforeVersion:'1',afterVersion:'2',
  beforePriceCents:499900,afterPriceCents:519900,
 });
 assert.equal(priceOnly.has_actual_bom_change,false);
 assert.equal(priceOnly.has_display_part_change,false);
 assert.deepEqual(priceOnly.change_kinds,['price_only']);

 // 纯生命周期动作（archive/restore/purge/link_freeze/link_thaw/link_delete）严禁误标 has_actual_bom_change。
 for(const act of ['archive','restore','purge','link_freeze','link_thaw','link_delete']){
  const life=buildConfigurationChangeEntry({
   configurationId:'cfg-1',action:act,changeSource:act,beforeVersion:'1',afterVersion:'2',
   beforeActualParts:[{lineId:'a1',slot:'CPU',goodsId:'10001',name:'i5',qty:1}],
   afterActualParts:[],
   beforeDisplayParts:[{lineId:'d1',slot:'CPU',goodsId:'10001',name:'i5',qty:1}],
   afterDisplayParts:[],
  });
  assert.equal(life.has_actual_bom_change,false,`${act} 不应误标 has_actual_bom_change`);
  assert.equal(life.has_display_part_change,false,`${act} 不应误标 has_display_part_change`);
  assert.deepEqual(life.change_kinds,['lifecycle'],`${act} 应仅标 lifecycle`);
 }

 // 旧客户端未传 change_source 时：有 hold_sales_products.source 沿用之，无则按动作兜底。
 assert.deepEqual(resolveChangeSource({hold_sales_products:{source:'inventory_replace',batch_label:'库存检查批量换件'}},{actions:['replace']}),
  {changeSource:'inventory_replace',changeSourceLabel:'库存检查批量换件'});
 assert.deepEqual(resolveChangeSource({},{actions:['replace']}),
  {changeSource:'workspace_batch',changeSourceLabel:'批量修改配置'});
 assert.deepEqual(resolveChangeSource({},{action:'replace'}),
  {changeSource:'config_edit',changeSourceLabel:'单套配置编辑'});
 assert.deepEqual(resolveChangeSource({change_source:'draft_batch_save',change_source_label:'批量保存配置草稿'},{actions:['replace']}),
  {changeSource:'draft_batch_save',changeSourceLabel:'批量保存配置草稿'});
});

test('044 迁移双库幂等安装（diy_workbench 三店 + diy_workbench_trial 单店）、每店目录与最小权限',async t=>{
 const sql044=await migration('044-actor-directory-and-config-change-log.sql');
 assert.ok(!sql044.includes('\r'),'044 迁移文件必须使用 LF 换行');

 const wrong=new PGlite();
 t.after(()=>wrong.close());
 await assert.rejects(()=>wrong.exec(sql044),/只允许工作台正式库或试验库/);

 // 1) 正式三店库 diy_workbench：重复安装两次验证幂等性。
 const {db,localUid}=await buildWorkbenchFixture({database:'diy_workbench',shops:['intel','gigabyte','jonsbo']});
 t.after(()=>db.close());
 await db.exec(sql044);
 await db.exec(sql044);

 // 严禁再创建跨店共享的 nas_business.actor_directory。
 const {rows:[sharedCheck]}=await db.query(`SELECT to_regclass('nas_business.actor_directory') AS rel`);
 assert.equal(sharedCheck.rel,null,'不应存在跨店共享 nas_business.actor_directory');

 for(const shop of ['intel','gigabyte','jonsbo']){
  const ns=`${shop}_live`,role=`diy_api_${shop}_production`;
  const {rows:indexes}=await db.query(
   `SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename='configuration_change_logs' ORDER BY indexname`,
   [ns]
  );
  // PK + 2 UNIQUE 约束 + 7 业务索引 = 10
  assert.equal(indexes.length,10,`${shop} 应包含主键、2 个唯一约束及 7 个业务索引`);
  const partialIdx=indexes.find(i=>i.indexname===`${ns}_cfg_change_logs_actual_bom`);
  assert.ok(partialIdx&&partialIdx.indexdef.includes('WHERE has_actual_bom_change'),`${shop} 部分索引应建在 WHERE has_actual_bom_change`);

  const {rows:[priv]}=await db.query(
   `SELECT has_table_privilege($1,$2,'DELETE') AS can_del,
           has_table_privilege($1,$3,'UPDATE') AS can_upd_dir,
           has_function_privilege($1,$4,'EXECUTE') AS can_record,
           has_function_privilege($1,$5,'EXECUTE') AS can_query,
           has_function_privilege($1,$6,'EXECUTE') AS can_wm,
           has_function_privilege($1,$7,'EXECUTE') AS can_purge`,
   [
    role,
    `${ns}.configuration_change_logs`,
    `${ns}.actor_directory`,
    `${ns}.record_configuration_changes(text,text,text,uuid,uuid,jsonb)`,
    `${ns}.query_configuration_changes(text,text,timestamptz,timestamptz,bigint,text,text,text,boolean,text,integer)`,
    `${ns}.configuration_change_watermark(text,timestamptz)`,
    `${ns}.purge_expired_configuration_changes(text,integer,integer,timestamptz)`,
   ]
  );
  assert.deepEqual(priv,{can_del:false,can_upd_dir:false,can_record:true,can_query:true,can_wm:true,can_purge:true});

  const {rows:backfilled}=await db.query(
   `SELECT actor_uid,provider,display_name,username FROM ${ns}.list_actor_directory('workbench-main',NULL)`
  );
  assert.deepEqual(backfilled,[{actor_uid:localUid,provider:'local',display_name:'张三（本地）',username:'zhangsan'}]);
 }

 // 2) 试验库 diy_workbench_trial（单店 intel_live + diy_api_operations）：重复安装两次。
 const trial=await buildWorkbenchFixture({database:'diy_workbench_trial',shops:['intel']});
 t.after(()=>trial.db.close());
 await trial.db.exec(sql044);
 await trial.db.exec(sql044);
 const {rows:[trialPriv]}=await trial.db.query(
  `SELECT has_function_privilege('diy_api_operations','intel_live.record_configuration_changes(text,text,text,uuid,uuid,jsonb)','EXECUTE') AS ok`
 );
 assert.equal(trialPriv.ok,true);
});

test('每店独立 actor_directory 隔离、/api/v1/me 零写库副作用与写事务随带 upsert',async t=>{
 const {db,cqUid,localUid}=await buildWorkbenchFixture();
 t.after(()=>db.close());
 await db.exec(await migration('044-actor-directory-and-config-change-log.sql'));

 const sqlLog=[];
 const intelPool=scopedDatabase(createRolePool(db,'diy_api_intel_production',sqlLog),'intel',{groupAccess:true});
 const gigaPool=scopedDatabase(createRolePool(db,'diy_api_gigabyte_production'),'gigabyte',{groupAccess:true});
 const intelStore=new LiveStore(intelPool,{shopId:'intel',writable:true,workspaceWritable:true});
 const gigaStore=new LiveStore(gigaPool,{shopId:'gigabyte',writable:true,workspaceWritable:true});

 // 1) GET /api/v1/me 必须保持 100% 纯只读，绝不执行 upsert_actor_directory 写库。
 const srv=serve({
  shopStores:new Map([['intel',intelStore]]),
  authenticate:async()=>({uid:cqUid,workspaceId:'workbench-main',name:'王小明'}),
 });
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>srv.close(r)));

 const res=await fetch('http://127.0.0.1:'+srv.address().port+'/api/v1/me');
 assert.equal(res.status,200);
 assert.equal(sqlLog.filter(q=>q.sql.includes('upsert_actor_directory')).length,0,'/api/v1/me 严禁产生任何写库副作用');
 assert.deepEqual(await intelStore.listActorDirectory('workbench-main',[cqUid]),[]);

 // 2) 在 intel 同步 CQ360 姓名：仅写入 intel_live.actor_directory，不串入 gigabyte_live。
 await intelStore.syncActorDirectory({workspaceId:'workbench-main',uid:cqUid,name:'王小明'});
 const [row1]=await intelStore.listActorDirectory('workbench-main',[cqUid]);
 assert.equal(row1.actor_uid,cqUid);
 assert.equal(row1.provider,'cq360');
 assert.equal(row1.external_subject,'11111111-1111-4111-8111-111111111111');
 assert.equal(row1.display_name,'王小明');
 assert.deepEqual(await gigaStore.listActorDirectory('workbench-main',[cqUid]),[],'各店 actor_directory 必须独立隔离');

 // 姓名未变化时跳过堆写，不修改 updated_at。
 const firstUpdatedAt=row1.updated_at.getTime();
 await new Promise(r=>setTimeout(r,20));
 await intelStore.syncActorDirectory({workspaceId:'workbench-main',uid:cqUid,name:'王小明'});
 const [row2]=await intelStore.listActorDirectory('workbench-main',[cqUid]);
 assert.equal(row2.updated_at.getTime(),firstUpdatedAt);

 // 姓名变更时更新映射，且同时支持本地账号与系统主体回查。
 await intelStore.syncActorDirectory({workspaceId:'workbench-main',uid:cqUid,name:'王大明'});
 const all=await intelStore.listActorDirectory('workbench-main',[cqUid,localUid,'system:retention']);
 assert.deepEqual(
  all.map(r=>[r.actor_uid,r.provider,r.display_name]),
  [
   [cqUid,'cq360','王大明'],
   [localUid,'local','张三（本地）'],
   ['system:retention','system','系统定时清理'],
  ]
 );
});

test('配置保存同事务记录实际/展示差异、actor_name_at_save 不被覆盖、回滚零空洞、重放幂等与水位线',async t=>{
 const {db,cqUid,cqUnmappedUid}=await buildWorkbenchFixture();
 t.after(()=>db.close());
 await db.exec(await migration('044-actor-directory-and-config-change-log.sql'));

 let rejectCommit=false;
 const intelPool=scopedDatabase(createRolePool(db,'diy_api_intel_production'),'intel',{groupAccess:true});
 const gigaPool=scopedDatabase(createRolePool(db,'diy_api_gigabyte_production'),'gigabyte',{groupAccess:true});
 const intelStore=new LiveStore(intelPool,{
  shopId:'intel',writable:true,workspaceWritable:true,
  beforeCommit:async()=>{if(rejectCommit)throw Object.assign(Error('FORBIDDEN'),{status:403});},
 });
 const gigaStore=new LiveStore(gigaPool,{shopId:'gigabyte',writable:true,workspaceWritable:true});
 const cqMember={workspaceId:'workbench-main',uid:cqUid,name:'李审核'};
 const unmappedMember={workspaceId:'workbench-main',uid:cqUnmappedUid,name:''};
 const deps={sources:{'src-cpu-old':'1','src-cpu-new':'1','src-ram-old':'1','src-ram-new':'1','src-ssd-add':'1'},
  costs:{'10001':'1','10002':'1','20001':'1','20002':'1','30001':'1'}};

 // 1) 未映射姓名操作人保存：actor_name_at_save 必须为 null（绝不伪造），actor_name_source='unmapped'。
 const opUnmapped=randomUUID();
 const docV2=makeDoc('intel','cfg-1',{
  parts:[
   {lineId:'d-cpu',slot:'CPU',goodsId:'10002',name:'酷睿 i7-14700F',displayName:'英特尔 i7-14700F',posterVisible:false,qty:1,sourceId:'src-cpu-new'},
   {lineId:'d-ram',slot:'内存',goodsId:'20001',name:'金士顿 16G',posterVisible:true,qty:2,sourceId:'src-ram-old'},
   {lineId:'d-ssd',slot:'硬盘',goodsId:'30001',name:'致态 1TB',posterVisible:true,qty:1,sourceId:'src-ssd-add'},
  ],
  actualParts:[
   {lineId:'a-cpu',slot:'CPU',goodsId:'10002',name:'酷睿 i7-14700F',qty:1,sourceId:'src-cpu-new'},
   {lineId:'a-ram',slot:'内存',goodsId:'20002',name:'海盗船 32G',qty:1,sourceId:'src-ram-new'},
  ],
 });
 const body1={operation_id:opUnmapped,expected_version:'1',document:docV2,dependencies:deps,change_source:'config_edit',change_source_label:'单套配置编辑'};
 const r1=await intelStore.save(unmappedMember,'intel','cfg-1','replace',body1,randomUUID());
 assert.equal(r1.version,'2');

 // 相同 operation_id 重放：返回相同回执，绝不重复写日志、绝不推进 event_seq。
 const r1Replay=await intelStore.save(unmappedMember,'intel','cfg-1','replace',body1,randomUUID());
 assert.deepEqual(r1Replay,r1);

 const [log1]=await intelStore.queryConfigurationChanges('workbench-main',{order:'asc'});
 assert.equal(log1.event_seq,'1');
 assert.equal(log1.event_id,'intel:0000000000000001');
 assert.equal(log1.operation_id,opUnmapped);
 assert.equal(log1.configuration_id,'cfg-1');
 assert.equal(log1.shop_id,'intel');
 assert.equal(log1.product_id,'prod-1');
 assert.equal(log1.spu,'8001');
 assert.equal(log1.sku,'9001');
 assert.equal(log1.before_version,'1');
 assert.equal(log1.after_version,'2');
 assert.equal(log1.source,'config_edit');
 assert.equal(log1.source_label,'单套配置编辑');
 assert.equal(log1.actor_uid,cqUnmappedUid);
 assert.equal(log1.actor_name_at_save,null);
 assert.equal(log1.current_actor_name,null);
 assert.equal(log1.actor_name_source,'unmapped');
 assert.equal(log1.has_actual_bom_change,true);
 assert.equal(log1.has_display_part_change,true);
 assert.deepEqual([...log1.change_kinds].sort(),['actual_replace','display_add','display_qty','display_replace']);
 assert.ok(log1.saved_at instanceof Date);
 assert.ok(!JSON.stringify(log1).includes('HUGE_DESIGN_PAYLOAD_DO_NOT_LOG'),'变更日志严禁包含 design 排版数据');
 assert.deepEqual(log1.actual_parts_before.map(p=>[p.goodsid,p.qty]),[['10001',1],['20001',2]]);
 assert.deepEqual(log1.actual_parts_after.map(p=>[p.goodsid,p.qty]),[['10002',1],['20002',1]]);
 assert.deepEqual(log1.actual_parts_diff.map(d=>[d.type,d.before_goodsid,d.after_goodsid,d.before_qty,d.after_qty]),[
  ['replaced','10001','10002',1,1],
  ['replaced','20001','20002',2,1],
 ]);
 assert.deepEqual(log1.display_parts_diff.map(d=>[d.type,d.before_goodsid,d.after_goodsid,d.before_qty,d.after_qty]),[
  ['replaced','10001','10002',1,1],
  ['qty_changed','20001','20001',1,2],
  ['added',null,'30001',0,1],
 ]);

 // 事后该未映射账号同步到姓名目录：历史行 actor_name_at_save 仍保持 null，但 current_actor_name 与 actor_name_source 清晰回填。
 await intelStore.syncActorDirectory({workspaceId:'workbench-main',uid:cqUnmappedUid,name:'后来补录名'});
 const [log1Backfilled]=await intelStore.queryConfigurationChanges('workbench-main',{order:'asc'});
 assert.equal(log1Backfilled.actor_name_at_save,null,'保存瞬间姓名绝不可被事后目录覆盖');
 assert.equal(log1Backfilled.current_actor_name,'后来补录名');
 assert.equal(log1Backfilled.actor_name_source,'directory_backfill');

 // 2) 事务回滚：beforeCommit 拒绝时，变更日志、last_event_seq 与本次新姓名同步回滚，绝不产生序号空洞。
 rejectCommit=true;
 await assert.rejects(
  intelStore.save({workspaceId:'workbench-main',uid:cqUid,name:'回滚不应落盘的名字'},'intel','cfg-1','replace',
   {operation_id:randomUUID(),expected_version:'2',document:{...docV2,price:5199},dependencies:deps},randomUUID()),
  {status:403}
 );
 rejectCommit=false;
 assert.equal((await intelStore.queryConfigurationChanges('workbench-main')).length,1);
 assert.deepEqual(await intelStore.listActorDirectory('workbench-main',[cqUid]),[]);
 assert.equal((await intelStore.configurationChangeWatermark()).latest_event_seq,'1');

 // 3) 纯改价保存（带已核验姓名）：event_seq 紧接为 2（无空洞），change_kinds=['price_only']，不计入 has_actual_bom_change。
 const opPrice=randomUUID();
 await intelStore.save(cqMember,'intel','cfg-1','replace',
  {operation_id:opPrice,expected_version:'2',document:{...docV2,price:5299},dependencies:deps},randomUUID());
 // 4) 仅改展示名称/海报显隐 + 实际配件纯调序（无 BOM 变化）：has_actual_bom_change=false，has_display_part_change=true。
 const docV4=makeDoc('intel','cfg-1',{
  price:5299,
  parts:[
   {lineId:'d-cpu',slot:'CPU',goodsId:'10002',name:'酷睿 i7-14700F',displayName:'i7 展示改名',posterVisible:true,qty:1,sourceId:'src-cpu-new'},
   {lineId:'d-ram',slot:'内存',goodsId:'20001',name:'金士顿 16G',posterVisible:true,qty:2,sourceId:'src-ram-old'},
   {lineId:'d-ssd',slot:'硬盘',goodsId:'30001',name:'致态 1TB',posterVisible:true,qty:1,sourceId:'src-ssd-add'},
  ],
  actualParts:[
   {lineId:'a-ram',slot:'内存',goodsId:'20002',name:'海盗船 32G',qty:1,sourceId:'src-ram-new'},
   {lineId:'a-cpu',slot:'CPU',goodsId:'10002',name:'酷睿 i7-14700F',qty:1,sourceId:'src-cpu-new'},
  ],
 });
 await intelStore.save(cqMember,'intel','cfg-1','replace',
  {operation_id:randomUUID(),expected_version:'3',document:docV4,dependencies:deps,change_source:'text_override'},randomUUID());

 // 账号事后改名：已记录保存瞬间姓名保持原值，current_actor_name 反映新名。
 await intelStore.syncActorDirectory({workspaceId:'workbench-main',uid:cqUid,name:'李终审'});
 const after3=await intelStore.queryConfigurationChanges('workbench-main',{order:'asc'});
 assert.equal(after3.length,3);
 assert.deepEqual(after3.map(r=>r.event_seq),['1','2','3']);
 assert.equal(after3[1].actor_name_at_save,'李审核');
 assert.equal(after3[1].current_actor_name,'李终审');
 assert.equal(after3[1].actor_name_source,'recorded_at_save');
 assert.deepEqual(after3[1].change_kinds,['price_only']);
 assert.equal(after3[1].has_actual_bom_change,false);
 assert.deepEqual(after3[1].actual_parts_before,[]);

 assert.equal(after3[2].has_actual_bom_change,false,'实际配件纯调序不应置 has_actual_bom_change=true');
 assert.equal(after3[2].has_display_part_change,true);
 assert.deepEqual([...after3[2].change_kinds].sort(),['actual_reorder','display_name','display_poster_visible']);

 const onlyBom=await intelStore.queryConfigurationChanges('workbench-main',{onlyActualBomChanges:true});
 assert.equal(onlyBom.length,1);
 assert.equal(onlyBom[0].event_seq,'1');

 // 5) 批量保存（库存检查直接替换 + 旧客户端省略来源字段的归档/恢复/彻底删除），验证跨店隔离与水位线。
 const opInv=randomUUID();
 const invBody={
  operation_id:opInv,
  change_source:'inventory_replace',
  change_source_label:'库存检查批量换件',
  changes:[{
   id:'cfg-1',action:'replace',expected_version:'4',dependencies:deps,
   document:{...docV4,actualParts:[{lineId:'a-cpu',slot:'CPU',goodsId:'10001',name:'酷睿 i5-14400F',qty:1,sourceId:'src-cpu-old'}]},
  }],
 };
 const invRes=await intelStore.workspaceBatch(cqMember,'intel',invBody,randomUUID());
 assert.equal(invRes.changes[0].version,'5');
 assert.deepEqual(await intelStore.workspaceBatch(cqMember,'intel',invBody,randomUUID()),invRes);

 await intelStore.workspaceBatch(cqMember,'intel',{operation_id:randomUUID(),changes:[{id:'cfg-1',action:'archive',expected_version:'5'}]},randomUUID());
 await intelStore.workspaceBatch(cqMember,'intel',{operation_id:randomUUID(),changes:[{id:'cfg-1',action:'restore',expected_version:'6'}]},randomUUID());
 await intelStore.workspaceBatch(cqMember,'intel',{operation_id:randomUUID(),changes:[{id:'cfg-1',action:'archive',expected_version:'7'}]},randomUUID());
 await intelStore.workspaceBatch(cqMember,'intel',{operation_id:randomUUID(),changes:[{id:'cfg-1',action:'purge',expected_version:'8'}]},randomUUID());

 const finalIntelLogs=await intelStore.queryConfigurationChanges('workbench-main',{order:'asc'});
 assert.deepEqual(
  finalIntelLogs.map(r=>[r.event_seq,r.action,r.source,r.before_version,r.after_version,r.has_actual_bom_change,r.change_kinds]),
  [
   ['1','replace','config_edit','1','2',true,['actual_replace','display_replace','display_qty','display_add']],
   ['2','replace','config_edit','2','3',false,['price_only']],
   ['3','replace','text_override','3','4',false,['actual_reorder','display_name','display_poster_visible']],
   ['4','replace','inventory_replace','4','5',true,['actual_replace','actual_remove']],
   ['5','archive','batch_archive','5','6',false,['lifecycle']],
   ['6','restore','batch_restore','6','7',false,['lifecycle']],
   ['7','archive','batch_archive','7','8',false,['lifecycle']],
   ['8','purge','batch_purge','8','9',false,['lifecycle']],
  ]
 );
 // onlyActualBomChanges=true 严禁返回纯归档/恢复/彻底删除事件！
 const bomOnlyFinal=await intelStore.queryConfigurationChanges('workbench-main',{onlyActualBomChanges:true,order:'asc'});
 assert.deepEqual(bomOnlyFinal.map(r=>[r.event_seq,r.action]),[['1','replace'],['4','replace']]);
 // 支持 afterEventSeq 增量游标分页。
 const after4=await intelStore.queryConfigurationChanges('workbench-main',{afterEventSeq:'4',order:'asc'});
 assert.deepEqual(after4.map(r=>r.event_seq),['5','6','7','8']);

 const wm=await intelStore.configurationChangeWatermark();
 assert.equal(wm.shop_id,'intel');
 assert.equal(wm.latest_event_seq,'8');
 assert.equal(wm.latest_event_id,'intel:0000000000000008');
 assert.equal(wm.earliest_retained_seq,'1');
 assert.equal(wm.purged_through_seq,'0');

 // 技嘉店完全独立，互不串读。
 assert.equal((await gigaStore.queryConfigurationChanges('workbench-main')).length,0);
 await gigaStore.save(cqMember,'gigabyte','cfg-1','replace',
  {operation_id:randomUUID(),expected_version:'1',document:makeDoc('gigabyte','cfg-1',{price:5099}),dependencies:deps},randomUUID());
 assert.equal((await gigaStore.queryConfigurationChanges('workbench-main')).length,1);
});

test('大批量保存（50 套配置）仅执行 1 次配件批量预取、1 次单条批量写日志且零 configuration_documents 查询',async t=>{
 const {db,cqUid}=await buildWorkbenchFixture();
 t.after(()=>db.close());
 await db.exec(await migration('044-actor-directory-and-config-change-log.sql'));

 const count=50;
 const deps={sources:{'src-cpu-old':'1','src-cpu-new':'1'},costs:{'10001':'1','10002':'1'}};
 const changes=[];
 for(let i=1;i<=count;i++){
  const id=`batch-cfg-${String(i).padStart(3,'0')}`;
  await db.query(
   `INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,sku,spu,workspace_order,workbench_price_cents,fields,design,version)
    VALUES($1,'intel','prod-1',$2,'','8001',$3,499900,'{"product":"批量链接"}'::jsonb,'{"modules":[{"blob":"HUGE"}]}'::jsonb,1)`,
   [id,`配置${i}`,i+10]
  );
  await db.query(
   `INSERT INTO intel_live.parts VALUES
    ($1,'display',1,'d1','CPU','10001','酷睿 i5-14400F',1,'src-cpu-old','{}'),
    ($1,'actual',1,'a1','CPU','10001','酷睿 i5-14400F',1,'src-cpu-old','{}')`,
   [id]
  );
  changes.push({
   id,action:'replace',expected_version:'1',dependencies:deps,
   document:makeDoc('intel',id,{
    name:`配置${i}`,skuId:'',workspaceOrder:i+10,
    parts:[{lineId:'d1',slot:'CPU',goodsId:'10002',name:'酷睿 i7-14700F',qty:1,sourceId:'src-cpu-new'}],
    actualParts:[{lineId:'a1',slot:'CPU',goodsId:'10002',name:'酷睿 i7-14700F',qty:1,sourceId:'src-cpu-new'}],
   }),
  });
 }

 const sqlLog=[];
 const intelPool=scopedDatabase(createRolePool(db,'diy_api_intel_production',sqlLog),'intel',{groupAccess:true});
 const store=new LiveStore(intelPool,{shopId:'intel',writable:true,workspaceWritable:true});
 const res=await store.workspaceBatch(
  {workspaceId:'workbench-main',uid:cqUid,name:'批量操作员'},
  'intel',
  {operation_id:randomUUID(),change_source:'global_batch',change_source_label:'全局批量改配件',changes},
  randomUUID()
 );
 assert.equal(res.changes.length,count);

 const partReads=sqlLog.filter(q=>q.sql.includes('FROM intel_live.parts')&&q.sql.includes('SELECT'));
 const logWrites=sqlLog.filter(q=>q.sql.includes('SELECT intel_live.record_configuration_changes('));
 const heavyViews=sqlLog.filter(q=>q.sql.includes('configuration_documents'));
 assert.equal(partReads.length,1,'50 套批量保存必须只执行 1 次配件批量预取');
 assert.equal(logWrites.length,1,'50 套批量保存必须只执行 1 次单条 SQL 批量写变更日志');
 assert.equal(heavyViews.length,0,'批量保存严禁查询 configuration_documents 重型视图');

 const savedLogs=await store.queryConfigurationChanges('workbench-main',{order:'asc',limit:100});
 assert.equal(savedLogs.length,count);
 assert.ok(savedLogs.every(r=>r.source==='global_batch'&&r.actor_name_at_save==='批量操作员'&&r.has_actual_bom_change&&r.has_display_part_change));
});

test('30 天保留严格按 event_seq 连续前缀推进（遇未过期序号即停，防止时钟回拨撕出空洞）与水位线验证',async t=>{
 const {db,cqUid}=await buildWorkbenchFixture();
 t.after(()=>db.close());
 await db.exec(await migration('044-actor-directory-and-config-change-log.sql'));

 const baseNow='2026-12-27T10:00:00Z';
 const samples=[
  [1,'expired-1','2026-11-20T00:00:00Z'], // 37 天前 -> 清理
  [2,'expired-2','2026-11-25T12:00:00Z'], // 32 天前 -> 清理
  [3,'expired-3','2026-11-27T09:59:59Z'], // 30 天 + 1 秒前 -> 清理
  [4,'boundary-exact','2026-11-27T10:00:00Z'], // 恰好满 30 天 -> 首条未过期，连续前缀清理必须止步于此！
  [5,'clock-skew-older','2026-11-26T00:00:00Z'], // 模拟时钟回拨产生的晚序早时间 -> 严禁跳删撕出空洞，必须保留！
  [6,'fresh-1','2026-12-27T09:00:00Z'], // 1 小时前 -> 保留
 ];
 for(const [seq,cfgId,ts] of samples){
  await db.query(
   `INSERT INTO intel_live.configuration_change_logs(
     event_seq,event_id,workspace_id,shop_id,operation_id,position,request_id,configuration_id,
     action,source,actor_uid,actor_name_at_save,before_version,after_version,saved_at,created_at
    ) VALUES($1,$2,'workbench-main','intel',$3,1,$4,$5,'replace','config_edit',$6,'清理测试',1,2,$7::timestamptz,$7::timestamptz)`,
   [seq,`intel:${String(seq).padStart(16,'0')}`,randomUUID(),randomUUID(),cfgId,cqUid,ts]
  );
 }
 await db.query(`UPDATE intel_live.configuration_change_stream_state SET last_event_seq=6 WHERE shop_id='intel'`);

 const intelPool=scopedDatabase(createRolePool(db,'diy_api_intel_production'),'intel',{groupAccess:true});
 const store=new LiveStore(intelPool,{shopId:'intel',writable:true,workspaceWritable:true});

 // 限批 batchLimit=2, maxBatches=1：首次删连续前缀 seq 1,2，报告 has_more=true，水位推进到 2。
 const firstPass=await store.purgeExpiredConfigurationChanges('workbench-main',{days:30,batchLimit:2,maxBatches:1,now:baseNow});
 assert.equal(firstPass.purged_changes,2);
 assert.equal(firstPass.has_more,true);
 assert.equal(firstPass.purged_through_seq,'2');

 // 第二轮：删掉剩余连续前缀 seq 3，遇 seq 4 未过期即停，报告 has_more=false，水位推进到 3。
 const secondPass=await store.purgeExpiredConfigurationChanges('workbench-main',{days:30,batchLimit:2,maxBatches:5,now:baseNow});
 assert.equal(secondPass.purged_changes,1);
 assert.equal(secondPass.has_more,false);
 assert.equal(secondPass.purged_through_seq,'3');

 // 验证 seq 4,5,6 连续保留（无空洞），且水位线准确。
 const remaining=await store.queryConfigurationChanges('workbench-main',{order:'asc'});
 assert.deepEqual(remaining.map(r=>[r.event_seq,r.configuration_id]),[
  ['4','boundary-exact'],
  ['5','clock-skew-older'],
  ['6','fresh-1'],
 ]);
 const wm=await store.configurationChangeWatermark({now:baseNow});
 assert.equal(wm.latest_event_seq,'6');
 assert.equal(wm.purged_through_seq,'3');
 assert.equal(wm.earliest_retained_seq,'4');
 assert.equal(wm.retention_days,30);
});
