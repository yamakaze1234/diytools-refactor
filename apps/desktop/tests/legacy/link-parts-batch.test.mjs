import test from 'node:test';
import assert from 'node:assert/strict';
import {applyNasPartDraft,linkPartsBatchPlan,linkPartsOverview} from '../../public/workbench/link-parts.js';
import {applyReplacement,replacementTasksPlan,upgradeDescriptionTasksPlan} from '../../public/workbench/global-batch.js';
const row=id=>({sourceId:'source-'+id,goodsId:id,name:'配件'+id,shopId:'intel'});
const part=(id,slot)=>({...row(id),slot,qty:2});
const config=id=>({id,shopId:'intel',productId:'p',product:'链接',name:id,parts:[part('1','CPU'),part('2','内存')],actualParts:[part('1','CPU'),part('2','内存')],addons:[],modules:[{text:'保留版式'}]});
const replace=(from,to)=>({mode:'replace',partKey:'id:'+from,row:row(to),qty:null});
const add=(id,slot)=>({mode:'add',row:row(id),slot,qty:3});

test('NAS 批量替换和文案、展示名可接续同一草稿，每批只记一步撤销',()=>{
 const configs=[config('c1'),{...config('c2'),productId:'other'}],events=[];
 configs[0].shortName='先前已编辑的草稿';configs[0].price=5432;
 const apply=plan=>applyNasPartDraft(plan,{workspace:{canWrite:()=>true,pending:()=>false},configs,catalog:[row('10'),row('11')],
  checkpoint:ids=>events.push(['undo',ids,structuredClone(configs)]),
  remember:ids=>events.push(['display',ids,configs[0].parts[0].goodsId]),
  changed:ids=>events.push(['stage',ids,configs[0].actualParts[0].goodsId])});
 assert.deepEqual(apply(linkPartsBatchPlan([configs[0]],{rules:[replace('1','10')]})),['c1']);
 const across=replacementTasksPlan(configs,[{partKey:'id:10',productIds:['p'],replacement:row('11'),qty:null}]);
 assert.deepEqual(apply(across),['c1']);
 for(const [field,value] of [['upgrade','草稿升级文案'],['displayName','草稿展示名']]){
  const plan=upgradeDescriptionTasksPlan(configs,[{partKeys:['id:11'],productIds:['p'],description:value}],field);
  assert.deepEqual(apply(plan),['c1']);assert.equal(configs[0].parts[0][field],value);
 }
 assert.equal(configs[0].price,5432);assert.equal(configs[0].shortName,'先前已编辑的草稿');
 assert.equal(configs[1].parts[0].goodsId,'1');
 assert.deepEqual(events.map(([event])=>event),Array.from({length:4},()=>['undo','display','stage']).flat());
 assert.equal(events[0][2][0].parts[0].goodsId,'1');
 assert.equal(events[0][2][0].shortName,'先前已编辑的草稿');
});

test('NAS 批量应用整批防护写权限、繁忙、目标待回执及过期预览',()=>{
 const configs=[config('c1'),config('c2')],before=structuredClone(configs);
 const plan=linkPartsBatchPlan(configs,{rules:[replace('1','10')]});
 const fail=()=>assert.fail('预检失败时不能写入或创建撤销点');
 const api={workspace:{canWrite:()=>true,pending:()=>false},configs,catalog:[row('10')],checkpoint:fail,remember:fail,changed:fail};
 assert.throws(()=>applyNasPartDraft(plan,{...api,busy:true}),/当前操作/);
 assert.throws(()=>applyNasPartDraft(plan,{...api,workspace:{canWrite:()=>false}}),/写入权限/);
 assert.throws(()=>applyNasPartDraft(plan,{...api,workspace:{...api.workspace,pending:id=>id==='c2'}}),/c2.*未确认/);
 assert.throws(()=>applyNasPartDraft(plan,{...api,catalog:[]}),/配件资料已变化/);
 assert.deepEqual(configs,before);
 configs[1].price=299;
 assert.throws(()=>applyNasPartDraft(plan,api),/配置已变化/);
 assert.equal(configs[0].parts[0].goodsId,'1');
});

test('未选择新配件按删除处理，预览包含删除行且不误报后续槽位',()=>{
 const configs=[config('a')],before=structuredClone(configs);
 const plan=linkPartsBatchPlan(configs,{rules:[replace('1',null)].map(r=>({...r,row:null}))});
 assert.deepEqual(configs,before);
 assert.deepEqual(plan.changes[0].after.parts.map(p=>p.goodsId),['2']);
 assert.deepEqual(plan.changes[0].after.actualParts.map(p=>p.goodsId),['2']);
 const rows=linkPartsOverview(plan);assert.equal(rows.filter(r=>r.changed).length,2);
 assert.ok(rows.filter(r=>r.changed).every(r=>r.slot==='CPU'&&r.after===null));
 assert.equal(plan.rules[0].mode,'delete');assert.deepEqual(plan.replacements,[]);
 applyReplacement(plan,configs);assert.equal(configs[0].parts.length,1);
});

