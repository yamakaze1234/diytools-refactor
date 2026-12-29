import assert from 'node:assert/strict';
import {test} from 'node:test';
import {companyStockRows,createCompanyInventory,createCompanySyncTimes} from '../../public/workbench/cq360-inventory.js';

test('公司只读查货按完整货号区分前导零，关键词结果保留真实零和未知',async()=>{
 const now=Date.parse('2026-12-17T20:00:00+08:00');
 const fixtures=[
  {goods_id:'00051',商品名称:'合成 CPU 试用版',商品编码:'CPU-A',最终可销:0,单价成本:0,同步时间:'2026-12-17T19:00:00'},
  {goods_id:'51',商品名称:'合成 CPU 正式版',商品编码:'CPU-B',最终可销:null,同步时间:'2026-12-17T19:00:00'},
  {goods_id:'52',商品名称:null,商品编码:'GPU-A',最终可销:4,同步时间:'2026-12-17T19:00:00'},
 ];
 const client=createCompanyInventory(async({goodsId})=>{
  const rows=goodsId?fixtures.filter(row=>row.goods_id===goodsId):fixtures;
  return {status:200,body:JSON.stringify({rows,range:rows.length?`0-${rows.length-1}/${rows.length}`:'*/0'})};
 },()=>now);
 const point=await client.query('intel',undefined,'00051');
 const full=await client.query('intel');
 assert.deepEqual(client.search(point,'00051'),client.search(full,'00051'));
 assert.equal(client.search(full,'00051')[0].available,0);
 assert.equal(client.search(full,'00051')[0].erp,0);
 assert.deepEqual(client.search(full,'合成 cpu').map(({goodsId,available})=>[goodsId,available]),[['00051',0],['51',null]]);
 assert.equal(client.search(full,'gpu-a')[0].goodsId,'52');
 assert.deepEqual(client.search(full,'0051'),[]);
 assert.equal(client.current(full),true);
});

const stamp='2026-12-18T08:00:00+08:00';
const fixtures=Array.from({length:1001},(_,index)=>({goods_id:String(index+1),同步时间:stamp,最终可销:index}));
function liveInventory(rows,total=rows.length){
 return {status:200,body:JSON.stringify({companyLive:true,rows,range:rows.length?`0-${rows.length-1}/${total}`:`*/${total}`})};
}
const withFull=readPage=>createCompanyInventory(readPage,()=>Date.parse(stamp),{preferFull:()=>true});

test('普通库存即使收到额外的公司核算价，也只更新库存判断并保留人工核算价',async()=>{
 const row={...fixtures[0],商品名称:'试用配件',商品编码:'TEST-1',大分类:'风扇',
  单价成本:17,核算成本:0,适用成本:99,最终可销:0,待入可销:5};
 const client=withFull(async()=>liveInventory([row]));
 const snapshot=await client.query('intel');
 const result=client.read(snapshot,'1');
 assert.equal(result.available,0);
 assert.equal(result.erp,17);
 assert.equal(Object.hasOwn(result,'accounting'),false);
 const erp=client.forErp(snapshot,['1'],{strict:true}).rows[0];
 assert.equal(erp.erp,17);
 assert.equal(Object.hasOwn(erp,'tax'),false);
 const costs=[{goodsId:'1',erp:15,tax:0,nasManualTax:true}];
 const [combined]=companyStockRows(client,snapshot,costs);
 assert.deepEqual(combined,{...costs[0],companyStock:true,stockAvailable:0,
  stockIncomingAvailable:5,stockUpdatedAt:stamp,stockReason:''});
});

test('真实库存一次取全时只请求一次，点查继续按货号请求',async()=>{
 const requests=[];
 const client=withFull(async input=>{
  requests.push(input);
  return liveInventory(input.goodsId?[fixtures[0]]:fixtures);
 });
 assert.equal((await client.query('intel','授权组')).rows.size,1001);
 const point=await client.query('intel','授权组','1');
 assert.equal(client.read(point,'1').available,0);
 assert.deepEqual(requests,[
  {shop:'intel',after:null,goodsId:null,group:'授权组',full:true},
  {shop:'intel',after:null,goodsId:'1',group:'授权组'},
 ]);
});

