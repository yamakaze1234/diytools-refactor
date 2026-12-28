import test from 'node:test';
import assert from 'node:assert/strict';
import {addonPackInputs,addonPackRows,addonPackValidationIssue,addonPartsCopy,assessAddonPack,validAddonPack} from '../../public/workbench/link-addon-packs.js';

test('缺失或非数组旧配件规则可展示，原文与保存校验保持原样',()=>{
 const config={productId:'fixture',actualParts:[]},inputs=addonPackInputs([],[]);
 const base={id:'legacy',productId:'fixture',name:'旧包',mode:'parts',priceCents:0,
  copyMode:'custom',preset:'name',customCopy:'旧文案',presetEdits:{}};
 for(const pack of [base,{...base,rules:null},{...base,rules:'旧字段'}]){
  const original=structuredClone(pack);
  assert.equal(assessAddonPack(config,pack,inputs).issue,'请添加配件规则');
  assert.deepEqual(addonPackRows(config,[pack],inputs),[]);
  assert.equal(validAddonPack(pack),false);
  assert.deepEqual(pack,original);
 }
});
import {createAddonPackDrafts,describeAddonDrafts,mergeAddonPackDrafts} from '../../public/workbench/link-addon-drafts.js';
import {createCacheCleanupBridge} from '../../public/workbench/cache-cleanup.js';
import {removePosterExtra} from '../../public/workbench/config-extras.js';
import {posterAddonEntries} from '../../public/workbench/poster.js';

const first={slot:'风扇',goodsId:'62999',name:'反叶风扇',qty:2,tax:20};
const config={id:'c',productId:'link',product:'示例链接',name:'配置1',spu:'10000000000001',skuId:'10000000000002',
 actualParts:[first,{...first,slot:'配件1',qty:1,taxOverride:{goodsId:'62999',value:15}}]};
const pack={id:'plan',productId:'link',name:'风扇升级',mode:'parts',priceCents:9900,copyMode:'preset',preset:'parts',customCopy:'',presetEdits:{},
 rules:[{kind:'replace',slot:'风扇',originalGoodsId:'62999',sourceId:'new',targetGoodsId:'375667',qtyMode:'fixed',qty:1}]};
const inputs=addonPackInputs([{sourceId:'new',goodsId:'375667',name:'连体风扇',tax:80,erp:77}],
 [{goodsId:'62999',tax:20,erp:18}]);

const alternate={slot:'配件2',goodsId:'63000',name:'另一原型号',qty:2,tax:3.25,erp:2.51};
const grouped={...pack.rules[0],originalGoodsIds:['62999','63000'],qtyMode:'match'};
const removal={...grouped,sourceId:'',targetGoodsId:'',qty:0};

test('多原型号匹配任一或同时命中，按 actualParts 的行汇总实际数量、成本和相同项',()=>{
 const combined={...config,actualParts:[alternate,...config.actualParts]};
 const model={...pack,rules:[grouped]};
 assert(validAddonPack(model));
 const result=assessAddonPack(combined,model,inputs);
 assert.deepEqual(result.lines[0].originals.map(part=>part.goodsId),['63000','62999','62999']);
 assert.equal(result.lines[0].originalQty,5);assert.equal(result.lines[0].qty,5);
 assert.equal(result.tax,33850);assert.equal(result.erp,32598);
 const other=assessAddonPack({...config,actualParts:[alternate]},model,inputs);
 assert.equal(other.lines[0].qty,2);assert.equal(other.tax,15350);assert.equal(other.erp,14898);
 const same={...pack,rules:[{...grouped,sourceId:'alt',targetGoodsId:'63000'}]};
 const otherInputs=addonPackInputs([{...alternate,sourceId:'alt'}],[]);
 assert.equal(assessAddonPack({...config,actualParts:[alternate]},same,otherInputs).issue,'已是升级配件');
 assert.equal(assessAddonPack(combined,same,otherInputs).lines[0].same,false);
});

