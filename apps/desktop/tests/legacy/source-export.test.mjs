import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceExportHeaders,sourceExportRows,sourceExportWorkbook} from '../../public/workbench/source-export.js';

const source={sourceId:'source-100',shopId:'intel',goodsId:'100',name:'来源展示名称',erpName:'旧 ERP 名称',erp:999,tax:888};
const cost=(goodsId,erp,tax)=>({goodsId,erp,tax});
const exportRow=(addon,costs)=>sourceExportRows([{...source,...addon}],costs,'intel')[0];

test('替换方案按最新原件成本和双方数量核算到分',()=>{
 const row=exportRow({
  addonText:'【内存升级】',addonGoodsId:'200',addonQty:2,addonOriginalQty:3,addonPriceCents:12555,
 },[{...cost('100',10.15,20.25),name:'最新 ERP 名称',erpName:'原 ERP 名称',nasErpOverride:true},cost('200',60.43,52.35)]);
 assert.deepEqual(row,['100','最新 ERP 名称','来源展示名称','【内存升级】','200×2','125.55','35.14','81.6']);
});

test('多选方案只导出启用项，纯文案保留对齐空行',()=>{
 const row=exportRow({addonChoices:[
  {goodsId:'201',enabled:true,label:'内存',priceCents:1000},
  {goodsId:'203',enabled:false,label:'已禁用',priceCents:9999},
  {enabled:true,label:'纯文案'},
  {goodsId:'204',enabled:'true',label:'无布尔启用状态',priceCents:9999},
  {goodsId:'202',enabled:true,label:'硬盘',qty:2,priceCents:0},
 ]},[cost('100',100,80),cost('201',115,90),cost('202',45,40)]);
 assert.deepEqual(row.slice(3),['【+10元内存】纯文案【+0元硬盘】','201\n\n202×2','10\n\n0','-5\n\n10','0\n\n0']);
});

test('多方案保留组合件顺序、替换折抵和只加不换的核算规则',()=>{
 const row=exportRow({
  addonText:'组合升级',addonShowTogether:true,addonPriceCents:2500,addonOriginalQty:2,
  addonItems:[{goodsId:'200',qty:2},{goodsId:'300'}],
  addonVariants:[
   {text:'加装配件',showTogether:true,mode:'add',goodsId:'400',priceCents:7310},
   {text:'隐藏方案',showTogether:false,goodsId:'500',priceCents:6000},
  ],
 },[cost('100',40,20),cost('200',30,25),cost('300',60,30),cost('400',70.05,80.4)]);
 assert.deepEqual(row.slice(3),['组合升级加装配件','200×2 + 300\n400','25\n73.1','-15\n3.05','-15\n-7.3']);
});

test('生效的旧变体仅展开组内已启用商品',()=>{
 const hidden={id:'hidden',goodsId:'201',enabled:false,label:'隐藏商品',priceCents:2000};
 const active={id:'active',goodsId:'202',enabled:true,label:'有效商品',priceCents:500};
 const variant={variantId:'old-variant',text:'变体说明',showTogether:true};
 const costs=[cost('100',50,45),cost('201',60,47),cost('202',55,48)];
 const enabled=exportRow({addonVariants:[{...variant,choices:[hidden,active]}]},costs);
 const disabled=exportRow({addonVariants:[{...variant,choices:[hidden]}]},costs);
 assert.deepEqual(enabled.slice(3),['变体说明','202','5','0','2']);
 assert.deepEqual(disabled.slice(3),['变体说明','','','','']);
});

test('缺失、未知或重复成本仅留空对应利润，明示的零成本依然参与核算',()=>{
 const addon={addonText:'升级',addonGoodsId:'200',addonPriceCents:99};
 const original=cost('100',12,10),target=cost('200',10,8);
 const cases=[
  ['原配件未建成本',addon,[target],['','']],
  ['原配件 ERP 未知',addon,[{...original,erpUnknown:true},target],['','2.99']],
  ['原配件核算成本为空',addon,[cost('100',12,null),target],['2.99','']],
  ['原配件成本重复',addon,[original,original,target],['','']],
  ['目标商品未建成本',addon,[original],['','']],
  ['目标商品 ID 重复',addon,[original,target,target],['','']],
  ['目标商品 ERP 缺失',addon,[original,{...target,erpMissing:true}],['','2.99']],
  ['目标商品核算成本缺失',addon,[original,cost('200',10,undefined)],['2.99','']],
  ['加购价未设置',{...addon,addonPriceCents:null},[original,target],['','']],
  ['纯文案已设置价格',{...addon,addonGoodsId:''},[original,target],['','']],
  ['加装无需原件成本',{...addon,addonMode:'add'},[target],['-9.01','-7.01']],
  ['明确零成本',addon,[cost('100',0,0),cost('200',0,0)],['0.99','0.99']],
 ];
 for(const [label,plan,costs,expected] of cases){
  const row=exportRow(plan,costs);
  assert.deepEqual(row.slice(6),expected,label);
 }
 assert.deepEqual(exportRow({...addon,addonGoodsId:''},[original,target]).slice(4),['','0.99','','']);
 assert.deepEqual(exportRow({...addon,addonPriceCents:null},[original,target]).slice(4),['200','','','']);
});

test('按本店在用来源导出，特殊配件和无加购的四个新字段留空',()=>{
 const rows=sourceExportRows([
  source,
  {...source,specialComponent:true,goodsId:'',addonText:'特殊说明',addonGoodsId:'200',addonPriceCents:100},
  {...source,deletedAt:'deleted'},
  {...source,shopId:'gigabyte'},
 ],[cost('200',0,0)],'intel');
 assert.deepEqual(rows,[
  ['100','旧 ERP 名称','来源展示名称','','','','',''],
  ['','','来源展示名称','特殊说明','','','',''],
 ]);
});

test('XLSX 工作表将八列写入冻结首行和筛选范围，保留单元格换行及转义',async()=>{
 const headers=['goodsid（ERP ID）','ERP名称','展示名称','升级项','加购配件ID','加购价格','加购ERP利润','加购核算利润'];
 assert.deepEqual(sourceExportHeaders,headers);
 const row=['12345678901234567890','','配件 <A>','','200\n300','1\n','-0.01\n0',''];
 const workbook=sourceExportWorkbook([row]);
 const archive=await workbook.text();
 assert.ok(archive.startsWith('PK'));
 assert.ok(archive.includes('<dimension ref="A1:H2"/>'));
 assert.ok(archive.includes('<autoFilter ref="A1:H2"/>'));
 assert.ok(archive.includes('wrapText="1"'));
 for(const [index,header] of headers.entries()){
  const cell=String.fromCharCode(65+index)+'1';
  assert.ok(archive.includes('<c r="'+cell+'" s="1" t="inlineStr"><is><t xml:space="preserve">'+header+'</t>'),cell);
 }
 assert.ok(archive.includes('12345678901234567890'));
 assert.ok(archive.includes('配件 &lt;A&gt;'));
 assert.ok(archive.includes('>200\n300</t>'));
 assert.ok(archive.includes('>1\n</t>'));
 assert.throws(()=>sourceExportWorkbook([row.slice(0,4)]),/8 列/);
});
