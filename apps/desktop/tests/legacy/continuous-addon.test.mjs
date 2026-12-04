import test from 'node:test';
import assert from 'node:assert/strict';
import {addonAutoState,setAutoHiddenAddon} from '../../public/workbench/continuous-workbench.js';
import {displayUpgrade} from '../../public/workbench/memory-upgrade.js';
import {displayedAddon,hardwareUpgradeSelected,withUpgradeHardware} from '../../public/workbench/hardware-upgrade.js';
import {captureConfigHistorySnapshot,restoreHistorySnapshot} from '../../public/workbench/editor-performance.js';

const oldBox={slot:'机箱',sourceId:'case',goodsId:'10',name:'测试机箱',hardwareOverrides:{caseBoards:['ATX','MATX']}};
const catalog=[{...oldBox,shopId:'intel',hardwareOverrides:{caseBoards:['MATX']}},
 {sourceId:'large',shopId:'intel',goodsId:'11',name:'无板型文案旗舰',hardwareFacts:{boardType:'ATX'}}];
const incompatible='【+99元旗舰款】',compatible='【升级B760M】';
const addon={sourceId:'board',text:incompatible,choices:[{id:'large',goodsId:'11',enabled:true,priceCents:9900,label:'旗舰款'}]};
const makeConfig=(part,addons=[])=>({id:'config',shopId:'intel',parts:[part,{...oldBox}],addons});
const memory={slot:'内存',qty:2,goodsId:'12',upgrade:'【+99元升级16G*2】'};
const board={slot:'主板',sourceId:'board',goodsId:'13',upgrade:incompatible};

test('总表识别双条内存，恢复前保留文案及手动隐藏优先级',()=>{
 const part={...memory},config=makeConfig(part);
 assert.equal(addonAutoState(config,part).mode,'collapsed');
 assert.equal(displayUpgrade(part,config),'');
 part.overviewAddonHidden=true;
 assert.equal(addonAutoState(config,part),null);
 setAutoHiddenAddon(config,'内存',true,catalog);
 assert.equal(part.overviewAddonHidden,undefined);
 assert.equal(addonAutoState(config,part).mode,'forced');
 assert.equal(displayUpgrade(part,config),memory.upgrade);
 setAutoHiddenAddon(config,'内存',false,catalog);
 assert.equal(part.memoryUpgradeConfirmed,undefined);
 assert.equal(addonAutoState(config,part).mode,'collapsed');
 assert.equal(addonAutoState(config,{...part,qty:1}),null);
});

test('主板整条和部分隐藏复用配置图过滤，判断与写入均采用最新机箱板型',()=>{
 for(const tail of ['',compatible]){
  const part={...board,upgrade:incompatible+tail};
  const matching=[addon,{...addon,sourceId:undefined,displaySlot:'主板'},{...addon,sourceId:undefined,slot:'主板'}];
  const unrelated={...addon,sourceId:'another-board',displaySlot:'主板'};
  const config=makeConfig(part,structuredClone([...matching,unrelated]));
  const view=withUpgradeHardware(config,catalog),state=addonAutoState(view,part);
  assert.equal(state.mode,tail?'partial':'collapsed');
  assert.equal(displayUpgrade(part,view),tail);
  if(tail)assert.deepEqual(state.segments,[{text:incompatible,hidden:true},{text:tail,hidden:false}]);
  assert.deepEqual(config.parts[1].hardwareOverrides.caseBoards,['ATX','MATX']);
  setAutoHiddenAddon(config,'主板',true,catalog);
  assert.equal(addonAutoState(config,part).mode,'forced');
  assert.equal(displayUpgrade(part,config),part.upgrade);
  const reloaded=withUpgradeHardware(JSON.parse(JSON.stringify(config)),catalog);
  assert.ok(hardwareUpgradeSelected(reloaded.parts[0],reloaded));
  assert.deepEqual(reloaded.addons.map(a=>hardwareUpgradeSelected(a,reloaded)),[true,true,true,false]);
  assert.equal(displayedAddon(reloaded.addons[0],reloaded,'主板').text,incompatible);
  setAutoHiddenAddon(config,'主板',false,catalog);
  assert.equal(part.hardwareUpgradeConfirmed,undefined);
  assert.ok(config.addons.every(a=>!a.hardwareUpgradeConfirmed));
  assert.equal(displayUpgrade(part,config),tail);
 }
});

test('同一行命中内存和关联硬件规则时，一次动作及撤销重做同步处理两种确认',()=>{
 const part={...memory,sourceId:'board'};
 // 历史组合选项可显式标记其中的主板槽位。
 const options={...addon,choices:[{...addon.choices[0],slot:'主板'}]};
 const config=makeConfig(part,[structuredClone(options)]);
 const historyState={active:config.id,activeShopId:'intel',selected:new Set()};
 const state={configs:[config]};
 const capture=value=>captureConfigHistorySnapshot(value,historyState,[config.id]);
 const before=capture(state);
 setAutoHiddenAddon(config,'内存',true,catalog);
 assert.equal(addonAutoState(config,part).mode,'forced');
 assert.ok(part.memoryUpgradeConfirmed&&part.hardwareUpgradeConfirmed&&config.addons[0].hardwareUpgradeConfirmed);
 const after=capture(state),undone=restoreHistorySnapshot(state,before);
 const restored=withUpgradeHardware(undone.configs[0],catalog);
 assert.equal(addonAutoState(restored,restored.parts[0]).mode,'collapsed');
 assert.equal(restored.addons[0].hardwareUpgradeConfirmed,undefined);
 const redone=restoreHistorySnapshot(undone,after).configs[0];
 assert.equal(addonAutoState(redone,redone.parts[0]).mode,'forced');
 assert.ok(hardwareUpgradeSelected(redone.addons[0],redone));
 setAutoHiddenAddon(redone,'内存',false,catalog);
 assert.equal(redone.parts[0].memoryUpgradeConfirmed,undefined);
 assert.equal(redone.parts[0].hardwareUpgradeConfirmed,undefined);
 assert.equal(redone.addons[0].hardwareUpgradeConfirmed,undefined);
});
