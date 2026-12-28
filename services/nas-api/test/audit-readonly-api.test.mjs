// 阶段二按店权限只读审计接口（/api/v1/operations/audit/*）全量单元与契约测试：
// 覆盖 401/403/400/405/410 门禁与游标校验、三店到手价真实样本零偏差验算、
// 水位指纹（globalTax 金额改动/删行/非最大版本/033 原地改 JSONB）、双利润全边界与桌面回退、
// 库存并列瓶颈与 >12 全量缺货不截 Top-N、以及零 configuration_documents 查询。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {Fault} from '../src/config.mjs';
import {LiveStore} from '../src/live-store.mjs';
import {serve} from '../src/http.mjs';
import {scopedDatabase} from '../src/shop-scope.mjs';
import {totals as desktopTotals} from '../../../apps/desktop/public/workbench/core.js';
import {pricing as desktopPricing} from '../../../apps/desktop/public/workbench/pricing.js';

const migration=name=>readFile(new URL('../sql/'+name,import.meta.url),'utf8');

async function buildAuditFixture(){
 const root=new PGlite();
 await root.exec('CREATE DATABASE diy_workbench');
 const db=new PGlite({loadDataDir:await root.dumpDataDir(),database:'diy_workbench'});
 await root.close();

 const opIntel='cq360:11111111-1111-4111-8111-111111111111';
 const opGigaOnly='cq360:22222222-2222-4222-8222-222222222222';
 const viewerIntel='cq360:33333333-3333-4333-8333-333333333333';

 await db.exec(`
  CREATE ROLE diy_api_intel_production;
  CREATE ROLE diy_api_gigabyte_production;
  CREATE ROLE diy_api_jonsbo_production;
  CREATE SCHEMA nas_business;
  CREATE TABLE nas_business.members(workspace_id text NOT NULL, uid text NOT NULL, enabled boolean NOT NULL DEFAULT true, PRIMARY KEY(workspace_id, uid));
  CREATE TABLE nas_business.shop_roles(workspace_id text NOT NULL, uid text NOT NULL, shop_id text NOT NULL, role text NOT NULL, PRIMARY KEY(workspace_id, uid, shop_id));
  INSERT INTO nas_business.members VALUES
   ('workbench-main','${opIntel}',true),
   ('workbench-main','${opGigaOnly}',true),
   ('workbench-main','${viewerIntel}',true);
  INSERT INTO nas_business.shop_roles VALUES
   ('workbench-main','${opIntel}','intel','operations'),
   ('workbench-main','${opIntel}','gigabyte','operations'),
   ('workbench-main','${opIntel}','jonsbo','operations'),
   ('workbench-main','${opGigaOnly}','gigabyte','operations'),
   ('workbench-main','${viewerIntel}','intel','viewer');
 `);

 for(const shop of ['intel','gigabyte','jonsbo']){
  const role=`diy_api_${shop}_production`;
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
   GRANT EXECUTE ON FUNCTION ${shop}_live.catalog_is_operator(),${shop}_live.withdraw_publication(text) TO ${role};
   GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ${shop}_live TO ${role};
  `);
 }

 await db.exec(await migration('044-actor-directory-and-config-change-log.sql'));

 const sqlLog=[];
 const createRolePool=(role)=>{
  let pending=Promise.resolve();
  const under=work=>{const run=pending.then(work);pending=run.catch(()=>{});return run;};
  return {
   query:(sql,args)=>under(async()=>{
    sqlLog.push(sql);
    await db.exec('BEGIN; SET LOCAL ROLE '+role);
    try{const r=await db.query(sql,args);await db.exec('COMMIT');return r;}
    catch(e){await db.exec('ROLLBACK');throw e;}
   }),
   connect:()=>new Promise((resolve,reject)=>under(()=>new Promise(release=>resolve({
    release,
    query:async(sql,args)=>{
     if(sql.startsWith('BEGIN')){await db.exec(sql);return db.exec('SET LOCAL ROLE '+role);}
     sqlLog.push(sql);
     return db.query(sql,args);
    },
   }))).catch(reject)),
  };
 };

 const stores=new Map(['intel','gigabyte','jonsbo'].map(shop=>[
  shop,
  new LiveStore(scopedDatabase(createRolePool(`diy_api_${shop}_production`),shop,{groupAccess:true}),{
   shopId:shop,writable:true,workspaceWritable:true,
  }),
 ]));

 const tokenMap=new Map([
  ['op-all',{uid:opIntel,workspaceId:'workbench-main',name:'全店运营员'}],
  ['op-giga',{uid:opGigaOnly,workspaceId:'workbench-main',name:'技嘉运营员'}],
  ['viewer-intel',{uid:viewerIntel,workspaceId:'workbench-main',name:'只读访客'}],
 ]);
 const server=serve({
  shopStores:stores,
  authenticate:async header=>{
   const token=header?.startsWith('Bearer ')?header.slice(7):'';
   const member=tokenMap.get(token);
   if(!member)throw new Fault('UNAUTHENTICATED',401);
   return member;
  },
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 const req=async(path,token='op-all',method='GET')=>{
  const headers=token?{authorization:'Bearer '+token}:{};
  const res=await fetch(origin+path,{method,headers});
  return {status:res.status,json:await res.json()};
 };
 return {db,stores,server,req,sqlLog,opIntel,opGigaOnly,viewerIntel};
}

test('权限矩阵（401/403/400/405）与不透明游标防篡改/防跨店/防改过滤条件',async t=>{
 const {db,server,req}=await buildAuditFixture();
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});

 const endpoints=[
  '/api/v1/operations/audit/actors?shop_id=intel',
  '/api/v1/operations/audit/configurations/snapshot?shop_id=intel',
  '/api/v1/operations/audit/configurations/by-ids?shop_id=intel&ids=cfg-1',
  '/api/v1/operations/audit/configuration-changes?shop_id=intel',
  '/api/v1/operations/audit/effective-costs?shop_id=intel',
  '/api/v1/operations/audit/profit-alerts?shop_id=intel',
  '/api/v1/operations/audit/inventory-capacity?shop_id=intel',
 ];

 for(const ep of endpoints){
  // 1) 未登录 401
  const r401=await req(ep,null);
  assert.equal(r401.status,401,`${ep} 未登录应 401`);
  assert.equal(r401.json.error,'UNAUTHENTICATED');

  // 2) viewer 只读角色一律 403
  const rViewer=await req(ep,'viewer-intel');
  assert.equal(rViewer.status,403,`${ep} viewer 应 403`);
  assert.equal(rViewer.json.error,'FORBIDDEN');

  // 3) 跨店仅有 gigabyte 运营权限访问 intel -> 403
  const rCross=await req(ep,'op-giga');
  assert.equal(rCross.status,403,`${ep} 跨店应 403`);
  assert.equal(rCross.json.error,'FORBIDDEN');

  // 4) 非 GET -> 405
  for(const m of ['POST','PUT','DELETE','PATCH']){
   const r405=await req(ep,'op-all',m);
   assert.equal(r405.status,405,`${ep} ${m} 应 405`);
   assert.equal(r405.json.error,'METHOD_NOT_ALLOWED');
  }
 }

 // 5) shop_id 缺失 / 多值 / 非法 -> 400 VALIDATION_FAILED
 assert.equal((await req('/api/v1/operations/audit/actors')).status,400);
 assert.equal((await req('/api/v1/operations/audit/actors?shop_id=intel&shop_id=gigabyte')).status,400);
 assert.equal((await req('/api/v1/operations/audit/actors?shop_id=unknown')).status,400);

 // 6) limit 越界 -> 400 VALIDATION_FAILED
 assert.equal((await req('/api/v1/operations/audit/configurations/snapshot?shop_id=intel&limit=0')).status,400);
 assert.equal((await req('/api/v1/operations/audit/configurations/snapshot?shop_id=intel&limit=201')).status,400);

 // 7) 游标篡改、跨店复用与改变过滤条件 -> 400 INVALID_CURSOR
 await db.query(`INSERT INTO intel_live.products VALUES('intel','p1')`);
 for(const id of ['cfg-a','cfg-b']){
  await db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,version) VALUES($1,'intel','p1',$1,100000,1)`,[id]);
 }
 const page1=await req('/api/v1/operations/audit/configurations/snapshot?shop_id=intel&limit=1&include_archived=false');
 assert.equal(page1.status,200);
 assert.equal(page1.json.data.has_more,true);
 const cur=page1.json.data.next_cursor;
 assert.ok(cur);

 // 篡改
 const tampered=await req(`/api/v1/operations/audit/configurations/snapshot?shop_id=intel&limit=1&cursor=${cur}AAAA`);
 assert.equal(tampered.status,400);
 assert.equal(tampered.json.error,'INVALID_CURSOR');

 // 跨店复用
 const crossShopCur=await req(`/api/v1/operations/audit/configurations/snapshot?shop_id=gigabyte&limit=1&cursor=${cur}`);
 assert.equal(crossShopCur.status,400);
 assert.equal(crossShopCur.json.error,'INVALID_CURSOR');

 // 变更过滤条件复用旧游标
 const filterChanged=await req(`/api/v1/operations/audit/configurations/snapshot?shop_id=intel&limit=1&include_archived=true&cursor=${cur}`);
 assert.equal(filterChanged.status,400);
 assert.equal(filterChanged.json.error,'INVALID_CURSOR');
});

