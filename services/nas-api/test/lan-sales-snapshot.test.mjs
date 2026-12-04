
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {projectShop,salesPackageCache} from '../src/lan-sales-snapshot.mjs';
import {validateSalesConfiguration} from '../src/sales-configuration-contract.mjs';
import {memoryUpgradeKey} from '../../../apps/desktop/public/workbench/memory-upgrade.js';
import {setAutoHiddenAddon} from '../../../apps/desktop/public/workbench/continuous-workbench.js';
import {sourceAddonsForSync} from '../../../apps/desktop/public/workbench/addon-data.js';
import {withCurrentSharedSource} from '../../../apps/desktop/public/workbench/shared-source-fields.js';
import {projectNasEdits} from '../../../apps/desktop/public/workbench/nas-main-workspace.js';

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
 const [legacy]=projectShop('intel',[row({name:' ',shortName:'联系客服升级'})],[],[]);
 assert.equal(legacy.name,'联系客服升级');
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

// 同一结构化来源分别通过旧文案和显式跟随进入接口，两种路径应提供相同报价。
const upgradeSource={sourceId:'base',goodsId:'123',name:'原件',addonChoices:[
 {id:'one',label:'换新件',enabled:true,goodsId:'456',qty:2,priceCents:9900},
 {id:'two',label:'加装一件',enabled:true,goodsId:'789',mode:'add',qty:1,priceCents:0},
]};
const oldPart=part('display','配件','123','原件',{sourceId:'base',upgrade:'【+99元换新件】【+0元加装一件】'});
function legacySale(doc={},source=upgradeSource,more=[]){
 return projectShop('intel',[row({parts:[oldPart],actualParts:[{...oldPart,lineId:'original'}],...doc})],[source,...more],[])[0];
}
test('历史加购只挂到匹配的展示行，保留显式同步的标识与整组报价',()=>{
 const first={...oldPart,lineId:'first',upgrade:'客服专属文案'};
 const doc={parts:[first,oldPart]},sale=legacySale(doc);
 assert.deepEqual(sale.display_parts.map(display=>display.addon_keys.length),[0,2]);
 assert.deepEqual(sale.addons,legacySale({addons:[{sourceId:'base',followPolicy:'follow',followAll:true}]}).addons);
 assert.deepEqual(sale.addons.map(offer=>[offer.mode,offer.original_targets.length,offer.items[0].qty]),[['replace',1,2],['add',0,1]]);
 const source={sourceId:'base',goodsId:'123',addonMode:'add',addonText:'加装套件',addonPriceCents:100,addonItems:[{goodsId:'456',qty:2},{goodsId:'789',qty:1}]};
 const bundle=legacySale({parts:[{...oldPart,upgrade:'加装套件'}],actualParts:[]},source);
 assert.deepEqual(bundle.addons[0].items.map(item=>[item.goods_id,item.qty]),[['456',2],['789',1]]);
});
test('旧文案兜底尊重人工、隐藏、按槽位保存及无效的替换原件',()=>{
 for(const change of [{upgrade:'改过价'},{sourceId:''},{goodsId:''},{goodsId:'987'},{posterVisible:false},{overviewAddonHidden:true},
  {sourceFollow:{upgrade:{mode:'manual'}}},{sourceFollow:{upgrade:{mode:'follow',textOnly:true}}}]){
  assert.deepEqual(legacySale({parts:[{...oldPart,...change}]}).addons,[],JSON.stringify(change));
 }
 for(const doc of [{showUpgrades:false},{textStyles:{'part.配件.upgrade':{hidden:true}}},{textStyles:{'part.配件.upgrade':{text:'独立说明'}}},
  {addons:[{slot:'配件',text:'独立说明'}]},{addons:[{sourceId:'base',text:'原文案'}]},
  {actualParts:[]},{actualParts:[{...oldPart,goodsId:''}]},{actualParts:[{...oldPart,goodsId:'987'}]},
  {actualParts:[{...oldPart,sourceId:'other'}]},{actualParts:[oldPart,{...oldPart,lineId:'second'}]}]){
  assert.deepEqual(legacySale(doc).addons,[],JSON.stringify(doc));
 }
 assert.deepEqual(legacySale({},{...upgradeSource,deletedAt:'2026-01-01'}).addons,[]);
});
test('新按钮须完整兑现可见文案，尊重内存确认及机箱板型',()=>{
 const mixed={...upgradeSource,addonChoices:[...upgradeSource.addonChoices,{id:'custom',label:'客服赠品',enabled:true,customText:true,goodsId:''}]};
 assert.deepEqual(legacySale({parts:[{...oldPart,upgrade:oldPart.upgrade+'客服赠品'}]},mixed).addons,[]);
 const memory={...oldPart,slot:'内存',qty:2,upgrade:'升级16G*2'};
 assert.deepEqual(legacySale({parts:[memory]}, {...upgradeSource,addonChoices:undefined,addonText:memory.upgrade,addonGoodsId:'456',addonPriceCents:100}).addons,[]);
 const incompatible={sourceId:'new-board',goodsId:'456',name:'ATX 主板',erpCategory:'主板',hardwareOverrides:{boardType:'ATX'}};
 const box=part('case','机箱','222','小机箱',{hardwareOverrides:{caseBoards:['ITX']}});
 assert.deepEqual(legacySale({parts:[oldPart,box]},upgradeSource,[incompatible]).addons,[]);
});

