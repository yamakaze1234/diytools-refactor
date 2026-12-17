import test from 'node:test';
import assert from 'node:assert/strict';
import {stockHistory} from '../../public/workbench/inventory-check-history.js';

test('库存替换记录按店隔离、滚动保留三条并更新导出回执',()=>{
 const map=new Map(),storage={getItem:key=>map.get(key),setItem:(key,value)=>map.set(key,value)};
 const intel=stockHistory('intel',storage),peer=stockHistory('jonsbo',storage);
 const row={shopId:'intel',savedAt:'2026-11-30T00:00:00Z',tasks:[],configs:[{id:'c'}]};
 for(let id=1;id<=4;id++)intel.save({...row,id:String(id)});
 peer.save({...row,shopId:'jonsbo',id:'4'});
 intel.update('4',{images:2});
 assert.deepEqual(intel.read().map(record=>record.id),['4','3','2']);
 assert.equal(intel.read()[0].images,2);
 assert.equal(peer.read()[0].images,undefined);
 assert.throws(()=>intel.save({...row,shopId:'jonsbo',id:'foreign'}),/无效/);
});

test('库存记录重开时保留匹配编号、未知状态与未完成范围，不覆盖图片回执',()=>{
 const map=new Map(),storage={getItem:key=>map.get(key),setItem:(key,value)=>map.set(key,value)};
 const history=stockHistory('intel',storage);
 history.save({id:'r',shopId:'intel',savedAt:'2026-11-30T00:00:00Z',tasks:[],configs:[{id:'a'},{id:'b'}],images:2});
 const matching={jobId:'job',ids:['a','b'],unknown:true};
 history.update('r',{matching});
 assert.deepEqual(stockHistory('intel',storage).read()[0].matching,matching);
 history.update('r',{matching:{...matching,ids:['b'],unknown:false}});
 assert.deepEqual(history.read()[0].matching.ids,['b']);
 assert.equal(history.read()[0].images,2);
});
