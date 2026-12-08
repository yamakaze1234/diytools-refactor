import test from 'node:test';
import assert from 'node:assert/strict';
import {projectShop} from '../../../../services/nas-api/src/lan-sales-snapshot.mjs';
import {choiceDescription,sourceAddonsForSync} from '../../public/workbench/addon-data.js';
import {addonAutoState} from '../../public/workbench/continuous-workbench.js';
import {captureConfigHistorySnapshot,restoreHistorySnapshot} from '../../public/workbench/editor-performance.js';
import {projectNasEdits} from '../../public/workbench/nas-main-workspace.js';
import {markSourceFieldManual} from '../../public/workbench/source-follow.js';
import {detachInlineAddon,detectInlinePriceShift,inspectPartAddonStatus,overviewAddonContext,parseAddonCopy,planSpecialAddonEdits,
 restoreSpecialAddon,saveSpecialAddon,specialAddonDraft,summarizeConfigAddonAlerts} from '../../public/workbench/overview-special-addon.js';

const choice={id:'upgrade',goodsId:'200',label:'测试目标',qty:2,originalQty:1,priceCents:10000,enabled:true};
const sourceCopy=choiceDescription([choice]);
const source={sourceId:'cpu',shopId:'intel',goodsId:'100',name:'测试 CPU',slot:'CPU',addonChoices:[choice]};
const catalog=[source,{sourceId:'target',shopId:'intel',goodsId:'200',name:'测试目标商品'}];
const costs=[{goodsId:'100',erp:200,tax:210},{goodsId:'200',name:'测试目标商品',erp:175,tax:180}];
const config=(id='c1')=>({id,shopId:'intel',productId:'link',spu:'1001',skuId:'1002',name:'配置 '+id,addons:[],
 parts:[{lineId:'display-cpu',sourceId:'cpu',goodsId:'100',slot:'CPU',name:'测试 CPU',qty:1,upgrade:sourceCopy}],
 actualParts:[{lineId:'actual-cpu',sourceId:'cpu',goodsId:'100',slot:'CPU',name:'ERP CPU',qty:2,erp:300,tax:300}]});
const inspect=(record,rows=catalog,prices=costs)=>{
 const context=overviewAddonContext(record,rows,prices),part=context.view.parts[0];
 return inspectPartAddonStatus(context,part,addonAutoState(context.view,part));
};
const draft=(priceCents=9000)=>({choices:[{...choice,priceCents}]});
const sales=(record,sources=catalog)=>projectShop('intel',[{configuration_id:record.id,document:record,version:'1',
 workspace_order:1,workbench_price_cents:80000}],sources,[],true)[0];

test('显式跟随和旧配置的输出源兜底都与销售报价一致',()=>{
 const row=config();
 assert.equal(inspect(row).kind,'source');
 assert.equal(sales(row).addons.length,1);
 row.addons=sourceAddonsForSync(source,{follow:true});
 row.parts[0].sourceFollow={sourceId:'cpu',upgrade:{mode:'follow',structured:true,value:sourceCopy}};
 assert.equal(inspect(row).kind,'source');
 assert.equal(sales(row).addons[0].additional_price_cents,10000);
});

test('兜底排除手写、仅文字跟随、失配来源、缺价格和无唯一实际 ERP 行',()=>{
 const cases=[row=>{row.parts[0].upgrade='【+50元手写文案】';},
  ...[{mode:'manual'}, {mode:'follow',textOnly:true}, {mode:'follow',value:'其他文案'}].map(upgrade=>row=>{row.parts[0].sourceFollow={sourceId:'cpu',upgrade};}),
  row=>{row.parts[0].goodsId='300';},row=>{row.actualParts=[];},
  row=>{row.actualParts.push({...row.actualParts[0],lineId:'duplicate'});}];
 for(const modify of cases){
  const row=config();modify(row);
  assert.deepEqual(inspect(row),{kind:'unbound',title:'未捆绑加购配件，销售端仅显示文案，无法勾选加购'});
  assert.deepEqual(sales(row).addons,[]);
 }
 const row=config(),noPrice={...source,addonChoices:[{...choice,priceCents:null}]};
 row.parts[0].upgrade=choiceDescription(noPrice.addonChoices);
 assert.equal(inspect(row,[noPrice]).kind,'unbound');
 assert.deepEqual(sales(row,[noPrice]).display_parts[0].addon_keys,[]);
});

