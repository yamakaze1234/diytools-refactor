// 仅使用虚构记录复现配置跳过、主索引、预设和增量置入的实际读写路径。
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {PGlite} from '../../../services/nas-api/node_modules/@electric-sql/pglite/dist/index.js';
import {LiveStore} from '../../../services/nas-api/src/live-store.mjs';
import {attach} from '../../../services/nas-api/tools/detail-map-acceptance.mjs';
import {insertDetailSamples} from '../../../services/nas-api/tools/detail-map-samples.mjs';
import {activeConfigs,activeCounts,autoSkippedConfigIds,plan,products,requiresReview,validate} from '../public/workbench/detail-map-model.js';
import {shops} from '../public/workbench/shops.js';

const shop=shops.find(entry=>entry.id==='intel');
const sample=(n,group=1)=>({
 shopId:'intel',workbenchProductId:'wb-'+group,productId:'0010'+group,spu:'0010'+group,name:'合成商品',
 configs:Array.from({length:n+1},(_,i)=>({id:`config-${group}-${i}`,version:i<5?'标准':'进阶',
  skuId:i===n?'':`03${group}${i}`,name:i===n?'颜值升级包':'合成配置 '+i,shortName:i===1?'升级包简称':'仅作检索'}))
});
const asRows=s=>s.configs.map(c=>({...c,shopId:s.shopId,productId:s.workbenchProductId,spu:s.spu,product:s.name}));
const dataFor=(s,counts,extra={})=>({
 schema:'doudian.detail-map.v1',shop:shop.name,productId:s.productId,spu:s.spu,
 detected:{productId:s.productId,shop:shop.name,spu:s.spu},
 skus:s.configs.toReversed().map(c=>({skuId:c.skuId,images:[],names:[]})),
 detail:plan(Array.from({length:s.configs.length+4},(_,i)=>({url:'https://fixture.invalid/'+i})),2,counts),
 start:2,counts,specs:[],shared:[],warnings:[],...extra
});

for(const n of [10,15,17])test(`${n}+1 配置默认跳过无 SKU 升级包，反序采集 SKU 不改变配对`,()=>{
 const s=sample(n),p=products(asRows(s),shop)[0],last=p.configs.at(-1);
 assert.deepEqual(p.configs.map(c=>c.id),s.configs.map(c=>c.id));
 assert.deepEqual(p.skuIds,s.configs.map(c=>c.skuId));
 assert.equal(p.configs[1].suggestedSkip,true);
 assert.equal(last.suggestedSkip,true);
 assert.equal(activeConfigs(p).length,n+1);
 const legacy=validate(p,dataFor(s,p.counts));
 assert.equal(Object.hasOwn(legacy,'skippedConfigIds'),false);
 assert.equal(Object.hasOwn(legacy,'mappedConfigs'),false);
 const skipped=autoSkippedConfigIds(p),counts=activeCounts(p,skipped);
 assert.deepEqual(skipped,[last.id]);
 assert.deepEqual(counts,[5,n-5]);
 const map=validate(p,dataFor(s,counts,{skippedConfigIds:skipped}));
 assert.deepEqual(map.skippedConfigIds,skipped);
 assert.deepEqual(map.mappedConfigs.map(c=>c.id),p.configs.slice(0,-1).map(c=>c.id));
 assert.deepEqual(map.mappedConfigs.map(c=>[c.position,c.role,c.number]),map.detail
  .filter(r=>r.number!==null).map(r=>[r.position,r.role,r.number]));
 assert.throws(()=>validate(p,dataFor(s,p.counts,{skippedConfigIds:skipped})),/参与配置数量/);
});

test('自动跳过按原序匹配全名和简称，保留普通空 SKU 与至少一套配置',()=>{
 const configs=[
  {id:'short',shortName:'颜值',skuId:''},
  {id:'known',name:'升级包',skuId:'601'},
  {id:'unnamed',name:'常规',skuId:''},
  {id:'full',name:'旗舰升级包',skuId:''}
 ];
 assert.deepEqual(autoSkippedConfigIds({configs}),['short','full']);
 assert.deepEqual(autoSkippedConfigIds({configs:[configs[0],configs[3]]}),[]);
});