test('三店到手价真实样本零偏差验算（英特尔 7099+400=7499、技嘉 6299+500=6799、乔思伯 6299+500=6799）',async t=>{
 const {db,server,req,sqlLog}=await buildAuditFixture();
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});

 const samples=[
  {
   shop:'intel',cfgId:'cfg-intel-real',spu:'3797540741002166472',sku:'3398746157399845',
   arrivalYuan:7099,couponYuan:400,expectedListCents:'749900',feeRate:2,
   profitAlert:{bases:['erp','tax'],taxProfit:{mode:'amount',loss:-100,target:100},erpProfit:{mode:'amount',loss:-200,target:100}},
   parts:[
    {lineId:'a1',slot:'CPU',goodsId:'101',name:'i7-14700KF',qty:1,tax:2600,erp:2550},
    {lineId:'a2',slot:'显卡',goodsId:'102',name:'RTX 4070',qty:1,tax:4100,erp:4050},
   ],
  },
  {
   shop:'gigabyte',cfgId:'cfg-giga-real',spu:'3858562294325837838',sku:'3400186186025253',
   arrivalYuan:6299,couponYuan:500,expectedListCents:'679900',feeRate:2,
   profitAlert:{bases:['erp','tax'],taxProfit:{mode:'amount',loss:0,target:100},erpProfit:{mode:'amount',loss:0,target:100}},
   parts:[
    {lineId:'a1',slot:'CPU',goodsId:'201',name:'i5-14600KF',qty:1,tax:1500,erp:1480},
    {lineId:'a2',slot:'显卡',goodsId:'202',name:'RTX 4060Ti',qty:1,tax:3900,erp:3850},
   ],
  },
  {
   shop:'jonsbo',cfgId:'cfg-jonsbo-real',spu:'3783792048226828630',sku:'3396972970798117',
   arrivalYuan:6299,couponYuan:500,expectedListCents:'679900',feeRate:2,
   profitAlert:{bases:['erp','tax'],taxProfit:{mode:'amount',loss:0,target:100},erpProfit:{mode:'amount',loss:0,target:100}},
   parts:[
    {lineId:'a1',slot:'CPU',goodsId:'301',name:'R7-7700',qty:1,tax:1450,erp:1420},
    {lineId:'a2',slot:'显卡',goodsId:'302',name:'RX 7800XT',qty:1,tax:3800,erp:3750},
   ],
  },
 ];

 for(const s of samples){
  const ns=`${s.shop}_live`;
  const settings={coupon:s.couponYuan,pricingRule:{erpRate:2,taxRate:4,erpFixed:0,taxFixed:100,fee6:3.8,fee12:6,fee24:10},profitAlert:s.profitAlert};
  await db.query(`INSERT INTO ${ns}.intel_settings_overrides(shop_id,settings,version) VALUES($1,$2::jsonb,3)`,[s.shop,JSON.stringify(settings)]);
  await db.query(`INSERT INTO ${ns}.products VALUES($1,'prod-real')`,[s.shop]);
  await db.query(
   `INSERT INTO ${ns}.configurations(configuration_id,shop_id,product_id,name,sku,spu,workbench_price_cents,fields,design,version)
    VALUES($1,$2,'prod-real','真机样本',$3,$4,$5,$6::jsonb,'{"modules":[{"blob":"NO_DESIGN_IN_AUDIT"}]}'::jsonb,5)`,
   [s.cfgId,s.shop,s.sku,s.spu,s.arrivalYuan*100,JSON.stringify({product:'真实链接',overviewFeeRate:s.feeRate,installment:0})]
  );
  for(const [idx,p] of s.parts.entries()){
   await db.query(
    `INSERT INTO ${ns}.costs(goodsid,owner_shop,shared,erp,tax,attrs,version)
     VALUES($1,'shared',true,$2,$3,'{"stockAvailable":10,"stockUpdatedAt":"2026-12-27T01:00:00Z","taxUpdatedAt":"2026-12-26T09:00:00Z"}'::jsonb,1)`,
    [p.goodsId,p.erp,p.tax]
   );
   await db.query(
    `INSERT INTO ${ns}.parts VALUES($1,'actual',$2,$3,$4,$5,$6,$7,NULL,$8::jsonb)`,
    [s.cfgId,idx+1,p.lineId,p.slot,p.goodsId,p.name,p.qty,JSON.stringify({tax:p.tax,erp:p.erp})]
   );
  }

  // 验证快照与利润接口与桌面端 totals() 逐分完全一致
  const snapRes=await req(`/api/v1/operations/audit/configurations/snapshot?shop_id=${s.shop}`);
  assert.equal(snapRes.status,200);
  const snapItem=snapRes.json.data.items[0];
  assert.equal(snapItem.spu,s.spu);
  assert.equal(snapItem.sku,s.sku);
  assert.equal(snapItem.arrival_price_cents,String(s.arrivalYuan*100));
  assert.equal(snapItem.shop_coupon_cents,String(s.couponYuan*100));
  assert.equal(snapItem.list_price_cents,s.expectedListCents);
  assert.equal(Object.hasOwn(snapItem,'price'),false,'严禁输出含糊的 price 字段');
  assert.ok(!JSON.stringify(snapRes.json).includes('NO_DESIGN_IN_AUDIT'),'严禁输出 design');

  const profitRes=await req(`/api/v1/operations/audit/profit-alerts?shop_id=${s.shop}`);
  assert.equal(profitRes.status,200);
  const pItem=profitRes.json.data.items[0];

  // 与桌面端核心公式 totals() 逐分对比
  const deskCfg={id:s.cfgId,shopId:s.shop,price:s.arrivalYuan,overviewFeeRate:s.feeRate,installment:0,actualParts:s.parts};
  const deskQuote=desktopPricing(deskCfg,settings);
  const deskTot=desktopTotals(deskCfg,settings,deskQuote);
  assert.equal(Number(pItem.tax_metric.profit_cents),Math.round(deskTot.taxProfit*100),`${s.shop} 核算利润必须与桌面端零偏差`);
  assert.equal(Number(pItem.erp_metric.profit_cents),Math.round(deskTot.erpProfit*100),`${s.shop} ERP 利润必须与桌面端零偏差`);
  assert.equal(pItem.tax_metric.margin_percent,Math.round(deskTot.taxMargin*10000)/10000);
  assert.equal(pItem.erp_metric.margin_percent,Math.round(deskTot.erpMargin*10000)/10000);
  assert.equal(pItem.tax_metric.previous_valid_profit_cents,null);
  assert.equal(pItem.tax_metric.previous_baseline_source,'operations_center_managed');
 }

 // 确认全程零 configuration_documents 查询
 assert.equal(sqlLog.filter(s=>s.includes('configuration_documents')).length,0,'阶段二接口严禁查询 configuration_documents');
});

