import test from 'node:test';
import assert from 'node:assert/strict';
import {isMemoryPart,parsePartMemoryGb,resolveConfigMemory,extractClaimedMemory,
 checkConfigMemoryConsistency,checkConfigsMemoryConsistency} from '../public/workbench/memory-consistency.js';
import {adoptAutomaticName,memoryReviewKey,renderMemoryConsistencyHint,sheetMemoryRows} from '../public/workbench/memory-consistency-dialog.js';
import {batchTextDiff} from '../public/workbench/global-batch.js';
import {maintenanceShortName,syncAutoShortName} from '../public/workbench/short-name-poster.js';
import {suggestedName} from '../public/workbench/legacy-names.js';
import {applyConfigRenumber,planConfigRenumber} from '../public/workbench/config-order.js';
import {applyNameFormatPlan,nameFormatPlan} from '../public/workbench/name-format-batch.js';
import {bindSources,sourcePart} from '../public/workbench/source.js';

// 仅使用合成配置，复现 EX5 的货号、数量与标称差异。
const memory=(name,qty=1)=>({slot:'内存',goodsId:'387699',name,qty});
const sample=()=>({name:'配置9',version:'豪华版',parts:[memory('DDR5 24G')],shortName:'配置9：265K+5070 12G+32G+1T丨豪华版'});
const issues=(c,options)=>checkConfigMemoryConsistency(c,options).issues;
const names={channels:['shortName']};

test('EX5 标配 24G×1，手工、历史及已保存自动简称 32G 均提示多承诺',()=>{
 for(const shortNameAuto of [true,false,undefined]){
  const c={...sample(),shortNameAuto},before=structuredClone(c);
  const [row]=checkConfigsMemoryConsistency([c,{parts:[]}],names);
  assert.equal(row.actual.rows[0].part.goodsId,'387699');
  const [issue]=row.issues;
  assert.equal(issue.code,'SHORTNAME_MEMORY_MISMATCH');
  assert.deepEqual([issue.severity,issue.overPromise,issue.claimedGb,issue.actualGb],['error',true,32,24]);
  assert.deepEqual(c,before);
 }
 assert.equal(issues({...sample(),shortName:'双十一爆款16G主机'},names)[0].overPromise,false);
});

test('套条双标只计一次，数量乘在套装之外',()=>{
 for(const [name,total] of [
  ['24G×1',24],['24G×2',48],['16G*2',32],['2x24GB',48],['32G(16G×2)',32],['48GB（24G*2）',48],
  ['32G(16G+16G)',32],['32G(2根16G)',32],['32G(2×16G)',32],['16G+16G',32],['32G套条',32],
  ['16G双条',32],['双16G',32],['两根24G',48],['16G四条',64],['１６ＧＢ×２',32]
 ]){
  assert.equal(parsePartMemoryGb(memory(name)).totalGb,total,name);
  assert.equal(extractClaimedMemory(name).claimedGb,total,name);
 }
 for(const [name,total] of [['24G',48],['16G',32],['32G(16G×2)',64]]){
  const c={parts:[memory(name,2)],shortName:total+'G'};
  assert.equal(resolveConfigMemory(c).totalGb,total);
  assert.equal(issues(c).length,total===64?1:0);
 }
 assert.equal(parsePartMemoryGb(memory('16G*2',2)).kitMultipliedByQty,true);
 assert.equal(parsePartMemoryGb({...memory('DDR5 16G/32G',2),capacityOverrides:{memoryGb:24}}).totalGb,48);
});

test('容量含糊、套条冲突及数量异常不猜值',()=>{
 for(const part of [memory('32G(24G×2)'),memory('32G DDR5(24Gx2)'),memory('DDR5 16G/32G'),memory('DDR5 6000'),memory('16G',0),memory('16G',1.5),memory('8G',1001)]){
  const c={...sample(),parts:[memory('24G'),part]};
  assert.equal(resolveConfigMemory(c).status,'unknown');
  assert.deepEqual(issues(c).map(i=>i.severity),['warning']);
 }
 assert.equal(parsePartMemoryGb(memory('32G(24G×2)')).reason,'conflicting_kit_spec');
});

