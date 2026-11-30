import test from 'node:test';
import assert from 'node:assert/strict';
import {pickDuplicateSource,isUpgradePage,changeActualText,clipboardActualPart} from '../../public/workbench/continuous-workbench.js';
import {preferredSourceRows} from '../../public/workbench/source.js';
import {configHardwareIssues} from '../../public/workbench/component-hardware.js';
import {latestErpName,partErpName} from '../../public/workbench/erp-part-description.js';

const dup=(sourceId,tax)=>({sourceId,goodsId:'436799',name:'挚科 猎影',tax,erp:100});

test('重复输出源：本链接在用的优先，没用过且同价取第一个，价格不同报错',()=>{
 const a=dup('a',120),b=dup('b',130);
 const using=[{parts:[{slot:'散热',sourceId:'b'}],actualParts:[{slot:'散热',sourceId:'b'}]}];
 assert.equal(pickDuplicateSource([a,b],using).source.sourceId,'b');
 assert.equal(pickDuplicateSource([dup('a',120),dup('b',120)],[]).source.sourceId,'a');
 assert.match(pickDuplicateSource([a,b],[]).error,/2 个同 GoodID 的输出源，核算价不同（120 \/ 130）/);
 // 两个都在用且次数一样：不算唯一，回到按价格判断。
 const tie=[{parts:[{slot:'散热',sourceId:'a'},{slot:'配件1',sourceId:'b'}],actualParts:[]}];
 assert.ok(pickDuplicateSource([a,b],tie).error);
});

test('颜值升级包（配件清单不显示）识别为展示页；普通配置和老数据不算',()=>{
 assert.equal(isUpgradePage({modules:[{type:'header',visible:true},{type:'parts',visible:false},{type:'custom',visible:true}]}),true);
 assert.equal(isUpgradePage({modules:[{type:'header',visible:true},{type:'parts',visible:true}]}),false);
 assert.equal(isUpgradePage({}),false);
});

test('候选行的 ERP 名取成本表 ERP 原名；人工覆盖时取覆盖名',()=>{
 const source={sourceId:'s',goodsId:'1',name:'乔思伯 X400CG 灰 曲面玻璃骨骼框架海景房'};
 const cost={goodsId:'1',name:'乔思伯 X400CG 灰 曲面玻璃骨骼框架海景房',erpName:'乔思伯 X400CG 灰 ATX/兼容360/13个风扇位/背插',erp:1,tax:1};
 assert.equal(preferredSourceRows([source],[cost])[0].erpName,cost.erpName);
 assert.equal(preferredSourceRows([source],[{...cost,nasErpOverride:true,name:'人工 ERP 名'}])[0].erpName,'人工 ERP 名');
});

test('板型检查用 ERP 原名后，机箱写着 ATX 就不再报缺板型',()=>{
 const board={slot:'主板',goodsId:'2',name:'技嘉 B760M GAMING X WF6E DDR4'};
 const box={slot:'机箱',goodsId:'1',name:'乔思伯 X400CG 灰 曲面玻璃骨骼框架海景房',erpName:'乔思伯 X400CG 灰 曲面玻璃骨骼框架海景房'};
 assert.equal(configHardwareIssues({parts:[board,box]})[0]?.status,'unknown');
 const fixed={...box,erpName:latestErpName({erpName:'乔思伯 X400CG 灰 ATX/兼容360/13个风扇位/背插'},box.erpName)};
 assert.deepEqual(configHardwareIssues({parts:[board,fixed]}),[]);
});


test('纯文字和特殊占位粘贴后更新跟随展示，保留独立展示配件',()=>{
 const graphics={slot:'显卡',name:'合成显卡',sourceId:'source-gpu',goodsId:'2',qty:1};
 const independent={...graphics,sourceId:'another-gpu',goodsId:'3',name:'独立展示显卡'};
 const config={parts:[{...graphics}],actualParts:[{...graphics}]};
 changeActualText(config,'显卡','不含独显');
 assert.equal(config.actualParts[0].goodsId,'');assert.equal(config.parts[0].name,'不含独显');
 const marker=clipboardActualPart({name:'特殊占位',specialComponent:true});
 assert.deepEqual(marker,{text:'特殊占位',specialComponent:true});
 config.parts[0]=independent;
 changeActualText(config,'显卡',marker.text,marker.specialComponent);
 assert.equal(config.actualParts[0].specialComponent,true);assert.equal(config.actualParts[0].erp,0);
 assert.equal(config.parts[0],independent);
});

test('通用成本名不会覆盖旧配件的 ERP 规格',()=>{
 const row={sourceId:'s',goodsId:'1',name:'机箱',erpName:'机箱 ATX（360 冷排）'};
 const cost={goodsId:'1',name:'通用成本名',nasErpOverride:true};
 assert.equal(partErpName({...cost,name:''},row.erpName),row.erpName);
 assert.equal(preferredSourceRows([row],[{...cost,nasErpOverride:false}])[0].erpName,row.erpName);
});
