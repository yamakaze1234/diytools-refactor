import test from 'node:test';
import assert from 'node:assert/strict';
import {replacementPlan,replacementTasksPlan,replacementDiff} from '../public/workbench/global-batch.js';

const old={name:'原配件',slot:'CPU',qty:1,goodsId:'101',sourceId:'old',tax:12.3,erp:10.2};
const next={...old,name:'新配件',sourceId:'new',goodsId:'201',tax:24.98,erp:20.6};
const mem={...old,name:'旧内存',slot:'内存',goodsId:'102',sourceId:'memory'};
const memNext={...next,name:'新内存',slot:'内存',goodsId:'202',sourceId:'memory-new'};
const configs=[{id:'a',name:'配置1',product:'链接',productId:'link',price:7099.4,parts:[old,mem],actualParts:[old,mem],addons:[]},
 {id:'b',name:'配置2',product:'链接',productId:'link',price:null,parts:[old,mem],actualParts:[old,mem],addons:[]}];
const replace=pricing=>replacementPlan(configs,'id:101',['link'],next,null,null,pricing);

test('四种调价策略按整数元处理，空价保持并在预览标明',()=>{
 assert.equal(replace().changes[0].after.price,7099.4);
 assert.equal(replace({mode:'none'}).changes[0].after.price,7099.4);
 for(const [pricing,amount] of [[{mode:'fixed',amount:150},7249],[{mode:'fixed',amount:-150},6949],
  [{mode:'tax'},7112],[{mode:'erp'},7110]]){
  const plan=replace(pricing);
  assert.deepEqual(plan.changes.map(row=>row.after.price),[amount,null]);
  assert.match(replacementDiff(plan),/到手价为空，跳过调价/);
 }
 assert.equal(configs[0].price,7099.4);
 assert.throws(()=>replace({mode:'fixed',amount:' '}),/固定加减金额/);
 assert.throws(()=>replace({mode:'fixed',amount:-9999}),/有效到手价/);
});

test('同一套独立任务合并调价后只取整一次，重复任务不累加，冲突任务拦截',()=>{
 const task={partKey:'id:101',productIds:['link'],replacement:next,qty:null,pricing:{mode:'fixed',amount:0.3}};
 const second={...task,partKey:'id:102',replacement:memNext};
 const baseline=configs.map(c=>({...c,price:7099.1}));
 assert.equal(replacementTasksPlan(baseline,[task,second]).changes[0].after.price,7100);
 assert.equal(replacementTasksPlan(baseline,[task,task]).changes[0].after.price,7099);
 assert.throws(()=>replacementTasksPlan(configs,[task,{...task,pricing:{mode:'tax'}}]),/冲突/);
});

import {matchingScope} from '../public/workbench/product-drafts.js';
import {batchSalesHold} from '../public/workbench/pending-image-bar.js';
test('三店换件和旧匹配记录由17链接63套缩为16链接62套，草稿不影响正式异常保护',()=>{
 for(const shopId of ['intel','gigabyte','jonsbo']){
  const rows=Array.from({length:63},(_,i)=>({...configs[0],shopId,id:String(i),productId:'p'+(i===62?16:i%16),productDraft:i===62}));
  const ids=rows.map(c=>c.id),links=[...new Set(rows.map(c=>c.productId))];
  const plan=replacementPlan(rows,'id:101',links,next,null,null);
  assert.equal(plan.changes.length,62);
  assert.equal(batchSalesHold(plan.changes,{source:'test',batchLabel:'测试'}).products.length,16);
  assert.deepEqual(matchingScope(ids,rows,shopId),{ids:ids.slice(0,62),skipped:1});
  assert.throws(()=>matchingScope([...ids,'removed'],rows,shopId));
  assert.throws(()=>matchingScope(ids,[{...rows[0],shopId:'other'},...rows.slice(1)],shopId));
  assert.throws(()=>matchingScope(ids,[{...rows[0],deletedAt:1},...rows.slice(1)],shopId));
  const drafts=rows.map(c=>({...c,emptyLinkDraft:true}));
  assert.equal(matchingScope(ids,drafts,shopId).ids.length,0);
  assert.equal(replacementPlan(drafts,'id:101',links,next,null,null).changes.length,0);
 }
});
