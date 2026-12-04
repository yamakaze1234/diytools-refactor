import test from 'node:test';
import assert from 'node:assert/strict';
import {inferBoardType,inferCaseType,boardCaseIssue,validateHardware,configHardwareIssues,applyHardwareMaintenance} from '../../public/workbench/component-hardware.js';
import {sourceBatch} from '../../public/workbench/source-batch.js';
import {sourcePart,bindSources} from '../../public/workbench/source.js';
import {suggestedName} from '../../public/workbench/legacy-names.js';
import {displayedAddon,attachAddonHardware,selectHardwareUpgrade,partHardwareWarning,addonHardwareWarning} from '../../public/workbench/hardware-upgrade.js';
import {displayUpgrade} from '../../public/workbench/memory-upgrade.js';
test('型号后缀识别，WIFI/GAMING/ICE 不干扰，特殊型号留待确认',()=>{
 for(const [name,type] of [['技嘉 B760M GAMING WIFI ICE','MATX'],['微星 B760I EDGE WIFI','ITX'],['华硕 Z890 GAMING WIFI','ATX'],['技嘉 X870E AORUS ELITE X3D','ATX'],['华硕 ROG STRIX B850-G GAMING WIFI S',null],['技嘉 X870E AORUS XTREME AI TOP',null],['B760BKB',null]])assert.equal(inferBoardType({name}),type,name);
});
test('机箱规格区分 MATX/EATX，ATX 电源不当作主板支持',()=>{
 for(const [name,type] of [['Q58(ITX/兼容SFX和ATX电源/Type-C)','ITX'],['Z20(M-ATX/支持240水冷)','MATX'],['机箱(E-ATX/顶置420)','E-ATX'],['机箱支持ATX电源',null]])assert.equal(inferCaseType({name}),type,name);
});
test('搭配错误、未知、手工支持列表优先，并分别检查展示和实际',()=>{
 const b={slot:'主板',goodsId:'1',name:'Z890'},box={slot:'机箱',goodsId:'2',name:'机箱 M-ATX'};
 assert.equal(boardCaseIssue(b,box).status,'error');assert.equal(boardCaseIssue(b,{name:'机箱'}).status,'unknown');assert.equal(boardCaseIssue(b,{...box,hardwareOverrides:{caseBoards:['ATX']}}).status,'ok');
 assert.equal(configHardwareIssues({parts:[b,box],actualParts:[b,box]}).length,2);
 // 未识别时点名缺资料的那一项，界面据此合并展示和实际的相同提示。
 assert.deepEqual(boardCaseIssue(b,{name:'机箱'}).missing,['机箱']);
 const unknown={slot:'机箱',goodsId:'3',name:'乔思伯 X400CG 灰'};
 assert.deepEqual(configHardwareIssues({parts:[b,unknown],actualParts:[b,unknown]}).map(i=>[i.label,i.parts]),[['展示配件',[{slot:'机箱',goodsId:'3',name:'乔思伯 X400CG 灰'}]],['实际配件',[{slot:'机箱',goodsId:'3',name:'乔思伯 X400CG 灰'}]]]);
 assert.throws(()=>validateHardware({caseBoards:['BAD']}));
});
test('维护资料保存跟随同店配件，保留价格数量与手工简称，清空人工值回到自动',()=>{
 const row={sourceId:'s',shopId:'intel',goodsId:'1',name:'B760M',erp:10,tax:20};const part={...sourcePart(row),slot:'主板',qty:2};
 const state={configs:[{id:'c',shopId:'intel',parts:[part],actualParts:[structuredClone(part)],shortName:'手工名',shortNameAuto:false,addons:[]}],sourceCatalog:[row],costSource:[{...row}]};
 const result=sourceBatch(state,[{before:row,row:{...row,hardwareOverrides:{boardType:'ATX'}}}]);
 assert.equal(result.next.configs[0].parts[0].hardwareOverrides.boardType,'ATX');assert.equal(result.next.configs[0].actualParts[0].hardwareOverrides.boardType,'ATX');assert.equal(result.next.configs[0].parts[0].qty,2);assert.equal(result.next.configs[0].shortName,'手工名');assert.equal(state.configs[0].parts[0].hardwareOverrides,undefined);
 const saved=result.next.sourceCatalog[0];const reset=sourceBatch(result.next,[{before:saved,row:{...saved,hardwareOverrides:undefined}}]);assert.equal(reset.next.configs[0].parts[0].hardwareOverrides,undefined);assert.equal(reset.next.configs[0].parts[0].hardwareFacts.boardType,'MATX');
});
test('CPU维护简称用于生成配置名',()=>{const c={name:'配置1',parts:[{slot:'CPU',goodsId:'1',name:'Intel I5 14600KF',hardwareOverrides:{cpuName:'14700KF'},qty:1}]};assert.match(suggestedName(c),/14700KF/);});
test('混合加购只隐藏大板选项，换机箱恢复，原资料不修改',()=>{
 const a={sourceId:'s',text:'【+100元大板】【+50元小板】',choices:[{id:'a',goodsId:'3',qty:1,enabled:true,label:'大板',priceCents:10000},{id:'b',goodsId:'4',qty:1,enabled:true,label:'小板',priceCents:5000}]};
 const c={shopId:'intel',parts:[{slot:'机箱',goodsId:'2',name:'机箱 M-ATX'},{slot:'主板',goodsId:'1',sourceId:'s',upgrade:a.text}],addons:[a]};
 attachAddonHardware(c,[{shopId:'intel',goodsId:'3',name:'Z890'},{shopId:'intel',goodsId:'4',name:'B760M'}]);
 assert.equal(displayedAddon(a,c).text,'【+50元小板】');assert.equal(displayUpgrade(c.parts[1],c),'【+50元小板】');assert.equal(a.choices[0].enabled,true);
 c.parts[0].hardwareOverrides={caseBoards:['ATX','MATX']};assert.equal(displayedAddon(a,c).text,a.text);
});
test('未知加购不隐藏，原内存双条行为保持，空文本不留下独立说明',()=>{
 const c={parts:[{slot:'机箱',goodsId:'2',name:'机箱 M-ATX'}]};assert.equal(displayedAddon({text:'升级魔鹰'},c).text,'升级魔鹰');assert.equal(displayedAddon({text:'升级Z890',note:'附注',hardwareFacts:{boardType:'ATX'}},c).note,'');assert.equal(displayUpgrade({slot:'内存',qty:2,upgrade:'升级16G×2'},c),'');
});
test('批量补全保留历史价格精度、人工值及源内容；过期基线整批拒绝',()=>{
 const row={sourceId:'s',shopId:'intel',goodsId:'1',name:'B760M',tax:123.456,hardwareOverrides:{boardType:'ITX'}};
 const state={configs:[{id:'c',shopId:'intel',parts:[{...sourcePart(row),slot:'主板',qty:3}],addons:[]}],sourceCatalog:[row],costSource:[{goodsId:'1',tax:123.456}]};
 const changes=[{before:row,row:{...row,hardwareFacts:{boardType:'MATX'},name:'不得覆盖原名',tax:0}}];
 const result=applyHardwareMaintenance(state,changes);assert.equal(result.next.sourceCatalog[0].tax,123.456);assert.equal(result.next.sourceCatalog[0].name,'B760M');assert.equal(result.next.configs[0].parts[0].hardwareOverrides.boardType,'ITX');assert.deepEqual(result.next.costSource,state.costSource);
 assert.throws(()=>applyHardwareMaintenance(result.next,changes),/已变化/);
});
// 覆盖水冷误识别，并确认真正的主板升级仍执行兼容过滤。
test('升级过滤保留A090水冷，仅隐藏有主板依据的不兼容升级',()=>{
 const c={parts:[{slot:'机箱',goodsId:'2',name:'机箱 M-ATX'}]};
 const text='【双11限时福利|限时升级钛坦A090水冷+OLED曲面屏套件|展域同款】';
 assert.equal(displayUpgrade({slot:'散热',upgrade:text},c),text);
 assert.equal(displayedAddon({text},c).text,text);
 const a={text,choices:[{enabled:true,customText:true,label:text,hardwareName:'钛坦A090-240 水冷',hardwareFacts:{boardType:'ATX'}}]};
 assert.equal(displayedAddon(a,c).text,text);
 assert.equal(displayUpgrade({slot:'主板',upgrade:'【升级Z890】'},c),'');
 assert.equal(displayedAddon({text:'【升级Z890主板】'},c).text,'');
 assert.equal(displayedAddon({text:'【升级A090】'},c).text,'【升级A090】');
 assert.equal(displayUpgrade({slot:'散热',upgrade:'【升级Z890】'},c),'【升级Z890】');
 assert.equal(displayUpgrade({slot:'主板',upgrade:'【升级B760M】'},c),'【升级B760M】');
 assert.equal(a.choices[0].enabled,true);
});

