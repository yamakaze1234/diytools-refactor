
import test from 'node:test';
import assert from 'node:assert/strict';
import {hostTaxItems,createInternalHostTax} from '../src/internal-host-tax.mjs';
import {settings} from '../src/config.mjs';
import {salesShops} from '../src/lan-sales-snapshot.mjs';

const row=(goodsid,document)=>({goodsid,document});
test('仅发非暂代人工价，按时间与固定店序决胜并回退来源名',()=>{
 const result=hostTaxItems([[
  row('1',{nasManualTax:true,tax:100,erpName:'ERP 名',name:'旧名',taxUpdatedAt:'2026-01-01'}),
  row('2',{nasManualTax:true,tax:0}),row('3',{tax:null,nasManualTax:true,erp:0}),
  row('4',{nasManualTax:false,tax:99}),row('5',{erp:18}),
  row('6',{nasManualTax:true,tax:15,taxUpdatedAt:'2026-01-01',globalTax:{value:15,at:'2026-03-03'}}),
  row('bad',{nasManualTax:true,tax:90}),
 ],[
  row('1',{nasManualTax:true,tax:110,nasProvisionalTax:true,taxUpdatedAt:'2026-01-03'}),
  row('6',{nasManualTax:true,tax:20,taxUpdatedAt:'2026-03-02',globalTax:{value:123,at:'2026-04-03'}}),
 ],[
  row('1',{nasManualTax:true,tax:120,taxUpdatedAt:'2026-01-01'}),
 ]],new Map([['2','来源商品']]));
 assert.deepEqual(result.map(x=>[x.goods_id,x.name,x.cost_cents,x.price_yuan,x.basis,x.has_shop_diff]),[
  ['1','ERP 名',10000,100,'manual_tax',true],['2','来源商品',0,0,'manual_tax',false],['6','6',1500,15,'manual_tax',true],
 ]);
 assert.equal(result[2].updated_at,'2026-03-03T00:00:00.000Z');
});
test('独立令牌严格校验，未打开三店 TLS 时拒绝启用',()=>{
 const token='local-fixture-token-32-bytes-or-more';
 const api=createInternalHostTax(new Map(),token);
 assert.equal(api.authorized('Bearer '+token),true);
 for(const header of ['',undefined,'Bearer bad','Basic '+token,'Bearer '+token+' ','Bearer '+token+'.'])
  assert.equal(api.authorized(header),false);
 const trial={AUTH_ORIGIN:'https://fixture.example',WORKSPACE_ID:'example',PGDATABASE:'diy_workbench_trial',PGUSER:'fixture',PGPASSWORD:'fixture'};
 for(const flag of ['NAS_ENABLE_LAN_SALES_SNAPSHOT','NAS_ENABLE_INTERNAL_HOST_TAX'])
  assert.throws(()=>settings({...trial,[flag]:'true'}),/SALES_ENDPOINTS_REQUIRE_THREE_STORE_TLS/);
 assert.throws(()=>settings({...trial,NAS_ENABLE_CUSTOM_PRICE_SYNC:'true'}),/CUSTOM_PRICE_SYNC_REQUIRES_THREE_STORE_TLS/);
});

test('同一指纹复用成本，单店版本变化只重读该店',async()=>{
 // 模拟三个独立事务的数据源，集成测试另外执行真实 PGlite SQL。
 const stores=Object.keys(salesShops).map((shop,i)=>({shop,id:String(i+1),version:'1',tax:100,reads:0,checks:0}));
 const databases=new Map(stores.map(s=>[s.shop,{connect:async()=>({
  async query(sql){
   if(sql.includes('md5(')){s.checks++;return {rows:[{base:s.version,overrides:null}]};}
   if(sql.includes('FULL JOIN')){s.reads++;return {rows:[row(s.id,{tax:s.tax,nasManualTax:true,name:s.shop})]};}
   assert.match(sql,/^(BEGIN|COMMIT)/);
   return {rows:[]};
  },
  release(){},
 })}]));
 const api=createInternalHostTax(databases,'fixture',{refreshMs:0});
 const first=await api.latest();
 assert.equal(await api.latest(),first);
 assert.deepEqual(stores.map(s=>[s.reads,s.checks]),[[1,2],[1,2],[1,2]]);
 stores[1].version='2';
 stores[1].tax=125;
 const updated=await api.latest();
 assert.deepEqual(JSON.parse(updated.data).items.map(i=>i.cost_cents),[10000,12500,10000]);
 assert.deepEqual(stores.map(s=>s.reads),[1,2,1]);
});