test('隐藏展示或加购、自动折叠不计入体检，部分不可兑现文案仍提醒',()=>{
 for(const flag of ['overviewAddonHidden','posterVisible']){
  const row=config();row.parts[0][flag]=flag==='overviewAddonHidden';
  assert.equal(inspect(row),null);
 }
 const row=config();Object.assign(row.parts[0],{slot:'内存',qty:2,upgrade:'【+999元升级32G*2】'});
 assert.equal(inspect(row),null);
 assert.equal(sales(row).addons.length,0);
 const special=saveSpecialAddon(config(),'CPU',draft(),catalog);
 special.parts[0].upgrade+='手写赠品';
 assert.equal(inspect(special).kind,'unbound');
 const pure=saveSpecialAddon(config(),'CPU',{choices:[{...choice,customText:true}]},catalog);
 assert.equal(inspect(pure).kind,'unbound');
 assert.deepEqual(sales(pure).addons,[]);
 assert.deepEqual(summarizeConfigAddonAlerts([{slot:'CPU',addonStatus:inspect(special)},{slot:'内存',addonStatus:inspect(row)},
  {slot:'显卡',addonStatus:{kind:'special',lossOver50:true}}]),{unboundSlots:['CPU'],lossSlots:['显卡'],firstSlot:'显卡',
   details:'1 处独立加购亏超 ¥50（显卡）；1 处仅文案（CPU，未捆绑加购配件，销售端仅显示文案，无法勾选加购）'});
 assert.deepEqual(summarizeConfigAddonAlerts([{slot:'CPU',addonStatus:inspect(pure)},{slot:'内存',addonStatus:inspect(row)}]),
  {unboundSlots:['CPU'],lossSlots:[],firstSlot:'CPU',details:'1 处仅文案（CPU，未捆绑加购配件，销售端仅显示文案，无法勾选加购）'});
});

test('红线使用两套最新单价和实际替换数量，两口径刚好亏 ¥50 即触发',()=>{
 const row=saveSpecialAddon(config(),'CPU',draft(10000),catalog);
 const status=inspect(row);
 assert.equal(status.lossOver50,true);assert.equal(status.lossCents,5000);
 assert.deepEqual(status.offers[0].check.fields.map(field=>field.diffCents),[-5000,-5000]);
 assert.match(status.title,/ERP 差价 −¥50 · 核算 差价 −¥50/);
 assert.equal(status.summary,'⚠ 独立加购亏损超 ¥50：测试目标商品（ERP 差价 −¥50 · 核算 差价 −¥50），请点「独立加购」核对调价');
 assert.equal(inspect(config()).lossOver50,false);
 row.actualParts[0].taxOverride={goodsId:'100',value:210.01,base:210};
 assert.deepEqual(inspect(row).offers[0].check.fields.map(field=>field.diffCents),[-5000,-4999]);
 assert.equal(inspect(row).lossOver50,false);
 row.actualParts[0].taxOverride.value=200;
 assert.equal(inspect(row).lossOver50,true);
 assert.equal(inspect(row,catalog,[{...costs[0],erp:230},costs[1]]).lossOver50,false);
});

test('正常价和禁用的亏损项不触发，按加装方式计算时原件成本为零',()=>{
 const row=saveSpecialAddon(config(),'CPU',{choices:[{...choice,priceCents:16000},
  {...choice,id:'disabled',enabled:false,priceCents:0}]},catalog);
 assert.equal(inspect(row).lossOver50,false);
 assert.equal(inspect(row).offers.length,1);
 assert.equal(inspect(row).summary,'已绑独立加购：测试目标商品（货号 200） · +¥160 · 不影响输出源');
 const multi=saveSpecialAddon(config(),'CPU',{choices:[{...choice,priceCents:16000},{...choice,id:'other',priceCents:17000}]},catalog);
 assert.equal(inspect(multi).summary,'已绑独立加购：测试目标商品（货号 200） · +¥160；测试目标商品（货号 200） · +¥170 · 不影响输出源');
 const extra=saveSpecialAddon(config(),'CPU',{choices:[{...choice,mode:'add',priceCents:30000}]},catalog);
 assert.equal(inspect(extra).lossOver50,true);
 assert.deepEqual(inspect(extra).offers[0].check.fields.map(field=>field.originalPriceCents),[0,0]);
 assert.deepEqual(sales(extra).addons[0].original_targets,[]);
});

