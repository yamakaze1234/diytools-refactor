// PGlite 隔离测试：验证店铺设置 V2 的 posterShopName 与 posterTemplate 在 NAS API 持久化（零 SQL 迁移）、跨店隔离、严格校验与乐观锁冲突保护。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {request as testHttp} from 'node:http';
import {PGlite} from '@electric-sql/pglite';
import {LiveStore} from '../src/live-store.mjs';
import {serve} from '../src/http.mjs';
import {Fault} from '../src/config.mjs';
import {scopedDatabase} from '../src/shop-scope.mjs';
import {defaultShopPosterTemplate} from '../../../apps/desktop/public/workbench/shop-poster-template.js';

const root=new PGlite();
await root.exec('CREATE DATABASE diy_shop_settings_v2_test');
const db=new PGlite({loadDataDir:await root.dumpDataDir(),database:'diy_shop_settings_v2_test'});
await root.close();

const initialShopSettings={
 intel:{coupon:200,erpShopId:'76',erpShopName:'DY-英特尔ERP映射名'},
 gigabyte:{coupon:100,erpShopId:'32',erpShopName:'DY-技嘉ERP映射名'},
 jonsbo:{coupon:0,erpShopId:'33',erpShopName:'DY-乔思伯ERP映射名'}
};

await db.exec(`
 CREATE SCHEMA nas_business;
 CREATE TABLE nas_business.members(workspace_id text NOT NULL, uid text NOT NULL, enabled boolean NOT NULL DEFAULT true, PRIMARY KEY(workspace_id, uid));
 CREATE TABLE nas_business.shop_roles(workspace_id text NOT NULL, uid text NOT NULL, shop_id text NOT NULL, role text NOT NULL, PRIMARY KEY(workspace_id, uid, shop_id));
 INSERT INTO nas_business.members VALUES('w','op',true);
 INSERT INTO nas_business.shop_roles VALUES
  ('w','op','intel','operations'),
  ('w','op','gigabyte','operations'),
  ('w','op','jonsbo','operations');
`);

// 按三店各自 schema 建表（完全复用现有 intel_settings_overrides 结构，零新增 SQL 迁移）
for(const shop of ['intel','gigabyte','jonsbo']){
 await db.exec(`
  CREATE SCHEMA ${shop}_access;
  CREATE VIEW ${shop}_access.shop_roles AS
   SELECT workspace_id,uid,shop_id,role FROM nas_business.shop_roles WHERE shop_id='${shop}';
  CREATE VIEW ${shop}_access.members AS
   SELECT workspace_id,uid,enabled FROM nas_business.members;
  CREATE SCHEMA ${shop}_live;
  CREATE TABLE ${shop}_live.bootstrap(shop_id text PRIMARY KEY, batch_id text NOT NULL, payload_sha256 text NOT NULL, loaded_at timestamptz NOT NULL DEFAULT now());
  INSERT INTO ${shop}_live.bootstrap VALUES('${shop}','batch-${shop}',repeat('0',64));
  CREATE TABLE ${shop}_live.shops(shop_id text PRIMARY KEY, profile jsonb NOT NULL DEFAULT '{}'::jsonb, settings jsonb NOT NULL DEFAULT '{}'::jsonb);
  CREATE TABLE ${shop}_live.intel_settings_overrides(shop_id text PRIMARY KEY, settings jsonb NOT NULL, version bigint NOT NULL DEFAULT 1);
  CREATE TABLE ${shop}_live.sources(source_id text PRIMARY KEY, owner_shop text NOT NULL, shared boolean NOT NULL DEFAULT false, goodsid text NOT NULL, name text NOT NULL, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
  CREATE TABLE ${shop}_live.costs(goodsid text PRIMARY KEY, owner_shop text NOT NULL, shared boolean NOT NULL DEFAULT false, erp numeric, tax numeric, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
  CREATE TABLE ${shop}_live.intel_cost_overrides(goodsid text PRIMARY KEY, document jsonb NOT NULL, version bigint NOT NULL DEFAULT 1);
  CREATE TABLE ${shop}_live.assets(legacy_uri text PRIMARY KEY, sha256 text NOT NULL, extension text NOT NULL, byte_count bigint NOT NULL);
  CREATE TABLE ${shop}_live.gallery(gallery_id text PRIMARY KEY, owner_shop text NOT NULL, shared boolean NOT NULL DEFAULT false, legacy_uri text NOT NULL, brand text NOT NULL DEFAULT '', model text NOT NULL DEFAULT '', color text NOT NULL DEFAULT '', edition text NOT NULL DEFAULT '', attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
  CREATE TABLE ${shop}_live.templates(template_id text PRIMARY KEY, shop_id text NOT NULL, name text NOT NULL, configurations jsonb NOT NULL DEFAULT '[]'::jsonb, attrs jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1);
  CREATE TABLE ${shop}_live.configurations(configuration_id text PRIMARY KEY, shop_id text NOT NULL, product_id text NOT NULL, name text NOT NULL, sku text NOT NULL DEFAULT '', spu text NOT NULL DEFAULT '', workspace_order numeric NOT NULL DEFAULT 1, workbench_price_cents bigint, fields jsonb NOT NULL DEFAULT '{}'::jsonb, design jsonb NOT NULL DEFAULT '{}'::jsonb, version bigint NOT NULL DEFAULT 1, archived_at timestamptz);
  CREATE TABLE ${shop}_live.save_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, PRIMARY KEY(workspace_id, actor_uid, operation_id));
  CREATE TABLE ${shop}_live.catalog_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, PRIMARY KEY(workspace_id, actor_uid, operation_id));
  CREATE TABLE ${shop}_live.workspace_receipts(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, shop_id text NOT NULL, kind text NOT NULL, request_sha256 text NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id));
  CREATE TABLE ${shop}_live.workspace_audit(workspace_id text NOT NULL, actor_uid text NOT NULL, operation_id uuid NOT NULL, position integer NOT NULL, resource_id text NOT NULL, action text NOT NULL, previous_version bigint, next_version bigint NOT NULL, request_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id, actor_uid, operation_id, position));
  CREATE OR REPLACE FUNCTION ${shop}_live.catalog_is_operator() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $op$
   SELECT EXISTS(
    SELECT 1 FROM nas_business.members m JOIN nas_business.shop_roles r USING(workspace_id,uid)
    WHERE m.workspace_id=current_setting('${shop}_live.catalog_workspace',true)
      AND m.uid=current_setting('${shop}_live.catalog_uid',true)
      AND m.enabled AND r.shop_id='${shop}' AND r.role='operations'
   );
  $op$;
 `);
 await db.query(`INSERT INTO ${shop}_live.shops(shop_id,profile,settings) VALUES($1,$2::jsonb,$3::jsonb)`,[
  shop,
  JSON.stringify({id:shop}),
  JSON.stringify(initialShopSettings[shop])
 ]);
}