test('跳过无 SKU 升级包后仅接受完全匹配的 SKU，保存端拒绝外来错号',async t=>{
 const db=await fixture(),s=sample(10);
 t.after(()=>db.close());
 await insertDetailSamples(db,payload(s));
 const {request,close}=await pipe(db);
 t.after(close);
 const p=products(asRows(s),shop)[0],skippedConfigIds=autoSkippedConfigIds(p);
 const skus=dataFor(s,p.counts).skus.filter(row=>row.skuId);
 const old=dataFor(s,p.counts,{skus});
 assert.match(validate(p,old).differences.join(' '),/SKU 缺项 · 工作台 10\/11/);
 const selected=validate(p,dataFor(s,activeCounts(p,skippedConfigIds),
  {skus,skippedConfigIds,reviewedDifferences:true,confirmedAt:'2026-12-19'}));
 assert.deepEqual(selected.differences,[]);
 const foreign={...selected,skus:[{...skus[0],skuId:'99999'},...skus.slice(1)]};
 const preview=validate(p,foreign,null,false,true);
 assert.equal(preview.associationConflict,true);
 assert.match(preview.differences.join(' '),/SKU 关联冲突.*工作台 10\/10/);
 assert.throws(()=>validate(p,foreign),/SKU 关联冲突/);
 assert.match((await request('save',{map:foreign})).error,/SKU 关联冲突/);
 assert.deepEqual(await request('read'),{ok:true,value:null});
 const saved=await request('save',{map:selected});
 assert.equal(saved.ok,true,saved.error);
 assert.deepEqual(saved.value.differences,[]);
});

test('非法跳过拒绝，规范化按原顺序且只映射核验过的图序',()=>{
 const s=sample(10);
 // 两版交错时，版位由完整原顺序确定，版内配置按原顺序配图。
 const source=asRows(s);
 source.splice(1,0,source.splice(5,1)[0]);
 const p=products(source,shop)[0],ids=p.configs.map(c=>c.id);
 for(const skippedConfigIds of [null,{},[null],[''],['  '],['shared-other-key'],[ids[0],ids[0]],ids]){
  const m=dataFor(s,p.counts,{skippedConfigIds});
  assert.throws(()=>validate(p,m),/跳过配置|至少保留/);
  assert.throws(()=>validate(p,m,undefined,true,true),/跳过配置|至少保留/);
 }
 const requested=[ids[3],ids[0]],active=activeConfigs(p,requested),counts=activeCounts(p,requested);
 const m=validate(p,dataFor(s,counts,{skippedConfigIds:requested,mappedConfigs:[{id:'forged'}]}));
 assert.deepEqual(m.skippedConfigIds,[ids[0],ids[3]]);
 // 严格按工作台原顺序映射，绝不按版本名重排！
 assert.deepEqual(m.mappedConfigs.map(c=>c.id),active.map(c=>c.id));
 const raw=validate(p,dataFor(s,counts,{skippedConfigIds:requested,mappedConfigs:m.mappedConfigs}),undefined,true,true);
 assert.deepEqual(raw.skippedConfigIds,m.skippedConfigIds);
 assert.equal(Object.hasOwn(raw,'mappedConfigs'),false);
 assert.deepEqual(activeCounts(p,p.configs.filter(c=>c.version==='标准').map(c=>c.id)),[0,6]);
});

