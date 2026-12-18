import test from 'node:test';
import assert from 'node:assert/strict';
import {applyNasPartDraft,linkPartsBatchPlan} from '../public/workbench/link-parts.js';
import {linkBatchScope} from '../public/workbench/link-batch-scope.js';

// 空 SPU 和同名都不能作为身份依据，按店铺、链接及配置 ID 校验。
function fixture(){
 const rows=['a','a','b','c'].map((productId,i)=>({shopId:'intel',productId,id:String(i),product:'同名',spu:'',productDraft:i<2}));
 const api={shopId:'intel',getConfigs:()=>rows,getSelectedIds:()=>api.ids,ids:['0','2']};
 return {rows,api};
}
test('原始勾选跨区、跨店、缺失、重复或空占位时不返回部分目标',()=>{
 const {api,rows}=fixture();
 for(const product of ['a','b']){
  const scope=linkBatchScope(api,product);
  assert.throws(()=>scope.capture(['selected']),/混选/);
  assert.equal(scope.read('selected').rows.length,0);
 }
 const scope=linkBatchScope(api,'b');
 for(const ids of [['2','missing'],['2','2']]){
  api.ids=ids;assert.throws(()=>scope.capture(['selected']),/跨店/);
 }
 api.ids=['2','3'];rows[3].emptyLinkDraft=true;
 assert.throws(()=>scope.capture(['selected']),/空链接/);
 rows[3].shopId='gigabyte';assert.throws(()=>scope.capture(['selected']),/跨店/);
});
test('正式区允许同店跨链接，预览后更换身份或选区均拦截',()=>{
 const {api,rows}=fixture();api.ids=['2','3'];
 const check=linkBatchScope(api,'b').capture(['selected']);
 const changes=[{id:'2',before:rows[2],after:{...rows[2],price:123}}];
 check(changes);
 assert.throws(()=>check([{...changes[0],after:rows[3]}]),/变化/);
 api.ids=['2'];assert.throws(()=>check(changes),/变化/);
 api.ids=['2','3'];rows[3].productDraft=true;
 assert.throws(()=>check(changes),/混选/);
});

test('整链换件保留手改文案和两侧数量，待查回执拦截整批',()=>{
 const {api,rows}=fixture();api.draftFirst=true;
 const linkScope=linkBatchScope(api,'a');
 const targets=linkScope.read('link').rows;
 for(const c of targets){
  c.parts=[{slot:'CPU',name:'原配件',goodsId:'1',qty:2,displayName:'展示别名',upgrade:'手动说明',sourceFollow:{upgrade:{mode:'manual'}}}];
  c.actualParts=[{slot:'CPU',name:'原配件',goodsId:'1',qty:3}];c.addons=[];
 }
 const row={shopId:'intel',sourceId:'new',goodsId:'2',name:'新配件'};
 const plan=linkPartsBatchPlan(targets,{linkScope,rules:[{mode:'replace',partKey:'id:1',row}]});
 plan.checkRange=linkScope.capture(['link']);
 assert.equal(plan.changes.length,2);
 for(const {after} of plan.changes){
  assert.equal(after.parts[0].displayName,'展示别名');assert.equal(after.parts[0].upgrade,'手动说明');
  assert.equal(after.parts[0].qty,2);assert.equal(after.actualParts[0].qty,3);
 }
 const before=structuredClone(rows);
 assert.throws(()=>applyNasPartDraft(plan,{workspace:{canWrite:()=>true,pending:id=>id==='1'},configs:rows,catalog:[row]}),/未确认/);
 assert.deepEqual(rows,before);
});
