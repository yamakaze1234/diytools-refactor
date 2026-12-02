
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {projectShop,salesPackageCache} from '../src/lan-sales-snapshot.mjs';

const part=(lineId,slot,goodsId,name,extra={})=>({lineId,slot,goodsId,name,qty:1,...extra});
const row=(changes={},columns={})=>({configuration_id:'cfg',spu:'10001',workspace_order:'0.5',version:'6',
 workbench_price_cents:'599900',document:{productId:'product',name:'配置一',installment:'6',parts:[],addons:[],...changes},...columns});
const hash=data=>createHash('sha256').update(data).digest('hex');

test('销售字段显式投影，使用实际 BOM、分期和价格语义',()=>{
 const [a,b]=projectShop('gigabyte',[
  row({price:123,profit:234,internalNote:'private marker',caseImage:'/images/private',
   actualParts:[],parts:[part('display','显卡','123','只展示')],
  }),
  row({parts:[part('a','显卡','123','仅核显',{sourceId:'special:gigabyte:1',tax:20}),part('b','电源','','待匹配'),part('c','CPU','456','CPU',{taxOverride:{}})]},
   {workbench_price_cents:'0'}),
  ...['productDraft','emptyLinkDraft','isTemplate'].map(key=>row({[key]:true})),
  row({productCategory:'主机模板'}),row({}, {spu:' '}),
 ],[],[]);
 assert.equal(a.shop_name,'技嘉旗舰店');
 assert.deepEqual(a.actual_parts,[]);
 assert.equal(a.arrival_price_cents,599900);
 assert.equal(a.installment,6);
 assert.equal(a.workspace_order,.5);
 assert.equal(b.price_status,'pending');
 assert.equal(b.arrival_price_cents,null);
 assert.deepEqual(b.actual_parts.map(p=>[p.part_kind,p.goods_id]),[['special',null],['unmatched',null],['erp','456']]);
 assert.equal(b.sku_id,null);
 assert.doesNotMatch(JSON.stringify([a,b]),/private marker|caseImage|taxOverride|profit|"tax":/);
});

test('加购稳定标识、部分替换、独立新增、隐藏项、纯文案及组合包投影',()=>{
 const display=[part('d','散热','123','风冷',{sourceId:'base',upgrade:'【咨询升级】'}),
  part('s','硬盘','789','固态',{sourceId:'ssd'}),
  part('h','电源','222','电源',{sourceId:'hidden',overviewAddonHidden:true})];
 const actual=[part('a','散热','123','风冷',{sourceId:'base',qty:2}),...display.slice(1)];
 const addons=[
  {sourceId:'base',text:'水冷',goodsId:'321',qty:1,originalQty:1,priceCents:20000,note:'不输出'},
  {sourceId:'base',text:'纯文案',goodsId:'',priceCents:20000},
  {sourceId:'hidden',text:'电源加购',goodsId:'321',priceCents:100},
  {sourceId:'ssd',text:'固态',choices:[{id:'yes',label:'硬盘',goodsId:'789',qty:1,enabled:true,priceCents:0,mode:'add'},
   {id:'no',label:'关闭项',goodsId:'321',qty:1,enabled:false,priceCents:0}]},
 ];
 const sources=[{sourceId:'new',goodsId:'321',name:'一体水冷',shopId:'intel'}];
 const pack={id:'bundle',productId:'product',name:'散热升级',mode:'parts',priceCents:30000,
  copyMode:'preset',preset:'parts',customCopy:'',presetEdits:{},rules:[
   {kind:'replace',originalGoodsId:'123',slot:'散热',sourceId:'new',targetGoodsId:'321',qtyMode:'match'}]};
 const run=(extras={})=>projectShop('intel',[row({parts:display,actualParts:actual,addons,...extras})],sources,[pack])[0];
 const first=run();
 assert.equal(first.addons.length,2);
 assert.deepEqual(first.addons[0].original_targets,[{line_id:'a',goods_id:'123',qty:1}]);
 assert.equal(first.addons[0].items[0].name,'一体水冷');
 assert.equal(first.addons[1].mode,'add');
 assert.deepEqual(first.addons[1].original_targets,[]);
 assert.match(first.display_parts[0].upgrade_text,/纯文案/);
 assert.equal(first.display_parts[2].upgrade_text,'');
 assert.equal(first.addon_packs[0].rules[0].target_qty,2);
 assert.equal(run({textStyles:{'addons.pack:bundle.text':{hidden:true}}}).addon_packs.length,0);
 assert.equal(run({showUpgrades:false}).addons.length,0);
 const [updated]=run({addons:[{...addons[0],priceCents:25000},...addons.slice(1)]}).addons;
 assert.equal(updated.addon_key,first.addons[0].addon_key);
 assert.doesNotMatch(JSON.stringify(first),/不输出|关闭项|电源加购/);
 const ambiguous=run({actualParts:[...actual,part('a2','散热','123','风冷',{sourceId:'base'})]});
 assert.equal(ambiguous.display_parts[0].addon_keys.length,0);
});

