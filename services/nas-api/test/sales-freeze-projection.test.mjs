// 隔离 PostgreSQL 验证冻结文本、排序精度和 RLS；所有配置均为合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {clearFreeze,createLanSalesSnapshot,freezeProduct,readSalesReview,salesShops,validateThaw} from '../src/lan-sales-snapshot.mjs';
import {scopedDatabase} from '../src/shop-scope.mjs';

const migration=await readFile(new URL('../sql/036-sales-link-freeze.sql',import.meta.url),'utf8');

test('三店冻结投影保持原始键序、精确排序、回执独立和运行账号权限',async()=>{
 const seed=new PGlite();
 await seed.exec('CREATE DATABASE diy_workbench');
 const pg=new PGlite({loadDataDir:await seed.dumpDataDir(),database:'diy_workbench'});
 await seed.close();
 try{
  let queue=Promise.resolve();
  const pool={connect(){return new Promise(resolve=>{
   queue=queue.then(()=>new Promise(next=>resolve({query:(sql,args)=>pg.query(sql,args),release:next})));
  });},query:(sql,args)=>pg.query(sql,args)};
  const shops=new Map();
  for(const shop of Object.keys(salesShops)){
   const ns=shop+'_live',role='diy_api_'+shop+'_production';
   await pg.exec(`CREATE SCHEMA ${ns}; CREATE ROLE ${role}; GRANT USAGE ON SCHEMA ${ns} TO ${role};
    CREATE FUNCTION ${ns}.catalog_is_operator() RETURNS boolean LANGUAGE sql STABLE AS $op$
     SELECT current_setting('fixture.operator',true)='yes' $op$;
    CREATE TABLE ${ns}.shops(shop_id text,settings jsonb);
    INSERT INTO ${ns}.shops VALUES('${shop}','{}');
    CREATE TABLE ${ns}.intel_settings_overrides(shop_id text,settings jsonb,version bigint);
    CREATE TABLE ${ns}.sources(source_id text,version bigint,attrs jsonb,goodsid text,name text,owner_shop text,shared boolean);
    CREATE TABLE ${ns}.configurations(shop_id text,product_id text,configuration_id text,version bigint,spu text,archived_at timestamptz,
     workspace_order numeric,workbench_price_cents bigint,fields jsonb);
    CREATE TABLE ${ns}.configuration_documents(shop_id text,configuration_id text,document jsonb);`);
   const db=scopedDatabase(pool,shop);
   shops.set(shop,db);
   // 两个精确次序在 JS Number 中相同，与 ID 字母序相反。
   for(const [id,product,order] of [['z','online','1.0000000000000000001'],['a','peer','1.0000000000000000002']]){
    await db.query("INSERT INTO intel_live.configurations VALUES($1,$2,$3,1,'123',NULL,$4,590000,'{}')",[shop,product,id,order]);
    await db.query('INSERT INTO intel_live.configuration_documents VALUES($1,$2,$3)',[shop,id,{
     productId:product,skuId:'sku-'+id,name:'现有配置',actualParts:[{lineId:'part-A',slot:'配件',qty:2,goodsId:'123',name:'原配件'}],
     parts:[],addons:[],
    }]);
   }
   await pg.exec(`GRANT SELECT ON ALL TABLES IN SCHEMA ${ns} TO ${role}`);
  }
  await pg.exec(migration);await pg.exec(migration);
  const snapshot=async()=>JSON.parse((await createLanSalesSnapshot(shops).latest()).data);
  const before=await snapshot();
  for(const [shop,db] of shops){
   const ns=shop+'_live',role='diy_api_'+shop+'_production',op=randomUUID();
   await pg.exec('SET ROLE '+role);
   const peer=shop==='intel'?'gigabyte':'intel';
   await assert.rejects(pg.query('SELECT content_text FROM '+peer+'_live.sales_link_freezes'),{code:'42501'});
   assert.equal((await readSalesReview(db,shop)).settingsVersion,null);
   await assert.rejects(freezeProduct(db,shop,'online',op),{code:'42501'});
   await pg.exec("SET fixture.operator='yes'");
   await freezeProduct(db,shop,'online',op);
   await pg.exec("SET fixture.operator='no'");
   assert.equal((await db.query("SELECT count(*)::int n FROM intel_live.sales_frozen_skus")).rows[0].n,1);
   await clearFreeze(db,shop,'online');
   // 没有绑定运营账号的 DELETE 不可见目标；占用记录仍存在。
   assert.equal((await db.query("SELECT count(*)::int n FROM intel_live.sales_link_freezes")).rows[0].n,1);
   await pg.exec("RESET ROLE");
   await pg.exec(`UPDATE ${ns}.configurations SET fields='{"productDraft":true}',version=2 WHERE product_id='online'`);
  }
  const after=await snapshot();
  assert.equal(after.revision,before.revision);
  assert.equal(JSON.stringify(after.configurations),JSON.stringify(before.configurations));
  for(const [shop,db] of shops){
   const ns=shop+'_live';
   await assert.rejects(validateThaw(db,shop,'online'),{code:'SALES_PROJECTION_EMPTY'});
   await pg.exec(`UPDATE ${ns}.configurations SET fields='{}'; UPDATE ${ns}.configuration_documents
    SET document=document||'{"name":"","shortName":""}' WHERE configuration_id='z'`);
   await assert.rejects(validateThaw(db,shop,'online'),{code:'SALES_PROJECTION_INVALID',details:{configuration_id:'z',field:'spu/name'}});
   await pg.exec(`UPDATE ${ns}.configuration_documents SET document=document||'{"name":"新版"}' WHERE configuration_id='z'`);
   await validateThaw(db,shop,'online');await clearFreeze(db,shop,'online');
   assert.equal((await db.query('SELECT count(*)::int n FROM intel_live.sales_frozen_skus')).rows[0].n,0);
  }
  const last=await snapshot();
  for(const shop of shops.keys())assert.deepEqual(last.configurations.filter(c=>c.shop_id===shop).map(c=>c.name),['新版','现有配置']);
 }finally{await pg.close();}
});
