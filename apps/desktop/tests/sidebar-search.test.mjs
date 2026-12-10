import test from 'node:test';
import assert from 'node:assert/strict';
import {collectActualGoodsIds,matchSidebarSearch} from '../public/workbench/sidebar-search.js';
import {createLazyWorkspace,summaryOf} from '../public/workbench/lazy-workspace.js';

test('实际配件按字符串排序去重，空白、特殊件与加购不进索引',()=>{
 const parts=[{goodsId:'99991'}],actualParts=[{goodsId:'00012'},{goodsId:'12345678901234567890'},{goodsId:'00012'},
  {goodsId:'000'},{goodsId:''},{goodsId:'0010',specialComponent:true}];
 const doc={id:'a',parts,actualParts,addons:[{goodsId:'99123'}]};
 assert.deepEqual(collectActualGoodsIds(doc),['00012','12345678901234567890']);
 assert.deepEqual(collectActualGoodsIds({parts,actualParts:[]}),[]);
 assert.deepEqual(collectActualGoodsIds({parts}),['99991']);
 assert.deepEqual(summaryOf(doc).actualGoodsIds,['00012','12345678901234567890']);
 assert.equal(Object.hasOwn(summaryOf(doc),'actualParts'),false);
});

test('精确货号压过 SPU 和 URL，已加载正文、草稿、摘要依次覆盖',()=>{
 const configs=[
  {id:'a',actualGoodsIds:['4060','00012','12345678901234567890']},
  {id:'b',actualGoodsIds:['140602']},
  {id:'c',parts:[{name:'旧展示件',goodsId:'4060'}]},
  {id:'d',skuId:'000',actualGoodsIds:[]}
 ];
 const groups=[{id:'target',configs:configs.slice(0,2)},{id:'collision',spu:'99540602',url:'https://fixture.local/4060',configs:configs.slice(2)}];
 const search=(q,options)=>matchSidebarSearch(groups,q,options);
 for(const q of [' 4060 ','00012','12345678901234567890']){
  const result=search(q);
  assert.deepEqual(result.configs.map(row=>row.id),['a']);
  assert.equal(result.groups[0].total,2);
 }
 assert.equal(search('000').goodsId,null);
 assert.equal(search('4060',{extraIds:new Set(['4060'])}).goodsId,null);
 const drafts=new Map([['a',{actualGoodsIds:[]}]]);
 assert.equal(search('4060',{drafts}).goodsId,null);
 drafts.set('a',{actualGoodsIds:['12345']});
 assert.equal(search('12345',{drafts}).goodsId,'12345');
 const documents=new Map([['a',{actualParts:[]}]]);
 assert.equal(search('12345',{drafts,documents}).goodsId,null);
 assert.deepEqual(search('旧展示件').configs.map(row=>row.id),['c']);
});

test('旧 NAS 摘要缺失货号时仍可搜文本，同 revision 安装带显式空货号的新摘要',async()=>{
 let row={id:'a',spu:'9000',parts:[{name:'显示型号',goodsId:'00012'}]};
 const loader=createLazyWorkspace({request:async()=>({revision:'same',metadata:{},summaries:[row]})});
 const result=await loader.refresh();
 const groups=()=>[{id:'link',configs:loader.index().summaries}];
 assert.equal(Object.hasOwn(result.summaries[0],'actualGoodsIds'),false);
 assert.deepEqual(matchSidebarSearch(groups(),'00012').configs,[]);
 assert.equal(matchSidebarSearch(groups(),'显示型号').configs.length,1);
 row={...row,actualGoodsIds:[]};
 const refreshed=await loader.refresh();
 assert.equal(refreshed.revision,result.revision);
 assert.deepEqual(refreshed.summaries[0].actualGoodsIds,[]);
 assert.equal(matchSidebarSearch(groups(),'9000').configs.length,1);
});