test('删除只影响勾选集合，保留人工加购；可接续新增且后续失败不产生部分删除',()=>{
 for(const field of ['parts','actualParts']){
  const c=config('a');c.addons=[{text:'人工加购'}];const before=structuredClone(c);
  const plan=linkPartsBatchPlan([c],{scope:{[field]:true},rules:[{mode:'replace',partKey:'id:1',row:null}]});
  const after=plan.changes[0].after,other=field==='parts'?'actualParts':'parts';
  assert.deepEqual(after[other],before[other]);assert.deepEqual(after.addons,before.addons);
 }
 const c=config('a'),before=structuredClone(c),remove={mode:'replace',partKey:'id:1',row:null};
 const plan=linkPartsBatchPlan([c],{rules:[remove,add('30','CPU')]});
 assert.equal(plan.changes[0].after.parts.find(p=>p.slot==='CPU').goodsId,'30');
 assert.throws(()=>linkPartsBatchPlan([c],{rules:[remove,{mode:'add',row:null}]}),/第 2 条任务.*新配件/);
 assert.throws(()=>linkPartsBatchPlan([c],{rules:[{mode:'replace',row:null}]}),/原配件/);
 assert.deepEqual(c,before);
});

test('多次替换与多次新增合并为每套配置一个快照，预览无副作用',()=>{
 const configs=[config('a'),config('b')],before=structuredClone(configs);
 const plan=linkPartsBatchPlan(configs,{rules:[replace('1','10'),replace('2','20'),add('30','风扇'),add('40','配件1')]});
 assert.deepEqual(configs,before);assert.equal(plan.changes.length,2);
 assert.equal(plan.replacements.length,4);
 assert.equal(linkPartsOverview(plan).filter(r=>r.changed).length,16);
 applyReplacement(plan,configs);
 for(const c of configs){assert.deepEqual(c.parts.map(p=>p.goodsId),['10','20','30','40']);assert.deepEqual(c.actualParts.map(p=>p.qty),[2,2,3,3]);assert.deepEqual(c.modules,before[0].modules);}
});
test('按顺序执行替换链，总览直接展示原始值到最终值',()=>{
 const plan=linkPartsBatchPlan([config('a')],{rules:[replace('1','10'),replace('10','11')]});
 assert.equal(plan.changes[0].before.parts[0].goodsId,'1');assert.equal(plan.changes[0].after.parts[0].goodsId,'11');
 assert.equal(linkPartsOverview(plan)[0].before.goodsId,'1');assert.equal(linkPartsOverview(plan)[0].after.goodsId,'11');
});
test('后续任务占用槽位或无效时整个批次不修改数据',()=>{
 const configs=[config('a')],before=structuredClone(configs);
 assert.throws(()=>linkPartsBatchPlan(configs,{rules:[replace('1','10'),add('30','风扇'),add('40','风扇')]}),/第 3 条任务.*已有配件/);
 assert.deepEqual(configs,before);
 assert.throws(()=>linkPartsBatchPlan(configs,{rules:[replace('1','10'),{...add('30','风扇'),qty:0}]}),/第 2 条任务.*正整数/);
 assert.throws(()=>linkPartsBatchPlan(configs,{rules:[]}),/至少添加/);
 assert.throws(()=>linkPartsBatchPlan(configs,{rules:[{...replace('1','10'),row:{...row('10'),shopId:'jonsbo'}}]}),/当前店铺/);
});
test('仅实际配置范围和未选中配置保持隔离，过期预览阻止整批应用',()=>{
 const configs=[config('a'),config('b')],before=structuredClone(configs);
 const plan=linkPartsBatchPlan([configs[0]],{scope:{actualParts:true},rules:[replace('1','10'),add('30','风扇')]});
 applyReplacement(plan,configs);assert.deepEqual(configs[0].parts,before[0].parts);assert.deepEqual(configs[1],before[1]);
 const next=linkPartsBatchPlan(configs,{rules:[replace('2','20')]});configs[1].name='已变化';
 assert.throws(()=>applyReplacement(next,configs),/配置已变化/);assert.equal(configs[0].parts[1].goodsId,'2');
});
test('没有命中的任务显示零变化，全部总览仍包含原配件',()=>{
 const plan=linkPartsBatchPlan([config('a')],{rules:[replace('missing','10')]});
 assert.equal(plan.changes.length,0);assert.equal(plan.rules[0].count,0);assert.equal(linkPartsOverview(plan).length,4);
 assert.ok(linkPartsOverview(plan).every(r=>!r.changed));
});