test('重复部位和 WPS 配件列汇总，排除特殊项和其他硬件',()=>{
 const extra=name=>({...memory(name),slot:'配件1'});
 for(const part of [memory('无内存'),{...memory('24G'),specialComponent:true},extra('DDR5主板 32G'),extra('显卡 GDDR6 24G'),extra('1T SSD'),{...memory('16G'),slot:'显卡'}])assert.equal(isMemoryPart(part),false);
 for(const second of [memory('16G'),extra('16G DDR5 6000'),{...extra('16G'),erpCategory:'内存'}])
  assert.equal(resolveConfigMemory({parts:[memory('16G'),second]}).totalGb,32);
 assert.equal(resolveConfigMemory({parts:[memory('24G'),extra('24G DDR5 6000')]}).totalGb,48);
});

test('配件槽优先使用明确的 ERP 大类，未归类时识别主板、定制马甲与转接件',()=>{
 const slot='配件1';
 for(const erpCategory of ['其他配件','主板','散热风扇','线材']){
  assert.equal(isMemoryPart({slot,erpCategory,name:'DDR5 6000'}),false,erpCategory);
 }
 assert.equal(isMemoryPart({slot,erpCategory:'内存',name:'标配 16G'}),true);
 for(const erpCategory of [undefined,null,'待归类']){
  for(const name of ['B760M GAMING DDR4 Gen5 定制马甲','装机 DDR5 定制白色马甲',
   'B760M GAMING DDR4','B850M PRO DDR5','ARGB DDR5 控制器','DDR4 转接器']){
   assert.equal(isMemoryPart({slot,erpCategory,name}),false,name);
  }
 }
});

test('WPS 配件槽的真实内存照常计入，套条和无容量内存仍提示核对',()=>{
 const accessoryMemory=(name,erpCategory,qty=1)=>({...memory(name,qty),slot:'配件2',erpCategory});
 for(const erpCategory of ['内存',undefined]){
  for(const name of ['DDR4 3200 16G','DDR5 6000 16G','示例品牌 白羊座 3200C18 白甲 16G',
   '示例品牌 3600 CL18 黑甲 16G','示例品牌 DDR5 16G 马甲版']){
   assert.equal(resolveConfigMemory({parts:[memory('16G'),accessoryMemory(name,erpCategory)]}).totalGb,32,name);
  }
  const kit={parts:[accessoryMemory('DDR5 16G×2',erpCategory,2)]};
  const kitMemory=resolveConfigMemory(kit);
  assert.equal(kitMemory.totalGb,64);
  assert.equal(kitMemory.rows[0].kitMultipliedByQty,true);
  assert.deepEqual(issues(kit).map(i=>i.code),['MEMORY_CAPACITY_AMBIGUOUS']);
  const unknown={parts:[memory('16G'),accessoryMemory('DDR4 3200 白甲',erpCategory)]};
  assert.equal(resolveConfigMemory(unknown).status,'unknown');
  assert.deepEqual(issues(unknown).map(i=>i.code),['MEMORY_CAPACITY_AMBIGUOUS']);
 }
});

test('缺分类的 RGB 灯条内存叠加为 32G，自动简称及输出校验一致',()=>{
 const parts=[memory('DDR5 16G'),{slot:'配件2',name:'DDR5 6000 RGB灯条 16G'}];
 const c={...sample(),parts,actualParts:structuredClone(parts),shortNameAuto:true,shortName:''};
 assert.equal(syncAutoShortName(c).changed,true);
 assert.match(c.shortName,/\+32G\+/);
 const check=checkConfigMemoryConsistency(c);
 assert.deepEqual([check.display.totalGb,check.actual.totalGb],[32,32]);
 assert.deepEqual(check.issues,[]);
});

test('缺分类的灯条套装和容量不明灯条继续提示核对',()=>{
 const kit={parts:[{slot:'配件2',name:'DDR5 16G×2 RGB灯条',qty:2}]};
 const result=resolveConfigMemory(kit);
 assert.equal(result.totalGb,64);
 assert.equal(result.rows[0].kitMultipliedByQty,true);
 assert.deepEqual(issues(kit).map(i=>i.code),['MEMORY_CAPACITY_AMBIGUOUS']);
 const unknown={parts:[{slot:'配件2',name:'DDR4 RGB灯条'}]};
 assert.equal(resolveConfigMemory(unknown).status,'unknown');
 assert.deepEqual(issues(unknown).map(i=>i.code),['MEMORY_CAPACITY_AMBIGUOUS']);
});