test('source_watermarks 100% 检出 globalTax 金额变化、物理删行、覆盖删行、非最大版本变更、033 原地改 JSONB 与店铺设置变动',async t=>{
 const {db,server,req}=await buildAuditFixture();
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});

 await db.query(`
  INSERT INTO intel_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version) VALUES
   ('50001','shared',true,100,120,'{"stockAvailable":10,"globalTax":{"value":115,"at":"2026-12-20T00:00:00Z"}}'::jsonb,1),
   ('50002','shared',true,200,220,'{"stockAvailable":5}'::jsonb,50),
   ('50003','shared',true,300,320,'{"stockAvailable":8}'::jsonb,2)
 `);
 await db.query(`
  INSERT INTO intel_live.intel_cost_overrides(goodsid,document,version) VALUES
   ('50003','{"goodsId":"50003","erp":300,"tax":350,"nasManualTax":true,"stockAvailable":8}'::jsonb,3)
 `);

 const getWm=async()=>(await req('/api/v1/operations/audit/effective-costs?shop_id=intel')).json.data.source_watermarks;
 const wm0=await getWm();
 assert.equal(wm0.costs_and_inventory.row_count,3);
 assert.equal(wm0.costs_and_inventory.max_version,'50');

 // 1) 仅改 globalTax.value 金额本身（版本与时间不变）-> effective_digest 必须变化！
 await db.query(`
  UPDATE intel_live.costs
  SET attrs=jsonb_set(attrs,'{globalTax,value}','118'::jsonb)
  WHERE goodsid='50001'
 `);
 const wmGlobal=await getWm();
 assert.notEqual(wmGlobal.costs_and_inventory.effective_digest,wm0.costs_and_inventory.effective_digest,'修改 globalTax.value 金额必须刷新水位指纹');

 // 2) 非最大版本行变动（v=1 -> v=2，同时 max_version 仍为 50）-> effective_digest 必须变化！
 await db.query(`UPDATE intel_live.costs SET version=2 WHERE goodsid='50001'`);
 const wmNonMax=await getWm();
 assert.equal(wmNonMax.costs_and_inventory.max_version,'50');
 assert.notEqual(wmNonMax.costs_and_inventory.effective_digest,wmGlobal.costs_and_inventory.effective_digest,'非最大版本行更新必须刷新水位指纹');

 // 3) 033 风格同版本原地改 JSONB（version 不变，stockAvailable 变化）-> effective_digest 必须变化！
 await db.query(`UPDATE intel_live.costs SET attrs=jsonb_set(attrs,'{stockAvailable}','99'::jsonb) WHERE goodsid='50002'`);
 const wmInPlace=await getWm();
 assert.notEqual(wmInPlace.costs_and_inventory.effective_digest,wmNonMax.costs_and_inventory.effective_digest,'同版本原地改 JSONB 必须刷新水位指纹');

 // 4) 覆盖删行（DELETE FROM intel_cost_overrides）-> effective_digest 必须变化！
 await db.query(`DELETE FROM intel_live.intel_cost_overrides WHERE goodsid='50003'`);
 const wmDelOverride=await getWm();
 assert.notEqual(wmDelOverride.costs_and_inventory.effective_digest,wmInPlace.costs_and_inventory.effective_digest,'删除覆盖行必须刷新水位指纹');

 // 5) 物理删行（DELETE FROM costs）-> row_count 与 effective_digest 必须变化！
 await db.query(`DELETE FROM intel_live.costs WHERE goodsid='50003'`);
 const wmDelRow=await getWm();
 assert.equal(wmDelRow.costs_and_inventory.row_count,2);
 assert.notEqual(wmDelRow.costs_and_inventory.effective_digest,wmDelOverride.costs_and_inventory.effective_digest,'物理删行必须刷新水位指纹');

 // 6) 店铺设置变动（fee6 修改）-> settings_digest 必须变化！
 await db.query(`
  INSERT INTO intel_live.intel_settings_overrides(shop_id,settings,version)
  VALUES('intel','{"coupon":0,"pricingRule":{"erpRate":2,"taxRate":4,"erpFixed":0,"taxFixed":100,"fee6":4.5,"fee12":6,"fee24":10}}'::jsonb,2)
 `);
 const wmSettings=await getWm();
 assert.equal(wmSettings.settings.settings_version,'2');
 assert.notEqual(wmSettings.settings.settings_digest,wmDelRow.settings.settings_digest,'修改 fee6 必须刷新 settings_digest');
});