test('全量截断后按同一项目组重新分页，丢弃全量响应里的半成品',async()=>{
 const requests=[];
 const client=withFull(async input=>{
  requests.push([input.group,input.full??false,input.after]);
  if(input.full)return liveInventory([{...fixtures[0],最终可销:99}],fixtures.length);
  if(!input.after)return liveInventory(fixtures.slice(0,1000),fixtures.length);
  return liveInventory(fixtures.slice(1000));
 });
 const result=await client.query('jonsbo','授权组');
 assert.equal(result.rows.size,1001);
 assert.equal(client.read(result,'1').available,0);
 assert.deepEqual(requests,[['授权组',true,null],['授权组',false,null],['授权组',false,'1000']]);
});

test('大首批按末货号接续，后续拒权立即停止并丢弃整批',async()=>{
 const first=Array.from({length:20000},(_,i)=>({...fixtures[0],goods_id:String(i+1)}));
 for(const denied of [false,true]){
  const calls=[];
  const result=await withFull(async input=>{
   calls.push(input.after);
   if(input.full)return liveInventory(first,20001);
   return denied?{status:403,body:'{}'}:liveInventory([{...fixtures[0],goods_id:'20001'}]);
  }).query('intel','A');
  assert.deepEqual(calls,[null,'20000']);
  if(denied){assert.equal(result.denied,true);assert.equal(result.rows,undefined);}
  else assert.equal(result.rows.size,20001);
 }
});

test('跨页快照刷新、缺页或重复时只重读一次，失败不给出可用库存',async t=>{
 const brokenPages=[
  ['同步时间',liveInventory([{...fixtures[1000],同步时间:'2026-12-18T08:01:00+08:00'}])],
  ['完整数量',liveInventory([])],
  ['重复货号',liveInventory([fixtures[999]])],
 ];
 for(const [name,lastPage] of brokenPages)await t.test(name,async()=>{
  const requests=[];
  const client=withFull(async input=>{
   requests.push([input.full??false,input.after]);
   if(input.full)return liveInventory(fixtures.slice(0,1000),fixtures.length);
   return input.after?lastPage:liveInventory(fixtures.slice(0,1000),fixtures.length);
  });
  const result=await client.query('gigabyte','授权组');
  assert.ok(result.error);
  assert.equal(result.rows,undefined);
  assert.equal(client.read(result,'1').available,undefined);
  assert.deepEqual(requests,[[true,null],[false,'1000'],[false,null],[false,'1000']]);
 });
});

test('全量结果中混有不同同步时间才回退，权限拒绝不重试',async()=>{
 let requests=0;
 const client=withFull(async input=>{
  requests++;
  return input.full?liveInventory([fixtures[0],{...fixtures[1],同步时间:'2026-12-18T08:01:00+08:00'}]):
   liveInventory(fixtures.slice(0,2));
 });
 assert.equal((await client.query('intel','授权组')).rows.size,2);
 assert.equal(requests,2);
 const denied=withFull(async()=>{
  requests++;
  return {status:403,body:'{"error":"INVENTORY_GROUP_FORBIDDEN"}'};
 });
 assert.equal((await denied.query('intel','失效组')).denied,true);
 assert.equal(requests,3);
});


test('ERP 紧凑响应与普通库存字段等价，前导零和无成本权保持原样',async()=>{
 const canonical={...fixtures[0],goods_id:'0001',商品名称:'风扇',商品编码:'FAN-1',大分类:'风扇',
  总数量:7,可销数:3,最终可销:0,待入可销:2};
 const compact={i:'0001',n:'风扇',s:'FAN-1',k:'风扇',o:7,v:3,a:0,q:2,t:stamp};
 const full=withFull(async()=>liveInventory([canonical]));
 const narrow=withFull(async input=>{
  assert.equal(input.erpPreview,true);
  return {status:200,body:JSON.stringify({rows:[compact],range:'0-0/1',companyLive:true,projection:'erp-preview'})};
 });
 const old=await full.query('intel');
 const next=await narrow.query('intel','授权组',null,{erpPreview:true});
 assert.deepEqual(narrow.read(next,'0001'),full.read(old,'0001'));
 assert.equal(narrow.read(next,'0001').erp,null);
});