// 用户选择覆盖展示过滤，但不修改实际配件、原文案或候选勾选状态。
test('手动展示主板升级可恢复默认，重载保留，修改文案或机箱需重新确认',()=>{
 const part={slot:'主板',goodsId:'1',upgrade:'【升级Z890】'};
 const c={parts:[part,{slot:'机箱',goodsId:'2',name:'M-ATX 机箱'}],addons:[]};
 assert.equal(displayUpgrade(part,c),'');
 selectHardwareUpgrade(part,c,true);
 assert.equal(displayUpgrade(part,c),part.upgrade);
 assert.equal(partHardwareWarning(part,c),true);
 const saved=JSON.parse(JSON.stringify(c));
 assert.equal(displayUpgrade(saved.parts[0],saved),part.upgrade);
 selectHardwareUpgrade(part,c,false);assert.equal(displayUpgrade(part,c),'');
 selectHardwareUpgrade(part,c,true);part.upgrade='【升级Z790】';assert.equal(displayUpgrade(part,c),'');
 selectHardwareUpgrade(part,c,true);c.parts[1].goodsId='new-case';assert.equal(displayUpgrade(part,c),'');
});
test('手动隐藏加购只控制输出，兼容判断仍依据原文案和机箱',()=>{
 const c={parts:[{slot:'机箱',goodsId:'2',name:'M-ATX 机箱'}]};
 const part={slot:'主板',upgrade:'【升级B760M】',overviewAddonHidden:true};
 assert.equal(partHardwareWarning(part,c),false);
 assert.equal(displayUpgrade(part,c),'');
 assert.equal(partHardwareWarning({...part,upgrade:'【升级Z890】'},c),true);
});
test('混合加购手动展示仅恢复已勾选选项，并保留兼容提示',()=>{
 const c={parts:[{slot:'机箱',goodsId:'2',name:'M-ATX 机箱'}]};
 const a={text:'【大板】【小板】',choices:[{enabled:true,customText:true,label:'【大板】',hardwareFacts:{boardType:'ATX'}},{enabled:true,customText:true,label:'【小板】',hardwareFacts:{boardType:'MATX'}},{enabled:false,customText:true,label:'不应显示',hardwareFacts:{boardType:'ATX'}}]};
 assert.equal(displayedAddon(a,c).text,'【小板】');selectHardwareUpgrade(a,c,true);
 assert.equal(displayedAddon(a,c).text,a.text);assert.equal(addonHardwareWarning(a,c),true);
 selectHardwareUpgrade(a,c,false);assert.equal(displayedAddon(a,c).text,'【小板】');
 assert.equal(a.choices[2].enabled,false);
});

