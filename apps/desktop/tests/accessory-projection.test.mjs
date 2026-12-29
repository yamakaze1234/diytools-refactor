import test from 'node:test';
import assert from 'node:assert/strict';
import {projectedRows,planRemoveRow,removeLastAccessoryRow,appendAccessoryRow,setAccessoryRowCount,filledAccessoryRowsBeyond} from '../public/workbench/continuous-parts.js';
import {changeActual} from '../public/workbench/continuous-workbench.js';
import {totals,erpRow,posterParts} from '../public/workbench/core.js';
import {projectNasEdits} from '../public/workbench/nas-main-workspace.js';
import {ensureNasPartLineIds} from '../public/workbench/nas-draft-controller.js';

// 合成双列，保留配置绑定、原行身份和人工售价以检查误改。
const item=n=>({slot:'配件'+n,name:'定制流光发光层',goodsId:n===2?'113932':String(n),qty:1,sourceId:'s'+n,erp:89,tax:170});
function sample(){
 const parts=[1,2,3].map(item);
 const c={shopId:'intel',skuId:'sku514',price:999,parts,actualParts:structuredClone(parts),addons:[{sourceId:'s2',text:'共用加购'}]};
 ensureNasPartLineIds(c);
 return c;
}
const issues=c=>projectedRows(c).slotIssues;
test('清空后隐藏唯一空占位，保存投影重开、复加仍保留原行与价格',()=>{
 const before=sample(),c=structuredClone(before);
 for(const n of [1,3])changeActual(c,'配件'+n);
 const saved=projectNasEdits(before,before,c);
 ensureNasPartLineIds(saved,before);
 const after=JSON.parse(JSON.stringify(saved)),snapshot=structuredClone(after);
 assert.deepEqual(issues(after),[]);
 assert.deepEqual(projectedRows(after).extras,{parts:[],actualParts:[]});
 assert.deepEqual(projectedRows(after).slice(9).map(r=>r.slot),['配件2']);
 assert.deepEqual(posterParts(after).map(p=>p.goodsId),['113932']);
 assert.ok(JSON.stringify(erpRow(after,[])).includes('113932'));
 assert.deepEqual([totals(after).erp,totals(after).tax,after.skuId,after.price],[89,170,'sku514',999]);
 assert.deepEqual(after,snapshot);
 assert.equal(appendAccessoryRow(after),'配件1');
 assert.deepEqual(after.parts.map(p=>p.lineId),before.parts.map(p=>p.lineId));
 assert.deepEqual(after.actualParts,before.actualParts.map((p,i)=>i===1?p:c.actualParts[i]));
 assert.throws(()=>removeLastAccessoryRow(after),/还有内容/);
});
test('删首中末不重排，共用加购保留；批减复加与数量保护',()=>{
 for(const n of [1,2,3]){
  const c=sample();c.parts[0].sourceId='s2';
  const after=planRemoveRow(c,'配件'+n);
  for(const key of ['parts','actualParts'])assert.deepEqual(after[key],c[key].filter(p=>p.slot!=='配件'+n));
  assert.deepEqual(after.addons,c.addons);assert.deepEqual(issues(after),[]);
 }
 const c=sample();c.actualParts[2].qty=2;changeActual(c,'配件3');
 assert.throws(()=>removeLastAccessoryRow(c),/还有内容/);
 assert.equal(filledAccessoryRowsBeyond(c,2),1);
 for(const n of [6,5,2,0,2]){
  setAccessoryRowCount(c,n);assert.equal(projectedRows(c).length,9+n);assert.deepEqual(issues(c),[]);
 }
 const d=sample();d.overviewAccessoryLimit=3;changeActual(d,'配件3');
 assert.equal(removeLastAccessoryRow(d),'配件3');assert.deepEqual(issues(d),[]);
 assert.equal(appendAccessoryRow(d),'配件3');
});
test('两侧独立，隐藏重复、未知、残留绑定和零价均先拦截，原数据不变',()=>{
 const c=sample();c.actualParts[1].slot='配件7';assert.deepEqual(issues(c),[]);
 for(const [key,side] of [['parts','展示'],['actualParts','实际']]){
  for(const extra of [{slot:'配件01'},{slot:'配件4',tax:0},{slot:'配件4',sourceFollow:{}},{slot:'配件4',sourceId:'s4'},{slot:'配件2'}]){
   const d=sample();d[key].push(extra);const snapshot=structuredClone(d);
   assert.ok(issues(d).some(s=>s.startsWith(side+'「'+extra.slot+'」')));
   assert.throws(()=>filledAccessoryRowsBeyond(d,0),/未减少/);
   assert.throws(()=>setAccessoryRowCount(d,0),/未减少/);assert.deepEqual(d,snapshot);
  }
 }
 const d=sample();d.parts.push({slot:'配件5'},{slot:'配件5'});
 assert.equal(projectedRows(d).extras.parts.length,2);
 d.actualParts.push(item(2));assert.equal(totals(d).erp,356);assert.throws(()=>erpRow(d,[]),/重复/);
});