test('工作台默认隐藏的两根内存加购与机箱不兼容主板加购不同步给销售',()=>{
 const memPart=part('mem-1','内存','212695','七彩虹 白羊座 3200C18 白甲 16G',{
  sourceId:'src-mem',qty:2,upgrade:'【+799元升级16G*2】',
 });
 const memAddon={sourceId:'src-mem',text:'【+799元升级16G*2】',goodsId:'212695',qty:2,originalQty:1,priceCents:79900};
 const [hiddenMem]=projectShop('intel',[row({parts:[memPart],actualParts:[memPart],addons:[memAddon]})],[],[]);
 assert.equal(hiddenMem.display_parts[0].upgrade_text,'');
 assert.deepEqual(hiddenMem.display_parts[0].addon_keys,[]);
 assert.deepEqual(hiddenMem.addons,[]);

 // 配件行未填升级文案，但结构化加购为 *2 或 x2 时，两根内存默认也不同步。
 const memNoText={...memPart,upgrade:''};
 const memChoices={sourceId:'src-mem',text:'【+799元升级16G*2】【+1599元升级同款16Gx2】',choices:[
  {id:'c1',label:'升级16G*2',goodsId:'212695',qty:2,originalQty:1,enabled:true,priceCents:79900},
  {id:'c2',label:'升级同款16Gx2',goodsId:'212695',qty:2,originalQty:1,enabled:true,priceCents:159900},
 ]};
 const [hiddenChoices]=projectShop('intel',[row({parts:[memNoText],actualParts:[memPart],addons:[memChoices]})],[],[]);
 assert.equal(hiddenChoices.display_parts[0].upgrade_text,'');
 assert.deepEqual(hiddenChoices.addons,[]);

 // 多选内存加购只要主文案被工作台双条规则隐藏，整行不同步；手动确认后恢复同步。
 const multiMemPart={...memPart,upgrade:'【+399元升级24G*1】【+1799元升级16G*2】'};
 const multiMemAddon={sourceId:'src-mem',text:multiMemPart.upgrade,choices:[
  {id:'m1',label:'升级24G*1',goodsId:'424438',qty:1,originalQty:1,enabled:true,priceCents:39900},
  {id:'m2',label:'升级16G*2',goodsId:'212695',qty:2,originalQty:1,enabled:true,priceCents:179900},
 ]};
 const [hiddenMulti]=projectShop('intel',[row({parts:[multiMemPart],actualParts:[memPart],addons:[multiMemAddon]})],[],[]);
 assert.equal(hiddenMulti.display_parts[0].upgrade_text,'');
 assert.deepEqual(hiddenMulti.addons,[]);
 const confirmedPart={...memPart,memoryUpgradeConfirmed:memoryUpgradeKey(memPart)};
 const [confirmedMem]=projectShop('intel',[row({parts:[confirmedPart],actualParts:[memPart],addons:[memAddon]})],[],[]);
 assert.equal(confirmedMem.addons.length,1);
 assert.equal(confirmedMem.display_parts[0].upgrade_text,'【+799元升级16G*2】');

 // 机箱板型仅在输出源维护为 MATX（配置文档未落盘硬件字段），不兼容 ATX 主板加购及加购包均不输出。
 const mbPart=part('mb-1','主板','1001','B760M 小板',{sourceId:'src-mb',upgrade:'【+199元升级B760M小雕】【+699元升级Z890】'});
 const matxBox=part('case-1','机箱','2001','未标板型的小机箱',{sourceId:'src-box'});
 const mbAddon={sourceId:'src-mb',text:mbPart.upgrade,choices:[
  {id:'ok-matx',label:'升级B760M小雕',goodsId:'1002',qty:1,enabled:true,priceCents:19900},
  {id:'bad-atx',label:'升级Z890',goodsId:'1003',qty:1,enabled:true,priceCents:69900},
 ]};
 const sources=[
  {sourceId:'src-box',shopId:'intel',goodsId:'2001',name:'未标板型的小机箱',erpCategory:'机箱',hardwareOverrides:{caseBoards:['MATX','ITX']}},
  {sourceId:'src-mb-ok',shopId:'intel',goodsId:'1002',name:'技嘉 B760M 小雕',erpCategory:'主板',hardwareOverrides:{boardType:'MATX'}},
  {sourceId:'src-mb-atx-a',shopId:'intel',goodsId:'1003',name:'技嘉 Z890 小雕',erpCategory:'主板',hardwareOverrides:{boardType:'ATX'}},
  {sourceId:'src-mb-atx-b',shopId:'intel',goodsId:'1003',name:'技嘉 Z890 小雕 别名',erpCategory:'主板',hardwareOverrides:{boardType:'ATX'}},
 ];
 const atxPack={id:'pack-atx',productId:'product',name:'旗舰主板套餐',mode:'parts',priceCents:69900,
  copyMode:'custom',preset:'parts',customCopy:'旗舰主板升级套餐',presetEdits:{},rules:[
   {kind:'replace',originalGoodsId:'1001',slot:'主板',sourceId:'src-mb-atx-a',targetGoodsId:'1003',qtyMode:'fixed',qty:1},
  ]};
 const [projectedMb]=projectShop('intel',[row({parts:[mbPart,matxBox],actualParts:[mbPart,matxBox],addons:[mbAddon]})],sources,[atxPack]);
 assert.deepEqual(projectedMb.addons.map(a=>a.items[0].goods_id),['1002']);
 assert.equal(projectedMb.display_parts[0].upgrade_text,'【+199元升级B760M小雕】');
 assert.deepEqual(projectedMb.addon_packs,[]);
});

