import test from 'node:test';
import assert from 'node:assert/strict';
import {erpPriceDelta,erpPreviewRows,filterErpPreview} from '../../public/workbench/erp-preview-filters.js';

test('ERP 单价比较与两位小数显示口径一致，真实零与缺价分开',()=>{
 assert.deepEqual(erpPriceDelta(1.005,1.014),{from:101,to:101,cents:0,kind:'same'});
 assert.equal(erpPriceDelta(17.0001,17.0049).kind,'same');
 assert.deepEqual(erpPriceDelta(0,0.005),{from:0,to:1,cents:1,kind:'up'});
 assert.deepEqual(erpPriceDelta(17.005,0),{from:1701,to:0,cents:-1701,kind:'down'});
 for(const missing of [null,undefined,'',NaN,Infinity]){
  assert.deepEqual(erpPriceDelta(missing,0),{from:null,to:0,cents:null,kind:'unknown'});
 }
});

test('先组合搜索和配件类型，再统计和筛出涨跌，原始批次保持完整',()=>{
 const changes=[
  {name:'长名称样本 ＡＢＣ',goodsId:'00123',partType:'内存',erpBefore:10,erpAfter:20},
  {name:'长名称样本 ABC',goodsId:'00124',partType:'内存',erpBefore:20,erpAfter:10},
  {name:'长名称样本 ABC',goodsId:'00125',partType:'硬盘',erpBefore:10,erpAfter:20},
  {name:'长名称样本 ABC',goodsId:'00126',partType:'内存',erpBefore:10,erpAfter:10.001},
  {name:'长名称样本 ABC',goodsId:'00127',partType:'内存',erpBefore:null,erpAfter:0},
 ];
 const before=structuredClone(changes);
 const picked=filterErpPreview(erpPreviewRows(changes,true),{query:'abc　００１２',type:'内存',price:'up'});
 assert.deepEqual(picked.counts,{all:4,up:1,down:1,same:1,unknown:1});
 assert.equal(picked.rows[0].row.goodsId,'00123');
 assert.deepEqual(changes,before);
});

test('无成本权时分类只返回可见行数，不能从变化计数反推价格',()=>{
 const entries=erpPreviewRows([{erpBefore:0,erpAfter:1418}],false);
 assert.equal(entries[0].price,null);
 assert.deepEqual(filterErpPreview(entries).counts,{all:1,up:0,down:0,same:0,unknown:0});
 assert.equal(filterErpPreview(entries,{price:'up'}).rows.length,0);
});