test('合法减配移除全部命中数量，冲减两套成本；客户配件预设隐藏减配',()=>{
 const model={...pack,rules:[removal]},combined={...config,actualParts:[alternate,...config.actualParts]};
 assert(validAddonPack(model));
 const result=assessAddonPack(combined,model,inputs),line=result.lines[0];
 assert.equal(line.target,null);assert.equal(line.newCost,null);assert.equal(line.qty,0);
 assert.equal(line.originalQty,5);assert.equal(line.same,false);
 assert.deepEqual([result.tax,result.erp,result.profit],[-6150,-5902,16050]);
 assert.equal(addonPartsCopy(result),'');assert.equal(addonPackRows(combined,[model],inputs)[0].text,'');
 assert.match(addonPackRows(combined,[{...model,preset:'name'}],inputs)[0].text,/风扇升级$/);
 assert.equal(addonPackRows(combined,[{...model,copyMode:'custom',customCopy:'指定展示'}],inputs)[0].text,'指定展示');
 const mixed={...model,rules:[removal,{kind:'add',sourceId:'new',targetGoodsId:'375667',qtyMode:'fixed',qty:1}]};
 assert.match(addonPackRows(combined,[mixed],inputs)[0].text,/新增.*连体风扇/);
 assert.doesNotMatch(addonPackRows(combined,[mixed],inputs)[0].text,/减配|另一原型号|反叶风扇/);
 const unknown=assessAddonPack({...config,actualParts:[{...alternate,erp:null}]},model,inputs);
 assert.deepEqual([unknown.tax,unknown.erp,unknown.profit],[-650,null,10550]);
 assert.match(assessAddonPack({...config,actualParts:[]},model,inputs).issue,/未匹配/);
});

test('校验原型号去重、首项、20 个上限、不同规则交叉及单边缺少目标',()=>{
 const invalid=[
  {...grouped,originalGoodsIds:['62999','62999']},{...grouped,originalGoodsIds:['63000','62999']},
  {...grouped,originalGoodsIds:['62999','0']},{...grouped,originalGoodsIds:null},
  {...grouped,originalGoodsIds:['62999',...Array.from({length:20},(_,i)=>String(i+200))]},
  {...removal,sourceId:'new'},{...removal,targetGoodsId:'375667'}
 ];
 for(const rule of invalid)assert(!validAddonPack({...pack,rules:[rule]}),JSON.stringify(rule));
 assert(validAddonPack({...pack,rules:[{...grouped,originalGoodsIds:['62999',...Array.from({length:19},(_,i)=>String(i+200))]}]}));
 const overlap={...pack,rules:[removal,{...pack.rules[0],originalGoodsId:'63000'}]};
 assert.match(addonPackValidationIssue(overlap),/只能替换一次/);
 assert.match(assessAddonPack({...config,actualParts:[...config.actualParts,alternate]},overlap,inputs).issue,/只能替换一次/);
});

