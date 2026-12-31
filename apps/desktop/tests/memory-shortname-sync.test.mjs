import test from 'node:test';
import assert from 'node:assert/strict';
import {suggestedName} from '../public/workbench/legacy-names.js';
import {syncAutoShortName} from '../public/workbench/short-name-poster.js';
import {sourcePart} from '../public/workbench/source.js';
import {sourceBatch} from '../public/workbench/source-batch.js';
import {sourceFollowPlan} from '../public/workbench/source-follow.js';
import {sourceSyncPlan} from '../public/workbench/source-sync-data.js';
import {replacementTasksPlan,replacementPlan,applyReplacement,replacementDiff} from '../public/workbench/global-batch.js';
import {checkInventory,stockReplacementPlan,stockReplacementTasksPlan} from '../public/workbench/inventory-check-data.js';
import {linkPartsPlan,linkPartsBatchPlan,linkPartsDiff} from '../public/workbench/link-parts.js';
import {captureBatchRevert,batchRevertPlan} from '../public/workbench/batch-revert.js';

const source=(goodsId,name)=>({sourceId:'source-'+goodsId,shopId:'intel',goodsId,name,tax:200,erp:160,upgrade:'',addonText:'',addonNote:''});
const ram=source('2','DDR5 16G'),next=source('387699','DDR5 24G'),cpu=source('3','U7 265K');
const part=(slot,row,qty=1)=>({...sourcePart(row),slot,qty});
const styles=()=>({'header.subtitle':{text:'旧摘要32G',size:21,color:'red'}});
function sample(){
 const parts=[part('CPU',source('1','i5 14600KF')),part('内存',ram,2)];
 const c={id:'ex5',name:'配置9',shopId:'intel',productId:'link',product:'EX5',price:5000,version:'豪华版',parts,actualParts:structuredClone(parts),
  shortNameAuto:true,posterSubtitle:'旧摘要32G',textStyles:styles(),skuTextStyles:styles(),addons:[{text:'加购64G'}],benefits:[{text:'福利'}]};
 c.shortName=suggestedName(c);
 return c;
}
function verify(c,gb=24){
 assert.match(c.shortName,new RegExp('\\+'+gb+'G\\+'));
 assert.equal(c.shortName,suggestedName(c));
 assert.ok(!Object.hasOwn(c,'posterSubtitle'));
 for(const s of [c.textStyles,c.skuTextStyles])assert.deepEqual(s['header.subtitle'],{size:21,color:'red'});
}

test('仅严格 true 联动，保留升级、独立加购、福利、来源记录和海报样式',()=>{
 for(const flag of [false,undefined,null,1,'true',true]){
  const c=sample();
  if(flag===undefined)delete c.shortNameAuto;else c.shortNameAuto=flag;
  c.parts[1].upgrade='【+399元升级48G】';
  c.parts[1].qty=1;
  const before=structuredClone(c);
  assert.equal(syncAutoShortName(c).changed,flag===true);
  if(flag!==true)assert.deepEqual(c,before);
  else{
   verify(c,16);
   for(const key of ['parts','addons','benefits','actualParts'])assert.deepEqual(c[key],before[key]);
  }
 }
 const c=sample();
 assert.equal(syncAutoShortName(c).changed,false);
 c.parts[1].name='16G/32G';
 assert.equal(syncAutoShortName(c).changed,false);
 c.parts[1].name='24G';
 syncAutoShortName(c,{clearPosterOverride:false});
 assert.match(c.shortName,/\+48G\+/);
 assert.equal(c.posterSubtitle,'旧摘要32G');
});

test('重复内存与配件列共同参与自动简称',()=>{
 for(const slot of ['内存','配件1']){
  const c=sample();
  c.parts.push(part(slot,ram));
  syncAutoShortName(c);
  verify(c,48);
 }
});