test('配件槽的灯条内存可按规格识别，装饰灯条和其他硬件仍排除',()=>{
 for(const name of ['3600C18 黑色 RGB灯条 16G','6000C30M RGB灯条 16G','6000C38MG 白甲 16G']){
  assert.equal(resolveConfigMemory({parts:[{slot:'配件1',name}]}).totalGb,16,name);
 }
 for(const name of ['ARGB 磁吸灯条','机箱 RGB灯条','B760M DDR4 灯条','DDR5 灯条控制器',
  'DDR5 灯条转接器','DDR4 定制马甲 RGB灯条','DDR5 机箱 RGB灯条','6000C38MGA 型号 16G']){
  assert.equal(isMemoryPart({slot:'配件1',name}),false,name);
 }
 assert.equal(isMemoryPart({slot:'配件1',erpCategory:'其他配件',name:'DDR5 6000 RGB灯条 16G'}),false);
});

test('定制马甲分类有无均可重新生成 32G，保留手工文案并通过输出校验',()=>{
 // 使用合成货号，按选件和来源绑定路径覆盖历史配件、实际 BOM 及有分类的新配件。
 for(const erpCategory of ['其他配件',undefined]){
  const source={shopId:'intel',goodsId:'1002',sourceId:'cover',name:'B760M DDR4 定制马甲',erpCategory};
  const parts=[
   {slot:'CPU',goodsId:'1003',name:'i5-14600KF'},
   {slot:'显卡',goodsId:'1004',name:'RTX 5060'},
   {slot:'硬盘',goodsId:'1005',name:'1T SSD'},
   {...memory('DDR4 16G',2),upgrade:'【+799元升级16G*2】'},
   {...sourcePart(source),slot:'配件1',qty:1},
  ];
  const c={shopId:'intel',id:'example',name:'配置5',shortNameAuto:true,parts,actualParts:structuredClone(parts)};
  for(const part of [c.parts.at(-1),c.actualParts.at(-1)])delete part.erpCategory;
  bindSources([c],[source]);
  assert.deepEqual([c.parts.at(-1).erpCategory,c.actualParts.at(-1).erpCategory],[erpCategory,erpCategory]);

  const expected=/\+32G\+/;
  assert.match(suggestedName(c,'compact'),expected);
  const [row]=planConfigRenumber([c]);
  applyConfigRenumber(c,row,suggestedName);
  assert.match(c.shortName,expected);
  c.shortName='';
  applyNameFormatPlan(nameFormatPlan([c],{format:'compact'}),[c]);
  assert.match(c.shortName,expected);
  assert.match(maintenanceShortName(c),expected);
  const check=checkConfigMemoryConsistency(c);
  assert.deepEqual([check.display.totalGb,check.actual.totalGb],[32,32]);
  assert.deepEqual(check.issues,[]);
  assert.deepEqual(sheetMemoryRows({shopId:'intel',configs:[c]})[0].issues,[]);

  for(const shortNameAuto of [false,undefined]){
   const manual={...c,shortName:'专用简称 32G',shortNameAuto};
   applyNameFormatPlan(nameFormatPlan([manual],{format:'compact'}),[manual]);
   applyConfigRenumber(manual,planConfigRenumber([manual])[0],suggestedName);
   assert.equal(syncAutoShortName(manual).changed,false);
   assert.equal(manual.shortName,'专用简称 32G');
  }

  const changed=structuredClone(c);
  changed.actualParts.at(-1).erpCategory='内存';
  assert.notEqual(memoryReviewKey(changed),memoryReviewKey(c));
 }
});