test('双利润全边界：核算优先级、0 元 vs null、ERP 严格缺价+桌面回退、6/12/24 分期与冲突、规则指纹、rate 预警模式',async t=>{
 const {db,server,req}=await buildAuditFixture();
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});

 await db.query(`
  INSERT INTO intel_live.intel_settings_overrides(shop_id,settings,version)
  VALUES('intel','{"coupon":200,"pricingRule":{"erpRate":2,"taxRate":4,"erpFixed":0,"taxFixed":100,"fee6":3.8,"fee12":6,"fee24":10},"profitAlert":{"bases":["erp","tax"],"taxProfit":{"mode":"rate","loss":0,"target":5},"erpProfit":{"mode":"amount","loss":0,"target":300}}}'::jsonb,1)
 `);
 await db.query(`
  INSERT INTO intel_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version) VALUES
   ('60001','shared',true,1000,1100,'{"nasTaxOverride":true,"nasManualTax":true,"taxUpdatedAt":"2026-12-26T00:00:00Z"}'::jsonb,1),
   ('60002','shared',true,null,500,'{"erpUnknown":true,"nasTaxOverride":true,"globalTax":{"value":500,"at":"2026-12-25T00:00:00Z"}}'::jsonb,1),
   ('60003','shared',true,0,0,'{"nasErpOverride":true,"nasTaxOverride":true}'::jsonb,1)
 `);
 await db.query(`INSERT INTO intel_live.products VALUES('intel','prod-normal'),('intel','prod-conflict')`);

 // cfg-1: 含配件级 taxOverride（覆写 60001 为 1200）、60002 缺 ERP（触发严格 null + 桌面回退 500）、60003 真实 0 元、特殊占位件（0 元）、6 期分期
 await db.query(`
  INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,fields,version)
  VALUES('cfg-1','intel','prod-normal','边界1',200000,'{"overviewFeeRate":4,"installment":6}'::jsonb,1)
 `);
 await db.query(`
  INSERT INTO intel_live.parts VALUES
   ('cfg-1','actual',1,'a1','CPU','60001','CPU1',1,NULL,'{"tax":1100,"erp":1000,"taxOverride":{"goodsId":"60001","value":1200,"base":1100}}'),
   ('cfg-1','actual',2,'a2','内存','60002','RAM2',1,NULL,'{"tax":500,"erp":null,"erpUnknown":true}'),
   ('cfg-1','actual',3,'a3','赠品','60003','零元赠品',1,NULL,'{"tax":0,"erp":0}'),
   ('cfg-1','actual',4,'a4','其他','','定制服务',1,NULL,'{"specialComponent":true}')
 `);

 // cfg-2 & cfg-3 同链接 prod-conflict，一个 12 期一个 24 期 -> 链接分期冲突！
 await db.query(`
  INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,fields,version) VALUES
   ('cfg-2','intel','prod-conflict','冲突A',200000,'{"overviewFeeRate":4,"installment":12}'::jsonb,1),
   ('cfg-3','intel','prod-conflict','冲突B',200000,'{"overviewFeeRate":4,"installment":24}'::jsonb,1)
 `);
 await db.query(`
  INSERT INTO intel_live.parts VALUES
   ('cfg-2','actual',1,'a1','CPU','60001','CPU1',1,NULL,'{"tax":1100,"erp":1000}'),
   ('cfg-3','actual',1,'a1','CPU','60001','CPU1',1,NULL,'{"tax":1100,"erp":1000}')
 `);

 const res1=await req('/api/v1/operations/audit/profit-alerts?shop_id=intel');
 assert.equal(res1.status,200);
 const byId=new Map(res1.json.data.items.map(i=>[i.configuration_id,i]));

 const c1=byId.get('cfg-1');
 // 核算成本 = 1200 (part taxOverride) + 500 (60002) + 0 (60003 有效零) + 0 (special) = 1700 元 = 170000 分
 assert.equal(c1.tax_metric.cost_cents,'170000');
 // 扣点 4% = 6800 分，固定费 10000 分，6 期 3.8% of 200000 = 7600 分 -> 利润 = 200000 - 170000 - 6800 - 10000 - 7600 = 5600 分 (2.8% < target 5% -> below_target!)
 assert.equal(c1.tax_metric.deduction_cents,'6800');
 assert.equal(c1.tax_metric.installment_fee_cents,'7600');
 assert.equal(c1.tax_metric.profit_cents,'5600');
 assert.equal(c1.tax_metric.margin_percent,2.8);
 assert.equal(c1.tax_metric.threshold_unit,'percent');
 assert.equal(c1.tax_metric.alert_status,'below_target');
 assert.equal(c1.tax_metric.alerted,true);
 assert.equal(c1.has_manual_override,true);
 assert.equal(c1.manual_overrides.part_tax_overrides.length,1);
 assert.deepEqual(c1.manual_overrides.shop_global_tax_goodsids,['60002']);

 // ERP 严格缺价主字段为 null，同时并列输出桌面回退值：回退成本 = 1000 + 500 + 0 = 150000 分，2% 扣点 = 4000 分 -> 回退利润 = 200000 - 4000 - 150000 = 46000 分 (ok)
 assert.equal(c1.erp_metric.profit_cents,null);
 assert.equal(c1.erp_metric.alert_status,'invalid');
 assert.equal(c1.erp_metric.missing_reasons.length,1);
 assert.equal(c1.erp_metric.missing_reasons[0].goodsid,'60002');
 assert.equal(c1.erp_metric.fallback_used,true);
 assert.equal(c1.erp_metric.fallback_part_count,1);
 assert.equal(c1.erp_metric.desktop_fallback_profit_cents,'46000');
 assert.equal(c1.erp_metric.desktop_fallback_alert_status,'ok');

 // 链接分期冲突：tax_metric 缺分期返回 null，ERP 利润不扣分期仍有效！
 const c2=byId.get('cfg-2');
 assert.equal(c2.installment_term,null);
 assert.equal(c2.installment_fee_rate,null);
 assert.equal(c2.tax_metric.profit_cents,null);
 assert.ok(c2.tax_metric.missing_reasons.some(r=>r.code==='INSTALLMENT_LINK_CONFLICT'));
 assert.equal(c2.erp_metric.profit_cents,'96000'); // 200000 - 4000 - 100000

 // only_alerted=true 仅返回触发预警的 cfg-1
 const alertedOnly=await req('/api/v1/operations/audit/profit-alerts?shop_id=intel&only_alerted=true');
 assert.deepEqual(alertedOnly.json.data.items.map(i=>i.configuration_id),['cfg-1']);

 // 修改店铺 fee6（3.8% -> 4.5%）：profit_rule_fingerprint 必须刷新且 6 期分期费变为 9000 分！
 const fpBefore=c1.profit_rule_fingerprint;
 await db.query(`
  UPDATE intel_live.intel_settings_overrides
  SET settings=jsonb_set(settings,'{pricingRule,fee6}','4.5'::jsonb),version=2
  WHERE shop_id='intel'
 `);
 const res2=await req('/api/v1/operations/audit/profit-alerts?shop_id=intel');
 const c1After=res2.json.data.items.find(i=>i.configuration_id==='cfg-1');
 assert.notEqual(c1After.profit_rule_fingerprint,fpBefore,'修改 fee6 必须刷新 profit_rule_fingerprint');
 assert.equal(c1After.installment_fee_rate,4.5);
 assert.equal(c1After.tax_metric.installment_fee_cents,'9000');
});