test('同源或同槽位只归属首条，选项默认替换整行，产品名去掉营销前缀',()=>{
 const first=part('first','主板','123','原主板',{sourceId:'base',qty:2});
 const display=[first,{...first,lineId:'next'},part('third','散热','456','原散热'),part('fourth','散热','789','未匹配行')];
 const addons=[{sourceId:'base',text:'主板升级',choices:[
  {id:'whole',label:'【+200元升级 新主板】',goodsId:'777',qty:1,enabled:true,priceCents:20000},
  {id:'partial',label:'【+200元升级】',goodsId:'778',qty:1,enabled:true,priceCents:20000,originalQty:1},
 ]},{slot:'散热',mode:'add',text:'【+200元升级】',goodsId:'779',qty:1,priceCents:20000}];
 const [result]=projectShop('intel',[row({parts:display,actualParts:[first,display[2]],addons})],[],[]);
 assert.deepEqual(result.display_parts.map(p=>p.addon_keys.length),[2,0,1,0]);
 assert.deepEqual(result.addons.map(a=>[a.original_qty,a.items[0].name]),[[2,'新主板'],[1,'778'],[null,'779']]);
});

test('销售快照逐配置投影成组替换和减配，纯减配保留兑现规则且客户描述为空',()=>{
 const wire8=part('wire-a','配件1','248','包网线 24+8Pin',{qty:2}),wire6=part('wire-b','配件3','246','包网线 24+6Pin',{qty:3});
 const source={sourceId:'wire-new',goodsId:'240',name:'换后包网线'};
 const rule={kind:'replace',originalGoodsId:'248',originalGoodsIds:['248','246'],slot:'配件1',sourceId:'',targetGoodsId:'',qtyMode:'match'};
 const removal={id:'remove-wires',productId:'product',name:'内部可核对方案',mode:'parts',priceCents:0,
  copyMode:'preset',preset:'parts',customCopy:'',presetEdits:{},rules:[rule]};
 const replace={...removal,id:'replace-wires',rules:[{...rule,sourceId:source.sourceId,targetGoodsId:source.goodsId}]};
 const input=[row({id:'a',actualParts:[wire8]}),row({id:'b',actualParts:[wire6]}),row({id:'both',actualParts:[wire6,wire8]}),
  row({id:'none',parts:[wire6],actualParts:[]})];
 const projected=projectShop('intel',input,[source],[removal,replace]);
 for(const [index,expected] of [[0,[wire8]],[1,[wire6]],[2,[wire6,wire8]]]){
  const [removed,replaced]=projected[index].addon_packs;
  const first=expected[0],total=expected.reduce((sum,part)=>sum+part.qty,0);
  assert.equal(removed.description,'');
  assert.deepEqual(removed.rules[0],{kind:'remove',original_slot:first.slot,original_goods_id:first.goodsId,original_qty:total,
   original_targets:expected.map(row=>({line_id:row.lineId,goods_id:row.goodsId,qty:row.qty})),target_goods_id:null,target_name:null,target_qty:0});
  assert.equal(replaced.rules[0].kind,'replace');assert.equal(replaced.rules[0].target_qty,total);
  assert.equal(replaced.rules[0].original_goods_id,first.goodsId);
  assert.match(replaced.description,/换后包网线/);assert.doesNotMatch(replaced.description,/减配|24\+/);
 }
 assert.deepEqual(projected[3].addon_packs,[]);
 const named=projectShop('intel',[input[1]],[source],[{...removal,preset:'name',name:'定制方案'}])[0].addon_packs[0];
 assert.match(named.description,/定制方案$/);
});

test('同槽位的外观占位不能抢占后续实际配件的加购',()=>{
 const artwork=part('display','散热','333','外观占位');
 const real=part('real','散热','444','实际散热');
 const addons=[{slot:'散热',text:'换散热',goodsId:'555',qty:1,priceCents:20000}];
 const [result]=projectShop('intel',[row({parts:[artwork,real],actualParts:[real],addons})],[],[]);
 assert.deepEqual(result.display_parts.map(p=>p.addon_keys.length),[0,1]);
 assert.equal(result.addons[0].original_goods_id,'444');
});

test('单飞生成、字节校验、保留旧版本与超时，内容未变时生成时间稳定',async()=>{
 let now=10000,count=0,reads=0,fail=false;
 const cache=salesPackageCache(async()=>{
  reads++;if(fail)throw Error('数据库失败');
  return {shops:[],configurations:[{id:count}]};
 },{now:()=>now,refreshMs:0,previousMs:50});
 const [a,b]=await Promise.all([cache.latest(),cache.latest()]);
 assert.equal(a,b);
 assert.equal(reads,1);
 assert.equal(a.manifest.snapshot_sha256,hash(a.data));
 assert.equal(a.manifest.gzip_sha256,hash(a.gzip));
 assert.equal(a.manifest.gzip_size_bytes,a.gzip.length);
 assert.deepEqual(gunzipSync(a.gzip),a.data);
 now+=20;
 assert.equal(await cache.latest(),a);
 count++;
 const c=await cache.latest();
 assert.notEqual(c.revision,a.revision);
 fail=true;
 await assert.rejects(cache.latest(),/数据库失败/);
 assert.equal(await cache.version(a.revision),a);
 assert.equal(await cache.version(c.revision),c);
 fail=false;
 now+=60;
 await assert.rejects(cache.version(a.revision),{code:'SNAPSHOT_REVISION_NOT_FOUND'});
});