test('ERP 紧凑响应截断后带同一授权组分页，跨页少货号不发布半份结果',async()=>{
 const calls=[];
 const rows=Array.from({length:1001},(_,i)=>({i:String(i+1),n:'合成配件',s:'sku-'+i,c:30,a:0,q:3,t:stamp}));
 const create=(page,count)=>({status:200,body:JSON.stringify({
  rows:page,range:page.length?'0-'+(page.length-1)+'/'+count:'*/'+count,
  companyLive:true,projection:'erp-preview',
 })});
 const read=drop=>withFull(async input=>{
  calls.push(input);
  assert.equal(input.group,'授权组');
  assert.equal(input.erpPreview,true);
  return input.after?create(drop?[]:rows.slice(1000),1):create(rows.slice(0,1000),1001);
 });
 const client=read(false);
 const saved=await client.query('intel','授权组',null,{erpPreview:true});
 assert.deepEqual(calls.map(c=>[!!c.full,c.after]),[[true,null],[false,'1000']]);
 assert.equal(saved.rows.size,1001);
 const failed=await read(true).query('intel','授权组',null,{erpPreview:true});
 assert.ok(failed.error);
 assert.equal(failed.rows,undefined);
 assert.equal(saved.rows.size,1001);
});

// 走正式三店计划，只捕获内存中的变更，不写数据库。
test('超过一天的公司库存可正式预览及确认，三店零值、原分类与人工核算价不变',async()=>{
 const {createNasErpUiAdapter}=await import('../../public/workbench/nas-erp-ui-adapter.js');
 const stamp='2026-12-22 13:10:52',now=Date.parse('2026-12-23T16:58:00+08:00');
 const item={i:'00051',s:'P1',n:'配件*',a:0,q:3,c:0,k:'公司大类',t:stamp,o:888,v:777,核算成本:444};
 const records=[item,{...item,i:'52',s:'P2',q:null},{...item,i:'53',s:'P3'},{...item,i:'54',s:'P3'},{...item,i:'55',s:'P4'}];
 const inventory=createCompanyInventory(async input=>{
  assert.equal(input.erpPreview,true);assert.equal(input.full,true);
  return {status:200,body:JSON.stringify({rows:records,range:'0-4/5',companyLive:true,projection:'erp-preview'})};
 },()=>now,{preferFull:()=>true});
 const shops=['intel','gigabyte','jonsbo'];
 const stores=Object.fromEntries(shops.map(shop=>[shop,Object.fromEntries(['00051','52','53','54','55','99'].map(id=>[id,
  {version:'2',erp:22,tax:66,manual:true,name:'旧名',sku:'P1',erpCategory:id==='55'?shop:'旧分类'}]))]));
 for(const shopId of shops){
  let applied;
  const adapter=createNasErpUiAdapter({shopId,context:()=>shopId,partTypes:()=> (id,row)=>row.erpCategory,readSyncSnapshot:async()=>({stores,common:{}}),
   read:async(kind,ids)=>{
    assert.equal(kind,'erp');
    return inventory.forFormalErp(await inventory.query(shopId,undefined,null,{erpPreview:true}),ids);
   },apply:async changes=>{applied=changes;return true;}});
  const plan=await adapter.sqlRequest('preview',{useSaved:true});
  assert.equal(applied,undefined);assert.equal(plan.unmatched,5);
  // 三店分类只用于展示，应用仍按货号合并。
  assert.equal(plan.priceVisible,true);assert.deepEqual(plan.changes.map(row=>row.partType),['旧分类','旧分类','旧分类']);
  await adapter.sqlRequest('apply',{id:plan.id});
  assert.equal(applied.length,1);assert.equal(applied[0].id,'00051');
  assert.deepEqual(applied[0].fields,{erp:0,stockAvailable:0,stockIncomingAvailable:3,sku:'P1',name:'配件*',erpCategory:'旧分类'});
  assert.equal(stores[shopId]['00051'].tax,66);
 }
 assert.throws(()=>inventory.forFormalErp({error:'无当前店铺库存权限'},['00051']),/无当前/);
 assert.throws(()=>inventory.forFormalErp({rows:new Map()},['00051']),/保留/);
});

test('仅放开正式同步的公司数据年龄，保留查询时限、时间异常和单价校验',()=>{
 const now=Date.parse('2026-12-23T16:58:00+08:00');
 const inventory=createCompanyInventory(()=>{},()=>now);
 const row={name:'硬盘',sku:'A',erp:0,available:0,incoming:2,updatedAt:'2026-12-22 13:10:52'};
 const rows=new Map([['1',row],['2',{...row,sku:'B',updatedAt:new Date(now).toISOString()}],
  ['3',{...row,sku:'C',erp:null}],['4',{...row,sku:'D',updatedAt:null}],
  ['5',{...row,sku:'E',updatedAt:new Date(now+300001).toISOString()}]]);
 const snapshot={checkedAt:now,rows},ids=[...rows.keys()];
 assert.deepEqual(inventory.forFormalErp(snapshot,ids).rows.map(r=>r.goodsId),['1','2']);
 assert.equal(inventory.read(snapshot,'1').available,null);
 assert.equal(inventory.sourceProduct(snapshot,'1').row.stockAvailable,null);
 assert.deepEqual(inventory.forSource(snapshot).rows.map(r=>r.goodsId),['2']);
 assert.throws(()=>inventory.forFormalErp({...snapshot,checkedAt:now-60001},ids),/原数据已保留/);
});