test('跳过变化需要确认、手调分段/合并无间隔不触发多余阻断，完整 SKU 冲突仍拒绝',()=>{
 const s=sample(10),p=products(asRows(s),shop)[0];
 const legacy=validate(p,dataFor(s,p.counts));
 const stable={...legacy,differences:[]};
 assert.equal(requiresReview(p,{...stable,skippedConfigIds:[]},stable),false);
 const skipped=[p.configs[0].id];
 const next={...validate(p,dataFor(s,[4,6],{skippedConfigIds:skipped})),differences:[]};
 assert.equal(requiresReview(p,next,stable),true);
 assert.equal(requiresReview(p,next,next),false);
 assert.equal(requiresReview(p,{...next,counts:[6,4]},next),false,'调整分段张数或合并无间隔不再触发多余确认阻断');
 const m=dataFor(s,[4,6],{skippedConfigIds:skipped});
 m.skus[0].skuId='99998';
 m.skus.at(-1).skuId='99999';
 assert.throws(()=>validate(p,m),/SKU 关联冲突/);
});

async function fixture(){
 const db=new PGlite();
 await db.exec(`CREATE SCHEMA intel_live; CREATE SCHEMA jonsbo_live;
  CREATE TABLE intel_live.products(shop_id text,product_id text,PRIMARY KEY(shop_id,product_id));
  CREATE TABLE intel_live.configurations(configuration_id text PRIMARY KEY,shop_id text,product_id text,
   name text,sku text,spu text,workspace_order int,workbench_price_cents int,fields jsonb,design jsonb,
   archived_at timestamp,version int DEFAULT 1,FOREIGN KEY(shop_id,product_id) REFERENCES intel_live.products);
  CREATE TABLE jonsbo_live.configurations(LIKE intel_live.configurations INCLUDING ALL);
  CREATE TABLE intel_live.bootstrap(shop_id text,loaded_at timestamptz);
  CREATE TABLE intel_live.shops(shop_id text,settings jsonb);
  CREATE TABLE intel_live.intel_settings_overrides(LIKE intel_live.shops);
  CREATE TABLE intel_live.parts(configuration_id text,part_kind text,position int,slot text,name text,qty int,goodsid text,attrs jsonb);
  INSERT INTO intel_live.bootstrap VALUES('intel',now()); INSERT INTO intel_live.shops VALUES('intel','{}');`);
 return db;
}
async function pipe(db){
 const input=new PassThrough(),output=new PassThrough();
 let pending=Promise.resolve();
 const underRole=fn=>{const next=pending.then(fn);pending=next.catch(()=>{});return next;};
 await attach({db,input,output,underRole});
 return {
  async request(action,body){
   const message=once(output,'data');
   input.write(JSON.stringify({action,shopId:shop.id,workbenchProductId:'wb-1',...body})+'\n');
   return JSON.parse((await message)[0].toString());
  },
  close(){input.end();output.end();}
 };
}
const payload=(...samples)=>({format:'detail-map-samples.v1',samples});