test('加购挂载覆盖同型号多别名和嵌套选项配件，主板槽位按上下文识别板型',()=>{
 const c={shopId:'intel',parts:[{slot:'机箱',goodsId:'case-1',name:'测试机箱',hardwareOverrides:{caseBoards:['MATX','ITX']}}],addons:[{
  sourceId:'mb-base',text:'【+699元升级Z890】',
  choices:[
   {id:'atx-nested',label:'升级旗舰配置',enabled:true,priceCents:69900,goodsId:'900',items:[{goodsId:'900',qty:1}]},
   {id:'atx-label',label:'升级Z890',enabled:true,priceCents:59900,goodsId:'901'},
   {id:'matx-ok',label:'升级B760M',enabled:true,priceCents:19900,goodsId:'902'},
  ],
 }]};
 // 同一主板货号存在两个别名输出源且板型一致，仍能挂载并过滤不兼容大板。
 const catalog=[
  {sourceId:'a1',shopId:'intel',goodsId:'900',name:'旗舰大板 A',erpCategory:'主板',hardwareOverrides:{boardType:'ATX'}},
  {sourceId:'a2',shopId:'intel',goodsId:'900',name:'旗舰大板 B',erpCategory:'主板',hardwareOverrides:{boardType:'ATX'}},
  {sourceId:'m1',shopId:'intel',goodsId:'902',name:'技嘉 B760M 小雕',erpCategory:'主板',hardwareOverrides:{boardType:'MATX'}},
 ];
 attachAddonHardware(c,catalog);
 assert.equal(displayedAddon(c.addons[0],c,'主板').text,'【+199元升级B760M】');
});

