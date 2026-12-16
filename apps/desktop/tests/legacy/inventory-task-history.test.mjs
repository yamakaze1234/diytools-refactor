import test from 'node:test';
import assert from 'node:assert/strict';
import {stockHistory} from '../../public/workbench/inventory-check-history.js';
import {safeBackgroundPreview} from '../../public/workbench/erp-matching-ui.js';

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

test('后台预览只允许完整、无冲突且有更新的快照进入执行判断',()=>{
 const ready={matchingProtocol:2,phase:'preview',hasConflicts:false,previewDigest:'receipt',total:3,actionCounts:{already:2,update:1}};
 assert.equal(safeBackgroundPreview(ready),true);
 for(const patch of [{hasConflicts:true},{hasConflicts:undefined},{previewDigest:''},{total:4},{actionCounts:{already:3}},
  {actionCounts:{already:1,conflict:1,create:1}},{actionCounts:{unexpected:2,create:1}},{phase:'running'}])
  assert.equal(safeBackgroundPreview({...ready,...patch}),false);
});