test('库存可装量全边界：同货号合并用量、3+ 并列瓶颈、>12 缺货不截 Top-N、库存 0 vs 未知 null 及源时间不冒充',async t=>{
 const {db,server,req}=await buildAuditFixture();
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});

 await db.query(`INSERT INTO intel_live.products VALUES('intel','prod-inv')`);
 // 预置 14 个缺货货号 + 3 个并列瓶颈货号（均为 3 套）+ 1 个未知库存货号 + 1 个多槽位合并货号
 for(let i=1;i<=14;i++){
  const gid=String(70000+i);
  await db.query(
   `INSERT INTO intel_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version)
    VALUES($1,'shared',true,100,110,'{"stockAvailable":0,"stockIncomingAvailable":5,"stockUpdatedAt":"2026-12-27T01:00:00Z"}'::jsonb,1)`,
   [gid]
  );
 }
 // 3 个并列瓶颈（可装 3 套）：71001(可用6,每套用2)、71002(可用3,每套用1)、71003(可用9,每套用3)
 await db.query(`
  INSERT INTO intel_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version) VALUES
   ('71001','shared',true,100,110,'{"stockAvailable":6,"stockIncomingAvailable":12,"stockUpdatedAt":"2026-12-27T01:10:00Z"}'::jsonb,1),
   ('71002','shared',true,100,110,'{"stockAvailable":3,"stockIncomingAvailable":9,"stockUpdatedAt":"2026-12-27T01:20:00Z"}'::jsonb,1),
   ('71003','shared',true,100,110,'{"stockAvailable":9,"stockIncomingAvailable":15,"stockUpdatedAt":"2026-12-27T01:05:00Z"}'::jsonb,1),
   ('71004','shared',true,100,110,'{"stockAvailable":50,"stockIncomingAvailable":50,"stockUpdatedAt":"2026-12-27T01:00:00Z"}'::jsonb,1),
   ('72001','shared',true,null,110,'{"erpMissing":true}'::jsonb,1)
 `);

 // cfg-many-oos：包含全部 14 个缺货配件（必须全部返回，严禁截 Top-10 / Top-12！）
 await db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,version) VALUES('cfg-many-oos','intel','prod-inv','14缺货套',500000,1)`);
 for(let i=1;i<=14;i++){
  await db.query(`INSERT INTO intel_live.parts VALUES('cfg-many-oos','actual',$1,$2,$3,$4,$5,1,NULL,'{}')`,[i,`l${i}`,`槽${i}`,String(70000+i),`缺货件${i}`]);
 }

 // cfg-tied-3：包含 3 个并列瓶颈（其中 71001 拆成 2 条实际行各 qty=1 -> 合并 required_qty=2，slots=['内存A','内存B']）
 await db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,version) VALUES('cfg-tied-3','intel','prod-inv','三并列瓶颈',500000,1)`);
 await db.query(`
  INSERT INTO intel_live.parts VALUES
   ('cfg-tied-3','actual',1,'m1','内存A','71001','内存条',1,NULL,'{}'),
   ('cfg-tied-3','actual',2,'m2','内存B','71001','内存条',1,NULL,'{}'),
   ('cfg-tied-3','actual',3,'c1','CPU','71002','处理器',1,NULL,'{}'),
   ('cfg-tied-3','actual',4,'f1','风扇','71003','机箱风扇',3,NULL,'{}'),
   ('cfg-tied-3','actual',5,'p1','电源','71004','富裕电源',1,NULL,'{}')
 `);

 // cfg-unknown：含库存未知（erpMissing=true 且无 stockUpdatedAt）但有 fields.updatedAt，验证 stockUpdatedAt 严格为 null 绝不冒充！
 await db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,fields,version) VALUES('cfg-unknown','intel','prod-inv','未知库存套',500000,'{"updatedAt":"2026-12-27T03:00:00Z"}'::jsonb,1)`);
 await db.query(`INSERT INTO intel_live.parts VALUES('cfg-unknown','actual',1,'u1','显卡','72001','未匹配显卡',1,NULL,'{}')`);

 const res=await req('/api/v1/operations/audit/inventory-capacity?shop_id=intel&threshold=5');
 assert.equal(res.status,200);
 const byId=new Map(res.json.data.items.map(i=>[i.configuration_id,i]));

 const manyOos=byId.get('cfg-many-oos');
 assert.equal(manyOos.status,'out');
 assert.equal(manyOos.buildable_sets,0);
 assert.equal(manyOos.incoming_buildable_sets,5);
 assert.equal(manyOos.out_of_stock_parts.length,14,'超过 12 个缺货配件必须全部返回，严禁截 Top-N');
 assert.equal(manyOos.bottleneck_parts.length,14);

 const tied=byId.get('cfg-tied-3');
 assert.equal(tied.status,'low');
 assert.equal(tied.buildable_sets,3);
 assert.equal(tied.incoming_buildable_sets,5); // min(12/2=6, 9/1=9, 15/3=5, 50/1=50) = 5
 assert.deepEqual(tied.bottleneck_parts.map(p=>p.goodsid).sort(),['71001','71002','71003'],'全部 3 个并列瓶颈必须完整返回');
 const mergedMem=tied.bottleneck_parts.find(p=>p.goodsid==='71001');
 assert.equal(mergedMem.required_qty,2);
 assert.deepEqual(mergedMem.slots,['内存A','内存B']);
 assert.equal(tied.source_timestamps.earliest_stock_updated_at,'2026-12-27T01:00:00.000Z');
 assert.equal(tied.source_timestamps.latest_stock_updated_at,'2026-12-27T01:20:00.000Z');

 const unk=byId.get('cfg-unknown');
 assert.equal(unk.status,'unknown');
 assert.equal(unk.buildable_sets,null);
 assert.equal(unk.unknown_stock_parts.length,1);
 assert.equal(unk.unknown_stock_parts[0].stock_state,'unknown');
 assert.equal(unk.unknown_stock_parts[0].available_qty,null);
 assert.ok(unk.unknown_stock_parts[0].unknown_reason);
 assert.equal(unk.source_timestamps.latest_stock_updated_at,null,'无库存源时间时必须返回 null，绝不能用 config_saved_at 冒充');
 assert.equal(unk.source_timestamps.config_saved_at,'2026-12-27T03:00:00.000Z');
});

test('actors、by-ids/missing_ids、单条详情与 configuration-changes 410 CURSOR_EXPIRED 完整契约',async t=>{
 const {db,stores,server,req,opIntel}=await buildAuditFixture();
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});

 const store=stores.get('intel');
 await store.syncActorDirectory({workspaceId:'workbench-main',uid:opIntel,name:'审计员甲'});
 const actorsRes=await req(`/api/v1/operations/audit/actors?shop_id=intel&actor_uids=${encodeURIComponent(opIntel)}`);
 assert.equal(actorsRes.status,200);
 assert.equal(actorsRes.json.data.items.length,1);
 assert.equal(actorsRes.json.data.items[0].display_name,'审计员甲');

 await db.query(`INSERT INTO intel_live.products VALUES('intel','p-by')`);
 await db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,version) VALUES('cfg-ok','intel','p-by','正常套',300000,2)`);

 // by-ids 区分存在与 missing_ids；单条存在 200，不存在 404
 const byIds=await req('/api/v1/operations/audit/configurations/by-ids?shop_id=intel&ids=cfg-ok,cfg-purged');
 assert.equal(byIds.status,200);
 assert.deepEqual(byIds.json.data.items.map(i=>i.configuration_id),['cfg-ok']);
 assert.deepEqual(byIds.json.data.missing_ids,['cfg-purged']);
 assert.equal((await req('/api/v1/operations/audit/configurations/cfg-ok?shop_id=intel')).status,200);
 assert.equal((await req('/api/v1/operations/audit/configurations/cfg-purged?shop_id=intel')).status,404);

 // 构造已清理水位：seq 1,2 清理掉（purged_through_seq=2），seq 3 留存
 const nowIso='2026-12-27T10:00:00Z';
 for(const [seq,ts] of [[1,'2026-11-10T00:00:00Z'],[2,'2026-11-15T00:00:00Z'],[3,'2026-12-27T09:00:00Z']]){
  await db.query(
   `INSERT INTO intel_live.configuration_change_logs(
     event_seq,event_id,workspace_id,shop_id,operation_id,position,request_id,configuration_id,
     action,source,actor_uid,actor_name_at_save,before_version,after_version,saved_at,created_at
    ) VALUES($1,$2,'workbench-main','intel',$3,1,$4,'cfg-ok','replace','config_edit',$5,'审计员甲',1,2,$6::timestamptz,$6::timestamptz)`,
   [seq,`intel:${String(seq).padStart(16,'0')}`,randomUUID(),randomUUID(),opIntel,ts]
  );
 }
 await db.query(`UPDATE intel_live.configuration_change_stream_state SET last_event_seq=3 WHERE shop_id='intel'`);

 // 先拿 seq=1 的游标（当时尚未清理）
 const beforePurge=await req('/api/v1/operations/audit/configuration-changes?shop_id=intel&limit=1');
 assert.equal(beforePurge.status,200);
 assert.equal(beforePurge.json.data.items[0].event_seq,'1');
 const oldCursor=beforePurge.json.data.next_cursor; // after_seq = '1'

 // 执行 30 天连续前缀清理 -> seq 1,2 被清，purged_through_seq = '2'
 const purgeRes=await store.purgeExpiredConfigurationChanges('workbench-main',{days:30,batchLimit:100,maxBatches:5,now:nowIso});
 assert.equal(purgeRes.purged_changes,2);
 assert.equal(purgeRes.purged_through_seq,'2');

 // 1) 旧游标（after_seq=1 < purged_through_seq=2）-> 精确返回 410 CURSOR_EXPIRED + watermark
 const expiredCur=await req(`/api/v1/operations/audit/configuration-changes?shop_id=intel&cursor=${oldCursor}`);
 assert.equal(expiredCur.status,410);
 assert.equal(expiredCur.json.error,'CURSOR_EXPIRED');
 assert.equal(expiredCur.json.watermark.purged_through_seq,'2');
 assert.equal(expiredCur.json.watermark.earliest_retained_seq,'3');

 // 2) 过期 since 早于留存下界 -> 精确返回 410 CURSOR_EXPIRED + watermark
 const expiredSince=await req('/api/v1/operations/audit/configuration-changes?shop_id=intel&since=2026-10-01T00:00:00Z');
 assert.equal(expiredSince.status,410);
 assert.equal(expiredSince.json.error,'CURSOR_EXPIRED');
 assert.equal(expiredSince.json.watermark.purged_through_seq,'2');

 // 3) 重建快照获取新 sync_cursor 后恢复正常同步
 const snap=await req('/api/v1/operations/audit/configurations/snapshot?shop_id=intel');
 assert.equal(snap.status,200);
 const resume=await req(`/api/v1/operations/audit/configuration-changes?shop_id=intel&cursor=${snap.json.data.sync_cursor}`);
 assert.equal(resume.status,200);
 assert.deepEqual(resume.json.data.items,[]);
});

