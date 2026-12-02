import test from 'node:test';
import assert from 'node:assert/strict';
import {mountProductSearch,productSearchDocument,rankProductMatches} from '../../public/workbench/product-search.js';

// 构造与总表目录相同的候选，实际使用生产代码生成检索字段。
function candidate(goodsId,name,value,extra={}){
 const row={goodsId,name,slot:'显卡',...extra};
 return {...row,...productSearchDocument(row,extra.cost),stock:{value,incoming:extra.incoming}};
}
const ids=(rows,text='5060',slot='显卡')=>rankProductMatches(rows,text,slot).map(row=>row.goodsId);

test('显卡 5060 先按货号、槽位和主名称命中分档，再按库存降序',()=>{
 const rows=[
  candidate('1','七彩虹 战斧 RTX 5060 DUO 8G V3',0),
  candidate('2','RTX5060半高卡 8G',7),
  candidate('3','RTX5060风魔MAX V2',60),
  candidate('4','RTX5060Ti风魔 16G',969),
  candidate('5','配件',1500,{slot:'电源',erpName:'5060 电源'}),
  candidate('6','显卡配件',5000,{description:'适配 5060'}),
  candidate('5060','精确货号',0,{slot:'电源'}),
 ];
 assert.deepEqual(ids(rows,' ５０６０ '),['5060','4','3','2','1','6','5']);
 assert.deepEqual(ids(rows,''),['6','4','3','2','1','5','5060']);
 assert.deepEqual(ids(rows,'5060','未知槽位'),['5060','5','4','3','2','1','6']);
});

test('现存、在途、明确无库存和未知分别排序，本店与 ERP 共用规则',()=>{
 const rows=[candidate('1','5060',null),candidate('2','5060',-2),candidate('3','5060',0),
  candidate('4','5060',0,{incoming:7}),candidate('5','5060',null,{incoming:20,erpOnly:true}),
  candidate('6','5060',1,{erpOnly:true}),candidate('7','5060',1)];
 assert.deepEqual(ids(rows),['7','6','5','4','3','2','1']);
});

test('同库存优先精确名称、前缀、靠前命中、本店、短名称和原顺序',()=>{
 const rows=[
  candidate('1','长名称 5060',8),candidate('2','x5060略长',8),candidate('3','x5060',8,{erpOnly:true}),
  candidate('4','x5060',8),candidate('5','x5060',8),candidate('6','5060ti',8),
  candidate('7','显示名称',8,{cost:{erpName:'５０６０'}}),
 ];
 assert.deepEqual(ids(rows),['7','6','4','5','2','3','1']);
 assert.deepEqual(ids(rows,'5060 略长'),['2']);
});

test('先排序完整目录才截取前 50 项',()=>{
 const rows=Array.from({length:60},(_,i)=>candidate(String(i+1),'5060',i===59?969:0));
 const ranked=ids(rows);
 assert.equal(ranked.length,50);
 assert.deepEqual(ranked,['60',...rows.slice(0,49).map(row=>row.goodsId)]);
});

test('商品搜索控件在有无成本源时都能显示匹配结果',t=>{
 // 只模拟本用例涉及的输入框与结果容器，检查真实挂载入口生成的按钮顺序。
 const previous=globalThis.cancelAnimationFrame;
 globalThis.cancelAnimationFrame=()=>{};
 t.after(()=>{if(previous)globalThis.cancelAnimationFrame=previous;else delete globalThis.cancelAnimationFrame;});
 const rows=[{goodsId:'1',name:'5060'},{goodsId:'2',name:'RTX 5060'}];
 for(const withCosts of [false,true]){
  const input={value:'５０６０',addEventListener(){}},results={removeAttribute(){}},picked={querySelector:()=>null},count={};
  const nodes={'[data-product-query]':input,'[data-product-results]':results,'[data-product-picked]':picked,'[data-product-count]':count};
  const root={classList:{add(){},toggle(){}},querySelector:key=>nodes[key]};
  mountProductSearch(root,{getRows:()=>rows,getCosts:withCosts?()=>[{goodsId:'2',stockAvailable:969}]:undefined});
  assert.deepEqual([...results.innerHTML.matchAll(/data-product-id="(\d+)"/g)].map(match=>match[1]),withCosts?['2','1']:['1','2']);
 }
});