test('草稿覆盖已保存方案，孤儿可从缓存检查中放弃，写盘或移除失败保留明细',async()=>{
 const items=new Map();let failWrite=false,failDelete=false,located='';
 const drafts=createAddonPackDrafts({length:0,setItem:(key,value)=>{if(failWrite)throw Error('full');items.set(key,value);},
  removeItem:key=>{if(failDelete)throw Error('busy');items.delete(key);}},'isolated');
 drafts.set(pack.id,{pack:{...pack,name:'最新草稿'},base:pack});
 failWrite=true;
 drafts.set('orphan',{pack:{...pack,id:'orphan',productId:'archived',mode:'text',name:'  '},base:null});
 const saved=[pack,{...pack,id:'saved2'}],configs=[{...config,product:'链接'}];
 assert.deepEqual(mergeAddonPackDrafts(saved,drafts).map(({id,name,unsaved})=>[id,name,!!unsaved]),
  [['plan','最新草稿',true],['saved2','风扇升级',false],['orphan','  ',true]]);
 const bridge=createCacheCleanupBridge({flush:async()=>{},inspect:async()=>({
  drafts:[],addonDrafts:describeAddonDrafts(drafts,configs),blocker:drafts.size?'有草稿':null,
 }),locateAddonDraft:id=>{if(describeAddonDrafts(drafts,configs).find(row=>row.id===id)?.canLocate)located=id;},
 discardAddonDrafts:ids=>ids.forEach(id=>drafts.delete(id))});
 assert.deepEqual((await bridge.status()).addonDrafts,[
  {id:pack.id,productId:pack.productId,productName:'链接',name:'最新草稿',mode:'parts',canLocate:true,failed:false},
  {id:'orphan',productId:'archived',productName:'链接已无在用配置',name:'未命名草稿',mode:'text',canLocate:false,failed:true},
 ]);
 await bridge.locateAddonDraft(pack.id);await bridge.locateAddonDraft('orphan');assert.equal(located,pack.id);
 await assert.rejects(bridge.prepare('check'),/有草稿/);
 failDelete=true;
 assert.equal((await bridge.discardAddonDrafts(['orphan'])).addonDrafts.length,2);
 failDelete=false;
 assert.deepEqual(await bridge.discardAddonDrafts([pack.id,'orphan']),{drafts:[],addonDrafts:[],blocker:null,count:0});
 assert.equal(items.size,0);
});

test('加购草稿和编辑基线随重开保留，按 NAS、账号与店铺隔离',()=>{
 const items=new Map(),storage={get length(){return items.size;},key:index=>[...items.keys()][index],
  getItem:key=>items.get(key),setItem:(key,value)=>items.set(key,value),removeItem:key=>items.delete(key)};
 const scope=(shop,member='owner',nas='production')=>JSON.stringify([nas,member,shop]);
 const open=()=>createAddonPackDrafts(storage,scope('intel'));
 const draft={pack:{...pack,name:'留在本机的草稿'},base:pack};
 open().set(pack.id,draft);
 assert.deepEqual(open().get(pack.id),draft);
 for(const other of [scope('gigabyte'),scope('intel','another'),scope('intel','acceptance')])
  assert.equal(createAddonPackDrafts(storage,other).size,0);
 open().delete(pack.id);
 assert.equal(open().size,0);
});

test('链接加购按实际商品汇总数量和逐行成本，不修改原配置',()=>{
 const before=structuredClone(config);
 assert(validAddonPack(pack));
 const result=assessAddonPack(config,pack,inputs);
 assert.equal(result.lines[0].originalQty,3);
 assert.deepEqual(result.lines[0].oldCosts.map(row=>row.taxSubtotal),[4000,1500]);
 assert.equal(result.lines[0].newCost.erpSubtotal,7700);
 assert.equal(result.tax,2500);
 assert.equal(result.erp,2300);
 assert.equal(result.profit,7400);
 assert.deepEqual(config,before);
});

test('自动匹配隔离链接，数量可跟随，缺成本时方案仍可保存',()=>{
 assert(assessAddonPack({...config,productId:'other'},pack,inputs).issue);
 assert(assessAddonPack({...config,actualParts:[],parts:config.actualParts},pack,inputs).issue);
 const match={...pack,rules:[{...pack.rules[0],qtyMode:'match'}]};
 const missing=addonPackInputs([{sourceId:'new',goodsId:'375667',name:'连体风扇'}],[]);
 const result=assessAddonPack(config,match,missing);
 assert.equal(result.lines[0].qty,3);
 assert.equal(result.profit,null);
 assert(validAddonPack(match));
 assert(!validAddonPack({...pack,rules:[pack.rules[0],pack.rules[0]]}));
});