test('本套独立加购只替换所属报价并完整投影独立价、商品数量和实际替换行',()=>{
 const row=config(),unrelated={text:'赠品',items:[]};
 row.addons=[...sourceAddonsForSync(source,{follow:true}),unrelated];
 row.parts[0].overviewAddonHidden=true;
 const result=saveSpecialAddon(row,'CPU',draft(12345),catalog);
 assert.equal(result.addons[0].text,'赠品');
 assert.equal(result.addons[1].followPolicy,'snapshot');
 assert.equal(result.addons[1].followAll,undefined);
 assert.equal(result.parts[0].upgrade,'【+123.45元测试目标】');
 assert.equal(result.parts[0].overviewAddonHidden,undefined);
 assert.deepEqual(result.actualParts,row.actualParts);
 assert.equal(row.addons[0].followPolicy,'follow');
 const projection=sales(result),[offer]=projection.addons;
 assert.equal(offer.additional_price_cents,12345);
 assert.equal(offer.description,result.parts[0].upgrade);
 assert.deepEqual(offer.items,[{goods_id:'200',name:'测试目标商品',qty:2}]);
 assert.deepEqual(offer.original_targets,[{line_id:'actual-cpu',goods_id:'100',qty:1}]);
 assert.deepEqual(projection.display_parts[0].addon_keys,[offer.addon_key]);
});

test('无来源时先解析店内唯一货源，否则用槽位与原货号保存并投影',()=>{
 const row=config();delete row.parts[0].sourceId;
 assert.equal(saveSpecialAddon(row,'CPU',draft(),catalog).parts[0].sourceId,'cpu');
 const saved=saveSpecialAddon(row,'CPU',draft(),[]);
 assert.equal(saved.addons[0].sourceId,undefined);
 assert.equal(saved.addons[0].displaySlot,'CPU');assert.equal(saved.addons[0].originalGoodsId,'100');
 assert.equal(inspect(saved,[]).kind,'special');
 assert.deepEqual(sales(saved,[]).addons[0].original_targets,[{line_id:'actual-cpu',goods_id:'100',qty:1}]);
});

test('同步只应用同链同配件的普通草稿，恢复跟随与整链操作均可由原历史栈撤销',()=>{
 const a=config(),b=config('c2'),different=config('c3'),other=config('c4'),upgradePage=config('c5'),otherShop=config('c6');
 different.parts[0].sourceId='alias';other.productId='other';upgradePage.modules=[{type:'custom'}];otherShop.shopId='gigabyte';
 b.actualParts[0].taxOverride={goodsId:'100',value:225};
 const configs=[a,b,different,other,upgradePage,otherShop],before=structuredClone(configs),sourceBefore=structuredClone(catalog);
 const plan=planSpecialAddonEdits(configs,a,'CPU','link',draft(),catalog);
 assert.deepEqual(plan.map(item=>item.id),['c1','c2']);
 assert.deepEqual(configs,before);assert.deepEqual(catalog,sourceBefore);
 assert.deepEqual(plan[1].after.actualParts,b.actualParts);
 const snap=(rows,ids)=>captureConfigHistorySnapshot({configs:rows},{active:'c1',activeShopId:'intel',selected:new Set()},ids);
 const updated=configs.map(row=>plan.find(item=>item.id===row.id)?.after??row);
 assert.deepEqual(restoreHistorySnapshot({configs:updated},snap(configs,['c1','c2'])).configs,before);
 const restored=restoreSpecialAddon(updated[0],'CPU',catalog);
 assert.equal(restored.parts[0].sourceFollow.upgrade.structured,true);
 assert.equal(restored.addons[0].followPolicy,'follow');assert.equal(restored.addons[0].followAll,true);
 assert.equal(sales(restored).addons[0].additional_price_cents,10000);
 assert.deepEqual(restoreHistorySnapshot({configs:[restored,...updated.slice(1)]},snap(updated,['c1'])).configs,updated);
});

test('整链准备发现目标没有可替换 BOM 时不部分写入',()=>{
 const a=config(),b=config('c2');b.actualParts=[];
 assert.throws(()=>planSpecialAddonEdits([a,b],a,'CPU','link',draft(),catalog),/配置 c2.*没有唯一/);
 assert.deepEqual(a.addons,[]);assert.equal(a.parts[0].upgrade,sourceCopy);
});