test('公司时间源自最近读取，独立于工作台时间，按账号持久化',()=>{
 const db=new Map(),storage={getItem:key=>db.get(key),setItem:(key,value)=>db.set(key,value)};
 let now=Date.parse('2026-12-23T16:58:00+08:00');
 const open=(scope='one')=>createCompanySyncTimes(storage,scope,()=>now);
 const times=open(),empty={company:'暂无记录'};
 assert.deepEqual(times.read(),empty);
 const snapshot=(...dates)=>({rows:new Map(dates.map((updatedAt,i)=>[i,{updatedAt}]))});
 times.recordSource(snapshot('2026-12-22T05:10:52Z','2026-12-22 13:10:52'));
 times.recordSource({error:'权限不足'});
 assert.deepEqual(open().read(),{company:'2026-12-22 13:10:52'});
 times.recordSource(snapshot('2026-12-23 16:00:00','2026-12-22 13:10:52'));
 assert.deepEqual(open().read(),{company:'2026-12-22 13:10:52 至 2026-12-23 16:00:00'});
 times.recordSource(snapshot(null));
 assert.deepEqual(open().read(),{company:'暂无记录'});
 assert.deepEqual(open('two').read(),empty);
});

test('正式建源按货号查名称、分类，拒绝歧义编码、过期库存与星号新品',()=>{
 const now=Date.now(),inventory=createCompanyInventory(()=>{},()=>now);
 const row={name:'固态硬盘',category:'硬盘',sku:'P',available:0,incoming:0,erp:0,updatedAt:new Date(now).toISOString()};
 const snapshot={checkedAt:now,rows:new Map([['212619',row],['2',{...row,sku:'A'}],['3',{...row,sku:'A'}],
  ['4',{...row,sku:'B',name:'测试*'}],['5',{...row,sku:'C',updatedAt:'2000-01-01T00:00:00Z'}]])};
 const result=inventory.forSource(snapshot);
 assert.deepEqual(result.rows.map(r=>[r.goodsId,r.name,r.erpCategory,r.erp,r.stockAvailable]),[['212619','固态硬盘','硬盘',0,0]]);
 assert.equal(inventory.forSource(snapshot,['2']).total,0);
 assert.equal(inventory.forSource(snapshot,['212619']).total,1);
 assert.throws(()=>inventory.forSource({error:'拒绝访问'}),/拒绝访问/);
});

test('副屏分辨率可点查、联想和建源，尾星及独立缺项继续拦截',()=>{
 const now=Date.now(),inventory=createCompanyInventory(()=>{},()=>now),goodsId='194329';
 const row={goodsId,name:'技嘉 C201 副屏(1920*462分辨率/USB接口/内嵌方案)',sku:'C201',available:0,incoming:0,erp:0,updatedAt:new Date(now).toISOString()};
 const snapshot=patch=>({checkedAt:now,rows:new Map([[goodsId,{...row,...patch}]])});
 for(const name of [row.name,'*副屏','＊副屏','副屏1920＊462','副屏*2']){
  const data=snapshot({name});
  assert.equal(inventory.sourceProduct(data,goodsId).reason,'');
  assert.equal(inventory.search(data,'副屏').length,1);
  assert.equal(inventory.forSource(data).total,1);
 }
 for(const name of ['副屏*','副屏＊','副屏* \t','副屏＊　']){
  const data=snapshot({name});
  assert.equal(inventory.search(data,goodsId).length,1);
  assert.match(inventory.sourceProduct(data,goodsId).reason,/末尾/);
  assert.equal(inventory.search(data,'副屏').length,0);
  assert.equal(inventory.forSource(data).total,0);
 }
 for(const [patch,reason] of [[{sku:''},/编码/],[{sku:'0'},/编码/],[{erp:null},/单价/],[{available:null},/最终可销/],
  [{incoming:null},/待入/],[{updatedAt:'2000-01-01T00:00:00Z'},/过期/]]){
  assert.match(inventory.sourceProduct(snapshot(patch),goodsId).reason,reason);
 }
});