test('多档位包含标配只警告，不包含则拦截，冲突文案降级',()=>{
 for(const text of ['265K+5070+24G/48G可选+1T','24G或48G','24G｜48G']){
  assert.deepEqual(extractClaimedMemory(text).tiersGb,[24,48]);
  for(const [gb,severity] of [[24,'warning'],[16,'error']])
   assert.equal(issues({parts:[memory(gb+'G')],shortName:text},names)[0].severity,severity);
 }
 assert.equal(issues({...sample(),shortName:'内存 32G，标配 24G'},names)[0].code,'TEXT_MEMORY_AMBIGUOUS');
});

test('显存、APU、存储、网络和升级文案均不冒充标配',()=>{
 for(const token of ['配置1：14600KF丨RTX 5060Ti 16GB 进阶版','5070 12G','RTX 5090D 24G','5090D 32G','8G独显',
  'RX 9070XT 16G','1TB','2T','512G','256G','1000G固态','SSD 128GB','5600G','8700G','2.5G网卡','5G WiFi','10G网口',
  '（+199元升级32G）','【选配64G】','可加装24G','加购48G','升级至64G','最高支持128G','+16G内存']){
  assert.equal(extractClaimedMemory(token).status,'absent',token);
 }
 for(const text of ['CPU+显卡+24G+1T','265K+5070 12G+24G+1T','5600G+核显+24G+512G丨办公版',
  '14400F+4060 8G独显+24G+1000G固态（+199元升级64G）','U7 265K+5070Ti 16G+24G+1T（可加装24G/选配48G）',
  '标配24G【选配64G】可加装32G','24G（+16G）','24G【64G可选】','CPU + 显卡 +24G内存 +1T',
  'CPU+RTX PRO 6000 96G+24G+1T','显卡 RTX 5060Ti 16GB 内存24GB 固态512GB','265K+5060Ti 16GB+24G+128G','24G+1T，2.5G网卡 5G WiFi','双十一爆款24G主机'])
  assert.equal(extractClaimedMemory(text).claimedGb,24,text);
 assert.equal(extractClaimedMemory('256G内存').claimedGb,256);
 assert.equal(extractClaimedMemory('9800X3D+RTX 5090D 24G+48G+2T').claimedGb,48);
});

test('副标题按专用与补白的生效覆盖层校验，不检查隐藏项',()=>{
 const c={...sample(),shortName:'24G',posterSubtitle:'32G',textStyles:{'header.subtitle':{text:'24G'}},skuTextStyles:{'header.subtitle':{text:'48G'}}};
 assert.deepEqual(issues(c,{channels:['sku'],skuMode:'padded'}),[]);
 assert.equal(issues(c,{channels:['sku'],skuMode:'dedicated'})[0].claimedGb,48);
 assert.deepEqual(issues(c,names),[]);
 delete c.textStyles;
 assert.equal(issues(c,{channels:['poster']})[0].claimedGb,32);
 c.posterFields={subtitle:false};
 assert.deepEqual(issues(c),[]);
});

test('展示与实际、显示别名与真实配件分叉禁止只改简称',()=>{
 for(const [part,code] of [[memory('32G'),'DISPLAY_ACTUAL_MEMORY_MISMATCH'],[{...memory('24G'),displayName:'32G'},'DISPLAY_NAME_MEMORY_MISMATCH']]){
  const c={...sample(),parts:[part],actualParts:[memory('24G')]};
  const row=checkConfigMemoryConsistency(c,names);
  assert.equal(row.issues[0].code,code);
  assert.equal(row.issues[0].severity,'error');
  assert.equal(row.canSync,false);
 }
});