test('总表手动展示经 NAS 草稿投影及来源重建后，销售同时恢复主板文案和相关报价',()=>{
 const compatible='【+199元小板方案】',incompatible='【+699元旗舰方案】',upgrade=compatible+incompatible;
 const source={sourceId:'mb',shopId:'intel',goodsId:'200',name:'原主板',addonChoices:[
  {id:'ok',label:'小板方案',goodsId:'202',qty:1,enabled:true,priceCents:19900},
  {id:'bad',label:'旗舰方案',goodsId:'201',qty:1,enabled:true,priceCents:69900},
 ]};
 const chassis={sourceId:'chassis',shopId:'intel',sharedSourceId:'shared-case',goodsId:'203',name:'测试机箱',
  hardwareOverrides:{caseBoards:['MATX']},hardwareFacts:{caseType:'MATX'}};
 const sources=[source,chassis,
  {sourceId:'mb-201',shopId:'intel',goodsId:'201',name:'旗舰',hardwareOverrides:{boardType:'ATX'}},
  {sourceId:'mb-202',shopId:'intel',goodsId:'202',name:'小板',hardwareOverrides:{boardType:'MATX'}}];
 const board=part('board','主板','200','原主板',{sourceId:'mb',upgrade});
 const box=part('box','机箱','203','测试机箱',{sourceId:'chassis'});
 const independent={displaySlot:'主板',text:'【独立主板加购】',goodsId:'204',qty:1,priceCents:100,mode:'add',hardwareFacts:{boardType:'ATX'}};
 const raw=row({id:'cfg',shopId:'intel',parts:[board,box],actualParts:[board,box],addons:[...sourceAddonsForSync(source,{follow:true}),independent]}).document;
 const byId=new Map(sources.map(value=>[value.sourceId,value]));
 const visible=withCurrentSharedSource(structuredClone(raw),byId,{deferText:true});
 const edited=structuredClone(visible);
 const output=document=>projectShop('intel',[row(document)],sources,[])[0];
 assert.equal(output(raw).display_parts[0].upgrade_text,compatible);
 assert.deepEqual(output(raw).addons.map(addon=>addon.items[0].goods_id),['202']);

 setAutoHiddenAddon(edited,'主板',true,sources);
 // 模拟 JSONB 中不同的字段顺序及服务端仍从来源计算板型。
 const reorder=value=>Array.isArray(value)?value.map(reorder):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().reverse().map(key=>[key,reorder(value[key])])):value;
 const saved=reorder(projectNasEdits(raw,visible,edited));
 assert.ok(saved.addons.every(addon=>addon.hardwareUpgradeConfirmed));
 assert.equal(saved.parts[1].hardwareOverrides,undefined);
 const confirmed=output(saved);
 assert.equal(confirmed.display_parts[0].upgrade_text,upgrade+independent.text);
 assert.deepEqual(confirmed.addons.map(addon=>addon.items[0].goods_id),['202','201','204']);
 const reloaded=withCurrentSharedSource(structuredClone(saved),byId,{deferText:true});
 setAutoHiddenAddon(reloaded,'主板',false,sources);
 assert.equal(output(reloaded).display_parts[0].upgrade_text,compatible);
 assert.deepEqual(output(reloaded).addons.map(addon=>addon.items[0].goods_id),['202']);
});

test('确认候选时逐套验证大象会跳过的加购、出货、展示错误',()=>{
 const sale=legacySale();
 const check=row=>validateSalesConfiguration(row,'intel','cfg');
 check(sale);
 for(const [field,change] of [
  ['actual_parts',row=>row.actual_parts.push(row.actual_parts[0])],
  ['original_targets',row=>row.addons[0].original_targets[0].qty=999],
  ['addons.items',row=>row.addons[0].items[0].name=''],
  ['display_parts',row=>row.display_parts[0].addon_keys.push('不属于本套的加购')],
  ['addon_key/pack_id',row=>row.addons.push(row.addons[0])],
  ['addon_packs.rules',row=>row.addon_packs.push({pack_id:'pack',rules:[],additional_price_cents:5})],
  ['original_targets',row=>{
   const remove={kind:'remove',original_targets:row.addons[0].original_targets,target_name:null,target_goods_id:null,target_qty:0};
   row.addon_packs.push({pack_id:'pack',additional_price_cents:-100,rules:[remove,remove]});
  }],
 ]){
  const row=structuredClone(sale);
  change(row);
  assert.throws(()=>check(row),{code:'SALES_PROJECTION_INVALID',details:{configuration_id:'cfg',field}});
 }
});