// 专业显卡人工简称需完整保留，覆盖保存、清空和两种配置命名格式。
test('显卡人工简称保留后缀显存，保存重载后可清空恢复自动',()=>{
 const row={sourceId:'gpu',shopId:'intel',goodsId:'453606',name:'GIGABYTE技嘉 GV-R9700AI TOP-32GD (RX9700AI TOP)',tax:18500};
 const part={...sourcePart(row),slot:'显卡',qty:1};
 const state={configs:[{id:'c',name:'配置1',shopId:'intel',parts:[part],actualParts:[structuredClone(part)],shortName:'手工整机名',shortNameAuto:false,addons:[]}],sourceCatalog:[row],costSource:[{...row}]};
 const result=sourceBatch(state,[{before:row,row:{...row,hardwareOverrides:{gpuName:' RX9700 AI TOP 32G '}}}]);
 const saved=JSON.parse(JSON.stringify(result.next));
 assert.equal(saved.sourceCatalog[0].hardwareOverrides.gpuName,'RX9700 AI TOP 32G');
 assert.equal(saved.configs[0].actualParts[0].hardwareOverrides.gpuName,'RX9700 AI TOP 32G');
 assert.equal(saved.configs[0].shortName,'手工整机名');
 assert.equal(saved.configs[0].parts[0].tax,18500);
 for(const format of ['compact','normal'])assert.ok(suggestedName(saved.configs[0],format).includes('RX9700 AI TOP 32G'));
 const reset=sourceBatch(saved,[{before:saved.sourceCatalog[0],row:{...saved.sourceCatalog[0],hardwareOverrides:{gpuName:''}}}]);
 assert.equal(reset.next.configs[0].parts[0].hardwareOverrides,undefined);
 assert.equal(suggestedName(reset.next.configs[0]),suggestedName(state.configs[0]));
 assert.throws(()=>validateHardware({gpuName:'x'.repeat(81)}),/显卡简称/);
 assert.throws(()=>validateHardware({gpuName:123}),/显卡简称/);
});

test('配件颜色仅接受黑白，空值移除并保留同一配件上的其他维护字段',()=>{
 for(const color of ['黑','白'])assert.deepEqual(validateHardware({color}),{color});
 assert.deepEqual(validateHardware({boardType:'MATX',color:''}),{boardType:'MATX'});
 assert.equal(validateHardware({color:null}),undefined);
 assert.throws(()=>validateHardware({color:'蓝'}),/配件颜色/);
});
