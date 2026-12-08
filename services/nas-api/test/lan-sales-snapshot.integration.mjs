
// 使用独立 PGlite、合成三店资料与自签测试 CA；不连接正式 NAS。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {request} from 'node:https';
import {readFile,writeFile,mkdtemp,stat,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {realpathSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {PGlite} from '@electric-sql/pglite';
import {serve} from '../src/http.mjs';
import {createLanSalesSnapshot,salesShops} from '../src/lan-sales-snapshot.mjs';
import {createInternalHostTax} from '../src/internal-host-tax.mjs';
import {scopedDatabase} from '../src/shop-scope.mjs';
import {createCustomPriceSync} from '../src/custom-price-sync.mjs';
import {LiveStore} from '../src/live-store.mjs';
import {defaultCustomPriceWho} from '../src/config.mjs';

export const fixtureToken='local-sales-fixture-token-with-32-bytes';
const part=(lineId,slot,goodsId,name,fields={})=>({lineId,slot,goodsId,name,qty:1,...fields});
const hash=value=>createHash('sha256').update(value).digest('hex');
const shopIds=Object.keys(salesShops);

export async function salesFixtures(){
 const pg=new PGlite();
 const schemas={intel:'intel_live',gigabyte:'gigabyte_live',jonsbo:'jonsbo_live'};
 for(const [shop,schema] of Object.entries(schemas)){
  await pg.exec("CREATE SCHEMA "+schema+"; SET search_path="+schema+";"+
   "CREATE TABLE configurations(configuration_id text,shop_id text,spu text,workspace_order numeric,version bigint,workbench_price_cents bigint,fields jsonb,archived_at timestamptz);"+
   "CREATE TABLE configuration_documents(configuration_id text,shop_id text,document jsonb);"+
   "CREATE TABLE sources(source_id text, name text, goodsid text, attrs jsonb, owner_shop text, shared boolean, version bigint DEFAULT 1);"+
   "CREATE TABLE shops(shop_id text,settings jsonb); CREATE TABLE intel_settings_overrides(shop_id text,settings jsonb);"+
   "CREATE TABLE costs(goodsid text,version bigint,attrs jsonb,erp numeric,tax numeric,owner_shop text,shared boolean);"+
   "CREATE TABLE intel_cost_overrides(goodsid text PRIMARY KEY,document jsonb,version bigint);"+
   "CREATE FUNCTION catalog_is_operator() RETURNS boolean LANGUAGE sql AS 'SELECT true';"+
   "CREATE TABLE save_receipts(workspace_id text,actor_uid text,operation_id text);"+
   "CREATE TABLE catalog_receipts(workspace_id text,actor_uid text,operation_id text);"+
   "CREATE TABLE workspace_receipts(workspace_id text,actor_uid text,operation_id text,shop_id text,kind text,request_sha256 text,result jsonb);"+
   "CREATE TABLE workspace_audit(workspace_id text,actor_uid text,operation_id text,position integer,resource_id text,action text,previous_version text,next_version text,request_id text);");
  await pg.query("INSERT INTO shops VALUES($1,'{}')",[shop]);
 }
 async function insert(shop,id,doc,fields={},archive=null,price=599900,spu='3797783988790231207'){
  const schema=schemas[shop];
  await pg.query("INSERT INTO "+schema+".configurations VALUES($1,$2,$3,1.5,1,$4,$5,$6)",[id,shop,spu,price,fields,archive]);
  await pg.query("INSERT INTO "+schema+".configuration_documents VALUES($1,$2,$3)",[id,shop,{
   name:'配置 '+shop,productId:'product',product:'合成整机',shortName:'示例',version:'进阶版',installment:6,
   parts:[],actualParts:[],addons:[],profit:999,internalNote:'PRIVATE_SENTINEL',caseImage:'/images/private',...doc,
  }]);
 }
 const cooler=part('cooler','散热','439662','240 水冷',{sourceId:'cooler-src',upgrade:'水冷升级'});
 const ram=part('ram','内存','436799','16G 内存');
 const cpu=part('cpu','CPU','29156','Intel 酷睿 I5 12490F 盒');
 await insert('intel','active',{parts:[cooler,ram,cpu],actualParts:[cooler,ram,cpu],skuId:'610001',
  addons:[{sourceId:'cooler-src',text:'+200元升级360水冷',goodsId:'375673',qty:1,priceCents:20000,note:'PRIVATE_SENTINEL'}]});
 await insert('intel','no-gpu',{name:'纯核显待核价',actualParts:[part('special','显卡','','无独显',{specialComponent:true})]},
  {},null,0);
 for(const [id,fields,archived,spu] of [
  ['draft',{productDraft:true},null,'1'],['empty',{emptyLinkDraft:true},null,'1'],
  ['template',{productCategory:'主机模板'},null,'1'],['archive',{},'2026-11-29','1'],['no-spu',{},null,' '],
 ])await insert('intel',id,{},fields,archived,1,spu);
 // 两店允许各自使用相同配置 ID；技嘉资料用标准接口店名。
 await insert('gigabyte','active',{actualParts:[part('psu','电源','','待匹配电源')]},{},null,459900,'3784578033684447503');
 const legacy=part('legacy','硬盘','123','旧硬盘',{sourceId:'legacy',upgrade:'硬盘升级'});
 await insert('jonsbo','active',{parts:[legacy],actualParts:[legacy]}, {},null,629900,'3740251314878283861');
 await pg.query("INSERT INTO jonsbo_live.sources(source_id,name,goodsid,attrs,owner_shop,shared) VALUES('legacy','旧硬盘','123',$1,'jonsbo',false)",[
  {addonText:'硬盘升级',addonGoodsId:'456',addonPriceCents:9900}]);
 await pg.query("INSERT INTO intel_live.sources(source_id,name,goodsid,attrs,owner_shop,shared) VALUES('cooler-target','360 水冷','375673','{}','intel',false)");
 await pg.query("INSERT INTO intel_live.costs VALUES('29156',1,'{}',850,780,'intel',false),('439662',1,'{}',335,NULL,'intel',false),('99999',1,'{}',NULL,NULL,'intel',false)");
 await pg.query("INSERT INTO intel_live.intel_cost_overrides VALUES('29156',$1,2),('375673',$2,2)",[
  {tax:815,erp:850,nasManualTax:true,taxUpdatedAt:'2026-11-25T12:00:00Z'}, {tax:450,erp:450,nasProvisionalTax:true},
 ]);
 await pg.query("INSERT INTO gigabyte_live.costs VALUES('29156',1,'{}',850,800,'gigabyte',false)");
 await pg.query("INSERT INTO gigabyte_live.sources(source_id,name,goodsid,attrs,owner_shop,shared) VALUES('cpu-fallback','来源 CPU','29156','{}','gigabyte',false)");
 let queue=Promise.resolve();
 function pool(){
  return {
   connect(){
    return new Promise((resolve,reject)=>{
     const next=queue.then(()=>new Promise(done=>resolve({
      query:(sql,params)=>pg.query(sql,params),release:done,
     })));
     queue=next.catch(reject);
    });
   },
  };
 }
 const databases=new Map(shopIds.map(shop=>[shop,scopedDatabase(pool(),shop)]));
 const change=async()=>{
  await pg.query("UPDATE gigabyte_live.configurations SET archived_at=now() WHERE configuration_id='active'");
  await pg.query("UPDATE intel_live.configuration_documents SET document=jsonb_set(jsonb_set(document,'{addons,0,priceCents}','25000'),'{addons,0,text}',to_jsonb('+250元升级360水冷'::text)) WHERE configuration_id='active'");
  await pg.query("UPDATE intel_live.configurations SET version=2 WHERE configuration_id='active'");
 };
 const changeSource=()=>pg.query("UPDATE jonsbo_live.sources SET version=version+1, attrs=attrs||$1::jsonb WHERE source_id='legacy'",[{addonGoodsId:'789'}]);
 return {databases,change,changeSource,close:()=>pg.close()};
}

export async function fixtureServer(fixture,tls,options={}){
 const deps={lanSalesSnapshot:createLanSalesSnapshot(fixture.databases,{refreshMs:0,...options}),
  internalHostTax:createInternalHostTax(fixture.databases,fixtureToken,{refreshMs:0,...options}),
  authenticate(){throw Error('不应进入通用认证');},deploymentId:'intel-production-fixture'};
 return {deps,server:serve(deps,tls)};
}
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const close=server=>new Promise(resolve=>server.close(resolve));

if(process.argv[1]&&realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url)))test('三店 SQL、局域网 TLS、匿名快照及独立核算价端到端',async()=>{
 const [, ,keyFile,certFile,caFile]=process.argv;
 assert.ok(caFile,'指定本机测试 key、cert、ca 路径');
 const tls={key:await readFile(keyFile),cert:await readFile(certFile),network:'127.0.0.0',prefix:24};
 const ca=await readFile(caFile);
 const fixture=await salesFixtures();
 const {deps,server}=await fixtureServer(fixture,tls);
 const blocked=serve(deps,{...tls,network:'192.168.201.0'});
 const disabled=serve({},tls);
 const servers=[server,blocked,disabled];
 const get=(url,headers={},target=server,method='GET')=>new Promise((resolve,reject)=>{
  const req=request({hostname:'127.0.0.1',port:target.address().port,path:url,method,ca,headers},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
  });
  req.on('error',reject);req.end();
 });
 const manifestPath='/sales-snapshot/v1/manifest',snapPath='/sales-snapshot/v1/snapshot',costPath='/internal-costs/v1/host-tax';
 const parse=result=>JSON.parse(result.body);
 const auth={authorization:'Bearer '+fixtureToken};
 try{
  await Promise.all(servers.map(listen));
  assert.equal((await get(manifestPath,{'x-forwarded-for':'192.168.201.4'},blocked)).status,403);
  assert.equal((await get(costPath,auth,blocked)).status,403);
  assert.equal((await get(manifestPath,{},disabled)).status,404);
  assert.equal((await get(costPath,auth,disabled)).status,404);
  assert.equal((await get(manifestPath+'?bad=x')).status,400);
  assert.equal((await get(manifestPath,{},server,'HEAD')).status,405);
  assert.equal((await get(snapPath+'?revision=bad')).status,400);
  const manifest=parse(await get(manifestPath));
  assert.deepEqual(manifest.shops.map(s=>s.count),[2,1,1]);
  const path=snapPath+'?revision='+encodeURIComponent(manifest.revision);
  const plain=await get(path,{'accept-encoding':'gzip;q=0'});
  const zip=await get(path,{'accept-encoding':'br, gzip'});
  const snap=parse(plain);
  assert.deepEqual(gunzipSync(zip.body),plain.body);
  assert.equal(hash(zip.body),manifest.gzip_sha256);
  assert.equal(zip.body.length,manifest.gzip_size_bytes);
  assert.equal(hash(plain.body),manifest.snapshot_sha256);
  assert.equal(plain.headers['x-content-type-options'],'nosniff');
  const forbidden=/^(?:erp|tax|taxOverride|profit|cost|margin|coupon|pricingRule|profitAlert|deletedAt|internalNote|caseImage|note)$/i;
  function scan(value){
   if(value&&typeof value==='object')for(const [key,child] of Object.entries(value)){assert.doesNotMatch(key,forbidden);scan(child);}
   else if(typeof value==='string')assert.doesNotMatch(value,/PRIVATE_SENTINEL|\/images\/private/);
  }
  scan(snap);
  assert.equal(snap.shops[1].shop_name,'技嘉旗舰店');
  const conditional=await get(path,{'if-none-match':'W/'+plain.headers.etag});
  assert.equal(conditional.status,304);
  assert.equal(conditional.headers['x-snapshot-revision'],manifest.revision);
  assert.equal(conditional.headers['cache-control'],'no-store');
  assert.equal((await get(costPath)).status,401);
  assert.equal((await get(costPath,{authorization:'Bearer incorrect'})).status,401);
  assert.equal((await get(costPath+'?bad=x',auth)).status,400);
  const cost=await get(costPath,{...auth,'accept-encoding':'gzip'});
  const items=JSON.parse(gunzipSync(cost.body)).items;
  assert.deepEqual(items.map(x=>[x.goods_id,x.name,x.cost_cents,x.basis,x.has_shop_diff]),[
   ['29156','来源 CPU',81500,'manual_tax',false],
  ]);
  assert.equal((await get(costPath,{...auth,'if-none-match':cost.headers.etag})).status,304);
  await fixture.change();
  const current=parse(await get(manifestPath));
  assert.notEqual(current.revision,manifest.revision);
  assert.deepEqual(current.shops.map(s=>s.count),[2,0,1]);
  assert.deepEqual((await get(path)).body,plain.body);
  assert.equal(parse(await get(snapPath)).configurations[0].addons[0].additional_price_cents,25000);
  // 只改测试来源的版本和目标货号，已保存旧配置也应读到新的销售快照。
  const originalOffer=snap.configurations.find(row=>row.shop_id==='jonsbo').addons[0];
  assert.equal(originalOffer.items[0].goods_id,'456');
  await fixture.changeSource();
  const refreshed=parse(await get(snapPath));
  assert.notEqual(refreshed.revision,current.revision);
  assert.equal(refreshed.configurations.find(row=>row.shop_id==='jonsbo').addons[0].items[0].goods_id,'789');
  // 真正通过 LiveStore 写成本事务，观察提交回调和三店读取驱动的临时价格文件。
  const testRoot=process.env.NAS_CUSTOM_PRICE_TEST_ROOT;
  const dir=await mkdtemp(join(testRoot||tmpdir(),'nas-price-tls-'));
  const filePath=join(dir,'自定义价格.json'),statePath=join(dir,'state.json');
  const read=async path=>JSON.parse(await readFile(path,'utf8'));
  const waitFor=async f=>{
   for(let i=0;i<100;i++){if(await f())return;await delay(25);}
   throw Error('等候隔离价格文件超时');
  };
  const custom={name:'大象手加',price:81,who:['额外员工'],scope:'erp'};
  const staff=['何江'],errors=[];
  let events=0;
  const sync=createCustomPriceSync({databases:fixture.databases,filePath,statePath,
   initialDelayMs:15000,debounceMs:0,logger:msg=>errors.push(msg)});
  try{
   await writeFile(filePath,JSON.stringify({v:1,at:'2026-01-01 00:00:00',enabled:true,items:{
    '29156':{name:'管理员 CPU',price:18,who:staff,scope:'erp'},'662233':custom,
   }}));
   const store=new LiveStore(fixture.databases.get('intel'),{workspaceWritable:true,onCostCommitted(){events++;sync.trigger();}});
   const member={workspaceId:'fixture',uid:'fixture-user'};
   const body={operation_id:randomUUID(),changes:[
    {id:'29156',action:'tax_edit',expected_version:'2',fields:{tax:700}},
    {id:'375673',action:'tax_edit',expected_version:'2',fields:{tax:451.25}},
   ]};
   sync.start();
   const saved=await store.workspaceMaintain(member,'intel','costs',body,randomUUID());
   await waitFor(async()=>{try{return (await read(statePath)).managed_gids['29156']?.price===700;}catch{return false;}});
   const first=await read(filePath);
   assert.deepEqual(first.items['29156'],{name:'管理员 CPU',price:700,who:staff,scope:'host'});
   assert.deepEqual(first.items['375673'],{name:'360 水冷',price:451.25,who:[...defaultCustomPriceWho],scope:'host'});
   assert.deepEqual(first.items['662233'],custom);
   assert.deepEqual(Object.keys(first).sort(),['at','enabled','items','v']);
   assert.equal(events,1);
   assert.deepEqual(await store.workspaceMaintain(member,'intel','costs',body,randomUUID()),saved);
   assert.equal(events,1);
   const before=(await stat(filePath,{bigint:true})).mtimeNs;
   sync.trigger();
   await delay(150);
   assert.equal((await stat(filePath,{bigint:true})).mtimeNs,before);
   if(process.env.NAS_CUSTOM_PRICE_CLOSURE_FIXTURE)
    await writeFile(process.env.NAS_CUSTOM_PRICE_CLOSURE_FIXTURE,JSON.stringify(first,null,1));
   // 模拟大象管理员保存时仅写原生 schema；侧车仍然独立持有归属。
   await writeFile(filePath,JSON.stringify({v:first.v,at:'2026-12-01 15:00:00',enabled:first.enabled,items:first.items}));
   await store.workspaceMaintain(member,'intel','costs',{operation_id:randomUUID(),changes:[
    {id:'29156',action:'tax_resume',expected_version:'3',fields:{tax:780}},
   ]},randomUUID());
   await waitFor(async()=>{try{return (await read(statePath)).managed_gids['29156']===undefined;}catch{return false;}});
   assert.equal((await read(filePath)).items['29156'],undefined);
   assert.deepEqual((await read(filePath)).items['662233'],custom);
   await writeFile(filePath,'{损坏');
   await store.workspaceMaintain(member,'intel','costs',{operation_id:randomUUID(),changes:[
    {id:'375673',action:'tax_resume',expected_version:'3',fields:{tax:450}},
   ]},randomUUID());
   await waitFor(()=>errors.length>0);
   assert.match(errors[0],/INVALID_CUSTOM_PRICE_DOCUMENT/);
   assert.equal(await readFile(filePath,'utf8'),'{损坏');
   assert.equal(events,3);
   scan(parse(await get(snapPath)));
  }finally{
   await sync.stop();
   if(!testRoot)await rm(dir,{recursive:true});
  }
 }finally{
  await Promise.all(servers.map(close));
  await fixture.close();
 }
});
