
import test from 'node:test';
import assert from 'node:assert/strict';
import {projectShop} from '../../../services/nas-api/src/lan-sales-snapshot.mjs';
import {createLiteMaintenanceAddonProjection} from '../public/workbench/lite-maintenance-addons.js';
import {buildLiteWorkbook} from '../public/workbench/lite-maintenance-workbook.js';
import {memoryUpgradeKey} from '../public/workbench/memory-upgrade.js';

const parts=(lineId,slot,goodsId,name,extra={})=>({lineId,slot,goodsId,name,qty:1,...extra});
const sourced=(slot,id,goods,name,extra={})=>parts(id,slot,goods,name,{sourceId:id,...extra});
const offer=(part,text,goodsId,extra={})=>({sourceId:part.sourceId,text,goodsId,qty:1,priceCents:29950,...extra});
const cooler=sourced('散热','cooler','123','基础散热');
const power=sourced('电源','power','889','电源',{overviewAddonHidden:true});
const memory=sourced('内存','memory','212695','两条内存',{qty:2,upgrade:'【+799元升级16G*2】'});
const cabinet=sourced('机箱','case','2001','小机箱');
const board=sourced('主板','board','1001','M-ATX 主板',{upgrade:'【+199元升级小板】【+699元升级大板】'});
const fallback=sourced('硬盘','old-ssd','789','原固态',{upgrade:'【+99元换新件】【+0元加装一件】'});
const sources=[
 {sourceId:'case',goodsId:'2001',name:'小机箱',erpCategory:'机箱',hardwareOverrides:{caseBoards:['MATX','ITX']}},
 {sourceId:'matx',goodsId:'1002',name:'M-ATX 新主板',erpCategory:'主板',hardwareOverrides:{boardType:'MATX'}},
 {sourceId:'atx',goodsId:'1003',name:'ATX 新主板',erpCategory:'主板',hardwareOverrides:{boardType:'ATX'}},
 {sourceId:'new-cooler',goodsId:'1012345678901234567',name:'新散热'},
 {sourceId:'old-ssd',goodsId:'789',name:'原固态',addonChoices:[
  {id:'one',label:'换新件',enabled:true,goodsId:'456',qty:2,priceCents:9900},
  {id:'two',label:'加装一件',enabled:true,goodsId:'790',mode:'add',qty:1,priceCents:0},
 ]},
];
const basePack={productId:'link',mode:'parts',priceCents:39050,copyMode:'preset',preset:'parts',customCopy:'',presetEdits:{}};
const packs=[
 {...basePack,id:'cooling-pack',name:'散热包',rules:[{kind:'replace',originalGoodsId:'123',slot:'散热',sourceId:'new-cooler',targetGoodsId:sources[3].goodsId,qtyMode:'match'}]},
 {...basePack,id:'delete-wire',name:'减配保留',priceCents:0,rules:[{kind:'replace',originalGoodsId:'248',originalGoodsIds:['248','246'],slot:'配件1',sourceId:'',targetGoodsId:'',qtyMode:'match'}]},
 {...basePack,id:'atx-pack',name:'不兼容大板',rules:[{kind:'replace',originalGoodsId:'1001',slot:'主板',sourceId:'atx',targetGoodsId:'1003',qtyMode:'match'}]},
];
const normal=offer(cooler,'新散热',sources[3].goodsId,{followPolicy:'snapshot',originalQty:1});
const mem=offer(memory,memory.upgrade,memory.goodsId,{qty:2,priceCents:79900,originalQty:1});
const mb=offer(board,board.upgrade,'',{choices:[
 {id:'ok',label:'升级小板',goodsId:'1002',qty:1,enabled:true,priceCents:19900},
 {id:'bad',label:'升级方案',goodsId:'1003',qty:1,enabled:true,priceCents:69900},
]});
const spec=[
 ['direct',[cooler,power],[normal,offer(power,'隐藏的电源','333')]],
 ['options',[cooler],[{displaySlot:'散热',text:'两种本链散热方案',followPolicy:'snapshot',choices:[
  {id:'replace',label:'换散热',goodsId:sources[3].goodsId,qty:1,priceCents:29950,enabled:true},
  {id:'add',label:'加装风扇',goodsId:'444',qty:1,priceCents:2000,mode:'add',enabled:true}
 ]}]],
 ['fallback',[fallback],[]],
 ['hidden-memory',[memory],[mem]],
 ['confirmed-memory',[{...memory,memoryUpgradeConfirmed:memoryUpgradeKey(memory)}],[mem]],
 ['board',[board,cabinet],[mb]],
 ['packs',[cooler,parts('a','配件1','248','包网线1'),parts('b','配件2','246','包网线2')],[normal]],
 ['text-hidden',[cooler],[normal],{textStyles:{'part.散热.upgrade':{hidden:true},'addons.pack:cooling-pack.text':{hidden:true}}}],
 ['no-upgrades',[cooler],[normal],{showUpgrades:false,modules:[{id:'hidden',type:'addons',visible:false}]}],
];
function configs(shopId){
 return spec.map(([id,parts,addons,extra],i)=>({id,shopId,productId:'link',product:'测试链接',name:'配置 '+id,spu:'1234567890123456789',
  skuId:'012345678901234567'+i,price:1000,installment:0,nasVersion:'7',workspaceOrder:i,parts,actualParts:parts,addons,...extra}));
}
function xmlEntries(bytes){
 const entries={},buffer=Buffer.from(bytes);
 for(let i=0;buffer.readUInt32LE(i)===0x04034b50;){
  const size=buffer.readUInt32LE(i+18),length=buffer.readUInt16LE(i+26),start=i+30+length+buffer.readUInt16LE(i+28);
  entries[buffer.subarray(i+30,i+30+length).toString()]=buffer.subarray(start,start+size).toString();i=start+size;
 }
 return entries;
}
const decode=text=>text.replace(/&(quot|amp|lt|gt);/g,(_,entity)=>({quot:'"',amp:'&',lt:'<',gt:'>'})[entity]);
function structuredRows(xml){
 const rows=[];
 for(const [,number,cells] of xml.matchAll(/<row r="(\d+)"[^>]*>(.*?)<\/row>/gs)){
  if(number==='1')continue;
  const cols=Object.fromEntries([...cells.matchAll(/<c r="([A-Z]+)\d+" s="\d+" t="inlineStr"><is><t[^>]*>(.*?)<\/t><\/is><\/c>/gs)]
   .map(([,column,text])=>[column,decode(text)]));
  const counts=[...cells.matchAll(/<c r="([RS])\d+" s="\d+"><v>(\d+)<\/v><\/c>/g)].map(([, ,value])=>Number(value));
  rows.push({id:cols.A,spu:cols.B,sku:cols.C,type:cols.E,key:cols.F,data:JSON.parse(cols.Q),counts,rawJson:cols.Q});
 }
 return rows;
}
test('三店工作簿加购 JSON 与 NAS 销售投影逐配置逐项一致',async()=>{
 for(const shopId of ['intel','gigabyte','jonsbo']){
  const saved=configs(shopId),settings={addonPacks:packs},catalog=sources.map(source=>({...source,shopId}));
  const rawCatalog=sources.map((source,index)=>index%2?{...source,shopId:'intel'}:source);
  const project=createLiteMaintenanceAddonProjection(shopId,rawCatalog,packs);
  const expected=projectShop(shopId,saved.map(document=>({configuration_id:document.id,document,
   workspace_order:document.workspaceOrder,spu:document.spu,version:'7',workbench_price_cents:'100000'})),catalog,packs);
  const byId=new Map(expected.map(({configuration_id,addons,addon_packs})=>[configuration_id,{addons,addon_packs}]));
  for(const config of saved)assert.deepEqual(project(config),byId.get(config.id),config.id);
  assert.equal(byId.get('direct').addons.length,1);
  assert.deepEqual(byId.get('options').addons.map(a=>a.mode),['replace','add']);
  assert.equal(byId.get('fallback').addons.length,2);
  assert.equal(byId.get('hidden-memory').addons.length,0);
  assert.equal(byId.get('confirmed-memory').addons.length,1);
  assert.deepEqual(byId.get('board').addons.map(a=>a.items[0].goods_id),['1002']);
  assert.deepEqual(byId.get('board').addon_packs,[]);
  assert.equal(byId.get('text-hidden').addons.length,0);
  assert.equal(byId.get('text-hidden').addon_packs.length,0);
  assert.equal(byId.get('no-upgrades').addons.length,0);
  assert.equal(byId.get('packs').addon_packs[1].description,'');
  assert.equal(byId.get('packs').addon_packs[1].rules[0].original_targets.length,2);
  // 即使显示态的加购已派生，工作簿仍按当前快照的原文生成销售投影。
  const documents=new Map(saved.map(c=>[c.id,c]));
  const files=xmlEntries(await buildLiteWorkbook({shopId,configs:saved.map(c=>({...c,addons:[]})),documents,settings,sources:catalog,addonSources:rawCatalog}));
  const xml=files['xl/worksheets/sheet6.xml'],exported=structuredRows(xml);
  assert.match(files['xl/workbook.xml'],/name="加购明细"/);
  assert.match(xml,/<autoFilter ref="A1:S\d+"\/>/);
  for(const [id,expected] of byId){
   const entries=exported.filter(entry=>entry.id===id);
   assert.deepEqual(entries.filter(r=>r.type==='addon').map(r=>r.data),expected.addons);
   assert.deepEqual(entries.filter(r=>r.type==='pack').map(r=>r.data),expected.addon_packs);
   for(const row of entries){
    assert.deepEqual(row.counts,[1,1]);assert.equal(row.spu,'1234567890123456789');
    assert.equal(row.sku,documents.get(id).skuId);
   }
  }
 }
});
test('空加购表保留筛选表头，超长文案的主表摘要及 JSON 明细符合 Excel 上限',async()=>{
 const [doc]=configs('intel');
 const empty=xmlEntries(await buildLiteWorkbook({shopId:'intel',configs:[{...doc,addons:[]}]}))['xl/worksheets/sheet6.xml'];
 assert.match(empty,/<autoFilter ref="A1:S1"\/>/);assert.deepEqual(structuredRows(empty),[]);
 const long={...doc,addons:[{...normal,text:'长文案🌟'.repeat(8000),priceCents:Number.MAX_SAFE_INTEGER}]};
 const files=xmlEntries(await buildLiteWorkbook({shopId:'intel',configs:[long],sources}));
 const rows=structuredRows(files['xl/worksheets/sheet6.xml']);
 assert.match(files['xl/worksheets/sheet6.xml'],/<c r="I2"[^>]*t="inlineStr"><is><t[^>]*>90071992547409\.91<\//);
 assert.ok(rows.length>1);
 for(const [i,row] of rows.entries()){
  assert.deepEqual(row.counts,[i+1,rows.length]);assert.ok(row.rawJson.length<32767);
 }
 assert.deepEqual(JSON.parse(rows.map(row=>row.data.json_fragment).join('')),createLiteMaintenanceAddonProjection('intel',sources)(long).addons[0]);
 const summary=files['xl/worksheets/sheet1.xml'].match(/(<t[^>]*>)([^<]*完整明细见「加购明细」表）)/)?.[2];
 assert.ok(summary&&summary.length<=4000);
});
