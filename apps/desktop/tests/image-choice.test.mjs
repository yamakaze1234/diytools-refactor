import test from 'node:test';
import assert from 'node:assert/strict';
import {imageChoice,takeChoice} from '../public/workbench/image-choice.js';
import {historyImageRange} from '../public/workbench/batch-records.js';

// 取消、空值和旧控件值都不能再次认领任务。
test('本次选择读后复位，新打开和无意图默认仅保存',()=>{
 assert.match(imageChoice('choice'),/value="save" selected/);
 for(const value of ['local','replace','doudian-auto','',null]){
  const el={value};
  assert.equal(takeChoice(el),['replace','local'].includes(value)?value:'save');
  assert.equal(takeChoice(el),'save');
 }
 assert.equal(takeChoice(null),'save');
});

test('历史按原店原链接快照取变动项，旧行缺证据分图型列出，不影响任务状态',()=>{
 const saved={id:'a',shopId:'intel',productId:'old',spu:'98765',skuId:'12345',parts:[{}],actualParts:[],modules:[]};
 for(const state of ['pending','done','unknown']){
  const record={shopId:'intel',links:['old'],rows:[{id:'a',productId:'old',spu:'98765',sku:'12345',state}]};
  const copy=structuredClone(record);
  for(const kind of ['long','square','both']){
   assert.deepEqual(historyImageRange(record,[saved,{...saved,id:'extra'}],kind),{configIds:['a'],issues:[]});
   for(const bad of [[],[saved,saved],...[{skuId:'9'},{productId:'new'},{shopId:'jonsbo'},{productDraft:true},{modules:null}].map(x=>[{...saved,...x}])]){
    const {configIds,issues}=historyImageRange(record,bad,kind);
    assert.deepEqual(configIds,[]);
    assert.ok(issues[0].includes('a')&&issues[0].includes(kind==='both'?'配置图、SKU 图':kind==='long'?'配置图':'SKU 图'));
   }
  }
  assert.deepEqual(record,copy);
 }
});