// 复核 0ee48b04 的自由文案原例，既断言提取结果，也核对是否真的阻断输出。
test('显卡短后缀和系列词只遮罩同段显存，禁止跨配置段相加',()=>{
 for(const [gpu,gb] of [
  ['4070S 12G',24],['4070TiS 16G',24],['4080S 16G',32],['5060Ti 白色 16G',24],['5070 战斧 12G',24],
  ['5070 黑色 12G',24],['5070 风魔 12G',24],['5070 冰猎鹰 12G',24],['4070 Ti Super 16GB',24],
  ['ARC A770 16G',24],['B580 12G',24],['RX 6800 16G',24],['7700XT 12G',24],['RTX PRO 6000 96G',24]
 ]){
  const shortName='配置1：265K+'+gpu+'+'+gb+'G+1T';
  assert.equal(extractClaimedMemory(gpu).status,'absent',gpu);
  assert.equal(extractClaimedMemory(shortName).claimedGb,gb,shortName);
  assert.deepEqual(issues({parts:[memory(gb+'G')],shortName},names),[],shortName);
 }
 for(const shortName of ['265K+未知系列 12G+24G+1T','未知系列 12G+24G']){
  assert.equal(extractClaimedMemory(shortName).status,'ambiguous');
  assert.equal(issues({...sample(),shortName},names)[0].severity,'warning');
 }
 for(const text of ['265K+5070+(16G+16G)+1T','265K+5070+32G(16G+16G)+1T','16G+16G'])
  assert.equal(extractClaimedMemory(text).claimedGb,32,text);
 assert.equal(parsePartMemoryGb(memory('金百达 16G+16G 套条')).totalGb,32);
});

test('频率、CPU、主板和空格分隔的末段标配均保留多承诺拦截',()=>{
 for(const shortName of [
  'DDR5 5600 32G','DDR4 3200 32G','DDR4 3600 16G','DDR5 6800 32G','D5-6600 32G','DDR5 7600 32G',
  '配置1：12400 32G 1T','配置1：i5-13400 32G+1T','配置1：R7 7700 32G 1T','配置1：R5 7600 32G 1T',
  '配置1：14600KF B760 32G 1T','配置1：9700X B650 32G 1T','配置1：14600KF B860 32G 1T',
  '配置9：265K + 5070 + 1T + 32G内存','配置9：265K + 5070 + 32G内存丨豪华版','配置9：265K+5070+32GD5+1T',
  '配置9：265K + 5070 内存 32G + 1T','265K + 5070 32G内存','265K + 5070 32GD5','锐龙 7900 32G',
  ...['2400','3200','3400','3600','5600','6800','7700','A520','A620','B550','B850'].map(n=>n+' 32G')
 ]){
  const gb=shortName.includes('16G')?16:32;
  assert.equal(extractClaimedMemory(shortName).claimedGb,gb,shortName);
  const [issue]=issues({parts:[memory((gb-8)+'G')],shortName},names);
  assert.deepEqual([issue.severity,issue.overPromise,issue.claimedGb],['error',true,gb],shortName);
 }
});

test('紧贴四位频率的容量按数量合计，金泰克两条与 32G 简称一致',()=>{
 const c={...sample(),parts:[memory('Kimtigo金泰克 速虎 朱砂痣 16G3600 C18HY 黑甲',2)]};
 assert.equal(resolveConfigMemory(c).totalGb,32);
 assert.deepEqual(issues(c),[]);
 for(const [name,gb] of [
  ['8G3200',8],['16G3200',16],['16G3600',16],['24G6000',24],['32G6000',32],['32G6400',32],
  ['16G3600MHZ',16],['16GB3600MT/s',16],['8G2133-CL16',8],['32G9999 白',32],['2×16G3600',32],
 ]){
  assert.equal(parsePartMemoryGb(memory(name)).totalGb,gb,name);
  assert.equal(extractClaimedMemory(name).claimedGb,gb,name);
 }
});

test('不拆分非内存型号、越界频率或带字母的型号尾码',()=>{
 for(const name of ['显卡 RTX 5060Ti 16G3600','主板 B760 16G3600','固态 SSD 32G6000','无线网卡 8G3200',
  'AX16G3600','16G2132','16G10000','16G3600C18','16G3600MHzX']){
  assert.equal(isMemoryPart({slot:'配件1',name}),false,name);
  assert.equal(extractClaimedMemory(name).status,'absent',name);
 }
});