let pending=Promise.resolve();
const pool={
 query:db.query.bind(db),
 async connect(){
  const wait=pending;let unlock;
  pending=new Promise(resolve=>{unlock=resolve;});
  await wait;
  return {query:(sql,args)=>db.query(sql,args),release:unlock};
 }
};

const shopStores=new Map(['intel','gigabyte','jonsbo'].map(shopId=>[
 shopId,
 new LiveStore(scopedDatabase(pool,shopId),{shopId,writable:true,catalogWritable:true,workspaceWritable:true})
]));

const srv=serve({
 shopStores,
 authenticate:async h=>{
  const uid=h?.slice(7);
  if(uid!=='op')throw new Fault('UNAUTHENTICATED',401);
  return {uid,workspaceId:'w'};
 }
});
await new Promise(r=>srv.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+srv.address().port;

async function api(path,{method='GET',body,shop='intel'}={}){
 const sep=path.includes('?')?'&':'?';
 return new Promise((resolve,reject)=>{
  const req=testHttp(`${origin}/api/v1/operations/${path}${sep}shop_id=${shop}`,{
   method,
   headers:{
    'content-type':'application/json',
    authorization:'Bearer op'
   }
  },res=>{
   const chunks=[];
   res.on('data',c=>chunks.push(c));
   res.on('error',reject);
   res.on('end',()=>{
    try{resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))});}
    catch(e){reject(e);}
   });
  });
  req.on('error',reject);
  req.end(body===undefined?undefined:JSON.stringify(body));
 });
}

test.after(async()=>{
 await new Promise(r=>srv.close(r));
 await db.close();
});