test('所有阶段二只读接口均在单连接 REPEATABLE READ READ ONLY 快照事务内执行，且纯归档/恢复不污染 only_actual_bom_changes',async t=>{
 const {db,stores,server,req,sqlLog,opIntel}=await buildAuditFixture();
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});

 const store=stores.get('intel');
 await db.query(`INSERT INTO intel_live.products VALUES('intel','p-life')`);
 await db.query(`
  INSERT INTO intel_live.costs(goodsid,owner_shop,shared,erp,tax,attrs,version) VALUES
   ('989751','shared',true,100,110,'{"stockAvailable":10}'::jsonb,1),
   ('989752','shared',true,200,210,'{"stockAvailable":10}'::jsonb,1),
   ('989753','shared',true,300,310,'{"stockAvailable":10}'::jsonb,1)
 `);
 await db.query(`INSERT INTO intel_live.configurations(configuration_id,shop_id,product_id,name,workbench_price_cents,version) VALUES('cfg-life','intel','p-life','归档恢复校验套',300000,1)`);
 await db.query(`
  INSERT INTO intel_live.parts VALUES
   ('cfg-life','actual',1,'l1','CPU','989751','配件1',1,NULL,'{"tax":110,"erp":100}'),
   ('cfg-life','actual',2,'l2','内存','989752','配件2',2,NULL,'{"tax":210,"erp":200}'),
   ('cfg-life','actual',3,'l3','硬盘','989753','配件3',3,NULL,'{"tax":310,"erp":300}')
 `);

 const member={workspaceId:'workbench-main',uid:opIntel,name:'生命周期核对员'};
 await store.save(member,'intel','cfg-life','archive',{operation_id:randomUUID(),expected_version:'1'},randomUUID());
 await store.save(member,'intel','cfg-life','restore',{operation_id:randomUUID(),expected_version:'2'},randomUUID());

 // 1) 持久化实际配件完全不变；configuration-changes 记录完整生命周期事件，但 only_actual_bom_changes=true 返回空。
 const {rows:persisted}=await db.query(`SELECT line_id,goodsid,qty,part_kind FROM intel_live.parts WHERE configuration_id='cfg-life' AND part_kind='actual' ORDER BY position`);
 assert.deepEqual(persisted,[
  {line_id:'l1',goodsid:'989751',qty:1,part_kind:'actual'},
  {line_id:'l2',goodsid:'989752',qty:2,part_kind:'actual'},
  {line_id:'l3',goodsid:'989753',qty:3,part_kind:'actual'},
 ]);
 const allChanges=await req('/api/v1/operations/audit/configuration-changes?shop_id=intel');
 assert.equal(allChanges.status,200);
 assert.deepEqual(
  allChanges.json.data.items.map(i=>[i.action,i.has_actual_bom_change,i.has_display_part_change,i.change_kinds]),
  [
   ['archive',false,false,['lifecycle']],
   ['restore',false,false,['lifecycle']],
  ]
 );
 const bomOnly=await req('/api/v1/operations/audit/configuration-changes?shop_id=intel&only_actual_bom_changes=true');
 assert.equal(bomOnly.status,200);
 assert.deepEqual(bomOnly.json.data.items,[],'纯归档与恢复绝不可进入 only_actual_bom_changes=true 结果');

 // 2) 验证 7 个只读接口均显式开启了 REPEATABLE READ READ ONLY 快照事务。
 const checkEndpoints=[
  '/api/v1/operations/audit/actors?shop_id=intel',
  '/api/v1/operations/audit/configurations/snapshot?shop_id=intel',
  '/api/v1/operations/audit/configurations/by-ids?shop_id=intel&ids=cfg-life',
  '/api/v1/operations/audit/configurations/cfg-life?shop_id=intel',
  '/api/v1/operations/audit/configuration-changes?shop_id=intel',
  '/api/v1/operations/audit/effective-costs?shop_id=intel',
  '/api/v1/operations/audit/profit-alerts?shop_id=intel',
  '/api/v1/operations/audit/inventory-capacity?shop_id=intel',
 ];
 // createRolePool 中 sqlLog 不记录 BEGIN（直接 exec），因此用 spy 包裹 store.pool.connect 验证每个接口的隔离级别。
 const txLog=[];
 const origConnect=store.pool.connect.bind(store.pool);
 store.pool.connect=async()=>{
  const c=await origConnect();
  const origQ=c.query.bind(c);
  return {
   release:()=>c.release(),
   query:(sql,args)=>{
    if(typeof sql==='string'&&sql.startsWith('BEGIN'))txLog.push(sql);
    return origQ(sql,args);
   },
  };
 };
 for(const ep of checkEndpoints){
  const before=txLog.length;
  const r=await req(ep);
  assert.equal(r.status,200,`${ep} 应返回 200`);
  assert.equal(txLog.length,before+1,`${ep} 必须通过单连接开启 1 次快照事务`);
  assert.equal(txLog[before],'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',`${ep} 必须使用 REPEATABLE READ READ ONLY 隔离级别`);
 }
});