test('主索引返回同形配置，预设和定位独立并在重新打开数据库后回读',async t=>{
 const db=await fixture(),s=sample(10);
 t.after(()=>db.close());
 await insertDetailSamples(db,payload(s));
 const store=new LiveStore({connect:async()=>({query:db.query.bind(db),release(){}})},{workspaceWritable:true});
 for(const includeActualGoodsIds of [false,true]){
  const {summaries}=await store.workspaceIndex('intel',{includeActualGoodsIds});
  assert.deepEqual(summaries.map(({id,name,shortName,version,skuId})=>({id,name,shortName,version,skuId})),s.configs);
 }
 const io=await pipe(db);
 t.after(()=>io.close());
 const {request}=io;
 const preset={counts:[4,5],skippedConfigIds:[s.configs.at(-1).id,s.configs[0].id]};
 const canonical={...preset,skippedConfigIds:preset.skippedConfigIds.toReversed()};
 assert.deepEqual(await request('read-preset'),{ok:true,value:null});
 assert.deepEqual(await request('save-preset',{preset}),{ok:true,value:canonical});
 assert.deepEqual(await request('read'),{ok:true,value:null});
 for(const bad of [{...preset,counts:[5,5]},{...preset,counts:[0,9]},
  {...preset,skippedConfigIds:[s.configs[0].id,s.configs[0].id]},
  {...preset,skippedConfigIds:['other-wb-config']},{...preset,skippedConfigIds:s.configs.map(c=>c.id)}]){
  assert.equal((await request('save-preset',{preset:bad})).ok,false);
 }
 assert.match((await request('save-preset',{shopId:'jonsbo',preset})).error,/不存在/);
 assert.match((await request('save-preset',{workbenchProductId:'other-key',preset})).error,/不存在/);
 assert.deepEqual(await request('read-preset'),{ok:true,value:canonical});
 const item=products(asRows(s),shop)[0];
 const old=validate(item,dataFor(s,item.counts,{confirmedAt:'2026-01-01'}));
 const receipt=await request('save',{map:{...old,reviewedDifferences:true}});
 assert.equal(receipt.ok,true,receipt.error);
 assert.equal(Object.hasOwn(receipt.value,'skippedConfigIds'),false);
 const changed=validate(item,dataFor(s,preset.counts,{skippedConfigIds:preset.skippedConfigIds,confirmedAt:'2026-01-02'}));
 assert.match((await request('save',{map:changed})).error,/重新核对/);
 const saved=await request('save',{map:{...changed,reviewedDifferences:true}});
 assert.equal(saved.ok,true,saved.error);
 assert.deepEqual(saved.value.skippedConfigIds,canonical.skippedConfigIds);
 assert.equal(saved.value.mappedConfigs.length,9);

 const reopened=new PGlite({loadDataDir:await db.dumpDataDir()});
 t.after(()=>reopened.close());
 const restored=await pipe(reopened);
 t.after(()=>restored.close());
 assert.deepEqual(await restored.request('read-preset'),{ok:true,value:canonical});
 assert.deepEqual(await restored.request('read'),saved);
});

test('重复置入跳过，保护已有数据、已存定位和归档身份，异常整批回滚',async t=>{
 const db=await fixture(),a=sample(10,1),b=sample(15,2),c=sample(17,3);
 t.after(()=>db.close());
 const io=await pipe(db);
 t.after(()=>io.close());
 const snapshots=async()=>({
  products:(await db.query('SELECT * FROM intel_live.products ORDER BY product_id')).rows,
  configs:(await db.query('SELECT * FROM intel_live.configurations ORDER BY configuration_id')).rows,
  maps:(await db.query('SELECT * FROM public.detail_maps ORDER BY internal_id')).rows,
  presets:(await db.query('SELECT * FROM public.detail_map_presets ORDER BY internal_id')).rows
 });
 assert.deepEqual((await insertDetailSamples(db,payload(a,b,c))).map(r=>r.inserted),[11,16,18]);
 await db.query(`UPDATE intel_live.configurations SET fields=fields||'{"manual":true}',archived_at=now() WHERE configuration_id=$1`,[a.configs[0].id]);
 await db.query('INSERT INTO public.detail_maps VALUES($1,$2,$3,$4)',['intel',b.workbenchProductId,b.productId,'{"original":true}']);
 await io.request('save-preset',{workbenchProductId:c.workbenchProductId,preset:{counts:[5,12],skippedConfigIds:[c.configs.at(-1).id]}});
 const baseline=await snapshots();
 assert.deepEqual((await insertDetailSamples(db,payload(a,b,c))).map(r=>r.reason),
  ['existing-product','existing-location','existing-preset']);
 const d=sample(10,4),e=sample(10,5);
 d.configs[0].id=a.configs[0].id;
 assert.equal((await insertDetailSamples(db,payload(d)))[0].reason,'identity-conflict');
 assert.deepEqual(await snapshots(),baseline);
 d.configs[0].id='unoccupied';
 await db.exec(`ALTER TABLE intel_live.configurations ADD CHECK(product_id<>'wb-5')`);
 await assert.rejects(insertDetailSamples(db,payload(d,e)),/check constraint/);
 assert.deepEqual(await snapshots(),baseline);
});