test('自定义文案原样出图，未定价或缺文案的草稿给出明确保存提示',()=>{
 const custom={...pack,copyMode:'custom',customCopy:'只显示这条文案'};
 assert.equal(addonPackRows(config,[custom],inputs)[0].text,'只显示这条文案');
 const staged={...custom,priceCents:null};
 assert.match(addonPackValidationIssue(staged),/客户补差/);
 assert(!validAddonPack(staged));
 assert.match(addonPackValidationIssue({...custom,customCopy:' '}),/配置图文案/);
 assert.match(addonPackValidationIssue({...pack,name:''}),/方案名称/);
 assert.match(addonPackValidationIssue({...pack,rules:[]}),/至少添加一项/);
 assert.match(addonPackValidationIssue({...pack,rules:[{...pack.rules[0],sourceId:''}]}),/请选择第 1 项的加购配件/);
 assert.match(addonPackValidationIssue({...pack,rules:[{...pack.rules[0],qty:0}]}),/固定数量/);
});

test('旧文案与新加购包同文时只绘一份，删旧行不移动或清除新方案文案',()=>{
 const model={modules:[{id:'addon',type:'addons',visible:true}],
  addons:[{text:'旧标题',note:'水冷和风扇'},{text:'另一个加购选项'}],
  posterAddonPacks:[
   {id:'text-only',mode:'text',text:'【颜值升级包】+499元\n水冷和风扇'},
   {id:'bundle',mode:'parts',text:'【颜值升级包】 ＋499元 水冷和风扇'}
  ],
  textStyles:{'addon.0.text':{text:'【颜值升级包】 +499元'},'addon.pack:bundle.text':{color:'#123456'}},
  textTransforms:{long:{'addon.0.text':{x:8},'addon.pack:bundle.text':{x:30}}}};
 const before=structuredClone(model);
 const view=()=>posterAddonEntries(model,'addon').map(row=>[row.index,row.entry.text]);
 assert.deepEqual(view(),[[1,'另一个加购选项'],['pack:bundle',model.posterAddonPacks[1].text]]);
 assert.deepEqual(model,before);
 removePosterExtra(model,'addons',0);
 model.posterAddonPacks.shift();
 assert.deepEqual(view(),[[0,'另一个加购选项'],['pack:bundle',before.posterAddonPacks[1].text]]);
 assert.deepEqual(model.textStyles,{'addon.pack:bundle.text':{color:'#123456'}});
 assert.deepEqual(model.textTransforms.long,{'addon.pack:bundle.text':{x:30}});
});

test('底部加购仅使用页签独立文案与链接加购包，保留原文案的样式索引和配件数据',()=>{
 const model={addons:[
  {text:'共用来源加购',sourceId:'cpu-source',priceCents:9900},
  {text:'配件结构化选配',choices:[]},
  '手写旧文案',
 ],textStyles:{'addon.0.text':{text:'旧版来源文案覆盖'}}};
 const before=structuredClone(model);
 assert.deepEqual(posterAddonEntries(model,'addon'),[{index:2,entry:{text:'手写旧文案',note:''}}]);
 assert.deepEqual(model,before);
 model.addons.pop();
 assert.deepEqual(posterAddonEntries(model,'addon'),[]);
 model.posterAddonPacks=[{id:'pack',mode:'text',text:'页签链接文案'}];
 assert.deepEqual(posterAddonEntries(model,'addon').map(({entry})=>entry.text),['页签链接文案']);
});

test('确认回执只消费同一代草稿，重启或后写同文案均不会误删',()=>{
 const items=new Map(),storage={get length(){return items.size;},key:i=>[...items.keys()][i],
  getItem:k=>items.get(k),setItem:(k,v)=>items.set(k,v),removeItem:k=>items.delete(k)};
 const open=()=>createAddonPackDrafts(storage,'isolated');
 const a=open();a.set(pack.id,{pack,base:null});
 const rev=a.revision(pack.id),b=open();
 b.set(pack.id,{pack,base:null});
 assert.equal(a.consume(pack.id,rev),false);
 assert.equal(b.consume(pack.id,rev),false);
 assert.equal(open().consume(pack.id,b.revision(pack.id)),true);
 assert.equal(open().size,0);
});