test('内存代际紧贴容量、反向套条及配件1的 D4/D5 频率，不混入显存',()=>{
 for(const [name,gb] of [
  ['金百达 银爵 24GD5 6000',24],['32GDDR5',32],['16GD4',16],['2×16GD4',32],
  ['金百达 16G D4 3200',16],['金百达 16G D4 3600',16],['金百达 16G D5-6000',16]
 ]){
  const part={slot:'配件1',name};
  assert.equal(isMemoryPart(part),true,name);
  assert.equal(parsePartMemoryGb(part).totalGb,gb,name);
  assert.equal(extractClaimedMemory(name).claimedGb,gb,name);
  assert.equal(resolveConfigMemory({parts:[memory('24G'),part]}).totalGb,24+gb,name);
 }
 for(const name of ['16GDDR6','16GDDR7','2×16GDDR6','显卡 16G GDDR7']){
  assert.equal(isMemoryPart({slot:'配件1',name}),false,name);
  assert.equal(extractClaimedMemory(name).status,'absent',name);
 }
});

test('完整剥离独立加购和升级档位，保留标配及三段式末尾固态前的内存',()=>{
 for(const text of ['可升级32G/64G','升级至32G或64G','选配32G|64G','+ 32G内存','附加，+16G内存','豪华版丨 +16G内存'])
  assert.equal(extractClaimedMemory(text).status,'absent',text);
 for(const [shortName,gb] of [['5600G+16G+128G',16],['265K+5070+24G+128G 进阶版',24],['265K+5070+24G+1T 可升级32G/64G',24]]){
  assert.equal(extractClaimedMemory(shortName).claimedGb,gb,shortName);
  assert.deepEqual(issues({parts:[memory(gb+'G')],shortName},names),[],shortName);
 }
 assert.equal(extractClaimedMemory('265K+5070+128G内存').claimedGb,128);
 const conflict='48G 16G+16G';
 assert.equal(parsePartMemoryGb(memory(conflict)).reason,'conflicting_kit_spec');
 assert.equal(extractClaimedMemory(conflict).reason,'conflicting_kit_spec');
 for(const c of [{...sample(),shortName:conflict},{...sample(),parts:[memory(conflict)]}])
  assert.deepEqual(issues(c,names).map(i=>i.severity),['warning']);
});

test('轻量表空简称回退只影响文案，保留原引用、快照键与挂起销售保护',()=>{
 const c={...sample(),productId:'link',name:'配置9 32G',shortName:'',shortNameAuto:false};
 const key=memoryReviewKey(c),snapshot={shopId:'intel',configs:[c]};
 const [row]=sheetMemoryRows(snapshot);
 assert.equal(row.config,c);
 assert.equal(memoryReviewKey(row.config),key);
 assert.deepEqual(issues(c,names),[]);
 assert.equal(row.issues[0].text,c.name);
 assert.equal(row.issues[0].severity,'error');
 assert.equal(row.canSync,true);
 assert.equal(sheetMemoryRows({...snapshot,pendingImageFreezes:[{productId:'link'}]})[0].canSync,false);
 assert.notEqual(memoryReviewKey({...c,shortName:'期间改名'}),key);
 adoptAutomaticName(row.config);
 assert.equal(c.name,'配置9 32G');
 assert.equal(c.shortNameAuto,true);
 assert.match(c.shortName,/^配置9：.*\+24G\+/);
 assert.equal(maintenanceShortName(c),c.shortName);
 assert.deepEqual(sheetMemoryRows(snapshot)[0].issues,[]);
});

test('折叠徽标的悬停标题同步展示完整差异',()=>{
 const badge={},summary={querySelector:()=>badge};
 for(const gb of [32,48]){
  renderMemoryConsistencyHint({...sample(),shortName:gb+'G'},summary);
  assert.equal(badge.title,'维护表简称 '+gb+'G · 标配 24G');
  assert.equal(badge.textContent,'⚠ '+badge.title);
 }
});

test('链接与全局展示名预览保留配件差异，同时显示本次同步产生的简称差异',()=>{
 const before=sample(),after=structuredClone(before);
 after.parts[0].displayName='新展示内存 24G';
 const change={before,after};
 assert.doesNotMatch(batchTextDiff(change,'displayName'),/简称：/);
 adoptAutomaticName(after);
 for(const global of [false,true]){
  const diff=batchTextDiff(change,'displayName',{global});
  assert.ok(diff.includes('新展示内存 24G'));
  assert.ok(diff.includes('简称：'+before.shortName+' → '+after.shortName));
  assert.equal(batchTextDiff(change,'upgrade',{global}),'');
 }
});
