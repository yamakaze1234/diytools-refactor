import test from 'node:test';
import assert from 'node:assert/strict';
import {plan} from '../public/workbench/detail-map-model.js';
import {transferSelection} from '../public/workbench/detail-map-transfer.js';
import {transferRange} from '../../../services/nas-api/src/detail-maps.mjs';

// 两端分别按配置原序复算。抖店 SKU 数组顺序可以不同，图位和配置身份不可交换。
const configs=Array.from({length:20},(_,i)=>({id:'c'+i,skuId:String(100+i)}));
const targets=configs.map(c=>({configuration_id:c.id,sku:c.skuId}));
function sample(counts,layoutBands){
 const detail=plan(Array.from({length:50},(_,i)=>({url:'https://fixture.invalid/'+i})),9,layoutBands??counts)
  .map(row=>({...row,configId:row.number?configs[row.number-1].id:null}));
 return {start:9,counts,layoutBands,detail,skus:configs.map(({skuId})=>({skuId})).reverse()};
}
const bands=[{count:14,gapAfter:1},{count:6,gapAfter:0}];
test('单双段兼容及显式多处、连续间隔，两端终点一致',()=>{
 for(const [map,gaps] of [[sample([20,0]),[]],[sample([14,6]),[23]],[sample([20,0],bands),[23]],
  [sample([20,0],[{count:2,gapAfter:2},{count:12,gapAfter:1},{count:6,gapAfter:0}]),[11,12,25]]]){
  for(const result of [transferSelection({configs},map),transferRange(map,targets)]){
   assert.deepEqual(result.gaps,gaps);assert.equal(result.end,28+gaps.length);
  }
 }
});
test('不容忍未声明空洞、错位、错绑、越界或伪造间隔',()=>{
 for(const mutate of [
  b=>delete b.layoutBands,b=>b.layoutBands=[],b=>b.layoutBands[1].gapAfter=1,
  b=>b.layoutBands[0].gapAfter=-1,b=>b.layoutBands[0].gapAfter=1e10,b=>b.layoutBands[0].count=13,
  b=>b.detail[22].role='original',b=>b.detail[22].number=15,b=>b.detail[23].position=23,
  b=>b.detail[23].configId='c15',b=>b.detail[23].skuId='115',b=>b.detail[23].number=16,
  b=>b.bindingConfigs=configs.toReversed(),b=>b.mappedConfigs=configs,
  b=>b.detail[0].role='gap',b=>b.skippedConfigIds=['c3'],b=>b.detail[25].pending=true
 ]){
  const map=sample([20,0],structuredClone(bands));mutate(map);
  assert.throws(()=>transferSelection({configs},map),undefined,String(mutate));
  assert.throws(()=>transferRange(map,targets),/DETAIL_REVIEW_CHANGED/,String(mutate));
 }
});