test('NAS API：posterShopName 与 posterTemplate 持久化回读、与 erpShopName 隔离、三店隔离及乐观锁保护',async()=>{
 const cat0=await api('workspace-catalog',{shop:'intel'});
 assert.equal(cat0.status,200,JSON.stringify(cat0.body));
 const v0=cat0.body.data.settingsVersion;
 assert.equal(cat0.body.data.shopSettings.intel.erpShopName,'DY-英特尔ERP映射名');

 // 1. 保存 intel 的 posterShopName 与深色 posterTemplate
 const intelTpl=defaultShopPosterTemplate('intel','dark');
 intelTpl.brandText='intel.pro';
 intelTpl.fontFamily='抖音美好体';
 intelTpl.skuMode='dedicated';
 intelTpl.upgradeSize=18;
 intelTpl.upgradeWeight=700;
 intelTpl.caseVisible=false;
 intelTpl.footerText='英特尔隔离持久化页脚';

 const save1=await api('workspace/settings',{
  method:'POST',
  shop:'intel',
  body:{
   operation_id:randomUUID(),
   changes:[{
    id:'intel',
    action:'replace',
    expected_version:v0,
    fields:{posterShopName:'英特尔展示店名V2',posterTemplate:intelTpl}
   }]
  }
 });
 assert.equal(save1.status,200,JSON.stringify(save1.body));
 const v1=save1.body.data.changes[0].version;
 assert.equal(v1,'1');

 // 2. 重读核验：posterShopName & posterTemplate 持久化，erpShopName / erpShopId / coupon 丝毫未受影响
 const cat1=await api('workspace-catalog',{shop:'intel'});
 const savedIntel=cat1.body.data.shopSettings.intel;
 assert.equal(savedIntel.posterShopName,'英特尔展示店名V2');
 assert.deepEqual(savedIntel.posterTemplate,intelTpl);
 assert.equal(savedIntel.erpShopName,'DY-英特尔ERP映射名');
 assert.equal(savedIntel.erpShopId,'76');
 assert.equal(savedIntel.coupon,200);

 // 3. 单独更新 erpShopName，确认不会破坏已保存的 posterShopName 与 posterTemplate
 const saveErp=await api('workspace/settings',{
  method:'POST',
  shop:'intel',
  body:{
   operation_id:randomUUID(),
   changes:[{
    id:'intel',
    action:'replace',
    expected_version:v1,
    fields:{erpShopName:'DY-英特尔新ERP映射名'}
   }]
  }
 });
 assert.equal(saveErp.status,200,JSON.stringify(saveErp.body));
 const v2=saveErp.body.data.changes[0].version;
 assert.equal(v2,'2');
 const cat2=await api('workspace-catalog',{shop:'intel'});
 assert.equal(cat2.body.data.shopSettings.intel.erpShopName,'DY-英特尔新ERP映射名');
 assert.equal(cat2.body.data.shopSettings.intel.posterShopName,'英特尔展示店名V2');
 assert.deepEqual(cat2.body.data.shopSettings.intel.posterTemplate,intelTpl);

 // 4. 跨店隔离核验：gigabyte 与 jonsbo 均不受 intel 修改串扰，且可独立保存自身样式
 const gigaCat=await api('workspace-catalog',{shop:'gigabyte'});
 const jonsboCat=await api('workspace-catalog',{shop:'jonsbo'});
 assert.equal(gigaCat.body.data.shopSettings.gigabyte.posterShopName,undefined);
 assert.equal(gigaCat.body.data.shopSettings.gigabyte.posterTemplate,undefined);
 assert.equal(jonsboCat.body.data.shopSettings.jonsbo.posterShopName,undefined);

 const gigaTpl=defaultShopPosterTemplate('gigabyte','light');
 gigaTpl.footerText='技嘉独立页脚';
 const saveGiga=await api('workspace/settings',{
  method:'POST',
  shop:'gigabyte',
  body:{
   operation_id:randomUUID(),
   changes:[{
    id:'gigabyte',
    action:'replace',
    expected_version:gigaCat.body.data.settingsVersion,
    fields:{posterShopName:'技嘉独立展示名',posterTemplate:gigaTpl}
   }]
  }
 });
 assert.equal(saveGiga.status,200,JSON.stringify(saveGiga.body));
 const intelAfterGiga=(await api('workspace-catalog',{shop:'intel'})).body.data.shopSettings.intel;
 assert.equal(intelAfterGiga.posterShopName,'英特尔展示店名V2');
 assert.equal(intelAfterGiga.posterTemplate.footerText,'英特尔隔离持久化页脚');

 // 5. 非法颜色、越界字号、非法字重、未知字段与超长/控制字符店名必须被拒绝（400 VALIDATION_FAILED）
 const reject=async fields=>{
  const res=await api('workspace/settings',{
   method:'POST',
   shop:'intel',
   body:{
    operation_id:randomUUID(),
    changes:[{id:'intel',action:'replace',expected_version:v2,fields}]
   }
  });
  assert.equal(res.status,400,JSON.stringify(res.body));
  assert.equal(res.body.error,'VALIDATION_FAILED');
 };
 await reject({posterTemplate:{...intelTpl,palette:{...intelTpl.palette,bg:'rgb(0,0,0)'}}});
 await reject({posterTemplate:{...intelTpl,upgradeSize:25}});
 await reject({posterTemplate:{...intelTpl,upgradeSize:9}});
 await reject({posterTemplate:{...intelTpl,upgradeWeight:550}});
 await reject({posterTemplate:{...intelTpl,unknownKey:'bad'}});
 await reject({posterShopName:'超'.repeat(61)});
 await reject({posterShopName:'非法\x07字符'});

 // 6. 乐观锁版本冲突保护（传入旧版本 v1 必须返回 409 VERSION_CONFLICT）
 const stale=await api('workspace/settings',{
  method:'POST',
  shop:'intel',
  body:{
   operation_id:randomUUID(),
   changes:[{
    id:'intel',
    action:'replace',
    expected_version:v1,
    fields:{posterShopName:'过期提交'}
   }]
  }
 });
 assert.equal(stale.status,409,JSON.stringify(stale.body));
 assert.equal(stale.body.error,'VERSION_CONFLICT');
 assert.equal(stale.body.details.current_version,v2);
});