test('智能底稿优先独立快照，其次输出源，并提取手写价格和名称',()=>{
 const row=config();row.parts[0].upgrade='【＋ ¥189.5 元另选型号】';
 let context=overviewAddonContext(row,catalog,costs);
 const seeded=specialAddonDraft(context,row.parts[0],inspect(row));
 assert.deepEqual(seeded.sourcePrice,{original:10000,manual:18950});
 assert.equal(seeded.choices[0].goodsId,'200');assert.equal(seeded.choices[0].priceCents,18950);assert.ok(seeded.canRestore);
 const saved=saveSpecialAddon(row,'CPU',draft(),catalog);
 context=overviewAddonContext(saved,catalog,costs);
 assert.equal(specialAddonDraft(context,saved.parts[0],inspect(saved)).choices[0].priceCents,9000);
 context=overviewAddonContext(row,[],costs);
 const manual=specialAddonDraft(context,row.parts[0],inspect(row,[]));
 assert.equal(manual.choices[0].priceCents,18950);assert.equal(manual.choices[0].label,'另选型号');
 assert.equal(manual.choices[0].goodsId,'');assert.equal(manual.canRestore,false);
 assert.equal(parseAddonCopy('【+0元零价】').priceCents,0);
 assert.equal(parseAddonCopy('【+19.123元】').priceCents,null);
});

test('内联单方案变价能保留商品与数量，保持仅文案时销售端没有旧报价',()=>{
 const before=saveSpecialAddon(config(),'CPU',draft(),catalog),original=inspect(before);
 const value='【+99.01元测试目标】';
 const shift=detectInlinePriceShift(original,value);
 assert.equal(shift.previous,9000);assert.equal(shift.priceCents,9901);assert.equal(shift.name,'测试目标商品 ×2');
 assert.equal(detectInlinePriceShift(original,'【+90元仅改文案】'),null);
 assert.equal(detectInlinePriceShift(original,'文字没有价格'),null);
 assert.equal(detectInlinePriceShift(original,'【+1元方案甲】【+2元方案乙】'),null);
 const multi=saveSpecialAddon(config(),'CPU',{choices:[choice,{...choice,id:'second',priceCents:3000}]},catalog);
 assert.equal(detectInlinePriceShift(inspect(multi),value),null);
 const manual=structuredClone(before),part=manual.parts[0];
 detachInlineAddon(manual,part);part.upgrade=value;markSourceFieldManual(part,'upgrade');
 assert.equal(inspect(manual).kind,'unbound');assert.equal(sales(manual).addons.length,0);
 const [converted]=planSpecialAddonEdits([manual],manual,'CPU','single',shift.draft,catalog);
 const offer=sales(converted.after).addons[0];
 assert.equal(offer.additional_price_cents,9901);assert.equal(offer.items[0].qty,2);assert.equal(offer.original_qty,1);
});

test('旧版组合仍是同一份销售报价，按原整组数量转为独立加购',()=>{
 const row=config(),legacy={sourceId:'cpu',text:'【+100元组合】',items:[{goodsId:'200',qty:2},{goodsId:'300',qty:1}],priceCents:10000};
 row.addons=[legacy];row.parts[0].upgrade=legacy.text;
 const shift=detectInlinePriceShift(inspect(row),'【+66元组合】');
 const saved=saveSpecialAddon(row,'CPU',shift.draft,catalog),offer=sales(saved).addons[0];
 assert.deepEqual(offer.items.map(item=>[item.goods_id,item.qty]),[['200',2],['300',1]]);
 assert.equal(offer.original_qty,2);assert.equal(offer.additional_price_cents,6600);
});

test('NAS 编辑投影把空跟随标记替换为快照，避免当前输出源重新覆盖报价',()=>{
 const visible=config(),raw=structuredClone(visible);
 raw.addons=[{sourceId:'cpu',text:'',items:[],followPolicy:'follow',followAll:true}];
 const next=saveSpecialAddon(visible,'CPU',draft(),catalog),saved=projectNasEdits(raw,visible,next);
 assert.equal(saved.addons.length,1);assert.equal(saved.addons[0].followPolicy,'snapshot');
 assert.equal(sales(saved).addons[0].additional_price_cents,9000);
});