test('全局换件与带调价双任务先合并再重算，应用清理顶层覆盖且可还原',()=>{
 const c=sample(),original=structuredClone(c);
 verify(replacementPlan([c],'id:2',['link'],next,1).changes[0].after);
 for(const pricing of [null,{mode:'fixed',amount:10}]){
  const plan=replacementTasksPlan([c],[cpu,next].map((replacement,i)=>({partKey:'id:'+(i+1),productIds:['link'],replacement,qty:1,pricing})));
  assert.match(replacementDiff(plan),/简称：.*32G.*→.*24G/);
  const live=structuredClone(c);
  applyReplacement(plan,[live]);
  verify(live);
  assert.match(live.shortName,/265K/);
  const records=captureBatchRevert(plan,[live],{onlyChanged:true});
  const reverted=batchRevertPlan(records,[live]).changes[0].after;
  assert.equal(reverted.shortName,original.shortName);
  assert.equal(reverted.posterSubtitle,'旧摘要32G');
 }
 assert.deepEqual(c,original);
});

test('库存检查的单任务及 CPU+内存双任务都生成可直接保存的简称',()=>{
 const c=sample(),catalog=[cpu,next],costs=['1','2','3','387699'].map(goodsId=>({goodsId,stockAvailable:['1','2'].includes(goodsId)?0:100}));
 const report=checkInventory([c],costs,'intel'),options={qtyMode:'set',targetQty:1};
 verify(stockReplacementPlan([c],costs,catalog,report,'2',['link'],next.sourceId,'',options).changes[0].after);
 const tasks=catalog.map((row,i)=>({...options,issueKey:String(i+1),productIds:['link'],sourceId:row.sourceId}));
 const after=stockReplacementTasksPlan([c],costs,catalog,report,tasks).changes[0].after;
 verify(after);
 assert.match(after.shortName,/265K/);
});

test('链接内增删换件仅展示变化联动，手工和历史文案保留',()=>{
 const c=sample(),rule={mode:'replace',partKey:'id:2',row:next,qty:1};
 verify(linkPartsPlan([c],rule).changes[0].after);
 verify(linkPartsBatchPlan([c],{rules:[{...rule,row:null},{mode:'add',slot:'内存',row:next,qty:1}]}).changes[0].after);
 assert.equal(linkPartsPlan([c],{...rule,scope:{actualParts:true}}).changes[0].after.shortName,c.shortName);
 for(const flag of [undefined,false]){
  if(flag===undefined)delete c.shortNameAuto;else c.shortNameAuto=false;
  const plan=linkPartsPlan([c],rule),after=plan.changes[0].after;
  assert.match(linkPartsDiff(plan),/简称未自动修改/);
  for(const key of ['shortName','shortNameAuto','textStyles','skuTextStyles','posterSubtitle'])assert.deepEqual(after[key],c[key]);
 }
});

test('输出源批量容量、改名、差异同步和跟随都刷新，忽略差异保留原覆盖',()=>{
 const c=sample(),state={configs:[c],sourceCatalog:[ram],costSource:[ram]},row={...ram,name:'DDR5 24G'};
 verify(sourceBatch(state,[{before:ram,row:{...ram,capacityOverrides:{memoryGb:24}}}]).next.configs[0],48);
 verify(sourceBatch(state,[{before:ram,row}]).next.configs[0],48);
 for(const plan of [sourceSyncPlan,sourceFollowPlan])verify(plan([c],[row],['name'],'intel').changes[0].after,48);
 assert.equal(sourceFollowPlan([c],[row],['name'],'intel',{action:'ignore'}).changes[0].after.posterSubtitle,c.posterSubtitle);
 assert.match(c.shortName,/\+32G\+/);
});

// 硬盘的双盘写法仅影响格式二，混搭和套装保留原容量规则。
test('单行双盘简称按单盘规格展示，保留其他数量与混搭',()=>{
 const disk=(name,qty=1,slot='硬盘')=>part(slot,source('4',name),qty);
 for(const [rows,expected] of [
  [[disk('512G',2)],'512*2'],[[disk('500GB',2)],'500*2'],
  [[disk('1T')],'1T'],[[disk('512G*2')],'1T'],[[disk('500G',3)],'1500G'],
  [[disk('500G'),disk('512G',2)],'1T'],[[disk('500G',2),disk('SSD 512G',1,'配件1')],'1000G'],
  [[disk('1T+512G',2)],'1T']
 ]){
  const c=sample();
  c.parts.push(...rows);
  syncAutoShortName(c);
  assert.ok(c.shortName.endsWith('+32G+'+expected+'丨豪华版'),c.shortName);
  c.shortNameAuto=false;
  c.shortName='手工简称';
  syncAutoShortName(c);
  assert.equal(c.shortName,'手工简称');
 }
});
